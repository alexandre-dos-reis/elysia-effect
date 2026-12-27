/**
 * Stockage en mémoire, sans Effect ni Elysia : tous les serveurs du benchmark
 * partagent ce code, donc l'écart mesuré vient uniquement de la couche HTTP.
 */
export interface StoredUser {
  readonly id: number
  readonly name: string
  readonly email: string
  readonly createdAt: Date
}

/**
 * Au-delà, les utilisateurs les plus anciens sont oubliés. Sans cette limite, le
 * ramasse-miettes finirait par dominer la mesure des POST.
 */
const MAX_USERS = 11_000

export class UserStore {
  /** Tampon circulaire : l'utilisateur `id` est à l'index `(id - 1) % MAX_USERS`. */
  readonly #users: Array<StoredUser> = []
  readonly #emails = new Set<string>()
  #lastId = 0

  /** `seed` : nombre d'utilisateurs créés d'avance (« user 1 », « user 2 »…). */
  constructor(seed = 0) {
    const createdAt = new Date("2026-01-01T00:00:00.000Z")
    for (let i = 1; i <= seed; i++) this.#add(`user ${i}`, `user${i}@example.com`, createdAt)
  }

  #add(name: string, email: string, createdAt: Date): StoredUser {
    const user = { id: ++this.#lastId, name, email, createdAt }
    const index = (user.id - 1) % MAX_USERS
    const oldest = this.#users[index]
    if (oldest !== undefined) this.#emails.delete(oldest.email)
    this.#users[index] = user
    this.#emails.add(email)
    return user
  }

  findById(id: number): StoredUser | undefined {
    const user = this.#users[(id - 1) % MAX_USERS]
    return user?.id === id ? user : undefined
  }

  list(limit = 50, offset = 0): Array<StoredUser> {
    const first = this.#lastId - this.#users.length + 1 + offset
    const page: Array<StoredUser> = []
    for (let id = first; id < first + limit && id <= this.#lastId; id++) page.push(this.findById(id)!)
    return page
  }

  /** `undefined` si l'email est déjà pris. */
  create(input: { readonly name: string; readonly email: string }): StoredUser | undefined {
    return this.#emails.has(input.email) ? undefined : this.#add(input.name, input.email, new Date())
  }
}
