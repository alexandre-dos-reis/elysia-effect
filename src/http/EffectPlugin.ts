/**
 * Plugin Elysia qui exécute des Effects, en reprenant la mécanique du serveur
 * HTTP d'Effect (`BunHttpServer.serve` + `HttpEffect.toHandled`) :
 *
 * - services capturés UNE fois à la construction (`Effect.context`), puis une
 *   fiber racine par requête (`Effect.runForkWith`) ;
 * - fiber rattachée au Scope `requests` du serveur (`Fiber.runIn`) ;
 * - un `Scope` par requête, fourni à l'Effect et fermé à la fin de la requête :
 *   `acquireRelease` utilisable directement dans un handler ;
 * - client déconnecté → `interruptUnsafe(…, ClientAbort.annotation)` → 499 ;
 *   interruption côté serveur (arrêt) → 503 ;
 * - Cause → réponse par `HttpServerError.causeResponse`, exactement comme
 *   Effect : `HttpServerRespondable`, `HttpServerResponse` en défaut,
 *   SchemaError → 400, NoSuchElementError → 404, défaut → 500 ;
 * - erreurs métier portant un champ `status` : réponse JSON avec ce code ;
 * - 5xx journalisées via le Logger Effect, erreurs client non journalisées ;
 * - span « METHOD /route » optionnel (`spans: true`) pour l'export OpenTelemetry.
 *
 * Sur le chemin du succès, la valeur est rendue à Elysia, qui la sérialise.
 */
import { Cause, Context, Effect, Exit, Fiber, Schema, Scope } from "effect"
import * as HttpServerError from "effect/http/HttpServerError"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { Elysia, status } from "elysia"
import { ElysiaServer } from "./ElysiaServer"

/** Erreur métier qui porte son code HTTP. Le domaine reste indépendant d'effect/http. */
export interface HttpError {
  readonly _tag: string
  readonly status: number
  readonly message?: string | undefined
}

const isHttpError = (u: unknown): u is HttpError =>
  typeof u === "object" && u !== null && typeof (u as { status?: unknown }).status === "number"

/**
 * Rend un Schema Effect utilisable par l'écosystème Elysia :
 * - Standard Schema       -> validation / décodage des params, query, body
 * - Standard JSON Schema  -> génération OpenAPI par @elysiajs/openapi
 */
export const schema = <S extends Schema.ConstraintDecoder<unknown>>(s: S) =>
  Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(s))

export interface RunOptions {
  /** Code HTTP en cas de succès (ex. 201), appliqué à la frontière. */
  readonly status?: number
}

export interface PluginOptions {
  /** Span par requête (nom « METHOD /route ») : utile avec une Layer OpenTelemetry. */
  readonly spans?: boolean
}

/** Réponse donnée aux requêtes arrivant pendant l'arrêt (comme le handler de repli d'Effect). */
const unavailable = () =>
  new Response("service unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } })

interface RequestCtx {
  readonly request: Request
  readonly set: { status?: unknown }
  readonly route: string
}

/**
 * Construit le plugin. `R` : services utilisables par les handlers ; ils sont
 * exigés ici, donc vérifiés à la compilation par la Layer qui construit l'app.
 */
export const make = <R = never>(options?: PluginOptions) =>
  Effect.gen(function* () {
    const server = yield* ElysiaServer
    const context = yield* Effect.context<R>()
    const parent = yield* Effect.fiber
    const report = (cause: Cause.Cause<unknown>) =>
      Effect.runForkWith(context)(Effect.logError("Unhandled error in request handler", cause))

    const toResponse = (exit: Exit.Exit<unknown, unknown>, ctx: RequestCtx, opts?: RunOptions): unknown => {
      if (Exit.isSuccess(exit)) {
        if (opts?.status !== undefined) ctx.set.status = opts.status
        return exit.value
      }
      // Chemin rapide : erreur métier typée avec un `status`.
      const error = Cause.findErrorOption(exit.cause)
      if (error._tag === "Some" && isHttpError(error.value)) {
        const { _tag, status: code, message } = error.value
        if (code >= 500) report(exit.cause)
        return status(code as 400, { error: _tag, message })
      }
      // Sinon : la sémantique exacte du serveur Effect.
      const [response] = Effect.runSync(HttpServerError.causeResponse(exit.cause))
      if (response.status >= 500 && !Cause.hasInterruptsOnly(exit.cause)) report(exit.cause)
      return HttpServerResponse.toWeb(response)
    }

    const run = <A>(effect: Effect.Effect<A, unknown, R | Scope.Scope>, ctx: RequestCtx, opts?: RunOptions) => {
      if (server.isShuttingDown()) return Promise.resolve(unavailable() as A)
      return new Promise<A>((resolve) => {
        const scope = Scope.makeUnsafe()
        const traced = options?.spans
          ? Effect.withSpan(effect, `${ctx.request.method} ${ctx.route}`, { kind: "server" })
          : effect
        const fiber = Effect.runForkWith(Context.add(context, Scope.Scope, scope))(traced)
        Fiber.runIn(fiber, server.requests)

        const { signal } = ctx.request
        const onAbort = () => fiber.interruptUnsafe(parent.id, HttpServerError.ClientAbort.annotation)
        signal.addEventListener("abort", onAbort, { once: true })

        fiber.addObserver((exit) => {
          signal.removeEventListener("abort", onAbort)
          const respond = () => resolve(toResponse(exit, ctx, opts) as A)
          const closing = Scope.closeUnsafe(scope, exit) // finalizers de la requête
          if (closing === undefined) respond()
          else Effect.runFork(closing).addObserver(respond)
        })
      })
    }

    return new Elysia({ name: "effect-plugin" }).derive({ as: "global" }, ({ request, set, route }) => ({
      /**
       * Exécute l'Effect dans une fiber de requête. Erreurs : `HttpError` (champ
       * `status`), `HttpServerRespondable`, ou n'importe quoi d'autre → 500.
       */
      run: <A, E>(effect: Effect.Effect<A, E, R | Scope.Scope>, opts?: RunOptions) =>
        run(effect, { request, set, route }, opts)
    }))
  })
