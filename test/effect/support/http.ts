/** `effect/http`, avec un `HttpRouter` qui sert l'API par Elysia si c'est le serveur testé. */
import { Context, Effect, Layer, ManagedRuntime, Scope } from "effect"
import {
  HttpClient,
  HttpClientRequest,
  HttpRouter as Router,
  HttpServer as Server,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import type { AnyElysia } from "elysia"
import * as ElysiaServer from "../../../src/http/ElysiaServer.ts"
import { forBackend } from "./backend.ts"

export * from "effect/http"

/** Un `ElysiaServer` de test qui garde l'app, pour l'appeler en mémoire comme le fait Effect. */
const apps = new WeakMap<ElysiaServer.ElysiaServer["Service"], AnyElysia>()
export const elysiaLayer = Layer.fresh(Layer.effect(
  ElysiaServer.ElysiaServer,
  Effect.map(ElysiaServer.make({ port: 0, hostname: "127.0.0.1", gracefulShutdownTimeout: "100 millis" }), (server) => {
    const service = ElysiaServer.ElysiaServer.of({
      ...server,
      attach: (app) => {
        apps.set(service, app)
        server.attach(app)
      }
    })
    return service
  })
))

/** Appelle l'app Elysia en mémoire (ce que ces tests font avec le serveur Effect). */
export const send = (server: ElysiaServer.ElysiaServer["Service"], request: Request): Promise<Response> =>
  Promise.resolve(apps.get(server)!.handle(request))

const build = (app: Layer.Layer<any>) => app.pipe(Layer.provideMerge(elysiaLayer)) as Layer.Layer<any>

const overrides = {
  // `HttpApiBuilder.layer` (voir http-api.ts) démarre déjà Elysia.
  serve: (app: Layer.Layer<any>) => app,
  toWebHandler: (app: Layer.Layer<any>) => {
    const runtime = ManagedRuntime.make(build(app))
    return {
      handler: async (request: Request) => send(await runtime.runPromise(ElysiaServer.ElysiaServer), request),
      ready: () => runtime.runPromise(Effect.void),
      dispose: () => runtime.dispose()
    }
  },
  toHttpEffect: (app: Layer.Layer<any>) =>
    Effect.gen(function* () {
      const context = yield* Layer.buildWithScope(build(app), yield* Scope.Scope)
      const server = Context.get(context as Context.Context<any>, ElysiaServer.ElysiaServer) as ElysiaServer.ElysiaServer["Service"]
      return Effect.gen(function* () {
        const request = yield* HttpServerRequest.toWeb(yield* HttpServerRequest.HttpServerRequest)
        return HttpServerResponse.fromWeb(yield* Effect.promise(() => send(server, request)))
      })
    })
}

export const HttpRouter = forBackend({ ...Router }, overrides)

/** L'adresse d'Elysia n'est connue qu'après `serve` : elle est lue à chaque requête. */
const layerTestClient = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const server = yield* Server.HttpServer
    const client = yield* HttpClient.HttpClient
    return HttpClient.mapRequest(client, (request) =>
      HttpClientRequest.prependUrl(request, Server.formatAddress(server.address)))
  })
)

export const HttpServer = forBackend({ ...Server }, { layerTestClient })
