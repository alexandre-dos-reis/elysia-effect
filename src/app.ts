import { cors } from "@elysiajs/cors"
import { openapi } from "@elysiajs/openapi"
import { Effect, Layer } from "effect"
import { Elysia } from "elysia"
import { effectPlugin, schema } from "./effect-elysia"
import { CreateUser, Pagination, Timeout, UserRepo } from "./users"
import { Schema } from "effect"

const IdParams = schema(Schema.Struct({ id: Schema.FiniteFromString.check(Schema.isInt()) }))

/** L'app ne dépend que du *port* UserRepo : l'implémentation est injectée. */
export const makeApp = <E>(layer: Layer.Layer<UserRepo, E>) =>
  new Elysia()
    .use(cors())
    .use(openapi({ documentation: { info: { title: "Users API (Elysia + Effect)", version: "1.0.0" } } }))
    .use(effectPlugin(layer))
    .get(
      "/users",
      ({ query, run }) =>
        run(Effect.gen(function* () {
          const repo = yield* UserRepo
          return yield* repo.list(query)
        })),
      { query: schema(Pagination), detail: { summary: "Liste paginée" } }
    )
    .get(
      "/users/:id",
      ({ params, run, request }) =>
        run(
          Effect.gen(function* () {
            const repo = yield* UserRepo
            return yield* repo.findById(params.id)
          }).pipe(Effect.timeoutOrElse({ duration: "2 seconds", orElse: () => Effect.fail(new Timeout()) })),
          { signal: request.signal }
        ),
      { params: IdParams, detail: { summary: "Un utilisateur" } }
    )
    .post(
      "/users",
      ({ body, run, set }) =>
        run(Effect.gen(function* () {
          const repo = yield* UserRepo
          const user = yield* repo.create(body)
          set.status = 201
          return user
        })),
      { body: schema(CreateUser), detail: { summary: "Créer un utilisateur" } }
    )
