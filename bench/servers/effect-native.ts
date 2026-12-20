/**
 * Même déclaration (Api) et même implémentation (UsersGroupLive), servies par
 * le serveur HTTP d'Effect (HttpApiBuilder + HttpRouter + BunHttpServer), pour
 * comparer avec ElysiaApiBuilder. Logger désactivé, comme les autres serveurs.
 */
import { BunHttpServer, BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../../src/api.ts"
import { UsersGroupLive } from "../../src/api.live.ts"
import { UserRepoBunSql } from "../../src/repo/bunsql.ts"

const ApiLive = HttpApiBuilder.layer(Api).pipe(Layer.provide(UsersGroupLive))
const Main = HttpRouter.serve(ApiLive, { disableLogger: true }).pipe(
  Layer.provide([UserRepoBunSql, BunHttpServer.layer({ port: Number(process.env.PORT ?? 3000), hostname: "0.0.0.0" })])
)
Layer.launch(Main).pipe(BunRuntime.runMain)
