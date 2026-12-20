/** Les routes : une app Elysia construite par un Effect (services injectés, vérifiés à la compilation). */
import { cors } from "@elysiajs/cors"
import { openapi } from "@elysiajs/openapi"
import { Effect, Schema } from "effect"
import { Elysia } from "elysia"
import { CreateUser, Pagination, UserRepo } from "./users"
import * as EffectPlugin from "./http/EffectPlugin"

const IdParams = EffectPlugin.schema(Schema.Struct({ id: Schema.FiniteFromString.check(Schema.isInt()) }))

/**
 * Construit l'app. Les services sont résolus UNE fois ici, à la construction,
 * et non dans chaque requête : les handlers renvoient directement l'Effect du
 * repo, sans générateur ni lecture du contexte par requête. Le compilateur
 * vérifie toujours que `UserRepo` est fourni (il est requis par `makeApp`).
 */
export const makeApp = Effect.gen(function* () {
  const effect = yield* EffectPlugin.make()
  const repo = yield* UserRepo

  // precompile : le JIT d'Elysia compile les routes au démarrage, pas à la 1re requête.
  return new Elysia({ precompile: true })
    .use(cors())
    .use(openapi({ documentation: { info: { title: "Users API (Elysia + Effect)", version: "1.0.0" } } }))
    .use(effect)
    .get(
      "/users",
      ({ query, run, request }) =>
        // Route potentiellement longue : on annule la requête SQL si le client part.
        run(repo.list(query), { signal: request.signal }),
      { query: EffectPlugin.schema(Pagination), detail: { summary: "Liste paginée" } }
    )
    .get(
      "/users/:id",
      // Timeout : statement_timeout de Postgres (→ 504), sans minuteur côté serveur.
      ({ params, run }) => run(repo.findById(params.id)),
      { params: IdParams, detail: { summary: "Un utilisateur" } }
    )
    .post(
      "/users",
      ({ body, run }) => run(repo.create(body), { status: 201 }),
      { body: EffectPlugin.schema(CreateUser), detail: { summary: "Créer un utilisateur" } }
    )
})

/** Type complet de l'app (routes incluses), pour Eden Treaty côté client. */
export type App = Effect.Success<typeof makeApp>
