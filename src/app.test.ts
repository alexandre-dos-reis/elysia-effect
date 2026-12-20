import { afterAll, describe, expect, it } from "bun:test"
import { SQL } from "bun"
import { Cause, ConfigProvider, Effect, Layer, ManagedRuntime } from "effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { type AnyElysia, Elysia } from "elysia"
import { makeApp } from "./app"
import * as EffectPlugin from "./http/EffectPlugin"
import * as ElysiaServer from "./http/ElysiaServer"
import { BunSql, BunSqlLive, cancellable, toRepoError, UserRepoBunSql } from "./repo/bunsql"

// ---------- L'app, construite comme en prod (même Effect), sans ouvrir de port ----------
const runtime = ManagedRuntime.make(Layer.mergeAll(ElysiaServer.layerTest, UserRepoBunSql, BunSqlLive))
const app = await runtime.runPromise(makeApp)
afterAll(() => runtime.dispose())

const req = (path: string, init?: RequestInit) => app.handle(new Request(`http://localhost${path}`, init))
const post = (body: unknown) =>
  req("/users", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

describe("routes", () => {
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
  it("POST /users -> 201 (statut appliqué à la frontière) puis EmailTaken -> 409", async () => {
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

// ---------- Sémantique des fibers ----------
const sleepingQueries = (probe: SQL) =>
  probe`SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE query LIKE '%pg_sleep(3)%' AND state = 'active' AND pid <> pg_backend_pid()`.then((r) => r[0].n as number)

describe("fibers", () => {
  it("fiber interrompue -> requête SQL annulée dans Postgres", async () => {
    const probe = new SQL({ url: process.env.DATABASE_URL!, max: 1 })
    const exit = await runtime.runPromiseExit(
      Effect.gen(function* () {
        const sql = yield* BunSql
        return yield* cancellable(() => sql`SELECT pg_sleep(3)`, (e) => e)
      }).pipe(Effect.timeout("200 millis"))
    )
    expect(exit._tag).toBe("Failure") // TimeoutError
    await Bun.sleep(150)
    expect(await sleepingQueries(probe)).toBe(0)
    await probe.close()
  })

  it("statement_timeout de Postgres -> erreur Timeout (504), sans minuteur côté serveur", async () => {
    const config = ConfigProvider.layer(
      ConfigProvider.fromUnknown({ DATABASE_URL: process.env.DATABASE_URL, DB_STATEMENT_TIMEOUT: "100 millis" })
    )
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const sql = yield* BunSql
        return yield* cancellable(() => sql`SELECT pg_sleep(1)`, toRepoError)
      }).pipe(Effect.provide(BunSqlLive.pipe(Layer.provide(config))))
    )
    expect(exit._tag).toBe("Failure")
    const error = exit._tag === "Failure" ? Cause.findErrorOption(exit.cause) : undefined
    expect(error?._tag === "Some" && (error.value as { _tag: string })._tag).toBe("Timeout")
  })

  /** Lance une app de test sur un vrai port (ElysiaServer.layerTest : port 0). */
  const launch = async (app: Effect.Effect<AnyElysia, never, ElysiaServer.ElysiaServer>) => {
    const rt = ManagedRuntime.make(ElysiaServer.serve(app).pipe(Layer.provideMerge(ElysiaServer.layerTest)))
    const server = await rt.runPromise(Effect.gen(function* () { return yield* ElysiaServer.ElysiaServer }))
    return { rt, url: server.url()!.href }
  }
  const withPlugin = <A extends AnyElysia>(routes: (app: ReturnType<typeof base>) => A) =>
    Effect.map(EffectPlugin.make(), (plugin) => routes(base(plugin)))
  const base = (plugin: Effect.Success<ReturnType<typeof EffectPlugin.make<never>>>) => new Elysia().use(plugin)

  it("client déconnecté -> fiber interrompue (ClientAbort)", async () => {
    let interrupted = 0
    const { rt, url } = await launch(withPlugin((app) =>
      app.get("/slow", ({ run, request }) => run(Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted++))), { signal: request.signal }))
    ))
    const ac = new AbortController()
    const pending = fetch(`${url}slow`, { signal: ac.signal }).catch(() => "aborted")
    await Bun.sleep(100)
    ac.abort()
    expect(await pending).toBe("aborted")
    await Bun.sleep(100)
    expect(interrupted).toBe(1)
    await rt.dispose()
  })

  it("arrêt du serveur -> grâce écoulée, fiber interrompue, réponse 503 (pas de connexion coupée)", async () => {
    let interrupted = 0
    const { rt, url } = await launch(withPlugin((app) =>
      app.get("/slow", ({ run }) => run(Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted++)))))
    ))
    const pending = fetch(`${url}slow`)
    await Bun.sleep(100)
    await rt.dispose() // stop (grâce 100 ms) -> interruption -> 503 -> fermeture
    expect(interrupted).toBe(1)
    expect((await pending).status).toBe(503)
  })

  it("Effect.scoped dans un handler : ressource libérée avant la réponse", async () => {
    const log: string[] = []
    const { rt, url } = await launch(withPlugin((app) =>
      app.get("/scoped", ({ run }) =>
        run(Effect.scoped(Effect.gen(function* () {
          yield* Effect.acquireRelease(Effect.sync(() => log.push("acquire")), () => Effect.sync(() => log.push("release")))
          log.push("handler")
          return "ok"
        })))
      )
    ))
    // Sans Effect.scoped, le compilateur refuse : `Scope` n'est pas fourni par le plugin.
    const _typeCheck = withPlugin((app) =>
      // @ts-expect-error Scope manquant
      app.get("/x", ({ run }) => run(Effect.acquireRelease(Effect.void, () => Effect.void)))
    )
    expect(await (await fetch(`${url}scoped`)).text()).toBe("ok")
    expect(log).toEqual(["acquire", "handler", "release"])
    await rt.dispose()
  })

  it("erreurs non métier : même traduction que le serveur Effect (causeResponse)", async () => {
    const { rt, url } = await launch(withPlugin((app) =>
      app
        .get("/nosuch", ({ run }) => run(Effect.fail(new Cause.NoSuchElementError())))
        .get("/respond", ({ run }) => run(Effect.die(HttpServerResponse.text("teapot", { status: 418 }))))
        .get("/defect", ({ run }) => run(Effect.die(new Error("boom"))))
    ))
    expect((await fetch(`${url}nosuch`)).status).toBe(404)
    const r = await fetch(`${url}respond`)
    expect([r.status, await r.text()]).toEqual([418, "teapot"])
    expect((await fetch(`${url}defect`)).status).toBe(500)
    await rt.dispose()
  })
})
