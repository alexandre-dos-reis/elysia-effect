/**
 * UserRepo sur Bun.SQL (driver natif, écrit en Zig), enveloppé dans Effect.
 * Driver par défaut de l'app : ~2x le débit de @effect/sql-pg (cf. README).
 *
 * Réglé pour coûter le moins possible par requête :
 * - timeout délégué à Postgres (`statement_timeout`) : aucun minuteur ni
 *   fiber de course côté serveur, et c'est Postgres qui annule la requête ;
 * - annulation sur interruption via `Effect.callback` (canceler renvoyé),
 *   sans AbortController par requête.
 */
import { SQL } from "bun"
import { Config, Context, Duration, Effect, Layer, Redacted } from "effect"
import { DatabaseError, EmailTaken, Timeout, type User, UserNotFound, UserRepo } from "../users"

export class BunSql extends Context.Service<BunSql, SQL>()("BunSql") {}

/**
 * Pool configuré par Config, créé à l'acquisition de la Layer et fermé à sa libération.
 * DB_STATEMENT_TIMEOUT (défaut 2 s) : au-delà, Postgres annule la requête (→ Timeout, 504).
 */
export const BunSqlLive = Layer.effect(
  BunSql,
  Effect.gen(function* () {
    const url = yield* Config.Redacted("DATABASE_URL")
    const max = yield* Config.Int("DB_POOL_SIZE").pipe(Config.withDefault(20))
    const timeout = yield* Config.Duration("DB_STATEMENT_TIMEOUT").pipe(Config.withDefault(Duration.seconds(2)))
    return yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new SQL({
            url: Redacted.value(url),
            max,
            connection: { statement_timeout: Math.round(Duration.toMillis(timeout)) }
          })
      ),
      (sql) => Effect.promise(() => sql.close())
    )
  })
)

/**
 * Exécute une requête Bun.SQL en respectant l'interruption de la fiber :
 * si la fiber est interrompue (client parti, arrêt du serveur), la requête est
 * annulée côté Postgres et la connexion revient au pool.
 *
 * `Effect.callback` avec un register à un seul paramètre : Effect ne crée pas
 * d'AbortController ; le canceler renvoyé n'est exécuté qu'en cas d'interruption.
 */
export const cancellable = <A, E>(query: () => SQL.Query<A>, onError: (cause: unknown) => E): Effect.Effect<A, E> =>
  Effect.callback<A, E>((resume) => {
    const q = query()
    q.then(
      (a) => resume(Effect.succeed(a)),
      (e) => resume(Effect.fail(onError(e)))
    )
    return Effect.sync(() => q.cancel())
  })

/** Erreur Postgres → erreur du domaine. 57014 : annulée par statement_timeout. */
export const toRepoError = (cause: unknown) =>
  (cause as { errno?: string }).errno === "57014" ? new Timeout({}) : DatabaseError.fromCause(cause)

const COLS = `id, name, email, created_at AS "createdAt"`

export const UserRepoBunSql = Layer.effect(
  UserRepo,
  Effect.gen(function* () {
    const sql = yield* BunSql
    const cols = sql.unsafe(COLS)
    return UserRepo.of({
      findById: (id) =>
        cancellable(() => sql<User[]>`SELECT ${cols} FROM users WHERE id = ${id}`, toRepoError).pipe(
          Effect.flatMap(([u]) => (u ? Effect.succeed(u) : Effect.fail(new UserNotFound({ id }))))
        ),
      list: ({ limit = 50, offset = 0 }) =>
        cancellable(() => sql<User[]>`SELECT ${cols} FROM users ORDER BY id LIMIT ${limit} OFFSET ${offset}`, toRepoError),
      create: (input) =>
        cancellable(
          () => sql<User[]>`INSERT INTO users ${sql(input)} RETURNING ${cols}`,
          (e) => ((e as { errno?: string }).errno === "23505" ? new EmailTaken({ email: input.email }) : toRepoError(e))
        ).pipe(Effect.map(([u]) => u!))
    })
  })
).pipe(Layer.provide(BunSqlLive))
