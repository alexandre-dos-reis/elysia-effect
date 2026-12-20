/**
 * Pont Elysia <-> Effect
 *
 * - Elysia garde le routing, la validation et la sérialisation (rapide, AOT).
 * - Effect porte la logique métier : services (Layer), erreurs typées, retry,
 *   timeout, concurrence, ressources...
 *
 * Le runtime Effect (et toutes les Layers) est construit UNE seule fois au
 * démarrage ; chaque requête ne fait qu'exécuter une Effect dessus.
 */
import { Cause, Effect, Exit, Layer, ManagedRuntime, Schema } from "effect"
import { Elysia, status } from "elysia"

/**
 * Rend un Schema Effect utilisable par l'écosystème Elysia :
 * - Standard Schema       -> validation / décodage des params, query, body
 * - Standard JSON Schema  -> génération OpenAPI par @elysiajs/openapi
 */
export const schema = <S extends Schema.ConstraintDecoder<unknown>>(s: S) =>
  Schema.toStandardJSONSchemaV1(Schema.toStandardSchemaV1(s))

/** Toute erreur métier qui porte un code HTTP est renvoyée avec ce code. */
export interface HttpError {
  readonly _tag: string
  readonly status: number
  readonly message?: string | undefined
}

const isHttpError = (u: unknown): u is HttpError =>
  typeof u === "object" && u !== null && typeof (u as { status?: unknown }).status === "number"

/**
 * Plugin Elysia qui ajoute `run` au contexte de chaque handler :
 *
 *   .get("/x", ({ params, run }) => run(Effect.gen(function* () { ... })))
 *
 * - succès        -> A (sérialisé par Elysia)
 * - échec typé    -> status(error.status, { error: _tag, message })
 * - défaut / bug  -> 500 (cause loggée)
 * - `signal`      -> si fourni (request.signal), la fibre est interrompue
 *                    quand le client se déconnecte
 *
 * `run` est attaché via `decorate` : zéro coût par requête (pas de derive).
 */
export const effectPlugin = <R, ER>(layer: Layer.Layer<R, ER, never>) => {
  const runtime = ManagedRuntime.make(layer)

  const run = async <A, E extends HttpError>(
    effect: Effect.Effect<A, E, R>,
    options?: { signal?: AbortSignal }
  ) => {
    const exit = await runtime.runPromiseExit(effect, options)
    if (Exit.isSuccess(exit)) return exit.value

    const error = Cause.findErrorOption(exit.cause)
    if (error._tag === "Some" && isHttpError(error.value)) {
      const { _tag, status: code, message } = error.value
      // 5xx typée (ex. DatabaseError) : le client ne voit qu'un message générique, on garde la cause dans les logs.
      if (code >= 500) console.error(Cause.pretty(exit.cause))
      return status(code as 400, { error: _tag, message })
    }
    // Client déconnecté (request.signal) : rien à logger, personne ne lira la réponse.
    if (Cause.hasInterruptsOnly(exit.cause)) return status(499 as 400, { error: "ClientClosedRequest" })
    console.error(Cause.pretty(exit.cause))
    return status(500, { error: "InternalServerError" })
  }

  return new Elysia({ name: "effect" })
    .decorate("run", run)
    .onStart(() => runtime.runPromise(Effect.void)) // construit les Layers au démarrage
    .onStop(() => runtime.dispose()) // libère les ressources (pools, connexions...)
}
