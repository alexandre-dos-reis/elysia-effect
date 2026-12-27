/** `effect/http-api`, implémenté par `ElysiaApiBuilder` si Elysia est le serveur testé. */
import { Context, Effect, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { HttpApiBuilder as Builder, HttpApiClient, HttpApiTest as ApiTest } from "effect/http-api"
import * as ElysiaApiBuilder from "../../../src/http/ElysiaApiBuilder.ts"
import * as ElysiaServer from "../../../src/http/ElysiaServer.ts"
import { forBackend } from "./backend.ts"
import { elysiaLayer, send } from "./http.ts"

export * from "effect/http-api"

export const HttpApiBuilder = forBackend({ ...Builder }, { group: ElysiaApiBuilder.group, layer: ElysiaApiBuilder.layer })

/** `HttpApiTest.groups` : mêmes groupes, même client, mais les requêtes vont à Elysia. */
const groups = (api: any, identifiers: ReadonlyArray<string>, options?: { readonly baseUrl?: string | URL }) =>
  Effect.gen(function* () {
    const stubs = Object.keys(api.groups).filter((id) => !identifiers.includes(id)).map((id) =>
      ElysiaApiBuilder.group(api, id as never, (handlers: any) => {
        for (const name of Object.keys(api.groups[id].endpoints)) {
          handlers.handle(name, () => Effect.die(new Error(`Unhandled endpoint: ${name}`)))
        }
        return handlers
      }) as Layer.Layer<any>
    )
    const context = yield* Effect.context<never>()
    const app = ElysiaApiBuilder.layer(api).pipe(
      Layer.provide([Layer.succeedContext(context), ...stubs] as any),
      Layer.provideMerge(elysiaLayer)
    ) as Layer.Layer<ElysiaServer.ElysiaServer>
    const server = Context.get(yield* Layer.build(app), ElysiaServer.ElysiaServer)
    return yield* HttpApiClient.makeWith(api, {
      baseUrl: options?.baseUrl ?? "http://localhost:3000",
      httpClient: HttpClient.make((request) =>
        Effect.gen(function* () {
          const web = yield* HttpClientRequest.toWeb(request)
          return HttpClientResponse.fromWeb(request, yield* Effect.promise(() => send(server, web)))
        }) as any
      )
    } as any)
  })

export const HttpApiTest = forBackend({ ...ApiTest }, { groups })
