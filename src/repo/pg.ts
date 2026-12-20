/** Implémentation Postgres du UserRepo avec @effect/sql-pg (driver 100 % Effect). */
import { PgClient } from "@effect/sql-pg"
import { Config, Effect, Layer, Schema } from "effect"
import { SqlClient, SqlError, SqlSchema } from "effect/sql"
import { CreateUser, DatabaseError, EmailTaken, User, UserNotFound, UserRepo } from "../users"

const COLUMNS = `id, name, email, created_at AS "createdAt"`

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const cols = sql.unsafe(COLUMNS)

  // Requêtes "schématisées" : paramètres encodés et lignes décodées par Effect Schema.
  const findById = SqlSchema.findOneOption({
    Request: Schema.Number,
    Result: User,
    execute: (id) => sql`SELECT ${cols} FROM users WHERE id = ${id}`
  })
  const list = SqlSchema.findAll({
    Request: Schema.Struct({ limit: Schema.Number, offset: Schema.Number }),
    Result: User,
    execute: ({ limit, offset }) => sql`SELECT ${cols} FROM users ORDER BY id LIMIT ${limit} OFFSET ${offset}`
  })
  const insert = SqlSchema.findOne({
    Request: CreateUser,
    Result: User,
    execute: (u) => sql`INSERT INTO users ${sql.insert(u)} RETURNING ${cols}`
  })

  const toDbError = (cause: unknown) => DatabaseError.fromCause(cause)

  return UserRepo.of({
    findById: (id) =>
      findById(id).pipe(
        Effect.mapError(toDbError),
        Effect.flatMap((o) => (o._tag === "Some" ? Effect.succeed(o.value) : Effect.fail(new UserNotFound({ id }))))
      ),
    list: ({ limit = 50, offset = 0 }) => list({ limit, offset }).pipe(Effect.mapError(toDbError)),
    create: (input) =>
      insert(input).pipe(
        Effect.catch((e): Effect.Effect<never, EmailTaken | DatabaseError> =>
          SqlError.isSqlError(e) && e.reason._tag === "UniqueViolation"
            ? Effect.fail(new EmailTaken({ email: input.email }))
            : Effect.fail(toDbError(e))
        )
      )
  })
})

/** Pool de connexions configuré par variables d'env (DATABASE_URL, DB_POOL_SIZE). */
export const PgLive = PgClient.layerConfig({
  url: Config.Redacted("DATABASE_URL"),
  maxConnections: Config.Int("DB_POOL_SIZE").pipe(Config.withDefault(20))
})

export const UserRepoPg = Layer.effect(UserRepo, make).pipe(Layer.provide(PgLive))
