/** Les routes : une app Elysia construite par un Effect (services injectés, vérifiés à la compilation). */
import { cors } from "@elysiajs/cors"
import { openapi } from "@elysiajs/openapi"
import { Effect, Schema } from "effect"
import { Elysia } from "elysia"
import { CreateUser, Pagination, Timeout, UserRepo } from "./users"
import * as EffectPlugin from "./http/EffectPlugin"

const IdParams = EffectPlugin.schema(Schema.Struct({ id: Schema.FiniteFromString.check(Schema.isInt()) }))

/** Construit l'app. Le compilateur vérifie que les routes n'utilisent que `UserRepo`. */
export const makeApp = Effect.gen(function* () {
  const effect = yield* EffectPlugin.make<UserRepo>()

  // precompile : le JIT d'Elysia compile les routes au démarrage, pas à la 1re requête.
  return new Elysia({ precompile: true })
    .use(cors())
    .use(openapi({ documentation: { info: { title: "Users API (Elysia + Effect)", version: "1.0.0" } } }))
    .use(effect)
    .get(
      "/users",
      ({ query, run, request }) =>
        run(
          Effect.gen(function* () {
            const repo = yield* UserRepo
            return yield* repo.list(query)
          }),
          // Route potentiellement longue : on annule la requête SQL si le client part.
          { signal: request.signal }
        ),
      { query: EffectPlugin.schema(Pagination), detail: { summary: "Liste paginée" } }
    )
    .get(
      "/users/:id",
      ({ params, run }) =>
        run(
          Effect.gen(function* () {
            const repo = yield* UserRepo
            return yield* repo.findById(params.id)
          }).pipe(Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.fail(new Timeout()) }))
        ),
      { params: IdParams, detail: { summary: "Un utilisateur" } }
    )
    .post(
      "/users",
      ({ body, run }) =>
        run(
          Effect.gen(function* () {
            const repo = yield* UserRepo
            return yield* repo.create(body)
          }),
          { status: 201 }
        ),
      { body: EffectPlugin.schema(CreateUser), detail: { summary: "Créer un utilisateur" } }
    )
})

/** Type complet de l'app (routes incluses), pour Eden Treaty côté client. */
export type App = Effect.Success<typeof makeApp>
