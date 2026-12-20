# Effect HttpApi servie par Elysia

On écrit une API **100 % Effect** — déclaration (`HttpApi`, `HttpApiGroup`, `HttpApiEndpoint`), implémentation (`…Live`), lancement en Layer — et c'est **Elysia** qui la sert. Elysia n'apparaît pas dans le code applicatif.

```ts
// api.ts — déclaration
class UsersGroup extends HttpApiGroup.make("users").add(
  HttpApiEndpoint.get("findById", "/:id", { params: { id: Id }, success: User, error: [UserNotFound, DatabaseError, Timeout] }),
  HttpApiEndpoint.post("create", "/", { payload: CreateUser, success: User.pipe(HttpApiSchema.status(201)), error: [...] }),
  ...
).prefix("/users") {}
class Api extends HttpApi.make("Api").add(UsersGroup) {}

// api.live.ts — implémentation
const UsersGroupLive = ElysiaApiBuilder.group(Api, "users", (handlers) => Effect.gen(function* () {
  const repo = yield* UserRepo
  return handlers.handle("findById", ({ params }) => repo.findById(params.id)).handle(...)
}))

// main.ts — lancement
const ApiLive = ElysiaApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(UsersGroupLive))
Layer.launch(ApiLive.pipe(Layer.provide([UserRepoBunSql, ElysiaServer.layerConfig]))).pipe(BunRuntime.runMain)
```

| API Effect (`effect/http-api`) | Ici |
|---|---|
| `HttpApiBuilder.group(Api, "users", …)` | `ElysiaApiBuilder.group(Api, "users", …)` : même signature, et la Layer produite reste un groupe Effect valide |
| `HttpApiBuilder.layer(Api, { openapiPath })` + `HttpRouter.serve` | `ElysiaApiBuilder.layer(Api, { openapiPath })` |
| `BunHttpServer.layer(...)` | `ElysiaServer.layerConfig` / `layer(...)` / `layerTest` |
| Plugins de l'écosystème Elysia | `configure: (app) => app.use(cors())`, seule porte vers Elysia |

Comme l'implémentation ne dépend pas du serveur, `src/api.test.ts` passe les mêmes tests sur **le serveur Effect et sur Elysia**, et vérifie qu'ils répondent à l'identique (statut, content-type, corps). Les dépendances se remplacent par des Layers (ex. un `UserRepo` en mémoire).

Pris en charge : params, query, headers, payload JSON, plusieurs succès/erreurs avec leur statut (`httpApiStatus`, `HttpApiSchema.status`), 204 sans contenu, `Respondable`, OpenAPI généré par Effect. Refusé au démarrage (message explicite) : middlewares HttpApi, `handleRaw`, payloads non JSON, streams.

```
src/
  api.ts                  déclaration : HttpApi / HttpApiGroup / HttpApiEndpoint
  api.live.ts             implémentation : UsersGroupLive
  main.ts                 lancement : ApiLive + ElysiaServer + driver, via BunRuntime.runMain
  users.ts                domaine : Schemas, erreurs (Schema.TaggedError + httpApiStatus), port UserRepo
  http/ElysiaApiBuilder.ts  HttpApi → routes Elysia (validation Standard Schema, handlers générés)
  http/ElysiaServer.ts    serveur comme Layer, calqué sur BunHttpServer / HttpServer d'Effect
  http/RequestRunner.ts   une fiber (et un Scope) par requête, Cause → réponse comme le serveur Effect
  repo/bunsql.ts          UserRepo via Bun.SQL, requêtes annulées si la fiber est interrompue  ← par défaut
  repo/pg.ts              UserRepo via @effect/sql-pg + SqlSchema (100 % Effect)
bench/                    serveurs comparés, hooks autocannon, runner
```

Prérequis : **Bun ≥ 1.5.0** (`engines` et `packageManager` dans `package.json`) et PostgreSQL.

```sh
cp .env.example .env     # DATABASE_URL=postgres://...
bun run db:seed && bun test && bun dev   # OpenAPI : http://localhost:3000/openapi.json
bun run bench
```

Exemple minimal, sans base de données : `examples/hello.ts` (`bun run example`).

## Architecture : Elysia servi comme un serveur Effect

L'intégration reprend la structure de `@effect/platform-bun` (`BunHttpServer`) et d'`effect/http` (`HttpServer`, `HttpEffect.toHandled`). Elysia garde le chemin rapide : `listen`, le routing compilé, la validation et la sérialisation. Effect possède le cycle de vie.

| Effect | Ici |
|---|---|
| `BunHttpServer.layer` / `layerConfig` / `layerTest` | `ElysiaServer.layer` / `layerConfig` (PORT, HOST, SHUTDOWN_GRACE, IDLE_TIMEOUT) / `layerTest` (port 0) |
| `HttpServer.serve(httpApp)` | `ElysiaServer.serve(app)` : l'app est un Effect qui exige ses services (utilisé par `ElysiaApiBuilder.layer`) |
| Services capturés au `serve`, `runForkWith` par requête | Idem (`RequestRunner.makeRunner`), avec les services de chaque groupe |
| Fiber de requête rattachée au scope du serveur | Un simple `Set` des fibers en cours (`server.inFlight`), moins coûteux |
| `Scope` par requête | Idem : fermé avant la réponse (un handler peut utiliser `acquireRelease` sans `Effect.scoped`) |
| Abandon client → `ClientAbort` → 499, arrêt → 503 | Idem, mais l'écoute de la déconnexion est opt-in : `ElysiaApiBuilder.layer(Api, { interruptOnAbort: true })` |
| `causeResponse` : `Respondable`, `HttpServerResponse` en défaut, SchemaError → 400, NoSuchElementError → 404 | Idem ; les erreurs déclarées sur l'endpoint sont encodées par leur Schema, avec leur `httpApiStatus` |
| Arrêt : 503 + `retry-after`, grâce, puis `stop(true)` | Idem, mais les fibers restantes sont interrompues avant la fermeture forcée : le client reçoit un 503, pas une connexion coupée |

Le driver se choisit avec une Layer : `makeMain(UserRepoBunSql)` (par défaut) ou `makeMain(UserRepoPg)`.

## Benchmark (Postgres 16 local, Bun 1.4.4, Effect 4.2.1, Elysia 1.4)

Les mesures de cette section et des suivantes datent de Bun 1.4.4, sauf la section « Mémoire ».

Mesures autocannon : 100 connexions, 4 workers, 5 s de chauffe puis 15 s de mesure, moyenne de 2 tours. Pool de 20 connexions et 10 000 lignes. Les trois serveurs exposent les mêmes routes avec les mêmes réponses.

| Scénario | Elysia + Bun.SQL (référence) | Elysia + Effect + Bun.SQL | Elysia + Effect + @effect/sql-pg |
|---|---|---|---|
| GET /users/:id | 16 275 req/s · p99 11 ms | 14 134 req/s (−13 %) · p99 16 ms | 7 660 req/s (−53 %) · p99 25 ms |
| GET /users?limit=50 | 3 687 req/s · p99 47 ms | 3 838 req/s (≈) · p99 47 ms | 2 748 req/s (−25 %) · p99 55 ms |
| POST /users | 16 172 req/s · p99 15 ms | 14 723 req/s (−9 %) · p99 16 ms | 8 283 req/s (−49 %) · p99 27 ms |
| Mémoire (RSS) | ~60 Mo | ~88 Mo | ~115 Mo |

- **Le runtime Effect coûte peu.** Avec le même driver (Bun.SQL), on perd environ 10 à 13 % sur une requête par clé primaire. Quand Postgres est le facteur limitant (la liste avec OFFSET), l'écart disparaît.
- **Le coût vient du driver.** `@effect/sql-pg` implémente le protocole Postgres en TypeScript, au-dessus des fibers. Le processus Bun sature à 100 % de CPU, à environ la moitié du débit de Bun.SQL, qui est natif.
- **Le décodage des lignes par Schema est négligeable.** Avec `SqlSchema` on mesure 8 016 req/s, et 7 980 req/s avec des requêtes SQL brutes (`bench/servers/effect-pg-raw.ts`).
- **Le POST est bruité.** Il est limité par le WAL de Postgres, et les deux tours varient de ±25 %.

## Optimisations inspirées du JIT d'Elysia

Elysia compile un handler sur mesure pour chaque route (Sucrose lit le code du handler, puis `new Function`). Il évite ainsi tout travail inutile, par exemple en prenant un chemin de réponse court (`mapCompactResponse`) quand `set` n'est pas utilisé. La première version du pont défaisait une partie de ces optimisations. Ce qui a changé :

- **`decorate` au lieu de `derive` :** plus de hook ni de copie d'objet à chaque requête, et le chemin court de réponse est conservé. Le statut de succès passe par `status(201, valeur)` au lieu de `set`.
- **Écoute de la déconnexion opt-in :** `run(effect, { signal: request.signal })`, activée ici seulement sur la liste paginée.
- **Un `Set` des fibers en cours** au lieu d'un finalizer de scope par requête (`Fiber.runIn`).
- **Pas de scope implicite** à cette étape. Le passage à HttpApi l'a rétabli : un handler HttpApi peut exiger un `Scope`, comme sur le serveur Effect.
- **`precompile: true`** et **`bun run build`** (`bun build --compile`) pour la production.

Coût CPU du pont, mesuré sans réseau (`app.handle` en boucle, médiane de 5 processus) : Elysia seul 2,35 µs/req, ancien pont 5,37 µs/req (+3,0), nouveau pont 3,41 µs/req (**+1,1**).

Mesure sous charge (autocannon, Postgres, médiane de 3 tours) :

| Scénario | Elysia + Bun.SQL | Avant optimisations | Après | Après + `bun build --compile` |
|---|---|---|---|---|
| GET /users/:id | 17 669 req/s | 13 239 (−25 %) | 13 952 (−21 %) | 14 270 (−19 %) |
| POST /users | 19 207 req/s | 14 858 (−23 %) | 17 747 (−8 %) | 17 263 (−10 %) |

Sur `GET /users/:id`, l'écart restant venait surtout de la route elle-même. D'où une seconde série d'optimisations :

- **Services résolus une fois, à la construction de l'app** (`const repo = yield* UserRepo` dans `UsersGroupLive`). Les handlers renvoient directement `repo.findById(id)`, sans `Effect.gen` ni lecture du contexte par requête. Le compilateur vérifie toujours que `UserRepo` est fourni.
- **Timeout délégué à Postgres** (`statement_timeout`, configurable par `DB_STATEMENT_TIMEOUT`, 2 s par défaut). L'erreur Postgres `57014` devient l'erreur `Timeout`, donc un 504. Il n'y a plus ni minuteur ni course de fibers côté serveur, et c'est Postgres qui annule la requête.
- **Annulation via `Effect.callback`** avec un canceler, au lieu de `Effect.tryPromise` avec un signal. Effect ne crée plus d'`AbortController` pour chaque requête SQL.

Coût d'un handler `GET /users/:id`, sans réseau (médiane de 5 processus) : Elysia seul 1,83 µs, handler précédent 9,19 µs, nouveau handler **3,03 µs**.

Sous charge, sans l'option `--smol` (réglage par défaut de Bun, médiane de 3 tours, aucune erreur) :

| Scénario | Elysia + Bun.SQL | Version précédente | Version actuelle |
|---|---|---|---|
| GET /users/:id | 17 243 req/s | 11 813 (−31 %) | **16 170 (−6 %)** |
| POST /users | 17 847 req/s | 15 599 (−13 %) | **18 151 (≈ égalité)** |

L'écart restant, environ 1 µs par requête, correspond au coût d'une fiber Effect par requête. C'est le minimum pour exécuter un Effect asynchrone.

**Recommandation :** utiliser Effect pour le métier, avec Bun.SQL enveloppé dans une Layer (`src/repo/bunsql.ts`). On garde les erreurs typées, l'injection de dépendances et la gestion des ressources, pour environ 90 % du débit d'Elysia seul. `@effect/sql-pg` reste intéressant si on a besoin de son écosystème (migrations, `SqlResolver` pour le batching, réactivité) et que le débit n'est pas critique.

## HttpApi déclarative : Elysia contre le serveur Effect

Même déclaration (`Api`), même implémentation (`UsersGroupLive`), même driver (Bun.SQL), servies de trois façons. Autocannon : 100 connexions, 10 s de mesure après 5 s de chauffe, médiane de 3 tours, sans `--smol`, aucune erreur.

| Scénario | Elysia seul (référence) | HttpApi sur Elysia (`ElysiaApiBuilder`) | HttpApi sur serveur Effect (`BunHttpServer`) |
|---|---|---|---|
| GET /users/:id | 16 970 req/s | **16 874 (−1 %)** | 15 536 (−8 %) |
| GET /users?limit=50 | 4 222 req/s | 3 731 (−12 %) | 3 650 (−14 %) |
| POST /users | 17 840 req/s | **16 305 (−9 %)** | 10 727 (−40 %) |
| Mémoire (RSS) | ~60 Mo | ~110 Mo | ~110 Mo |

- **Sur une requête simple, l'API déclarative coûte presque rien** par rapport à Elysia seul, et reste devant le serveur Effect.
- **Sur le POST, le serveur Effect perd 40 %** : il lit et décode le corps par ses propres flux, alors qu'Elysia le parse en natif et valide via Standard Schema.
- **Sur la liste, l'écart vient de l'encodage des succès par Schema** (50 `User`, `Date` → chaîne ISO), que les deux serveurs Effect font et qu'Elysia seul ne fait pas. Les tours varient de ±15 %.
- Les chiffres de `bench/results.json` sont ceux de ce tableau (`bun run bench` les régénère).

## Mémoire

L'écart de mémoire avec Elysia seul est un coût fixe : le code d'Effect chargé au démarrage (Schema, HttpApi, OpenAPI…). Il ne grandit pas avec la charge : après 10 s de charge et un ramasse-miettes, le tas JS reste au niveau du repos. En développement (`bun src/main.ts`), l'import global `from "effect"` charge toute la bibliothèque ; le binaire compilé (`bun run build`) ne garde que le code utilisé.

Binaires compilés (`bun build --compile --minify`), RSS, 2 tours :

| | Bun 1.4.4 repos / charge | Bun 1.5.0 repos / charge |
|---|---|---|
| Elysia seul | 35 / 60 Mo | 30 / 55 Mo |
| HttpApi sur Elysia | 48 / 73-79 Mo | 44 / 69-75 Mo |

Bun 1.5 réduit la mémoire d'environ 4 à 5 Mo pour les deux ; l'écart dû à Effect (~14 Mo au repos) ne change pas. Le binaire passe de 104 à 155 Mo (runtime Bun embarqué plus gros).
