import { makeApp } from "./app"
import { UserRepoBunSql } from "./repo/bunsql"

// Driver par défaut : Bun.SQL (natif), ~2x plus rapide que @effect/sql-pg (cf. README).
// Pour repasser sur le driver 100 % Effect : makeApp(UserRepoPg) depuis "./repo/pg".
export const app = makeApp(UserRepoBunSql)

if (import.meta.main) {
  app.listen(Number(process.env.PORT ?? 3000))
  console.log(`🦊 http://localhost:${app.server?.port}  (doc: /openapi)`)
}
