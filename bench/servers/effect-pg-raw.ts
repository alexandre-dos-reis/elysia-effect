/** Diagnostic : @effect/sql-pg SANS décodage Schema des lignes (isole le coût du driver). */
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql"
import { makeApp } from "../../src/app"
import { PgLive } from "../../src/repo/pg"
import { DatabaseError, type User, UserNotFound, UserRepo } from "../../src/users"

const Raw = Layer.effect(UserRepo, Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const cols = sql.unsafe(`id, name, email, created_at AS "createdAt"`)
  const db = (e: unknown) => new DatabaseError({ cause: e })
  return UserRepo.of({
    findById: (id) => sql<User>`SELECT ${cols} FROM users WHERE id = ${id}`.pipe(
      Effect.mapError(db), Effect.flatMap(([u]) => u ? Effect.succeed(u) : Effect.fail(new UserNotFound({ id })))),
    list: ({ limit = 50, offset = 0 }) => sql<User>`SELECT ${cols} FROM users ORDER BY id LIMIT ${limit} OFFSET ${offset}`.pipe(Effect.mapError(db)),
    create: () => Effect.die("n/a")
  })
})).pipe(Layer.provide(PgLive))

makeApp(Raw).listen(Number(process.env.PORT))
