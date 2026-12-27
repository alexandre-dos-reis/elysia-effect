import { describe, expect, it } from "bun:test"
import { Effect, Layer, ManagedRuntime, Schema } from "effect"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import { HttpApi, HttpApiEndpoint, HttpApiGroup } from "effect/http-api"
import * as ElysiaApiBuilder from "./http/ElysiaApiBuilder"
import * as ElysiaServer from "./http/ElysiaServer"

describe("fibers", () => {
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

  it("client déconnecté -> fiber interrompue (ClientAbort)", async () => {
    const { rt, url } = await launch()
    const ac = new AbortController()
    const pending = fetch(`${url}slow`, { signal: ac.signal }).catch(() => "aborted")
    await Bun.sleep(100)
    ac.abort()
    expect(await pending).toBe("aborted")
    await Bun.sleep(100)
    expect(interrupted).toBe(1)
    await rt.dispose()
  })

  it("arrêt du serveur -> grâce écoulée, connexion coupée comme avec Effect, fiber interrompue", async () => {
    const { rt, url } = await launch()
    const pending = fetch(`${url}slow`).catch(() => "coupée")
    await Bun.sleep(100)
    await rt.dispose() // stop (grâce 100 ms) -> fermeture forcée -> interruption
    expect(interrupted).toBe(1)
    expect(await pending).toBe("coupée")
  })

  it("Scope par requête : ressource libérée avant la réponse", async () => {
    const { rt, url } = await launch()
    expect(await (await fetch(`${url}resource`)).json()).toBe("ok")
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
