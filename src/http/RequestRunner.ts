/**
 * Exécution d'un handler Effect pour une requête, sur le modèle du serveur HTTP
 * d'Effect (`BunHttpServer.serve` + `HttpEffect.toHandled`) :
 *
 * - services capturés UNE fois, une fiber racine par requête ;
 * - un `Scope` par requête, fermé avant la réponse (comme le serveur Effect :
 *   un handler peut utiliser `acquireRelease` sans `Effect.scoped`) ;
 * - fiber suivie dans `ElysiaServer.inFlight` (arrêt gracieux : 503) ;
 * - interruption sur déconnexion client : opt-in via `signal` → 499 (`ClientAbort`) ;
 * - erreurs déclarées : encodées par leur Schema (`onError`) ; le reste suit
 *   `HttpServerError.causeResponse` : `HttpServerRespondable`, `HttpServerResponse`
 *   en défaut, défaut → 500 ;
 * - 5xx journalisées via le Logger Effect, erreurs client non journalisées.
 */
import { Cause, Context, Effect, type Exit, Scope } from "effect"
import * as HttpServerError from "effect/http/HttpServerError"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { status } from "elysia"
import type { ElysiaServer } from "./ElysiaServer.ts"

export interface RunOptions {
  /** Valeur de succès → réponse (encodage Schema et statut compris). */
  readonly encode: (value: unknown) => unknown
  /** Erreur déclarée → [statut, corps] ; `undefined` si elle n'est pas déclarée. */
  readonly onError?: ((error: unknown) => readonly [number, unknown] | undefined) | undefined
  /** `request.signal` : interrompt la fiber si le client se déconnecte. */
  readonly signal?: AbortSignal | undefined
}

/** Réponse donnée aux requêtes arrivant pendant l'arrêt (comme le handler de repli d'Effect). */
const unavailable = () =>
  new Response("service unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } })

const empty = (code: number) => new Response(null, { status: code })

/**
 * Crée l'exécuteur d'un groupe. `context` : les services du groupe, capturés à
 * sa construction.
 */
export const makeRunner = (server: ElysiaServer["Service"], context: Context.Context<unknown>) => {
  const fork = Effect.runForkWith(context)
  const { inFlight } = server
  const report = (cause: Cause.Cause<unknown>) => fork(Effect.logError("Unhandled error in request handler", cause))

  const toResponse = (exit: Exit.Exit<unknown, unknown>, opts: RunOptions): unknown => {
    if (exit._tag === "Success") {
      try {
        return opts.encode(exit.value)
      } catch (defect) {
        // Comme le serveur Effect : un succès non encodable est un défaut (500).
        report(Cause.die(defect))
        return empty(500)
      }
    }
    const error = Cause.findErrorOption(exit.cause)
    if (error._tag === "Some" && opts.onError !== undefined) {
      const declared = opts.onError(error.value)
      if (declared !== undefined) {
        const [code, body] = declared
        if (code >= 500) report(exit.cause)
        return body === undefined ? empty(code) : status(code as 400, body)
      }
    }
    // Sinon : la sémantique exacte du serveur Effect.
    const [response] = Effect.runSync(HttpServerError.causeResponse(exit.cause))
    if (response.status >= 500 && !Cause.hasInterruptsOnly(exit.cause)) report(exit.cause)
    return HttpServerResponse.toWeb(response)
  }

  /** Exécute l'Effect dans une fiber de requête et traduit son Exit en réponse. */
  return (effect: Effect.Effect<unknown, unknown, unknown>, opts: RunOptions): Promise<unknown> => {
    if (server.isShuttingDown()) return Promise.resolve(unavailable())
    return new Promise((resolve) => {
      const scope = Scope.makeUnsafe()
      const fiber = fork(Effect.provideService(effect, Scope.Scope, scope))
      inFlight.add(fiber)
      const signal = opts.signal
      const onAbort = signal && (() => fiber.interruptUnsafe(undefined, HttpServerError.ClientAbort.annotation))
      if (onAbort) signal.addEventListener("abort", onAbort, { once: true })
      fiber.addObserver((exit) => {
        if (onAbort) signal.removeEventListener("abort", onAbort)
        const respond = () => {
          inFlight.delete(fiber)
          resolve(toResponse(exit, opts))
        }
        // Ressources de la requête libérées avant la réponse.
        const closing = Scope.closeUnsafe(scope, exit)
        if (closing === undefined) respond()
        else fork(closing).addObserver(respond)
      })
    })
  }
}
