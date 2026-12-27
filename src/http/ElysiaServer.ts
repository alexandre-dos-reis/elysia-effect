/**
 * Serveur Elysia piloté par Effect, calqué sur `BunHttpServer` / `HttpServer`
 * d'Effect (`@effect/platform-bun`, `effect/http`) :
 *
 *   Effect                                   ici
 *   ───────────────────────────────────────  ─────────────────────────────────────
 *   BunHttpServer.layer(options)             ElysiaServer.layer(options)
 *   BunHttpServer.layerConfig(...)           ElysiaServer.layerConfig  (PORT, ...)
 *   BunHttpServer.layerTest (port 0)         ElysiaServer.layerTest
 *   HttpServer.serve(httpApp)                ElysiaServer.serve(app)  (via ElysiaApiBuilder.layer)
 *   fibers des requêtes dans un Scope        `inFlight` : simple Set des fibers en vol
 *   enfant du scope de `serve`               (moins coûteux qu'un finalizer par requête)
 *   handler 503 + retry-after à l'arrêt      idem (`isShuttingDown`)
 *   gracefulShutdownTimeout, puis            idem
 *   server.stop(true) et interruption
 *
 * Elysia garde ce qui fait sa vitesse : `listen` (Bun.serve + routes compilées),
 * validation et sérialisation. Effect possède le cycle de vie.
 */
import { Config, Context, Duration, Effect, Fiber, Layer } from "effect"
import type { AnyElysia } from "elysia"

export interface ServeOptions {
  readonly port: number
  readonly hostname?: string | undefined
  /** Délai laissé aux requêtes en vol à l'arrêt (défaut 20 s, comme Effect). */
  readonly gracefulShutdownTimeout?: Duration.Input | undefined
  /** Timeout d'inactivité de Bun en secondes. Effect le désactive (0) et borne les requêtes par des timeouts Effect. */
  readonly idleTimeout?: number | undefined
}

export class ElysiaServer extends Context.Service<ElysiaServer, {
  readonly options: ServeOptions
  /**
   * Fibers des requêtes en vol. Le plugin ajoute/retire chaque fiber ; à l'arrêt,
   * celles qui restent après le délai de grâce sont interrompues.
   * (Un Set plutôt que Fiber.runIn sur un Scope : ~1,5 µs de moins par requête.)
   */
  readonly inFlight: Set<Fiber.Fiber<unknown, unknown>>
  readonly isShuttingDown: () => boolean
  /** Adresse effective, connue une fois `serve` lancé (utile avec le port 0). */
  readonly url: () => URL | undefined
  /** @internal */
  readonly attach: (app: AnyElysia) => void
  /** @internal */
  readonly shutdown: Effect.Effect<void>
}>()("ElysiaServer") {}

export const make = (options: ServeOptions) =>
  Effect.gen(function* () {
    const inFlight = new Set<Fiber.Fiber<unknown, unknown>>()
    const grace = options.gracefulShutdownTimeout ?? Duration.seconds(20)
    let app: AnyElysia | undefined
    let shuttingDown = false

    const shutdown = Effect.suspend(() => {
      if (app === undefined) return Effect.void
      const elysia = app
      shuttingDown = true // les nouvelles requêtes reçoivent 503 + retry-after
      const graceful = elysia.stop() // un seul appel : se résout quand tout est terminé
      return Effect.promise(() => graceful).pipe(
        Effect.timeoutOrElse({
          duration: grace,
          orElse: () =>
            // Grâce écoulée : fermeture forcée, puis interruption des fibers
            // restantes. Le client voit la même chose qu'avec Effect (connexion coupée).
            Effect.promise(() => elysia.stop(true)).pipe(
              Effect.andThen(Effect.suspend(() => Fiber.interruptAll([...inFlight])))
            )
        }),
        Effect.andThen(Effect.logInfo("HTTP server stopped"))
      )
    })

    return ElysiaServer.of({
      options,
      inFlight,
      isShuttingDown: () => shuttingDown,
      url: () => app?.server?.url,
      attach: (a) => { app = a },
      shutdown
    })
  })

export const layer = (options: ServeOptions) => Layer.effect(ElysiaServer, make(options))

/** PORT (défaut 3000), HOST, SHUTDOWN_GRACE (défaut 20 s), IDLE_TIMEOUT (défaut 0). */
export const layerConfig = Layer.effect(
  ElysiaServer,
  Effect.gen(function* () {
    return yield* make({
      port: yield* Config.Port("PORT").pipe(Config.withDefault(3000)),
      hostname: yield* Config.String("HOST").pipe(Config.withDefault(undefined)),
      gracefulShutdownTimeout: yield* Config.Duration("SHUTDOWN_GRACE").pipe(Config.withDefault(Duration.seconds(20))),
      idleTimeout: yield* Config.Int("IDLE_TIMEOUT").pipe(Config.withDefault(0))
    })
  })
)

/** Port aléatoire, arrêt rapide : pour les tests. */
export const layerTest = layer({ port: 0, hostname: "127.0.0.1", gracefulShutdownTimeout: "100 millis" })

/**
 * Équivalent de `HttpServer.serve` : construit l'app (qui peut dépendre de
 * services Effect) et la sert, `listen` à l'acquisition, arrêt gracieux à la libération.
 */
export const serve = <E, R>(app: Effect.Effect<AnyElysia, E, R>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* ElysiaServer
      const elysia = yield* app
      const { port, hostname, idleTimeout = 0 } = server.options
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          elysia.listen({ port, idleTimeout, ...(hostname === undefined ? {} : { hostname }) })
          server.attach(elysia)
        }),
        () => server.shutdown
      )
      yield* Effect.logInfo(`🦊 listening on ${server.url()}`)
    })
  )
