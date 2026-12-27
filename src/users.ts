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

// ---------- Service (le "port") ----------
export class UserRepo extends Context.Service<UserRepo, {
  readonly findById: (id: number) => Effect.Effect<User, UserNotFound>
  readonly list: (page: Pagination) => Effect.Effect<ReadonlyArray<User>>
  readonly create: (input: CreateUser) => Effect.Effect<User, EmailTaken>
}>()("UserRepo") {}
