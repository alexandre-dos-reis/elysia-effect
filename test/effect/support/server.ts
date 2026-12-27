/**
 * `NodeHttpServer` des suites importées. La référence est `BunHttpServer`, celui
 * du benchmark ; côté Elysia, c'est un `ElysiaServer` sur un port libre.
 */
import { BunHttpServer } from "@effect/platform-bun"
import { Effect, Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { NetAddress } from "effect/net"
import * as ElysiaServer from "../../../src/http/ElysiaServer.ts"
import { backend } from "./backend.ts"
import { elysiaLayer, HttpServer } from "./http.ts"

const FetchClient = Layer.fresh(FetchHttpClient.layer).pipe(
  Layer.provide(Layer.succeed(FetchHttpClient.RequestInit)({ keepalive: false }))
)

/** `HttpServer` d'Effect, réduit à l'adresse d'Elysia (connue après `serve`). */
const elysiaServer = Layer.mergeAll(
  Layer.effect(
    HttpServer.HttpServer,
    Effect.map(ElysiaServer.ElysiaServer, (server) => ({
      serve: () => Effect.die("servi par Elysia"),
      get address() {
        const url = server.url()!
        return NetAddress.inetAddressFromIpStringUnsafe(url.hostname, Number(url.port))
      }
    }) as any)
  ),
  BunHttpServer.layerHttpServices
).pipe(Layer.provideMerge(elysiaLayer))

const elysiaTest = () => HttpServer.layerTestClient.pipe(Layer.provide(FetchClient), Layer.provideMerge(elysiaServer))

export const NodeHttpServer = {
  get layerTest(): Layer.Layer<any, any, any> {
    return backend() === "elysia" ? elysiaTest() : BunHttpServer.layerTest
  },
  layer: (_createServer: unknown, options: { port: number }) =>
    backend() === "elysia" ? elysiaServer : BunHttpServer.layer({ ...options, hostname: "127.0.0.1" }),
  layerHttpServices: BunHttpServer.layerHttpServices
}
