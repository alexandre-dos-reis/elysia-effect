/**
 * Exemple minimal : une HttpApi Effect servie par Elysia, sans voir Elysia.
 *
 *   bun examples/hello.ts
 *   curl localhost:3000/hello/Ada          -> {"message":"Bonjour Ada !","visits":1}
 *   curl localhost:3000/hello/x            -> 400 {"_tag":"NameTooShort","name":"x"}
 *   curl -X POST localhost:3000/reset      -> 204
 *   curl localhost:3000/openapi.json       -> document OpenAPI
 *   Ctrl+C                                 -> arrêt propre (serveur, puis services)
 */
import { BunRuntime } from "@effect/platform-bun"
import { Context, Effect, Layer, Ref, Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import * as ElysiaApiBuilder from "../src/http/ElysiaApiBuilder.ts"
import * as ElysiaServer from "../src/http/ElysiaServer.ts"

// ---------- Déclaration ----------
class NameTooShort extends Schema.TaggedError<NameTooShort>()("NameTooShort", { name: Schema.String }, { httpApiStatus: 400 }) {}

class HelloGroup extends HttpApiGroup.make("hello").add(
  HttpApiEndpoint.get("greet", "/hello/:name", {
    params: { name: Schema.String },
    success: Schema.Struct({ message: Schema.String, visits: Schema.Number }),
    error: NameTooShort
  }),
  HttpApiEndpoint.post("reset", "/reset") // pas de `success` : 204 No Content
) {}

const Api = HttpApi.make("Api").add(HelloGroup)

// ---------- Un service et son implémentation ----------
class Visits extends Context.Service<Visits, {
  readonly hit: (name: string) => Effect.Effect<number>
  readonly reset: Effect.Effect<void>
}>()("Visits") {}

const VisitsLive = Layer.effect(
  Visits,
  Effect.gen(function* () {
    const counts = yield* Ref.make(new Map<string, number>())
    yield* Effect.addFinalizer(() => Effect.logInfo("Visits libéré")) // libéré APRÈS le serveur
    return Visits.of({
      hit: (name) =>
        Ref.modify(counts, (m) => {
          const n = (m.get(name) ?? 0) + 1
          return [n, new Map(m).set(name, n)]
        }),
      reset: Ref.set(counts, new Map())
    })
  })
)

// ---------- Implémentation de l'API ----------
const HelloGroupLive = ElysiaApiBuilder.group(Api, "hello", (handlers) =>
  Effect.gen(function* () {
    const visits = yield* Visits
    return handlers
      .handle("greet", ({ params: { name } }) =>
        Effect.gen(function* () {
          if (name.length < 2) return yield* new NameTooShort({ name })
          return { message: `Bonjour ${name} !`, visits: yield* visits.hit(name) }
        })
      )
      .handle("reset", () => visits.reset)
  })
)

const ApiLive = ElysiaApiBuilder.layer(Api, { openapiPath: "/openapi.json" }).pipe(Layer.provide(HelloGroupLive))

// ---------- Lancement ----------
Layer.launch(ApiLive.pipe(Layer.provide([VisitsLive, ElysiaServer.layerConfig]))).pipe(BunRuntime.runMain)
