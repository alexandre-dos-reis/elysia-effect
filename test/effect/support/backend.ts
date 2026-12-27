/** Serveur testé par le fichier de test en cours, à fixer avant d'importer une suite. */
export type Backend = "effect" | "elysia"

let current: Backend | undefined

export const useBackend = (backend: Backend) => {
  current = backend
}

export const backend = (): Backend => {
  if (current === undefined) throw new Error("useBackend(...) doit être appelé avant d'importer une suite")
  return current
}

/**
 * `reference`, avec `overrides` quand Elysia est testé. Choisi à chaque accès :
 * Bun garde ce module en cache d'un fichier de test à l'autre.
 */
export const forBackend = <A extends object>(reference: A, overrides: object): A =>
  new Proxy(reference, {
    get: (target, key) => backend() === "elysia" && key in overrides ? (overrides as any)[key] : (target as any)[key]
  })
