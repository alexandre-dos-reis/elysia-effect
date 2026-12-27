/**
 * Point d'entrée, comme une app HttpApi d'Effect :
 *
 *   déclaration      api.ts       HttpApi / HttpApiGroup / HttpApiEndpoint
 *   implémentation   api.live.ts  UsersGroupLive
 *   serveur          ici          ApiLive + ElysiaServer (au lieu de BunHttpServer)
 *
 * Elysia n'est visible que dans `configure` (plugins de son écosystème).
 */
import "effect/schema/SchemaJITCompiler/enable" // compile les Schemas ; à importer en premier
import { cors } from "@elysiajs/cors"
import { BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { Api } from "./api.ts"
import { UsersGroupLive } from "./api.live.ts"
import * as ElysiaApiBuilder from "./http/ElysiaApiBuilder.ts"
import * as ElysiaServer from "./http/ElysiaServer.ts"
import { UserRepoMemory } from "./repo/memory.ts"
import type { UserRepo } from "./users.ts"

export const ApiLive = ElysiaApiBuilder.layer(Api, {
  openapiPath: "/openapi.json",
  configure: (app) => app.use(cors())
}).pipe(Layer.provide(UsersGroupLive))

/** Changer de stockage = changer de Layer. */
export const makeMain = <E>(repo: Layer.Layer<UserRepo, E>) =>
  ApiLive.pipe(Layer.provide([repo, ElysiaServer.layerConfig]))

export const MainLive = makeMain(UserRepoMemory)

// runMain : SIGINT/SIGTERM → interruption → libération des Layers dans l'ordre inverse.
if (import.meta.main) Layer.launch(MainLive).pipe(BunRuntime.runMain)
