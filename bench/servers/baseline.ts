/** Référence : Elysia "pur" (TypeBox AOT + Bun.SQL), mêmes routes, mêmes plugins. */
import { cors } from "@elysiajs/cors"
import { openapi } from "@elysiajs/openapi"
import { SQL } from "bun"
import { Elysia, t } from "elysia"

const sql = new SQL({ url: process.env.DATABASE_URL!, max: Number(process.env.DB_POOL_SIZE ?? 20) })
const COLS = sql.unsafe(`id, name, email, created_at AS "createdAt"`)

new Elysia()
  .use(cors())
  .use(openapi())
  .get("/users", ({ query: { limit = 50, offset = 0 } }) =>
    sql`SELECT ${COLS} FROM users ORDER BY id LIMIT ${limit} OFFSET ${offset}`,
    { query: t.Object({ limit: t.Optional(t.Integer({ minimum: 1, maximum: 100 })), offset: t.Optional(t.Integer({ minimum: 0 })) }) })
  .get("/users/:id", async ({ params: { id }, status }) => {
    const [u] = await sql`SELECT ${COLS} FROM users WHERE id = ${id}`
    return u ?? status(404, { error: "UserNotFound", message: `User ${id} not found` })
  }, { params: t.Object({ id: t.Integer() }) })
  .post("/users", async ({ body, status }) => {
    try {
      const [u] = await sql`INSERT INTO users ${sql(body)} RETURNING ${COLS}`
      return status(201, u)
    } catch (e) {
      if ((e as { errno?: string }).errno === "23505") return status(409, { error: "EmailTaken", message: `Email ${body.email} already used` })
      throw e
    }
  }, { body: t.Object({ name: t.String({ minLength: 2, maxLength: 100 }), email: t.String({ pattern: "^[^@\\s]+@[^@\\s]+$" }) }) })
  .listen(Number(process.env.PORT))
