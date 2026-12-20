/**
 * HttpApi d'Effect servie par Elysia.
 *
 * On déclare l'API avec `HttpApi` / `HttpApiGroup` / `HttpApiEndpoint` (Effect),
 * on l'implémente avec `ElysiaApiBuilder.group` (même signature que
 * `HttpApiBuilder.group`), et `ElysiaApiBuilder.layer(Api)` la sert avec
 * Elysia. Elysia n'apparaît nulle part dans le code applicatif.
 *
 * Les Layers `…Live` produites par `ElysiaApiBuilder.group` sont aussi des
 * Layers `HttpApiBuilder.group` valides : la même implémentation tourne sur le
 * serveur HTTP d'Effect (utile en test, cf. `src/conformance.test.ts`).
 *
 * Ce qui fait la vitesse d'Elysia est conservé : routage et validation compilés
 * par Elysia, un handler généré par route qui ne lit que ce dont il a besoin, et
 * une fiber Effect par requête (pas de pipeline `HttpRouter`).
 */
import { Context, Effect, Layer, Schema, Scope } from "effect"
import { HttpServerRequest } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api"
import { Elysia, status } from "elysia"
import { makeRunner, type RunOptions } from "./RequestRunner.ts"
import * as ElysiaServer from "./ElysiaServer.ts"

const servicesKey = (groupKey: string) => `elysia-effect/ElysiaApiBuilder/services/${groupKey}`

/**
 * Implémente un groupe : exactement `HttpApiBuilder.group`, plus la capture des
 * services du groupe (ceux que ses handlers lisent à chaque requête), pour que
 * le serveur Elysia puisse exécuter les handlers sans le routeur d'Effect.
 */
export const group: typeof HttpApiBuilder.group = ((api: HttpApi.HttpApi<string, HttpApiGroup.Constraint>, id: string, build: any) =>
  Layer.effectContext(
    Effect.gen(function* () {
      const services = Context.omit(Scope.Scope)(yield* Effect.context<never>())
      const built = yield* Layer.build(HttpApiBuilder.group(api as any, id as never, build))
      const key = (api.groups as Record<string, HttpApiGroup.Top>)[id]!.key
      return Context.merge(built, Context.makeUnsafe(new Map([[servicesKey(key), services]])))
    })
  )) as any

export interface Options {
  /** Sert le document OpenAPI généré par Effect (`OpenApi.fromApi`). */
  readonly openapiPath?: `/${string}` | undefined
  /**
   * Interrompt la fiber quand le client se déconnecte. Coûte ~2 µs par
   * requête ; utile pour les routes longues. Défaut : false.
   */
  readonly interruptOnAbort?: boolean | undefined
  /**
   * Porte de sortie vers l'écosystème Elysia (cors, rate limit, static…),
   * appliquée avant les routes. Le reste de l'app n'en sait rien.
   */
  readonly configure?: ((app: Elysia<any, any, any, any, any, any, any>) => Elysia<any, any, any, any, any, any, any>) | undefined
}

type Item = {
  readonly endpoint: any
  readonly handler: (request: any) => Effect.Effect<unknown, unknown, unknown>
  readonly isRaw: boolean
}

const empty = (code: number) => new Response(null, { status: code })

/** Schema Effect → Standard Schema, que la validation d'Elysia sait exécuter. */
const standard = (s: Schema.Top) => Schema.toStandardSchemaV1(s as Schema.Codec<unknown, unknown>)

/** Encode un succès comme le serveur Effect : choix du schéma, statut, corps. */
const makeSuccessEncoder = (successes: ReadonlyMap<number, ReadonlyArray<Schema.Top>>) => {
  const entries = [...successes].flatMap(([code, schemas]) =>
    schemas.map((s) => ({
      code,
      is: Schema.is(Schema.toType(s)),
      encode: Schema.encodeUnknownSync(s as Schema.Codec<unknown, unknown>),
      noContent: HttpApiSchema.isNoContent(s.ast)
    }))
  )
  const toResponse = (e: (typeof entries)[number], value: unknown) => {
    if (e.noContent) return empty(e.code)
    const body = e.encode(value)
    return e.code === 200 ? body : status(e.code as 201, body)
  }
  if (entries.length === 1) {
    const only = entries[0]!
    // Cas courant (un seul succès, 200) : on rend le corps encodé, Elysia le
    // sérialise sur son chemin le plus rapide (`mapCompactResponse`).
    return (value: unknown) => toResponse(only, value)
  }
  return (value: unknown) => toResponse(entries.find((e) => e.is(value)) ?? entries[0]!, value)
}

/** Erreurs déclarées sur l'endpoint → [statut, corps encodé]. */
const makeErrorEncoder = (errors: ReadonlyMap<number, ReadonlyArray<Schema.Top>>) => {
  const entries = [...errors].flatMap(([code, schemas]) =>
    schemas.map((s) => ({
      code,
      is: Schema.is(Schema.toType(s)),
      encode: Schema.encodeUnknownSync(s as Schema.Codec<unknown, unknown>),
      noContent: HttpApiSchema.isNoContent(s.ast)
    }))
  )
  if (entries.length === 0) return undefined
  return (error: unknown): readonly [number, unknown] | undefined => {
    for (const e of entries) if (e.is(error)) return [e.code, e.noContent ? undefined : e.encode(error)]
    return undefined
  }
}

/**
 * Handler Elysia généré pour une route, comme le JIT d'Elysia : il ne lit que
 * les parties de la requête que l'endpoint déclare, donc Elysia (Sucrose)
 * n'analyse que celles-là.
 */
const compileHandler = (
  parts: { params: boolean; query: boolean; payload: boolean; headers: boolean; signal: boolean },
  deps: { run: unknown; handler: unknown; endpoint: unknown; group: unknown; opts: unknown; fromWeb: unknown }
): Function => {
  const fields = [
    "endpoint",
    "group",
    "get request() { return fromWeb(c.request) }",
    parts.params && "params: c.params",
    parts.query && "query: c.query",
    parts.payload && "payload: c.body",
    parts.headers && "headers: c.headers"
  ].filter(Boolean)
  const opts = parts.signal ? "{ ...opts, signal: c.request.signal }" : "opts"
  return new Function(
    "run",
    "handler",
    "endpoint",
    "group",
    "opts",
    "fromWeb",
    `return (c) => run(handler({ ${fields.join(", ")} }), ${opts})`
  )(deps.run, deps.handler, deps.endpoint, deps.group, deps.opts, deps.fromWeb)
}

/** Construit l'app Elysia qui sert `api`. Exige les Layers de tous ses groupes. */
export const toElysia = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  options: Options = {}
): Effect.Effect<Elysia<any, any, any, any, any, any, any>, never, ElysiaServer.ElysiaServer | HttpApiGroup.ToService<Id, Groups>> =>
  Effect.gen(function* () {
    const server = yield* ElysiaServer.ElysiaServer
    const context = yield* Effect.context<never>()

    const meta = new Map<unknown, { successes: ReadonlyMap<number, any>; errors: ReadonlyMap<number, any> }>()
    HttpApi.reflect(api, {
      onGroup() {},
      onEndpoint: ({ endpoint, successes, errors }) => meta.set(endpoint, { successes, errors })
    })

    let app: Elysia<any, any, any, any, any, any, any> = new Elysia({ precompile: true })
      // Même réponses que le serveur Effect : 400 vide pour une entrée invalide,
      // 404 vide pour une route inconnue.
      .onError(({ code }) => {
        if (code === "VALIDATION" || code === "PARSE") return empty(400)
        if (code === "NOT_FOUND") return empty(404)
      })
    if (options.configure) app = options.configure(app)
    if (options.openapiPath) {
      const spec = OpenApi.fromApi(api)
      app = app.get(options.openapiPath, () => spec)
    }

    for (const group of Object.values(api.groups) as Array<HttpApiGroup.Top>) {
      const service = context.mapUnsafe.get(group.key) as { handlers: Map<string, Item> } | undefined
      const services = context.mapUnsafe.get(servicesKey(group.key)) as Context.Context<unknown> | undefined
      if (service === undefined) {
        return yield* Effect.die(new Error(`HttpApiGroup "${group.identifier}" non implémenté : fournissez sa Layer (ElysiaApiBuilder.group).`))
      }
      if (services === undefined) {
        return yield* Effect.die(new Error(`HttpApiGroup "${group.identifier}" : implémentez-le avec ElysiaApiBuilder.group, pas HttpApiBuilder.group.`))
      }
      const run = makeRunner(server, services)

      for (const item of service.handlers.values()) {
        const endpoint = item.endpoint
        const where = `${group.identifier}.${endpoint.identifier}`
        if (item.isRaw) return yield* Effect.die(new Error(`${where} : handleRaw n'est pas pris en charge.`))
        if (endpoint.middlewares.size > 0) return yield* Effect.die(new Error(`${where} : les middlewares HttpApi ne sont pas pris en charge.`))

        const payloads = [...endpoint.payload.values()] as Array<{ encoding: { _tag: string }; schemas: Array<Schema.Top> }>
        if (payloads.some((p) => p.encoding._tag !== "Json")) {
          return yield* Effect.die(new Error(`${where} : seul le payload JSON est pris en charge.`))
        }
        const method = String(endpoint.method).toUpperCase()
        if (payloads.length > 0 && (method === "GET" || method === "HEAD")) {
          return yield* Effect.die(new Error(`${where} : payload sur ${method} non pris en charge.`))
        }

        const { successes, errors } = meta.get(endpoint)!
        const opts: RunOptions = {
          encode: makeSuccessEncoder(successes),
          onError: makeErrorEncoder(errors)
        }
        const handler = compileHandler(
          {
            params: endpoint.params !== undefined,
            query: endpoint.query !== undefined,
            payload: payloads.length > 0,
            headers: endpoint.headers !== undefined,
            signal: options.interruptOnAbort === true
          },
          { run, handler: item.handler, endpoint, group, opts, fromWeb: HttpServerRequest.fromWeb }
        )
        const validators: Record<string, unknown> = {}
        if (endpoint.params) validators.params = standard(endpoint.params)
        if (endpoint.query) validators.query = standard(Schema.toCodecArrayFromSingle(endpoint.query))
        if (endpoint.headers) validators.headers = standard(endpoint.headers)
        if (payloads.length > 0) {
          const schemas = payloads.flatMap((p) => p.schemas)
          validators.body = standard(schemas.length === 1 ? schemas[0]! : Schema.Union(schemas))
        }
        app = app.route(method, endpoint.path, handler as any, validators as any)
      }
    }
    return app
  }) as any

/**
 * Sert `api` avec Elysia : l'équivalent de `HttpApiBuilder.layer(Api)` +
 * `HttpRouter.serve` + `BunHttpServer.layer`. Exige `ElysiaServer` (port,
 * arrêt gracieux) et les Layers des groupes.
 */
export const layer = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  options?: Options
): Layer.Layer<never, never, ElysiaServer.ElysiaServer | HttpApiGroup.ToService<Id, Groups>> =>
  ElysiaServer.serve(toElysia(api, options))
