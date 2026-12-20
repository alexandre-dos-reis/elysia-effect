import { afterAll, describe, expect, it } from "bun:test"
import { SQL } from "bun"
import { Cause, ConfigProvider, Effect, Layer, ManagedRuntime, Schema } from "effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import * as ElysiaApiBuilder from "./http/ElysiaApiBuilder"
import * as ElysiaServer from "./http/ElysiaServer"
import { BunSql, BunSqlLive, cancellable, toRepoError } from "./repo/bunsql"

const runtime = ManagedRuntime.make(BunSqlLive)
afterAll(() => runtime.dispose())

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

  // Une petite API de test, déclarée et implémentée comme l'app.
  let interrupted = 0
  const log: Array<string> = []
  const TestApi = HttpApi.make("Test").add(
    HttpApiGroup.make("t").add(
      HttpApiEndpoint.get("slow", "/slow", { success: Schema.String }),
      HttpApiEndpoint.get("resource", "/resource", { success: Schema.String }),
      HttpApiEndpoint.get("respond", "/respond", { success: Schema.String }),
      HttpApiEndpoint.get("defect", "/defect", { success: Schema.String })
    )
  )
  const TestLive = ElysiaApiBuilder.group(TestApi, "t", (handlers) =>
    handlers
      .handle("slow", () => Effect.never.pipe(Effect.onInterrupt(() => Effect.sync(() => interrupted++))))
      // Sans Effect.scoped : le Scope de la requête est fourni, comme par le serveur Effect.
      .handle("resource", () =>
        Effect.acquireRelease(Effect.sync(() => log.push("acquire")), () => Effect.sync(() => log.push("release"))).pipe(
          Effect.tap(() => Effect.sync(() => log.push("handler"))),
          Effect.as("ok")
        )
      )
      .handle("respond", () => Effect.die(HttpServerResponse.text("teapot", { status: 418 })))
      .handle("defect", () => Effect.die(new Error("boom")))
  )

  /** Lance l'API de test sur un vrai port (ElysiaServer.layerTest : port 0). */
  const launch = async (options?: ElysiaApiBuilder.Options) => {
    interrupted = 0
    log.length = 0
    const rt = ManagedRuntime.make(
      ElysiaApiBuilder.layer(TestApi, options).pipe(Layer.provide(TestLive), Layer.provideMerge(ElysiaServer.layerTest))
    )
    const server = await rt.runPromise(Effect.gen(function* () { return yield* ElysiaServer.ElysiaServer }))
    return { rt, url: server.url()!.href }
  }

  it("client déconnecté -> fiber interrompue (ClientAbort), avec interruptOnAbort", async () => {
    const { rt, url } = await launch({ interruptOnAbort: true })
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
    const { rt, url } = await launch()
    const pending = fetch(`${url}slow`)
    await Bun.sleep(100)
    await rt.dispose() // stop (grâce 100 ms) -> interruption -> 503 -> fermeture
    expect(interrupted).toBe(1)
    expect((await pending).status).toBe(503)
  })

  it("Scope par requête : ressource libérée avant la réponse", async () => {
    const { rt, url } = await launch()
    expect(await (await fetch(`${url}resource`)).text()).toBe("ok")
    expect(log).toEqual(["acquire", "handler", "release"])
    await rt.dispose()
  })

  it("défauts : même traduction que le serveur Effect (causeResponse)", async () => {
    const { rt, url } = await launch()
    const r = await fetch(`${url}respond`)
    expect([r.status, await r.text()]).toEqual([418, "teapot"])
    expect((await fetch(`${url}defect`)).status).toBe(500)
    await rt.dispose()
  })
})
