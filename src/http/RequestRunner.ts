/**
 * Exécution d'un handler Effect pour une requête, sur le modèle du serveur HTTP
 * d'Effect (`BunHttpServer.serve` + `HttpEffect.toHandled`) :
 *
 * - services capturés UNE fois, une fiber racine par requête ;
 * - un `Scope` par requête, fermé avant la réponse (comme le serveur Effect :
 *   un handler peut utiliser `acquireRelease` sans `Effect.scoped`) ;
 * - fiber suivie dans `ElysiaServer.inFlight` (arrêt gracieux : 503) ;
 * - services de requête d'Effect fournis au handler (`HttpServerRequest`,
 *   `ParsedSearchParams`, `RouteContext`, `appendPreResponseHandler`) ;
 * - interruption sur déconnexion client → 499 (`ClientAbort`) ;
 * - erreurs déclarées : encodées par leur Schema (`onError`) ; le reste suit
 *   `HttpServerError.causeResponse` : `HttpServerRespondable`, `HttpServerResponse`
 *   en défaut, défaut → 500 ;
 * - 5xx journalisées via le Logger Effect, erreurs client non journalisées.
 */
import { Cause, Context, Effect, type Exit, Scope } from "effect"
import {
  type HttpEffect,
  HttpRouter,
  HttpServerError,
  HttpServerRequest,
  HttpServerResponse
} from "effect/http"
import type { ElysiaServer } from "./ElysiaServer.ts"

export interface RunOptions {
  /**
   * Valeur de succès → réponse (encodage Schema et statut compris), ou Effect qui
   * la produit si le Schema ne s'encode pas de façon synchrone.
   */
  readonly encode: (value: unknown) => unknown
  /** Erreur → son statut et sa réponse ; `undefined` si elle n'est pas déclarée. */
  readonly onError: (error: unknown) => { readonly status: number; readonly response: () => unknown } | undefined
}

export interface RequestContext {
  readonly request: HttpServerRequest.HttpServerRequest
  readonly query: Record<string, string | Array<string>>
  readonly route: { readonly route: unknown; readonly params: Record<string, string> }
  /** `request.signal` : interrompt la fiber si le client se déconnecte. */
  readonly signal: AbortSignal
}

/** Réponse donnée aux requêtes arrivant pendant l'arrêt (comme le handler de repli d'Effect). */
export const unavailable = () =>
  new Response("service unavailable", { status: 503, headers: { "cache-control": "no-store", "retry-after": "1" } })

const empty = (code: number) => new Response(null, { status: code })

/** État de requête d'Effect (service interne) : c'est là que `appendPreResponseHandler` écrit. */
class RequestState {
  preResponseHandler: HttpEffect.PreResponseHandler | undefined = undefined
  loggerDisabled = false
  redactedUrlParamNames: ReadonlyArray<string | RegExp> = []
  redactedHeaderNames: ReadonlyArray<string | RegExp> = []
  redactedPath = undefined
}
const requestStateKey = "effect/http/HttpEffect/CurrentRequestState"

/**
 * Crée l'exécuteur d'un groupe. `context` : les services du groupe, capturés à
 * sa construction.
 */
export const makeRunner = (server: ElysiaServer["Service"], context: Context.Context<unknown>) => {
  const fork = Effect.runForkWith(context)
  const { inFlight } = server
  const report = (cause: Cause.Cause<unknown>) => fork(Effect.logError("Unhandled error in request handler", cause))

  const toResponse = (exit: Exit.Exit<unknown, unknown>, opts: RunOptions): unknown => {
    let cause: Cause.Cause<unknown>
    try {
      if (exit._tag === "Success") {
        return HttpServerResponse.isHttpServerResponse(exit.value)
          ? HttpServerResponse.toWeb(exit.value, { context: context as Context.Context<never> })
          : opts.encode(exit.value)
      }
      cause = exit.cause
      const error = Cause.findErrorOption(cause)
      if (error._tag === "Some") {
        const declared = opts.onError(error.value)
        if (declared !== undefined) {
          const response = declared.response()
          if (declared.status >= 500) report(cause)
          return response
        }
      }
    } catch (defect) {
      // Comme le serveur Effect : une valeur non encodable est un défaut (500).
      report(Cause.die(defect))
      return empty(500)
    }
    // Sinon : la sémantique exacte du serveur Effect.
    const [response] = Effect.runSync(HttpServerError.causeResponse(cause))
    if (response.status >= 500 && !Cause.hasInterruptsOnly(cause)) report(cause)
    return HttpServerResponse.toWeb(response)
  }

  /** Applique les `appendPreResponseHandler` enregistrés par le handler (cas rare). */
  const preResponse = (handler: HttpEffect.PreResponseHandler, request: HttpServerRequest.HttpServerRequest, response: unknown) => {
        return new Promise((resolve) => {
      fork(handler(request, HttpServerResponse.fromWeb(response as Response))).addObserver((exit) => {
        if (exit._tag === "Success") return resolve(HttpServerResponse.toWeb(exit.value))
        report(exit.cause)
        resolve(empty(500))
      })
    })
  }

  /** Exécute le handler dans une fiber de requête et traduit son Exit en réponse. */
  return (
    handler: (input: any) => Effect.Effect<unknown, unknown, unknown>,
    input: unknown,
    req: RequestContext,
    opts: RunOptions
  ): unknown => {
    if (server.isShuttingDown()) return unavailable()
    return new Promise((resolve) => {
      const scope = Scope.makeUnsafe()
      const state = new RequestState()
      let services = context.pipe(
        Context.add(HttpServerRequest.HttpServerRequest, req.request),
        Context.add(HttpServerRequest.ParsedSearchParams, req.query),
        Context.add(HttpRouter.RouteContext, req.route as any),
        Context.add(Scope.Scope, scope)
      ) as Context.Context<unknown>
      services = Context.addUnsafe(services, requestStateKey, state)
      const fiber = Effect.runForkWith(services)(Effect.suspend(() => handler(input)))
      inFlight.add(fiber)
      const signal = req.signal
      const onAbort = () => fiber.interruptUnsafe(undefined, HttpServerError.ClientAbort.annotation)
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
      fiber.addObserver((exit) => {
        signal.removeEventListener("abort", onAbort)
        const send = (response: unknown) =>
          resolve(state.preResponseHandler === undefined ? response : preResponse(state.preResponseHandler, req.request, response))
        const respond = () => {
          inFlight.delete(fiber)
          const response = toResponse(exit, opts)
          if (Effect.isEffect(response)) {
            fork(response as Effect.Effect<unknown, unknown>).addObserver((encoded) => {
              if (encoded._tag === "Success") return send(encoded.value)
              // Comme le serveur Effect : une valeur non encodable est un défaut (500).
              report(encoded.cause)
              send(empty(500))
            })
          } else send(response)
        }
        // Ressources de la requête libérées avant la réponse.
        const closing = Scope.closeUnsafe(scope, exit)
        if (closing === undefined) respond()
        else fork(closing).addObserver(respond)
      })
    })
  }
}
