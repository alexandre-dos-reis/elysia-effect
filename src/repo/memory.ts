/** UserRepo en mémoire : `UserStore` exposé comme un service Effect. */
import { Effect, Layer } from "effect"
import { EmailTaken, UserNotFound, UserRepo } from "../users.ts"
import { UserStore } from "./store.ts"

export const layerMemory = (seed = 0) =>
  Layer.sync(UserRepo, () => {
    const store = new UserStore(seed)
    return UserRepo.of({
      findById: (id) =>
        Effect.suspend(() => {
          const user = store.findById(id)
          return user === undefined ? Effect.fail(new UserNotFound({ id })) : Effect.succeed(user)
        }),
      list: ({ limit, offset }) => Effect.sync(() => store.list(limit, offset)),
      create: (input) =>
        Effect.suspend(() => {
          const user = store.create(input)
          return user === undefined ? Effect.fail(new EmailTaken({ email: input.email })) : Effect.succeed(user)
        })
    })
  })

/** 10 000 utilisateurs, comme dans les benchmarks. */
export const UserRepoMemory = layerMemory(10_000)
