/**
 * Implémentation de l'API (`…Live`) : chaque endpoint déclaré dans `api.ts`
 * reçoit son handler, un Effect. Les dépendances (`UserRepo`) remontent dans le
 * type de la Layer : c'est `main.ts` (ou un test) qui choisit leur implémentation.
 */
import { Effect } from "effect"
import { Api } from "./api.ts"
import * as ElysiaApiBuilder from "./http/ElysiaApiBuilder.ts"
import { UserRepo } from "./users.ts"

export const UsersGroupLive = ElysiaApiBuilder.group(Api, "users", (handlers) =>
  Effect.gen(function* () {
    // Résolu une fois, à la construction : rien à chercher par requête.
    const repo = yield* UserRepo
    return handlers
      .handle("list", ({ query }) => repo.list(query))
      .handle("findById", ({ params }) => repo.findById(params.id))
      .handle("create", ({ payload }) => repo.create(payload))
  })
)
