/**
 * Point d'entrée : le programme entier est une Layer, comme une app Effect HTTP :
 *   HttpServer.serve(app) + BunHttpServer.layer  →  ElysiaServer.serve(makeApp) + ElysiaServer.layerConfig
 */
import { BunRuntime } from "@effect/platform-bun"
import { Layer } from "effect"
import { makeApp } from "./app"
import * as ElysiaServer from "./http/ElysiaServer"
import { UserRepoBunSql } from "./repo/bunsql"
import type { UserRepo } from "./users"

/** Changer de driver = changer de Layer (ex. makeMain(UserRepoPg) depuis "./repo/pg"). */
export const makeMain = <E>(repo: Layer.Layer<UserRepo, E>) =>
  ElysiaServer.serve(makeApp).pipe(Layer.provide(ElysiaServer.layerConfig), Layer.provide(repo))

export const MainLive = makeMain(UserRepoBunSql)

// runMain : SIGINT/SIGTERM → interruption → libération des Layers dans l'ordre inverse.
if (import.meta.main) Layer.launch(MainLive).pipe(BunRuntime.runMain)
