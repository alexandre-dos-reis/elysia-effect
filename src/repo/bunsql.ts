/**
 * UserRepo sur Bun.SQL (driver natif, écrit en Zig), enveloppé dans Effect.
 * Driver par défaut de l'app : ~2x le débit de @effect/sql-pg (cf. README).
 */
import { SQL } from "bun"
import { Config, Context, Effect, Layer, Redacted } from "effect"
import { DatabaseError, EmailTaken, type User, UserNotFound, UserRepo } from "../users"

export class BunSql extends Context.Service<BunSql, SQL>()("BunSql") {}

/** Pool configuré par Config, créé à l'acquisition de la Layer et fermé à sa libération. */
export const BunSqlLive = Layer.effect(
  BunSql,
  Effect.gen(function* () {
    const url = yield* Config.Redacted("DATABASE_URL")
    const max = yield* Config.Int("DB_POOL_SIZE").pipe(Config.withDefault(20))
    return yield* Effect.acquireRelease(
      Effect.sync(() => new SQL({ url: Redacted.value(url), max })),
      (sql) => Effect.promise(() => sql.close())
    )
  })
)

/**
 * Exécute une requête Bun.SQL en respectant l'interruption de la fiber :
 * si la fiber est interrompue (timeout, client parti, arrêt du serveur),
 * la requête est annulée côté Postgres et la connexion revient au pool.
 */
export const cancellable = <A, E>(
  query: () => SQL.Query<A>,
  onError: (cause: unknown) => E
): Effect.Effect<A, E> =>
  Effect.tryPromise({
    try: (signal) => {
      const q = query()
      signal.addEventListener(
        "abort",
        () => {
          q.cancel()
          q.catch(() => {}) // le rejet "canceling statement" n'intéresse plus personne
        },
        { once: true }
      )
      return q
    },
    catch: onError
  })

const toDbError = (cause: unknown) => new DatabaseError({ cause })
const COLS = `id, name, email, created_at AS "createdAt"`

export const UserRepoBunSql = Layer.effect(
  UserRepo,
  Effect.gen(function* () {
    const sql = yield* BunSql
    const cols = sql.unsafe(COLS)
    return UserRepo.of({
      findById: (id) =>
        cancellable(() => sql<User[]>`SELECT ${cols} FROM users WHERE id = ${id}`, toDbError).pipe(
          Effect.flatMap(([u]) => (u ? Effect.succeed(u) : Effect.fail(new UserNotFound({ id }))))
        ),
      list: ({ limit = 50, offset = 0 }) =>
        cancellable(() => sql<User[]>`SELECT ${cols} FROM users ORDER BY id LIMIT ${limit} OFFSET ${offset}`, toDbError),
      create: (input) =>
        cancellable(
          () => sql<User[]>`INSERT INTO users ${sql(input)} RETURNING ${cols}`,
          (e) => ((e as { errno?: string }).errno === "23505" ? new EmailTaken({ email: input.email }) : toDbError(e))
        ).pipe(Effect.map(([u]) => u!))
    })
  })
).pipe(Layer.provide(BunSqlLive))
