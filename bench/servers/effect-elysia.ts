/** L'HttpApi de l'app, servie par Elysia (ElysiaApiBuilder), sans plugin. */
import "effect/schema/SchemaJITCompiler/enable" // compile les Schemas ; à importer en premier
import { BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { Api } from "../../src/api.ts"
import { UsersGroupLive } from "../../src/api.live.ts"
import * as ElysiaApiBuilder from "../../src/http/ElysiaApiBuilder.ts"
import * as ElysiaServer from "../../src/http/ElysiaServer.ts"
import { UserRepoMemory } from "../../src/repo/memory.ts"

ElysiaApiBuilder.layer(Api).pipe(
  Layer.provide(UsersGroupLive),
  Layer.provide([UserRepoMemory, ElysiaServer.layer({ port: Number(process.env.PORT), hostname: "0.0.0.0" })]),
  Layer.launch,
  BunRuntime.runMain
)
