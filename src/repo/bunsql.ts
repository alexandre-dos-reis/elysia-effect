/**
 * Implémentation alternative du UserRepo : driver natif Bun.SQL (écrit en Zig),
 * enveloppé dans Effect. Même port, même app : seule la Layer change.
 */
import { SQL } from "bun"
import { Context, Effect, Layer } from "effect"
import { DatabaseError, EmailTaken, type User, UserNotFound, UserRepo } from "../users"

export class BunSql extends Context.Service<BunSql, SQL>()("BunSql") {}

/** Pool créé à l'acquisition de la Layer, fermé à sa libération. */
export const BunSqlLive = Layer.effect(
  BunSql,
  Effect.acquireRelease(
    Effect.sync(() => new SQL({ url: process.env.DATABASE_URL!, max: Number(process.env.DB_POOL_SIZE ?? 20) })),
    (sql) => Effect.promise(() => sql.close())
  )
)

const query = <A>(f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: (cause) => new DatabaseError({ cause }) })

export const UserRepoBunSql = Layer.effect(
  UserRepo,
  Effect.gen(function* () {
    const sql = yield* BunSql
    return UserRepo.of({
      findById: (id) =>
        query<User[]>(() => sql`SELECT id, name, email, created_at AS "createdAt" FROM users WHERE id = ${id}`).pipe(
          Effect.flatMap(([u]) => (u ? Effect.succeed(u) : Effect.fail(new UserNotFound({ id }))))
        ),
      list: ({ limit = 50, offset = 0 }) =>
        query<User[]>(() => sql`SELECT id, name, email, created_at AS "createdAt" FROM users ORDER BY id LIMIT ${limit} OFFSET ${offset}`),
      create: (input) =>
        Effect.tryPromise({
          try: () => sql<User[]>`INSERT INTO users ${sql(input)} RETURNING id, name, email, created_at AS "createdAt"`,
          catch: (e) =>
            (e as { errno?: string }).errno === "23505"
              ? new EmailTaken({ email: input.email })
              : new DatabaseError({ cause: e })
        }).pipe(Effect.map(([u]) => u!))
    })
  })
).pipe(Layer.provide(BunSqlLive))
