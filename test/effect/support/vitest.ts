/**
 * Le sous-ensemble de `@effect/vitest` utilisé par les suites importées, sur
 * `bun:test` (Elysia a besoin du runtime Bun). Même `assert` que Vitest (chai).
 */
import { afterAll, describe as bunDescribe, expect, it as bunIt, test, vi } from "bun:test"
import { assert } from "chai"
import { Effect, Layer, ManagedRuntime } from "effect"
import { TestClock, TestConsole } from "effect/testing"
import { backend } from "./backend.ts"
import { gapFor } from "./gaps.ts"

export { assert, expect, vi }

const TestEnv = Layer.mergeAll(TestConsole.layer, TestClock.layer())

const path: Array<string> = []
export const describe = (name: string, f: () => void) =>
  bunDescribe(name, () => {
    path.push(name)
    f()
    path.pop()
  })

/** Écart connu (gaps.ts) : le test DOIT échouer, sinon il faut retirer l'écart. */
const register = (name: string, run: () => unknown) =>
  gapFor(backend(), [...path, name].join(" > ")) !== undefined && process.env.GAPS !== "off"
    ? test.failing(name, run as any, 5000)
    : bunIt(name, run as any, 5000)

const tester = (provide: (effect: Effect.Effect<any, any, any>) => Promise<unknown>) =>
  (name: string, self: () => Effect.Effect<any, any, any>) => register(name, () => provide(Effect.suspend(self)))

const run = (effect: Effect.Effect<any, any, any>) => Effect.runPromise(Effect.scoped(effect) as Effect.Effect<any>)

const layer = (services: Layer.Layer<any, any>) => (name: string, f: (it: any) => void) =>
  describe(name, () => {
    const runtime = ManagedRuntime.make(Layer.provideMerge(services, TestEnv))
    afterAll(() => runtime.dispose())
    f(make((effect) => runtime.runPromise(Effect.scoped(effect) as Effect.Effect<any>)))
  })

const make = (provide: (effect: Effect.Effect<any, any, any>) => Promise<unknown>) =>
  Object.assign((name: string, f: () => unknown) => register(name, f), {
    effect: tester(provide),
    live: tester(run),
    layer
  })

export const it = make((effect) => run(Effect.provide(effect, TestEnv)))
