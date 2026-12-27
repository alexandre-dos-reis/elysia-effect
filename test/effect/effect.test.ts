import { useBackend } from "./support/backend.ts"

useBackend("effect")
// `?effect` : sinon Bun réutilise le module chargé par l'autre fichier, sans ses tests.
for (const suite of ["HttpApi", "HttpApiBuilder", "HttpApiProblemDetails", "HttpApiTest"]) {
  await import(`./vendor/${suite}.ts?effect`)
}
