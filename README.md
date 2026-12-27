# Effect HttpApi servie par Elysia

On écrit une API **100 % Effect** — déclaration (`HttpApi`, `HttpApiGroup`, `HttpApiEndpoint`), implémentation (`…Live`), lancement en Layer — et c'est **Elysia** qui la sert. Elysia n'apparaît pas dans le code applicatif.

```ts
// api.ts — déclaration
class UsersGroup extends HttpApiGroup.make("users").add(
  HttpApiEndpoint.get("findById", "/:id", { params: { id: Id }, success: User, error: UserNotFound }),
  HttpApiEndpoint.post("create", "/", { payload: CreateUser, success: User.pipe(HttpApiSchema.status(201)), error: EmailTaken }),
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
Layer.launch(ApiLive.pipe(Layer.provide([UserRepoMemory, ElysiaServer.layerConfig]))).pipe(BunRuntime.runMain)
```

| API Effect (`effect/http-api`) | Ici |
|---|---|
| `HttpApiBuilder.group(Api, "users", …)` | `ElysiaApiBuilder.group(Api, "users", …)` : même signature, et la Layer produite reste un groupe Effect valide |
| `HttpApiBuilder.layer(Api, { openapiPath })` + `HttpRouter.serve` | `ElysiaApiBuilder.layer(Api, { openapiPath })` |
| `BunHttpServer.layer(...)` | `ElysiaServer.layerConfig` / `layer(...)` / `layerTest` |
| Plugins de l'écosystème Elysia | `configure: (app) => app.use(cors())`, seule porte vers Elysia |

**Pour le client, les deux serveurs sont interchangeables** : mêmes statuts, mêmes en-têtes, mêmes corps. Voir [Conformité](#conformité-avec-le-serveur-effect).

Chaque endpoint prend l'une de deux voies, choisie au démarrage :

- **Voie rapide** : JSON simple, sans middleware. Elysia fait le routage, une fiber Effect exécute le handler.
- **Repli** : tout le reste (middlewares, sécurité, `handleRaw`, flux, multipart, en-têtes de réponse déclarés, `ParseOptions`, traceur configuré…) et les routes inconnues. C'est le handler HTTP d'Effect lui-même, monté dans Elysia. Il n'a donc pas l'avantage de vitesse d'Elysia.

```
src/
  api.ts                  déclaration : HttpApi / HttpApiGroup / HttpApiEndpoint
  api.live.ts             implémentation : UsersGroupLive
  main.ts                 lancement : ApiLive + ElysiaServer + stockage, via BunRuntime.runMain
  users.ts                domaine : Schemas, erreurs (Schema.TaggedError + httpApiStatus), port UserRepo
  http/ElysiaApiBuilder.ts  HttpApi → routes Elysia (voie rapide ou repli)
  http/ElysiaServer.ts    serveur comme Layer, calqué sur BunHttpServer / HttpServer d'Effect
  http/RequestRunner.ts   une fiber (et un Scope) par requête, Exit → réponse comme le serveur Effect
  repo/memory.ts          UserRepo en mémoire
test/
  effect/                 tests d'Effect importés, lancés sur les deux serveurs
  conformance.test.ts     mêmes requêtes HTTP aux deux serveurs, réponses comparées
bench/                    serveurs comparés, scénarios wrk, runner
```

Prérequis : **Bun ≥ 1.5.0** (`engines` et `packageManager` dans `package.json`).

```sh
bun install && bun test && bun dev   # OpenAPI : http://localhost:3000/openapi.json
bun run bench                        # Linux, avec wrk (apt-get install wrk)
```

Exemple minimal : `examples/hello.ts` (`bun run example`).

## Conformité avec le serveur Effect

**Tests d'Effect importés** (`test/effect`). Ce sont les quatre suites HttpApi d'Effect 4.2.1 qui passent par un serveur, copiées sans modification hors chemins d'import (`bun run test:import` les régénère pour la version installée). Résultat sur 154 tests :

| Serveur | Réussis | Échecs attendus |
|---|---|---|
| Effect (`BunHttpServer`) | 148 | 6 : Bun diffère de Node (client `undici`, upgrade TCP) |
| Elysia (`ElysiaApiBuilder`) | 136 | les 6 mêmes, plus 12 sans équivalent HTTP |

Sur ces 12 tests, 10 lisent l'`Exit` interne du handler Effect au lieu de la réponse, un passe un traceur à chaque appel et un personnalise le `HttpRouter`. La liste et les raisons sont dans `test/effect/support/gaps.ts`. Ces tests tournent en `test.failing` : si l'un d'eux se met à passer, la suite échoue. `GAPS=off bun test test/effect` les montre en échec.

**Test différentiel** (`test/conformance.test.ts`). 84 requêtes partent vers les deux serveurs sur de vraies connexions : routage, encodages d'URL, query, corps invalides, types de contenu, erreurs, défauts… Le statut, tous les en-têtes (sauf `date`) et le corps doivent être identiques.

## Architecture : Elysia servi comme un serveur Effect

L'intégration reprend la structure de `@effect/platform-bun` (`BunHttpServer`) et d'`effect/http` (`HttpServer`, `HttpEffect.toHandled`). Elysia garde `listen` et le routing compilé ; le décodage et l'encodage sont ceux des Schemas Effect. Effect possède le cycle de vie.

| Effect | Ici |
|---|---|
| `BunHttpServer.layer` / `layerConfig` / `layerTest` | `ElysiaServer.layer` / `layerConfig` (PORT, HOST, SHUTDOWN_GRACE, IDLE_TIMEOUT) / `layerTest` (port 0) |
| `HttpServer.serve(httpApp)` | `ElysiaServer.serve(app)` : l'app est un Effect qui exige ses services (utilisé par `ElysiaApiBuilder.layer`) |
| Services capturés au `serve`, `runForkWith` par requête | Idem (`RequestRunner.makeRunner`), avec les services de chaque groupe |
| Fiber de requête rattachée au scope du serveur | Un simple `Set` des fibers en cours (`server.inFlight`), moins coûteux |
| `Scope` par requête | Idem : fermé avant la réponse (un handler peut utiliser `acquireRelease` sans `Effect.scoped`) |
| Abandon client → `ClientAbort` → 499, arrêt → 503 | Idem |
| `causeResponse` : `Respondable`, `HttpServerResponse` en défaut, SchemaError → 400, NoSuchElementError → 404 | Idem ; les erreurs déclarées sur l'endpoint sont encodées par leur Schema, avec leur `httpApiStatus` |
| Arrêt : 503 + `retry-after`, grâce, puis `stop(true)` | Idem |

## Benchmark (Bun 1.5.0, Effect 4.2.1, Elysia 1.4)

Même stockage en mémoire pour les trois serveurs. Le serveur occupe seul un cœur, `wrk` les trois autres. 100 connexions, 4 s de chauffe puis 4 s de mesure, 5 tours en ordre tournant, aucune erreur. Avant de mesurer, `bench/run.mjs` vérifie que les deux serveurs HttpApi répondent à l'identique, en-têtes compris.

Médiane, avec le minimum et le maximum des 5 tours (req/s) :

| Scénario | Elysia seul (repère) | HttpApi sur Elysia | HttpApi sur serveur Effect |
|---|---|---|---|
| GET /users/:id | 54 358 (44 774 – 56 997) | 35 945 (31 740 – 46 440) | 37 447 (33 180 – 39 826) |
| GET /users?limit=50 | 16 877 (9 086 – 20 731) | 14 379 (7 353 – 15 840) | 15 704 (14 034 – 16 035) |
| POST /users | 55 390 (44 464 – 57 843) | **28 966 (26 367 – 34 736)** | 19 530 (17 869 – 23 232) |
| Mémoire (RSS), maximum | 59 Mo | 110 Mo | 109 Mo |

- **POST : Elysia est plus rapide d'environ 50 %** que le serveur Effect. Les plages ne se recouvrent pas.
- **GET : pas d'écart démontré** entre les deux serveurs HttpApi. Les plages se recouvrent et l'ordre change d'une série de mesures à l'autre.
- **Elysia seul reste devant** sur les requêtes simples : il n'a ni fiber, ni Scope, ni encodage par Schema.
- La machine de mesure (VM à 4 cœurs) est bruitée, de 20 à 40 % d'un tour à l'autre. Pour départager les GET, il faut relancer `bun run bench` sur une machine dédiée.

Les données brutes sont dans `bench/results.json`.
