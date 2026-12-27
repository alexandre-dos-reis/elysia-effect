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

**Test différentiel** (`test/conformance.test.ts`). 101 requêtes partent vers les deux serveurs sur de vraies connexions : routage, encodages d'URL, query, corps invalides, types de contenu, erreurs, défauts… Le statut, tous les en-têtes (sauf `date`) et le corps doivent être identiques.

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
| GET /users/:id | 42 278 (31 796 – 48 558) | 44 464 (40 064 – 49 454) | 31 986 (29 973 – 35 203) |
| GET /users?limit=50 | 15 848 (12 801 – 17 506) | 11 949 (11 431 – 14 412) | 14 328 (12 942 – 17 471) |
| POST /users | 44 187 (37 557 – 48 862) | 31 713 (30 346 – 40 176) | 18 767 (17 918 – 20 623) |
| Mémoire (RSS), maximum | 55 Mo | 103 Mo | 105 Mo |

- **POST et GET par id : HttpApi est plus rapide sur Elysia**, d'environ 70 % et 40 %. Les plages ne se recouvrent pas.
- **Liste de 50 éléments : HttpApi est plus lent sur Elysia**, d'environ 15 %, et cela à chacun des 5 tours. La cause n'est pas encore identifiée.
- **Elysia seul reste devant** sur le POST et la liste : il n'a ni fiber, ni Scope, ni encodage par Schema. Sur le GET par id, l'écart est dans le bruit.
- La machine de mesure (VM à 4 cœurs) est bruitée, de 20 à 40 % d'un tour à l'autre. Pour des chiffres précis, il faut relancer `bun run bench` sur une machine dédiée.

**Décodage.** La voie rapide appelle `Schema.decodeUnknownEffect` directement, et non `Schema.toStandardSchemaV1` : le `validate` de ce dernier crée une fiber à chaque appel (environ 0,7 µs, contre 0,1 à 0,2 µs en direct). Le corps JSON est lu par le parseur natif de Bun.

Les données brutes sont dans `bench/results.json`.
