/**
 * Plugin Elysia qui exécute des Effects, en reprenant la mécanique du serveur
 * HTTP d'Effect (`BunHttpServer.serve` + `HttpEffect.toHandled`), mais réglé
 * pour ne pas défaire les optimisations du JIT d'Elysia :
 *
 * - `run` est ajouté par `decorate` (statique) et non `derive` : pas de hook
 *   par requête, pas de `safeAssign`, et sans `set` Elysia garde
 *   `mapCompactResponse` (chemin de réponse court) ;
 * - services capturés UNE fois (`Effect.context`), une fiber racine par requête ;
 * - fiber suivie dans `ElysiaServer.inFlight` (arrêt gracieux : 503) ;
 * - interruption sur déconnexion client : opt-in, `run(effect, { signal: request.signal })`
 *   (~2 µs par requête, à réserver aux routes longues) → 499 (`ClientAbort`) ;
 * - pas de Scope implicite : un handler qui en a besoin utilise `Effect.scoped`
 *   (sinon le compilateur refuse : `Scope` n'est pas dans `R`) ;
 * - Cause → réponse par `HttpServerError.causeResponse`, comme Effect :
 *   `HttpServerRespondable`, `HttpServerResponse` en défaut, SchemaError → 400,
 *   NoSuchElementError → 404, défaut → 500 ; erreurs métier à `status` : JSON ;
 * - 5xx journalisées via le Logger Effect, erreurs client non journalisées.
 */
import { Cause, Effect, Exit, Schema } from "effect"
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
  /** Code HTTP en cas de succès (ex. 201). Renvoyé via `status()`, sans toucher à `set`. */
  readonly status?: number
  /** `request.signal` : interrompt la fiber si le client se déconnecte (opt-in). */
  readonly signal?: AbortSignal
}

/** Réponse donnée aux requêtes arrivant pendant l'arrêt (comme le handler de repli d'Effect). */
const unavailable = () =>
  new Response("service unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } })

/**
 * Construit le plugin. `R` : services utilisables par les handlers ; ils sont
 * exigés ici, donc vérifiés à la compilation par la Layer qui construit l'app.
 */
export const make = <R = never>() =>
  Effect.gen(function* () {
    const server = yield* ElysiaServer
    const context = yield* Effect.context<R>()
    const parent = yield* Effect.fiber
    const fork = Effect.runForkWith(context)
    const { inFlight } = server
    const report = (cause: Cause.Cause<unknown>) =>
      fork(Effect.logError("Unhandled error in request handler", cause))

    const toResponse = (exit: Exit.Exit<unknown, unknown>, opts: RunOptions | undefined): unknown => {
      if (exit._tag === "Success") {
        return opts?.status === undefined ? exit.value : status(opts.status as 200, exit.value)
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

    /** Exécute l'Effect dans une fiber de requête et traduit son Exit en réponse. */
    const run = <A, E>(effect: Effect.Effect<A, E, R>, opts?: RunOptions): Promise<A> => {
      if (server.isShuttingDown()) return Promise.resolve(unavailable() as A)
      return new Promise<A>((resolve) => {
        const fiber = fork(effect)
        inFlight.add(fiber)
        const signal = opts?.signal
        const onAbort = signal && (() => fiber.interruptUnsafe(parent.id, HttpServerError.ClientAbort.annotation))
        if (onAbort) signal.addEventListener("abort", onAbort, { once: true })
        fiber.addObserver((exit) => {
          inFlight.delete(fiber)
          if (onAbort) signal.removeEventListener("abort", onAbort)
          resolve(toResponse(exit, opts) as A)
        })
      })
    }

    return new Elysia({ name: "effect-plugin" }).decorate("run", run)
  })
