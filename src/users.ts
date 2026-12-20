/** Domaine "users" : 100 % Effect, aucune dépendance à Elysia. */
import { Context, Data, Effect, Schema } from "effect"

// ---------- Schémas ----------
export const User = Schema.Struct({
  id: Schema.Number,
  name: Schema.String,
  email: Schema.String,
  createdAt: Schema.Date
})
export type User = typeof User.Type

export const CreateUser = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(100)),
  email: Schema.String.check(Schema.isPattern(/^[^@\s]+@[^@\s]+$/))
})
export type CreateUser = typeof CreateUser.Type

export const Pagination = Schema.Struct({
  limit: Schema.optional(Schema.FiniteFromString.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 100 }))),
  offset: Schema.optional(Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)))
})
export type Pagination = typeof Pagination.Type

// ---------- Erreurs typées, avec leur code HTTP ----------
export class UserNotFound extends Data.TaggedError("UserNotFound")<{ id: number }> {
  readonly status = 404
  get message() { return `User ${this.id} not found` }
}

export class EmailTaken extends Data.TaggedError("EmailTaken")<{ email: string }> {
  readonly status = 409
  get message() { return `Email ${this.email} already used` }
}

/** Panne d'infra (connexion, timeout...) : 503, détails gardés côté serveur. */
export class DatabaseError extends Data.TaggedError("DatabaseError")<{ cause: unknown }> {
  readonly status = 503
  get message() { return "Database unavailable" }
}

/** Requête trop longue (statement_timeout de Postgres) : 504. */
export class Timeout extends Data.TaggedError("Timeout")<{}> {
  readonly status = 504
}

// ---------- Service (le "port") ----------
export class UserRepo extends Context.Service<UserRepo, {
  readonly findById: (id: number) => Effect.Effect<User, UserNotFound | DatabaseError | Timeout>
  readonly list: (page: Pagination) => Effect.Effect<ReadonlyArray<User>, DatabaseError | Timeout>
  readonly create: (input: CreateUser) => Effect.Effect<User, EmailTaken | DatabaseError | Timeout>
}>()("UserRepo") {}
