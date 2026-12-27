/**
 * Référence : Elysia seul (validation TypeBox), sans Effect. Mêmes routes,
 * même stockage et mêmes réponses que les serveurs Effect.
 */
import { Elysia, t } from "elysia"
import { UserStore } from "../../src/repo/store.ts"

const store = new UserStore(10_000)

new Elysia()
  .onError(({ code }) => {
    if (code === "VALIDATION" || code === "PARSE") return new Response(null, { status: 400 })
    if (code === "NOT_FOUND") return new Response(null, { status: 404 })
  })
  .get("/users", ({ query: { limit, offset } }) => store.list(limit, offset), {
    query: t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })), offset: t.Optional(t.Integer({ minimum: 0 })) })
  })
  .get("/users/:id", ({ params: { id }, status }) => store.findById(id) ?? status(404, { _tag: "UserNotFound", id }), {
    params: t.Object({ id: t.Integer({ minimum: 1 }) })
  })
  .post("/users", ({ body, status }) => {
    const user = store.create(body)
    return user ? status(201, user) : status(409, { _tag: "EmailTaken", email: body.email })
  }, {
    body: t.Object({ name: t.String({ minLength: 2, maxLength: 100 }), email: t.String({ pattern: "^[^@\\s]+@[^@\\s]+$" }) })
  })
  .listen({ port: Number(process.env.PORT), hostname: "0.0.0.0", idleTimeout: 0 })
