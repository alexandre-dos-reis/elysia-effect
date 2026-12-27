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
 * serveur HTTP d'Effect (utile en test, cf. `test/effect`).
 *
 * Deux voies, choisies au démarrage pour chaque endpoint :
 *
 * - voie rapide (JSON simple, sans middleware) : routage et réponse par Elysia,
 *   une fiber Effect par requête, sans passer par `HttpRouter` ;
 * - repli : le handler HTTP d'Effect lui-même (`HttpApiBuilder.layer`), monté
 *   dans Elysia. Il sert les middlewares, `handleRaw`, les flux, le multipart,
 *   les en-têtes de réponse déclarés…, et les routes inconnues.
 *
 * Les deux voies répondent comme le serveur Effect : les tests d'Effect
 * tournent sur les deux serveurs (`test/effect`).
 */
import { BunHttpServer } from "@effect/platform-bun"
import { Cause, Context, Effect, Exit, Layer, Schema, SchemaAST, Scope, Tracer } from "effect"
import { HttpEffect, HttpRouter, HttpServerRequest } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { Elysia } from "elysia"
import { makeRunner, unavailable } from "./RequestRunner.ts"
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
   * Porte de sortie vers l'écosystème Elysia (cors, rate limit, static…),
   * appliquée avant les routes. Le reste de l'app n'en sait rien.
   */
  readonly configure?: ((app: Elysia<any, any, any, any, any, any, any>) => Elysia<any, any, any, any, any, any, any>) | undefined
}

type Item = {
  readonly endpoint: any
  readonly handler: (request: any) => Effect.Effect<unknown, unknown, unknown>
  readonly isRaw: boolean
  readonly uninterruptible: boolean
}
type Schemas = ReadonlyMap<number, ReadonlyArray<Schema.Top>>
interface EndpointInfo {
  readonly successes: Schemas
  readonly errors: Schemas
  readonly annotations: Context.Context<never>
}

const empty = (code: number) => new Response(null, { status: code })

const JSON_TYPE = "application/json"

/**
 * Corps encodé → réponse JSON. Ni la sérialisation d'Elysia ni `Response.json` :
 * elles ajoutent `;charset=utf-8` au content-type, pas le serveur Effect.
 */
const json = (init: ResponseInit, body: unknown): Response =>
  body === undefined ? empty(init.status!) : new Response(JSON.stringify(body), init)

/** Valeur (succès ou erreur) → réponse, selon le premier schéma déclaré qui l'accepte. */
const makeEncoder = (declared: Schemas) => {
  const entries = [...declared].flatMap(([code, schemas]) =>
    schemas.map((s) => ({
      code,
      init: { status: code, headers: { "content-type": JSON_TYPE } },
      is: Schema.is(Schema.toType(s)),
      encodeSync: Schema.encodeUnknownSync(s as Schema.Codec<unknown, unknown>),
      encode: Schema.encodeUnknownEffect(s as Schema.Codec<unknown, unknown>),
      noContent: HttpApiSchema.isNoContent(s.ast)
    }))
  )
  return {
    find: (value: unknown) => entries.find((e) => e.is(value)),
    /** Avec un seul schéma, l'encodage valide déjà la valeur. */
    only: entries.length === 1 ? entries[0] : undefined,
    /** Réponse, ou Effect qui la produit si le Schema ne s'encode pas de façon synchrone. */
    toResponse: (e: (typeof entries)[number], value: unknown): unknown => {
      const respond = (body: unknown) => e.noContent ? empty(e.code) : json(e.init, body)
      let body: unknown
      try {
        body = e.encodeSync(value)
      } catch {
        return Effect.map(e.encode(value), respond)
      }
      return respond(body)
    }
  }
}

const parseOptions = [
  HttpApi.ParseOptions,
  HttpApi.ParamsParseOptions,
  HttpApi.QueryParseOptions,
  HttpApi.HeadersParseOptions,
  HttpApi.PayloadParseOptions,
  HttpApi.SuccessParseOptions,
  HttpApi.ErrorParseOptions
]

/** Chemins qu'Elysia et le routeur d'Effect comprennent de la même façon. */
const isPlainPath = (path: string) => /^(\/(:\w+|[\w.~-]*))+$/.test(path)

/** Marques des réponses en flux et des upgrades (Effect n'exporte pas leurs gardes). */
const streaming = ["~effect/http-api/HttpApiSchema/Stream", "~effect/http-api/HttpApiSchema/Upgrade"]

const isPlainJson = (schema: Schema.Top) => {
  if (HttpApiSchema.isWithHeaders(schema) || HttpApiSchema.getEncodeToWithHeadersParts(schema) !== undefined) return false
  if (streaming.some((key) => key in schema)) return false
  if (HttpApiSchema.isNoContent(schema.ast)) return true
  const encoding = HttpApiSchema.getResponseEncodingSchema(schema)
  return encoding._tag === "Json" && encoding.contentType === JSON_TYPE
}

/** L'endpoint peut-il prendre la voie rapide ? */
const isFast = (item: Item, info: EndpointInfo): boolean => {
  const { endpoint } = item
  const payloads = [...endpoint.payload] as Array<[string, { encoding: { _tag: string } }]>
  const hasBody = endpoint.method !== "GET" && endpoint.method !== "HEAD"
  return !item.isRaw &&
    !item.uninterruptible &&
    endpoint.middlewares.size === 0 &&
    isPlainPath(endpoint.path) &&
    payloads.every(([type, p]) => hasBody && type === JSON_TYPE && p.encoding._tag === "Json") &&
    [...endpoint.success, ...endpoint.error].every(isPlainJson) &&
    parseOptions.every((key) => Context.getOrUndefined(info.annotations, key as any) === undefined)
}

/** Corps illisible ou d'un autre type : jugé à son tour, après params, headers et query. */
class BadBody {
  constructor(readonly response: () => Response) {}
}
const invalidJson = new BadBody(() => empty(400))
/** Corps vide : rendre `undefined` ferait relire le corps par le parseur d'Elysia. */
const emptyBody = Symbol("corps vide")

/**
 * Lit le corps JSON. `emptyIsInvalid` : le Schema refuse de toute façon un corps
 * vide, inutile de le distinguer d'un JSON invalide (400 aussi) ; le parseur
 * natif suffit, sans passer par une chaîne JavaScript.
 */
const parseBody = (emptyIsInvalid: boolean) => async ({ request }: { request: Request }) => {
  const header = request.headers.get("content-type")
  if (header !== null && header !== JSON_TYPE) {
    const type = header.split(";", 1)[0]!.trim().toLowerCase()
    if (type !== JSON_TYPE) {
      return new BadBody(() => new Response(`Unsupported content-type: ${type}`, { status: 415, headers: { "content-type": "text/plain" } }))
    }
  }
  if (emptyIsInvalid) {
    try {
      return await request.json()
    } catch (error) {
      if (error instanceof SyntaxError) return invalidJson
      throw error
    }
  }
  const text = await request.text()
  if (text === "") return emptyBody
  try {
    return JSON.parse(text)
  } catch {
    return invalidJson
  }
}

const noSearchParams: Record<string, string | Array<string>> = {}

const searchParams = (url: string): Record<string, string | Array<string>> => {
  const start = url.indexOf("?")
  if (start === -1) return noSearchParams
  const out: Record<string, string | Array<string>> = Object.create(null)
  for (const [key, value] of new URLSearchParams(url.slice(start + 1))) {
    const previous = out[key]
    if (previous === undefined) out[key] = value
    else if (Array.isArray(previous)) previous.push(value)
    else out[key] = [previous, value]
  }
  return out
}

/**
 * Elysia décode les params autrement qu'Effect (`%2F` conservé, `%` invalide) :
 * si l'URL contient un `%`, on les relit. `undefined` si l'un est mal encodé.
 */
const decodeParams = (url: string, names: ReadonlyArray<readonly [index: number, name: string]>) => {
  const segments = url.slice(url.indexOf("/", url.indexOf("//") + 2)).split(/[?#]/, 1)[0]!.split("/")
  const params: Record<string, string> = {}
  try {
    for (const [index, name] of names) params[name] = decodeURIComponent(segments[index]!)
    return params
  } catch {
    return undefined
  }
}

/** Limite du routeur d'Effect (`maxParamLength`) : au-delà, 404. */
const MAX_PARAM_LENGTH = 100

type Decoder = {
  readonly key: "params" | "headers" | "query" | "payload"
  readonly decode: (input: unknown) => Effect.Effect<unknown, unknown, unknown>
}

/**
 * Schema Effect → décodeur, dont le résultat est déjà un `Exit` tant que le Schema
 * est synchrone. Pas de `Schema.toStandardSchemaV1` ici : son `validate` crée un
 * scheduler et une fiber à chaque appel, plusieurs fois le coût du décodage.
 */
const decoder = (key: Decoder["key"], schema: Schema.Top): Decoder => ({
  key,
  decode: Schema.decodeUnknownEffect(schema as Schema.Codec<unknown, unknown>)
})

/** Construit l'app Elysia qui sert `api`. Exige les Layers de tous ses groupes. */
export const toElysia = <Id extends string, Groups extends HttpApiGroup.Constraint>(
  api: HttpApi.HttpApi<Id, Groups>,
  options: Options = {}
): Effect.Effect<Elysia<any, any, any, any, any, any, any>, never, ElysiaServer.ElysiaServer | HttpApiGroup.ToService<Id, Groups>> =>
  Effect.gen(function* () {
    const server = yield* ElysiaServer.ElysiaServer
    const context = yield* Effect.context<never>()

    // ---------- Repli : l'application HTTP d'Effect ----------
    // Elle contient toutes les routes, et vérifie donc aussi l'API (groupe
    // manquant, routes en double) avec les messages d'Effect.
    const httpApp = yield* HttpRouter.toHttpEffect(
      HttpApiBuilder.layer(api, { openapiPath: options.openapiPath }).pipe(
        Layer.provide(Layer.succeedContext(context)),
        Layer.provide(BunHttpServer.layerHttpServices)
      ) as Layer.Layer<never, never, HttpRouter.HttpRouter>
    ).pipe(Effect.provideService(Scope.Scope, Scope.makeUnsafe()))
    const effectHandler = HttpEffect.toWebHandlerWith(context)(
      Effect.withFiber((fiber) => {
        server.inFlight.add(fiber)
        fiber.addObserver(() => server.inFlight.delete(fiber))
        return httpApp
      }) as Effect.Effect<any>
    )
    const fallback = (request: Request): Response | Promise<Response> =>
      server.isShuttingDown() ? unavailable() : effectHandler(request)

    let app: Elysia<any, any, any, any, any, any, any> = new Elysia({ precompile: true })
      .onError(({ code, request }) => {
        if (code === "NOT_FOUND") return fallback(request)
      })
    if (options.configure) app = options.configure(app)

    const infos = new Map<unknown, EndpointInfo>()
    HttpApi.reflect(api, {
      onGroup() {},
      onEndpoint: ({ endpoint, successes, errors, mergedAnnotations }) =>
        infos.set(endpoint, { successes, errors, annotations: mergedAnnotations })
    })
    const groups = Object.values(api.groups) as Array<HttpApiGroup.Top>
    const items = (group: HttpApiGroup.Top) =>
      (context.mapUnsafe.get(group.key) as { handlers: Map<string, Item> }).handlers.values()

    // Un chemin qu'Elysia ne sait pas exprimer (regex, suffixe…) peut être masqué
    // par une route paramétrée : ces API passent entièrement par le routeur d'Effect.
    // De même avec un traceur : la voie rapide ne crée pas de span serveur.
    const tracer = Context.getOrUndefined(context, Tracer.Tracer)
    const allSlow = (tracer !== undefined && tracer !== Tracer.nativeTracer) ||
      groups.some((group) => [...items(group)].some(({ endpoint }) => !isPlainPath(endpoint.path) && endpoint.path !== "*"))

    for (const group of allSlow ? [] : groups) {
      const services = context.mapUnsafe.get(servicesKey(group.key)) as Context.Context<unknown> | undefined
      if (services === undefined) {
        return yield* Effect.die(new Error(`HttpApiGroup "${group.identifier}" : implémentez-le avec ElysiaApiBuilder.group, pas HttpApiBuilder.group.`))
      }
      const run = makeRunner(server, services)
      const runDecode = Effect.runPromiseExitWith(services)

      for (const item of items(group)) {
        const { endpoint } = item
        const info = infos.get(endpoint)!
        if (endpoint.path === "*") continue // servi par le repli (route inconnue d'Elysia)
        if (!isFast(item, info)) {
          app = app.route(endpoint.method, endpoint.path, (({ request }: { request: Request }) => fallback(request)) as any, { parse: "none" } as any)
          continue
        }

        const payloads = [...endpoint.payload.values()].flatMap((p: { schemas: Array<Schema.Top> }) => p.schemas)
        // Même ordre que le serveur Effect.
        const decoders: Array<Decoder> = []
        if (endpoint.params) decoders.push(decoder("params", endpoint.params))
        if (endpoint.headers) decoders.push(decoder("headers", endpoint.headers))
        if (endpoint.query) decoders.push(decoder("query", Schema.toCodecArrayFromSingle(endpoint.query)))
        if (payloads.length > 0) decoders.push(decoder("payload", payloads.length === 1 ? payloads[0]! : Schema.Union(payloads)))
        const nullOnEmpty = payloads.some((s) => SchemaAST.isNull(SchemaAST.toEncoded(s.ast)))

        const emptyExit = payloads.length > 0 ? decoders.at(-1)!.decode(nullOnEmpty ? null : undefined) : undefined
        const emptyIsInvalid = Exit.isExit(emptyExit) && Exit.isFailure(emptyExit) && !Cause.hasDies(emptyExit.cause)

        const success = makeEncoder(info.successes)
        const error = makeEncoder(info.errors)
        const runOptions = {
          encode: (value: unknown) => {
            const entry = success.only ?? success.find(value)
            if (entry === undefined) throw new Error(`${group.identifier}.${endpoint.identifier} : succès non déclaré`)
            return success.toResponse(entry, value)
          },
          onError: (e: unknown) => {
            const entry = error.find(e)
            return entry === undefined ? undefined : { status: entry.code, response: () => error.toResponse(entry, e) }
          }
        }
        const route = { method: endpoint.method, path: endpoint.path }

        const names = (endpoint.path as string).split("/")
          .flatMap((segment, index) => segment.startsWith(":") ? [[index, segment.slice(1)] as const] : [])

        const serve = (webRequest: Request, rawParams: Record<string, string>, headers: unknown, body: unknown) => {
          const params = names.length > 0 && webRequest.url.includes("%") ? decodeParams(webRequest.url, names) : rawParams
          if (params === undefined) return empty(404)
          for (const key in params) if (params[key]!.length > MAX_PARAM_LENGTH) return empty(404)
          const query = searchParams(webRequest.url)
          const request = HttpServerRequest.fromWeb(webRequest)
          const input: any = { request, endpoint, group }
          const raw = { params, headers, query, payload: body === emptyBody ? (nullOnEmpty ? null : undefined) : body }

          const requestContext = { request, query, route: { route, params }, signal: webRequest.signal }
          /** Schema refusé → 400 ; défaut dans une transformation → 500, comme le serveur Effect. */
          const rejected = (exit: Exit.Failure<unknown, unknown>) =>
            Cause.hasDies(exit.cause) ? run(() => exit, input, requestContext, runOptions) : empty(400)

          const decodeFrom = (index: number): unknown => {
            for (let i = index; i < decoders.length; i++) {
              const { key, decode } = decoders[i]!
              const value = raw[key]
              if (value instanceof BadBody) return value.response()
              const result = decode(value)
              if (!Exit.isExit(result)) {
                return runDecode(result).then((exit) => {
                  if (Exit.isFailure(exit)) return rejected(exit)
                  input[key] = exit.value
                  return decodeFrom(i + 1)
                })
              }
              if (Exit.isFailure(result)) return rejected(result)
              input[key] = result.value
            }
            return run(item.handler, input, requestContext, runOptions)
          }
          return decodeFrom(0)
        }

        // Handler généré pour cette route : Elysia (Sucrose) lit son code et ne
        // prépare que les parties de la requête qui y figurent.
        const handler = new Function(
          "serve",
          `return (c) => serve(c.request, ${endpoint.path.includes(":") ? "c.params" : "{}"}, ${endpoint.headers ? "c.headers" : "undefined"}, ${payloads.length > 0 ? "c.body" : "undefined"})`
        )(serve)
        app = app.route(endpoint.method, endpoint.path, handler, (payloads.length > 0 ? { parse: parseBody(emptyIsInvalid) } : {}) as any)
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
