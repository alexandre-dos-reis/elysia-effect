/**
 * Tests importés qui ne peuvent pas passer ici, avec leur raison. Ils sont
 * lancés en `test.failing` : si l'un d'eux se met à passer, la suite échoue et
 * il faut le retirer d'ici. `GAPS=off` les lance normalement.
 */
import type { Backend } from "./backend.ts"

/** Échouent aussi avec le serveur Effect : c'est Bun qui diffère de Node. */
const bun: Record<string, string> = {
  "undici > uploads a caller's stream": "Bun ne fournit pas Dispatcher.request d'undici",
  "undici > fails with an HttpClientError when the source fails before the method returns": "idem",
  "undici > interrupts the upload once the response is decoded": "idem",
  "undici > replays the stream on retry": "idem",
  "undici > sends the buffered or streaming member of a mixed payload": "idem",
  "success option > upgrade": "échoue aussi sur BunHttpServer (400 au lieu de l'upgrade)"
}

const exit = "le test lit l'Exit interne du handler Effect ; sur HTTP, voir test/conformance.test.ts"

const elysia: Record<string, string> = {
  "POST payload decoding collects all issues from API options": exit,
  "POST payload decoding defaults to the first issue": exit,
  "endpoint options replace the whole API value": exit,
  "error responses stay encodable under strict excess options": exit,
  "API slot annotations replace endpoint ParseOptions one codec at a time": exit,
  "encodeToWithHeaders response headers use HeadersParseOptions": exit,
  "fails with a Body schema error when a branded response body matches no header-carrying member": exit,
  "defects with ResponseHeaders when success header encoding fails": exit,
  "fails WithHeaders stream header encoding before returning a response": exit,
  "dies with the body read failure when the payload source fails": exit,
  "redacts declared path param, query and header names in server spans": "traceur passé à chaque appel de toWebHandler, sans équivalent sur un vrai serveur",
  "redacts Redacted path, query and header fields in server spans and route logs without listing them": "HttpRouter préfixé par le test : ElysiaApiBuilder n'expose pas de HttpRouter"
}

export const gapFor = (backend: Backend, path: string): string | undefined => {
  const known = backend === "elysia" ? { ...bun, ...elysia } : bun
  return Object.entries(known).find(([name]) => path === name || path.endsWith(` > ${name}`))?.[1]
}
