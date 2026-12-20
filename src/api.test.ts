/**
 * La même déclaration (`Api`) et la même implémentation (`UsersGroupLive`),
 * servies par deux serveurs : celui d'Effect (référence) et Elysia. Chaque test
 * tourne sur les deux, puis on vérifie qu'ils répondent à l'identique.
 */
import { BunHttpServer } from "@effect/platform-bun"
import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Layer, ManagedRuntime } from "effect"
import { HttpRouter } from "effect/http"
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "./api.ts"
import { UsersGroupLive } from "./api.live.ts"
import * as ElysiaApiBuilder from "./http/ElysiaApiBuilder.ts"
import * as ElysiaServer from "./http/ElysiaServer.ts"
import { UserRepoBunSql } from "./repo/bunsql.ts"
import { User, UserNotFound, UserRepo } from "./users.ts"

type Handler = (request: Request) => Promise<Response>
const openapiPath = "/openapi.json"

// ---------- Serveur Effect (HttpApiBuilder + HttpRouter) ----------
const effect = HttpRouter.toWebHandler(
  HttpApiBuilder.layer(Api, { openapiPath }).pipe(Layer.provide(UsersGroupLive), Layer.provide([UserRepoBunSql, BunHttpServer.layerHttpServices]))
)
// ---------- Serveur Elysia (ElysiaApiBuilder), sans ouvrir de port ----------
const runtime = ManagedRuntime.make(Layer.mergeAll(ElysiaServer.layerTest, UsersGroupLive.pipe(Layer.provide(UserRepoBunSql))))
const elysia = await runtime.runPromise(ElysiaApiBuilder.toElysia(Api, { openapiPath }))
afterAll(async () => {
  await effect.dispose()
  await runtime.dispose()
})

const backends: Array<[string, Handler]> = [
  ["Effect", (r) => effect.handler(r)],
  ["Elysia", (r) => elysia.handle(r)]
]
const request = (path: string, init?: RequestInit) => new Request(`http://localhost${path}`, init)
const json = (body: unknown) => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

describe.each(backends)("routes — serveur %s", (_, handle) => {
  const req = (path: string, init?: RequestInit) => handle(request(path, init))

  it("GET /users/1 -> 200, Date encodée en ISO", async () => {
    const r = await req("/users/1")
    expect(r.status).toBe(200)
    const u = await r.json()
    expect(u).toMatchObject({ id: 1, name: "user 1", email: "user1@example.com" })
    expect(typeof u.createdAt).toBe("string")
  })
  it("UserNotFound -> 404 avec l'erreur encodée par son Schema", async () => {
    const r = await req("/users/999999")
    expect(r.status).toBe(404)
    expect(await r.json()).toEqual({ _tag: "UserNotFound", id: 999999 })
  })
  it("params invalides -> 400", async () => {
    expect((await req("/users/abc")).status).toBe(400)
  })
  it("pagination", async () => {
    const r = await req("/users?limit=5&offset=10")
    expect(r.status).toBe(200)
    expect((await r.json()).map((u: { id: number }) => u.id)).toEqual([11, 12, 13, 14, 15])
  })
  it("limit hors bornes -> 400", async () => {
    expect((await req("/users?limit=1000")).status).toBe(400)
  })
  it("POST -> 201 (statut déclaré dans le Schema), puis EmailTaken -> 409", async () => {
    const email = `t${Date.now()}${Math.random()}@test.dev`
    const r = await req("/users", json({ name: "Grace", email }))
    expect(r.status).toBe(201)
    expect((await r.json()).email).toBe(email)
    const dup = await req("/users", json({ name: "Grace", email }))
    expect(dup.status).toBe(409)
    expect(await dup.json()).toEqual({ _tag: "EmailTaken", email })
  })
  it("payload invalide -> 400", async () => {
    expect((await req("/users", json({ name: "G", email: "nope" }))).status).toBe(400)
  })
  it("route inconnue -> 404", async () => {
    expect((await req("/nope")).status).toBe(404)
  })
  it("OpenAPI généré par Effect depuis la déclaration", async () => {
    const spec = await (await req(openapiPath)).json()
    expect(Object.keys(spec.paths).sort()).toEqual(["/users", "/users/{id}"])
    expect(Object.keys(spec.paths["/users"].post.responses)).toEqual(expect.arrayContaining(["201", "409", "503", "504"]))
  })
})

describe("conformité", () => {
  it("les deux serveurs répondent à l'identique (statut, content-type, corps)", async () => {
    const cases: Array<[string, RequestInit?]> = [
      ["/users/1"],
      ["/users/42"],
      ["/users/999999"],
      ["/users/abc"],
      ["/users/0"],
      ["/users?limit=3"],
      ["/users?limit=2&offset=5"],
      ["/users?limit=0"],
      ["/users?offset=-1"],
      ["/users", json({ name: "G", email: "nope" })],
      ["/users", json({ name: "Ada" })],
      ["/users", json({ name: "Ada", email: "user1@example.com" })],
      ["/nope"]
    ]
    for (const [path, init] of cases) {
      const [a, b] = await Promise.all(backends.map(([, h]) => h(request(path, init))))
      const summary = async (r: Response) => ({
        status: r.status,
        type: r.headers.get("content-type")?.split(";")[0] ?? null,
        body: await r.text()
      })
      expect({ path, ...(await summary(b!)) }).toEqual({ path, ...(await summary(a!)) })
    }
  })
})

describe("tests sans base : la Layer du port est remplacée", () => {
  it("UsersGroupLive + un UserRepo en mémoire", async () => {
    const InMemory = Layer.succeed(UserRepo, UserRepo.of({
      findById: (id) =>
        id === 7
          ? Effect.succeed(User.make({ id, name: "Ada", email: "ada@x.dev", createdAt: new Date(0) }))
          : Effect.fail(new UserNotFound({ id })),
      list: () => Effect.succeed([]),
      create: () => Effect.die("non utilisé")
    }))
    const rt = ManagedRuntime.make(Layer.mergeAll(ElysiaServer.layerTest, UsersGroupLive.pipe(Layer.provide(InMemory))))
    const app = await rt.runPromise(ElysiaApiBuilder.toElysia(Api))
    expect(await (await app.handle(request("/users/7"))).json()).toEqual({ id: 7, name: "Ada", email: "ada@x.dev", createdAt: "1970-01-01T00:00:00.000Z" })
    expect((await app.handle(request("/users/8"))).status).toBe(404)
    await rt.dispose()
  })
})
