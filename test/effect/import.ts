/**
 * Importe les suites de tests HttpApi d'Effect qui passent par un serveur.
 *
 *   bun test/effect/import.ts            # version installée de `effect`
 *
 * Les fichiers sont copiés tels quels depuis le tag `effect@<version>` ; seuls
 * les chemins d'import changent, pour passer par `support/` (choix du serveur).
 */
import { mkdir } from "node:fs/promises"

const root = import.meta.dirname
const { version } = await Bun.file(`${root}/../../node_modules/effect/package.json`).json()
const base = `https://raw.githubusercontent.com/Effect-TS/effect/effect%40${version}/`

const suites = {
  "HttpApi.ts": "packages/platform/node/test/HttpApi.test.ts",
  "HttpApiBuilder.ts": "packages/effect/test/httpapi/HttpApiBuilder.test.ts",
  "HttpApiProblemDetails.ts": "packages/effect/test/httpapi/HttpApiProblemDetails.test.ts",
  "HttpApiTest.ts": "packages/effect/test/httpapi/HttpApiTest.test.ts"
}
const imports: Record<string, string> = {
  "@effect/vitest": "../support/vitest.ts",
  "@effect/platform-node": "../support/server.ts",
  "effect/http": "../support/http.ts",
  "effect/http-api": "../support/http-api.ts"
}

const download = async (path: string) => {
  const response = await fetch(base + path)
  if (!response.ok) throw new Error(`${path} : HTTP ${response.status}`)
  return response.text()
}

await mkdir(`${root}/vendor`, { recursive: true })
for (const [file, path] of Object.entries(suites)) {
  let source = await download(path)
  for (const [from, to] of Object.entries(imports)) source = source.replaceAll(`from "${from}"`, `from "${to}"`)
  await Bun.write(
    `${root}/vendor/${file}`,
    `// @ts-nocheck\n// Copie de ${path} (effect@${version}, licence MIT : voir LICENSE).\n// Ne pas modifier : régénérer avec \`bun test/effect/import.ts\`.\n${source}`
  )
  console.log(`${file} ← ${path}`)
}
await Bun.write(`${root}/vendor/LICENSE`, await download("LICENSE"))
