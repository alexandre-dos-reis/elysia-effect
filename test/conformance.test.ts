/**
 * Test différentiel : la même API, servie par Effect et par Elysia, reçoit les
 * mêmes requêtes sur de vraies connexions. Rien de ce que voit le client ne doit
 * différer : statut, tous les en-têtes (sauf `date`) et corps.
 */
import { BunHttpServer } from "@effect/platform-bun"
import { afterAll, describe, expect, it } from "bun:test"
import { Effect, Layer, Logger, ManagedRuntime, Schema, SchemaGetter, Tracer } from "effect"
import { HttpEffect, HttpRouter, HttpServer, HttpServerRequest, HttpServerResponse } from "effect/http"
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup, HttpApiSchema } from "effect/http-api"
import * as ElysiaApiBuilder from "../src/http/ElysiaApiBuilder.ts"
import * as ElysiaServer from "../src/http/ElysiaServer.ts"

class Missing extends Schema.TaggedError<Missing>()("Missing", { id: Schema.String }, { httpApiStatus: 404 }) {}
class NoStatus extends Schema.TaggedError<NoStatus>()("NoStatus", {}) {}

const Person = Schema.Struct({ name: Schema.String })
/** Décodage et encodage asynchrones : un Schema peut faire des effets. */
const Slow = Schema.String.pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transformEffect((s: string) => Effect.promise(async () => `d:${s}`)),
    encode: SchemaGetter.transformEffect((s: string) => Effect.promise(async () => `e:${s}`))
  })
)
/** Transformation qui lève une exception : un défaut, pas une entrée invalide. */
const Throwing = Schema.String.pipe(
  Schema.decodeTo(Schema.String, {
    decode: SchemaGetter.transform((s: string) => {
      if (s === "boom") throw new Error("boom")
      return s
    }),
    encode: SchemaGetter.passthrough()
  })
)

const Api = HttpApi.make("Api").add(
  HttpApiGroup.make("values").add(
    HttpApiEndpoint.get("string", "/string", { success: Schema.String }),
    HttpApiEndpoint.get("number", "/number", { success: Schema.Number }),
    HttpApiEndpoint.get("null", "/null", { success: Schema.Null }),
    HttpApiEndpoint.get("list", "/list", { success: Schema.Array(Schema.Number) }),
    HttpApiEndpoint.get("empty", "/empty"),
    HttpApiEndpoint.get("created", "/created", { success: Schema.String.pipe(HttpApiSchema.status(201)) }),
    HttpApiEndpoint.get("text", "/text", { success: Schema.String.pipe(HttpApiSchema.asText()) }),
    HttpApiEndpoint.get("unencodable", "/unencodable", { success: Person }),
    HttpApiEndpoint.get("slow", "/slow/:id", { params: { id: Slow }, success: Slow }),
    HttpApiEndpoint.get("fail", "/fail/:kind", {
      params: { kind: Schema.String },
      success: Schema.String,
      error: [Missing, NoStatus]
    })
  ),
  HttpApiGroup.make("inputs").add(
    HttpApiEndpoint.get("params", "/params/:a/:b", {
      params: { a: Schema.String, b: Schema.FiniteFromString },
      success: Schema.Any
    }),
    HttpApiEndpoint.get("query", "/query", {
      query: { q: Schema.optional(Schema.String), many: Schema.optional(Schema.Array(Schema.String)) },
      success: Schema.Any
    }),
    HttpApiEndpoint.get("headers", "/headers", { headers: { "x-n": Schema.FiniteFromString }, success: Schema.Any }),
    HttpApiEndpoint.post("body", "/body", { payload: Person, success: Person }),
    HttpApiEndpoint.post("nullable", "/nullable", { payload: Schema.NullOr(Person), success: Schema.Any }),
    HttpApiEndpoint.post("optional", "/optional", { payload: Schema.UndefinedOr(Person), success: Schema.Any }),
    HttpApiEndpoint.post("slowBody", "/slow-body", { payload: Schema.Struct({ name: Slow }), success: Schema.Any }),
    HttpApiEndpoint.post("throwing", "/throwing", { payload: Schema.Struct({ name: Throwing }), success: Schema.Any }),
    HttpApiEndpoint.post("all", "/all/:n", {
      params: { n: Schema.FiniteFromString },
      query: { q: Schema.FiniteFromString },
      payload: Person,
      success: Schema.Any
    }),
    HttpApiEndpoint.post("strict", "/strict", { payload: Person, success: Person })
      .annotate(HttpApi.ParseOptions, { onExcessProperty: "error" }),
    HttpApiEndpoint.post("form", "/form", { payload: Person.pipe(HttpApiSchema.asFormUrlEncoded()), success: Person }),
    HttpApiEndpoint.delete("remove", "/body", { success: Schema.String })
  ),
  HttpApiGroup.make("services").add(
    HttpApiEndpoint.get("response", "/response", { success: Schema.String }),
    HttpApiEndpoint.get("preResponse", "/pre-response", { success: Person }),
    HttpApiEndpoint.get("context", "/context/:id", { success: Schema.Any })
  )
)

const Groups = Layer.mergeAll(
  ElysiaApiBuilder.group(Api, "values", (h) =>
    h
      .handle("string", () => Effect.succeed("1"))
      .handle("number", () => Effect.succeed(0))
      .handle("null", () => Effect.succeed(null))
      .handle("list", () => Effect.succeed([1, 2]))
      .handle("empty", () => Effect.void)
      .handle("created", () => Effect.succeed("créé"))
      .handle("text", () => Effect.succeed("brut"))
      .handle("unencodable", () => Effect.succeed({ name: 1 } as any))
      .handle("slow", ({ params }) => Effect.succeed(params.id))
      .handle("fail", ({ params: { kind } }) =>
        kind === "missing" ? Effect.fail(new Missing({ id: "x" }))
        : kind === "no-status" ? Effect.fail(new NoStatus({}))
        : kind === "undeclared" ? Effect.fail(new Error("non déclarée") as any)
        : kind === "defect" ? Effect.die(new Error("boom"))
        : kind === "response" ? Effect.die(HttpServerResponse.text("teapot", { status: 418 }))
        : kind === "interrupt" ? Effect.interrupt
        : Effect.succeed("ok"))),
  ElysiaApiBuilder.group(Api, "inputs", (h) =>
    h
      .handle("params", ({ params }) => Effect.succeed(params))
      .handle("query", ({ query }) => Effect.succeed(query))
      .handle("headers", ({ headers }) => Effect.succeed(headers))
      .handle("body", ({ payload }) => Effect.succeed(payload))
      .handle("nullable", ({ payload }) => Effect.succeed({ payload }))
      .handle("optional", ({ payload }) => Effect.succeed({ present: payload !== undefined }))
      .handle("slowBody", ({ payload }) => Effect.succeed(payload))
      .handle("throwing", ({ payload }) => Effect.succeed(payload))
      .handle("all", ({ params, query, payload }) => Effect.succeed({ params, query, payload }))
      .handle("strict", ({ payload }) => Effect.succeed(payload))
      .handle("form", ({ payload }) => Effect.succeed(payload))
      .handle("remove", () => Effect.succeed("supprimé"))),
  ElysiaApiBuilder.group(Api, "services", (h) =>
    h
      .handle("response", () => Effect.succeed(HttpServerResponse.text("direct", { status: 202 }) as any))
      .handle("preResponse", () =>
        HttpEffect.appendPreResponseHandler((_, r) => Effect.succeed(HttpServerResponse.setStatus(r, 203))).pipe(
          Effect.as({ name: "Ada" })
        ))
      .handle("context", ({ request }) =>
        Effect.gen(function* () {
          const current = yield* HttpServerRequest.HttpServerRequest
          const { params } = yield* HttpRouter.RouteContext
          const query = yield* HttpServerRequest.ParsedSearchParams
          return { url: request.url, method: current.method, params, query: { ...query } }
        })))
)

const Silent = Logger.layer([])
const openapiPath = "/openapi.json"
const effectRuntime = ManagedRuntime.make(
  HttpRouter.serve(HttpApiBuilder.layer(Api, { openapiPath }).pipe(Layer.provide(Groups)), {
    disableLogger: true,
    disableListenLog: true
  }).pipe(Layer.provideMerge(BunHttpServer.layer({ port: 0, hostname: "127.0.0.1" })), Layer.provideMerge(Silent))
)
const elysiaRuntime = ManagedRuntime.make(
  ElysiaApiBuilder.layer(Api, { openapiPath }).pipe(
    Layer.provide(Groups),
    Layer.provideMerge(ElysiaServer.layerTest),
    Layer.provideMerge(Silent)
  )
)
const effectUrl = await effectRuntime.runPromise(Effect.map(HttpServer.HttpServer, (s) => HttpServer.formatAddress(s.address)))
const elysiaUrl = await elysiaRuntime.runPromise(Effect.map(ElysiaServer.ElysiaServer, (s) => s.url()!.origin))
afterAll(() => Promise.all([effectRuntime.dispose(), elysiaRuntime.dispose()]))

const send = (body: string | undefined, type?: string | null, method = "POST"): RequestInit => {
  // Un Uint8Array n'ajoute pas de content-type par défaut.
  const init: RequestInit = { method, ...(body === undefined ? {} : { body: new TextEncoder().encode(body) }) }
  return type === null ? init : { ...init, headers: { "content-type": type ?? "application/json" } }
}
const ada = `{"name":"Ada"}`

const cases: Array<[path: string, init?: RequestInit]> = [
  // Succès
  ...["string", "number", "null", "list", "empty", "created", "text", "unencodable", "slow/a"].map((p): [string] => [`/${p}`]),
  // Erreurs
  ...["missing", "no-status", "undeclared", "defect", "response", "interrupt", "ok"].map((p): [string] => [`/fail/${p}`]),
  // Routage
  ["/nope"], ["/"], ["/STRING"], ["/string/"], ["//string"], ["/body"], ["/string", { method: "POST" }],
  ["/string", { method: "HEAD" }], ["/string", { method: "OPTIONS" }], ["/body", { method: "DELETE" }],
  ["/openapi.json"],
  // Params
  ["/params/a/1"], ["/params/a%20b/1"], ["/params/a%2Fb/1"], ["/params/%C3%A9/1"], ["/params/a+b/1"], ["/params/a/x"],
  [`/params/${"a".repeat(100)}/1`], [`/params/${"a".repeat(101)}/1`], ["/params/%/1"], ["/params//1"],
  // Query
  ["/query"], ["/query?"], ["/query?q=1"], ["/query?q="], ["/query?q"], ["/query?q=a+b%20c"], ["/query?q=a&q=b"],
  ["/query?many=a"], ["/query?many=a&many=b"], ["/query?q=[1]"], ["/query?q=%7B%22a%22%3A1%7D"], ["/query?many=a,b"],
  ["/query?autre=1"], ["/query?q=%C3%A9#hash"], ["/query?q=%"],
  // Headers
  ["/headers"], ["/headers", { headers: { "X-N": "3" } }], ["/headers", { headers: { "x-n": "abc" } }],
  // Corps
  ["/body", send(ada)], ["/body", send(ada, "application/json; charset=utf-8")], ["/body", send(ada, "Application/JSON")],
  ["/body", send(ada, null)], ["/body", send(ada, "text/plain")], ["/body", send(ada, "application/vnd.api+json")],
  ["/body", send("{")], ["/body", send("")], ["/body", send(undefined)], ["/body", send("null")], ["/body", send("[]")],
  ["/body", send(`{"name":1}`)], ["/body", send(`{"name":"Ada","extra":1}`)], ["/body", send(`{"name":"é"}`)],
  ["/body", send(" ")], ["/body", send(`\ufeff${ada}`)], ["/body", send(`${ada}x`)], ["/body", send(`{"name":"\\ud800"}`)],
  ["/body", send(`{"name":"a","name":"b"}`)], ["/body", send(`{"__proto__":{"name":"Ada"}}`)], ["/body", send("{'name':1}")],
  ["/body", { method: "POST", body: new Uint8Array([...new TextEncoder().encode(`{"name":"`), 0xff, 0x22, 0x7d]), headers: { "content-type": "application/json" } }],
  ["/optional", send("")], ["/optional", send(ada)], ["/optional", send("{")],
  ["/slow-body", send(ada)], ["/slow-body", send(`{"name":1}`)], ["/slow-body", send("")],
  ["/throwing", send(ada)], ["/throwing", send(`{"name":"boom"}`)], ["/throwing", send(`{"name":1}`)],
  ["/nullable", send("")], ["/nullable", send("null")], ["/nullable", send(ada)],
  ["/strict", send(ada)], ["/strict", send(`{"name":"Ada","extra":1}`)],
  ["/form", send("name=Ada", "application/x-www-form-urlencoded")], ["/form", send(ada)],
  // Ordre des vérifications quand plusieurs parties sont invalides
  ["/all/1?q=2", send(ada)], ["/all/x?q=2", send(ada, "text/plain")], ["/all/1", send(ada, "text/plain")],
  ["/all/1?q=2", send(ada, "text/plain")], ["/all/1?q=2", send("{")],
  // Services de requête d'Effect
  ["/response"], ["/pre-response"], ["/context/7?a=1&a=2"]
]

describe("les deux serveurs répondent à l'identique", () => {
  const read = async (response: Response) => ({
    status: response.status,
    headers: Object.fromEntries([...response.headers].filter(([name]) => name !== "date")),
    body: await response.text()
  })
  for (const [path, init] of cases) {
    const type = new Headers(init?.headers).get("content-type")
    const label = [init?.method ?? "GET", path.slice(0, 40), type, init?.body && new TextDecoder().decode(init.body as Uint8Array)]
    it(label.filter(Boolean).join(" "), async () => {
      const [actual, expected] = await Promise.all([elysiaUrl, effectUrl].map(async (url) => read(await fetch(url + path, init))))
      expect(actual).toEqual(expected!)
    })
  }
})

it("avec un traceur, la requête crée un span serveur comme sur le serveur Effect", async () => {
  const names: Array<string> = []
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options)
      if (options.kind === "server") names.push(span.name)
      return span
    }
  })
  const traced = ManagedRuntime.make(
    Layer.mergeAll(ElysiaServer.layerTest, Groups).pipe(Layer.provideMerge(Layer.succeed(Tracer.Tracer, tracer)))
  )
  const app = await traced.runPromise(ElysiaApiBuilder.toElysia(Api))
  expect(await (await app.handle(new Request("http://localhost/string"))).json()).toBe("1")
  expect(names).toHaveLength(1)
  await traced.dispose()
})
