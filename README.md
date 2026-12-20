# Elysia + Effect + Postgres

Elysia gère le routing, la validation, la sérialisation et l'OpenAPI. Effect porte la logique métier : services, erreurs typées, timeouts, ressources.

```
src/
  main.ts                 point d'entrée : Layer.launch(ElysiaServer.serve(makeApp) + Layers) via BunRuntime.runMain
  app.ts                  routes Elysia (+ @elysiajs/openapi, @elysiajs/cors), construites par un Effect
  http/ElysiaServer.ts    serveur comme Layer, calqué sur BunHttpServer / HttpServer d'Effect
  http/EffectPlugin.ts    `run` : une fiber par requête, Cause → réponse comme le serveur Effect
  users.ts                domaine : Schemas, erreurs (avec status), port UserRepo
  repo/bunsql.ts          UserRepo via Bun.SQL, requêtes annulées si la fiber est interrompue  ← par défaut
  repo/pg.ts              UserRepo via @effect/sql-pg + SqlSchema (100 % Effect)
bench/                    serveurs comparés, hooks autocannon, runner
```

```sh
cp .env.example .env     # DATABASE_URL=postgres://...
bun run db:seed && bun test && bun dev   # doc : http://localhost:3000/openapi
bun run bench
```

Exemple minimal, sans base de données (un service, deux routes, le serveur en Layer) : `examples/hello.ts`, à lancer avec `bun run example`.

## Architecture : Elysia servi comme un serveur Effect

L'intégration reprend la structure de `@effect/platform-bun` (`BunHttpServer`) et d'`effect/http` (`HttpServer`, `HttpEffect.toHandled`). Elysia garde le chemin rapide : `listen`, le routing compilé, la validation et la sérialisation. Effect possède le cycle de vie.

| Effect | Ici |
|---|---|
| `BunHttpServer.layer` / `layerConfig` / `layerTest` | `ElysiaServer.layer` / `layerConfig` (PORT, HOST, SHUTDOWN_GRACE, IDLE_TIMEOUT) / `layerTest` (port 0) |
| `HttpServer.serve(httpApp)` | `ElysiaServer.serve(makeApp)` : l'app est un Effect qui exige ses services |
| Services capturés au `serve`, `runForkWith` par requête | Idem dans `EffectPlugin.make<R>()` |
| Fiber de requête rattachée au scope du serveur | Un simple `Set` des fibers en cours (`server.inFlight`), moins coûteux |
| `Scope` par requête | Pas de scope implicite : `Effect.scoped` dans le handler, sinon le compilateur refuse |
| Abandon client → `ClientAbort` → 499, arrêt → 503 | Idem, mais l'écoute de la déconnexion est opt-in : `run(effect, { signal: request.signal })` |
| `causeResponse` : `Respondable`, `HttpServerResponse` en défaut, SchemaError → 400, NoSuchElementError → 404 | Idem, plus un chemin rapide pour les erreurs métier qui portent un `status` |
| Arrêt : 503 + `retry-after`, grâce, puis `stop(true)` | Idem, mais les fibers restantes sont interrompues avant la fermeture forcée : le client reçoit un 503, pas une connexion coupée |

Le driver se choisit avec une Layer : `makeMain(UserRepoBunSql)` (par défaut) ou `makeMain(UserRepoPg)`.

## Benchmark (Postgres 16 local, Bun 1.4.4, Effect 4.2.1, Elysia 1.4)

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
- **Pas de scope implicite :** `Effect.scoped` quand un handler en a besoin, vérifié à la compilation.
- **`precompile: true`** et **`bun run build`** (`bun build --compile`) pour la production.

Coût CPU du pont, mesuré sans réseau (`app.handle` en boucle, médiane de 5 processus) : Elysia seul 2,35 µs/req, ancien pont 5,37 µs/req (+3,0), nouveau pont 3,41 µs/req (**+1,1**).

Mesure sous charge (autocannon, Postgres, médiane de 3 tours) :

| Scénario | Elysia + Bun.SQL | Avant optimisations | Après | Après + `bun build --compile` |
|---|---|---|---|---|
| GET /users/:id | 17 669 req/s | 13 239 (−25 %) | 13 952 (−21 %) | 14 270 (−19 %) |
| POST /users | 19 207 req/s | 14 858 (−23 %) | 17 747 (−8 %) | 17 263 (−10 %) |

Sur `GET /users/:id`, l'écart restant venait surtout de la route elle-même. D'où une seconde série d'optimisations :

- **Services résolus une fois, à la construction de l'app** (`const repo = yield* UserRepo` dans `makeApp`). Les handlers renvoient directement `repo.findById(id)`, sans `Effect.gen` ni lecture du contexte par requête. Le compilateur vérifie toujours que `UserRepo` est fourni.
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
