/** La même HttpApi, servie par Effect (HttpApiBuilder + HttpRouter + BunHttpServer), sans journal des requêtes. */
import "effect/schema/SchemaJITCompiler/enable" // compile les Schemas ; à importer en premier
import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../../src/api.ts"
import { UsersGroupLive } from "../../src/api.live.ts"
import { UserRepoMemory } from "../../src/repo/memory.ts"

HttpRouter.serve(HttpApiBuilder.layer(Api).pipe(Layer.provide(UsersGroupLive)), { disableLogger: true }).pipe(
  Layer.provide([UserRepoMemory, BunHttpServer.layer({ port: Number(process.env.PORT), hostname: "0.0.0.0" })]),
  Layer.launch,
  BunRuntime.runMain
)
