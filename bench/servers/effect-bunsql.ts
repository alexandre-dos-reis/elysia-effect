/** HttpApi Effect servie par Elysia : l'app réelle (src/main.ts), lancée comme une Layer. */
import { BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { MainLive } from "../../src/main"
Layer.launch(MainLive).pipe(BunRuntime.runMain)
