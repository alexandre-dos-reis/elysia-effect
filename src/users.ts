/** Domaine "users" : 100 % Effect, aucune dépendance à Elysia. */
import { Context, Effect, Schema } from "effect"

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

// ---------- Erreurs typées ----------
// Des Schemas : sérialisables, et leur code HTTP est une annotation
// (`httpApiStatus`) que l'HttpApi lit pour la réponse et l'OpenAPI.
export class UserNotFound extends Schema.TaggedError<UserNotFound>()("UserNotFound", { id: Schema.Number }, { httpApiStatus: 404 }) {}

export class EmailTaken extends Schema.TaggedError<EmailTaken>()("EmailTaken", { email: Schema.String }, { httpApiStatus: 409 }) {}

/**
 * Panne d'infra (connexion, pool...) : 503. Le corps de la réponse ne contient
 * que `_tag` ; la cause d'origine est gardée côté serveur (logs).
 */
export class DatabaseError extends Schema.TaggedError<DatabaseError>()("DatabaseError", {}, { httpApiStatus: 503 }) {
  static fromCause(cause: unknown): DatabaseError {
    const error = new DatabaseError({})
    Object.defineProperty(error, "cause", { value: cause, enumerable: false })
    return error
  }
}

/** Requête trop longue (statement_timeout de Postgres) : 504. */
export class Timeout extends Schema.TaggedError<Timeout>()("Timeout", {}, { httpApiStatus: 504 }) {}

// ---------- Service (le "port") ----------
export class UserRepo extends Context.Service<UserRepo, {
  readonly findById: (id: number) => Effect.Effect<User, UserNotFound | DatabaseError | Timeout>
  readonly list: (page: Pagination) => Effect.Effect<ReadonlyArray<User>, DatabaseError | Timeout>
  readonly create: (input: CreateUser) => Effect.Effect<User, EmailTaken | DatabaseError | Timeout>
}>()("UserRepo") {}
