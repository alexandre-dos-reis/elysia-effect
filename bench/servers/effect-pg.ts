/** Elysia + Effect + @effect/sql-pg : même app, seule la Layer du repo change. */
import { BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { makeMain } from "../../src/main"
import { UserRepoPg } from "../../src/repo/pg"
Layer.launch(makeMain(UserRepoPg)).pipe(BunRuntime.runMain)
