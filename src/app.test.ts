import { describe, expect, it } from "bun:test"
import { app } from "./index"

const req = (path: string, init?: RequestInit) => app.handle(new Request(`http://localhost${path}`, init))
const post = (body: unknown) =>
  req("/users", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

describe("Elysia + Effect + Postgres", () => {
  it("GET /users/1 -> 200", async () => {
    const r = await req("/users/1")
    expect(r.status).toBe(200)
    const u = await r.json()
    expect(u).toMatchObject({ id: 1, name: "user 1", email: "user1@example.com" })
    expect(typeof u.createdAt).toBe("string")
  })
  it("UserNotFound -> 404", async () => {
    const r = await req("/users/999999")
    expect(r.status).toBe(404)
    expect(await r.json()).toEqual({ error: "UserNotFound", message: "User 999999 not found" })
  })
  it("params invalides -> 422", async () => {
    expect((await req("/users/abc")).status).toBe(422)
  })
  it("GET /users?limit=5&offset=10 -> pagination", async () => {
    const r = await req("/users?limit=5&offset=10")
    expect(r.status).toBe(200)
    expect((await r.json()).map((u: any) => u.id)).toEqual([11, 12, 13, 14, 15])
  })
  it("limit hors bornes -> 422", async () => {
    expect((await req("/users?limit=1000")).status).toBe(422)
  })
  it("POST /users -> 201 puis UniqueViolation -> EmailTaken 409", async () => {
    const email = `t${Date.now()}@test.dev`
    const r = await post({ name: "Grace", email })
    expect(r.status).toBe(201)
    expect((await r.json()).email).toBe(email)
    const dup = await post({ name: "Grace", email })
    expect(dup.status).toBe(409)
    expect((await dup.json()).error).toBe("EmailTaken")
  })
  it("body invalide -> 422", async () => {
    expect((await post({ name: "G", email: "nope" })).status).toBe(422)
  })
  it("OpenAPI généré depuis les Schemas Effect", async () => {
    const spec = await (await req("/openapi/json")).json()
    const body = spec.paths["/users"].post.requestBody.content["application/json"].schema
    expect(body.required).toEqual(["name", "email"])
    expect(body.properties.name.maxLength).toBe(100) // minLength = ceil(2/2) : UTF-16 vs points de code
  })
})
