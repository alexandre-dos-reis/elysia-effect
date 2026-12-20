/**
 * Exemple minimal : Elysia servi comme une Layer Effect.
 *
 *   bun examples/hello.ts
 *   curl localhost:3000/hello/Ada          -> {"message":"Bonjour Ada !","visits":1}
 *   curl localhost:3000/hello/x            -> 400 {"error":"NameTooShort",...}
 *   curl -X POST localhost:3000/reset      -> 204
 *   Ctrl+C                                 -> arrêt propre (serveur, puis services)
 */
import { BunRuntime } from "@effect/platform-bun"
import { Context, Data, Effect, Layer, Ref, Schema } from "effect"
import { Elysia } from "elysia"
import * as EffectPlugin from "../src/http/EffectPlugin"
import * as ElysiaServer from "../src/http/ElysiaServer"

// 1. Un service Effect : un compteur de visites par nom.
class Visits extends Context.Service<Visits, {
  readonly hit: (name: string) => Effect.Effect<number>
  readonly reset: Effect.Effect<void>
}>()("Visits") {
  static readonly layer = Layer.effect(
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
}

// 2. Une erreur métier qui porte son code HTTP.
class NameTooShort extends Data.TaggedError("NameTooShort")<{ name: string }> {
  readonly status = 400
  get message() { return `"${this.name}" : au moins 2 caractères` }
}

// 3. L'app : un Effect qui construit une app Elysia. `run` exécute chaque handler dans une fiber.
const makeApp = Effect.gen(function* () {
  const effect = yield* EffectPlugin.make<Visits>() // le compilateur vérifie que Visits est fourni

  return new Elysia()
    .use(effect)
    .get(
      "/hello/:name",
      ({ params, run }) =>
        run(
          Effect.gen(function* () {
            if (params.name.length < 2) return yield* new NameTooShort({ name: params.name })
            const visits = yield* (yield* Visits).hit(params.name)
            return { message: `Bonjour ${params.name} !`, visits }
          })
        ),
      { params: EffectPlugin.schema(Schema.Struct({ name: Schema.String })) }
    )
    .post("/reset", ({ run }) =>
      run(Effect.gen(function* () { yield* (yield* Visits).reset }), { status: 204 })
    )
})

// 4. Le programme : serveur + app + services, lancé par le runtime Bun d'Effect.
const Main = ElysiaServer.serve(makeApp).pipe(
  Layer.provide(ElysiaServer.layerConfig), // PORT (défaut 3000), SHUTDOWN_GRACE...
  Layer.provide(Visits.layer)
)

Layer.launch(Main).pipe(BunRuntime.runMain)
