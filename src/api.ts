/**
 * Déclaration de l'API : routes, entrées, sorties et erreurs, en Schemas.
 * Aucune implémentation ici, et aucune trace du serveur HTTP qui la servira.
 */
import { Schema } from "effect"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import { CreateUser, DatabaseError, EmailTaken, Pagination, Timeout, User, UserNotFound } from "./users.ts"

const Id = Schema.FiniteFromString.check(Schema.isInt(), Schema.isGreaterThan(0))

export class UsersGroup extends HttpApiGroup.make("users")
  .add(
    HttpApiEndpoint.get("list", "/", {
      query: Pagination.fields,
      success: Schema.Array(User),
      error: [DatabaseError, Timeout]
    }),
    HttpApiEndpoint.get("findById", "/:id", {
      params: { id: Id },
      success: User,
      error: [UserNotFound, DatabaseError, Timeout]
    }),
    HttpApiEndpoint.post("create", "/", {
      payload: CreateUser,
      success: User.pipe(HttpApiSchema.status(201)),
      error: [EmailTaken, DatabaseError, Timeout]
    })
  )
  .prefix("/users") {}

export class Api extends HttpApi.make("Api").add(UsersGroup) {}
