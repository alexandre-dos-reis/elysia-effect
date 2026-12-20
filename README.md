# Elysia + Effect + Postgres

Elysia gère le routing, la validation, la sérialisation et l'OpenAPI. Effect porte la logique métier : services, erreurs typées, timeouts, ressources.

```
src/
  effect-elysia.ts   pont : plugin `run`, erreurs typées → HTTP, helper `schema()`
  users.ts           domaine : Schemas, erreurs (avec status), port UserRepo
  repo/bunsql.ts     UserRepo via Bun.SQL (driver natif) enveloppé dans Effect  ← par défaut
  repo/pg.ts         UserRepo via @effect/sql-pg + SqlSchema (100 % Effect)
  app.ts             routes Elysia + @elysiajs/openapi + @elysiajs/cors
bench/               serveurs comparés, hooks autocannon, runner
```

```sh
cp .env.example .env     # DATABASE_URL=postgres://...
bun run db:seed && bun test && bun dev   # doc : http://localhost:3000/openapi
bun run bench
```

L'app utilise **Bun.SQL** par défaut (`src/index.ts`). Pour passer au driver 100 % Effect, il suffit de changer la Layer : `makeApp(UserRepoPg)`.

## Benchmark (Postgres 16 local, Bun 1.4.4, Effect 4.2.1, Elysia 1.4)

Mesures autocannon : 100 connexions, 4 workers, 5 s de chauffe puis 15 s de mesure, moyenne de 2 tours. Pool de 20 connexions et 10 000 lignes. Les trois serveurs exposent les mêmes routes avec les mêmes réponses.

| Scénario | Elysia + Bun.SQL (référence) | Elysia + Effect + Bun.SQL | Elysia + Effect + @effect/sql-pg |
|---|---|---|---|
| GET /users/:id | 16 275 req/s · p99 11 ms | 14 134 req/s (−13 %) · p99 16 ms | 7 660 req/s (−53 %) · p99 25 ms |
| GET /users?limit=50 | 3 687 req/s · p99 47 ms | 3 838 req/s (≈) · p99 47 ms | 2 748 req/s (−25 %) · p99 55 ms |
| POST /users | 16 172 req/s · p99 15 ms | 14 723 req/s (−9 %) · p99 16 ms | 8 283 req/s (−49 %) · p99 27 ms |
| Mémoire (RSS) | ~60 Mo | ~88 Mo | ~115 Mo |

- **Le runtime Effect coûte peu.** Avec le même driver (Bun.SQL), on perd environ 10 à 13 % sur une requête par clé primaire. Quand Postgres est le facteur limitant (la liste avec OFFSET), l'écart disparaît.
- **Le coût vient du driver.** `@effect/sql-pg` implémente le protocole Postgres en TypeScript, au-dessus des fibers. Le processus Bun sature à 100 % de CPU, à environ la moitié du débit de Bun.SQL, qui est natif.
- **Le décodage des lignes par Schema est négligeable.** Avec `SqlSchema` on mesure 8 016 req/s, et 7 980 req/s avec des requêtes SQL brutes (`bench/servers/effect-pg-raw.ts`).
- **Le POST est bruité.** Il est limité par le WAL de Postgres, et les deux tours varient de ±25 %.

**Recommandation :** utiliser Effect pour le métier, avec Bun.SQL enveloppé dans une Layer (`src/repo/bunsql.ts`). On garde les erreurs typées, l'injection de dépendances et la gestion des ressources, pour environ 90 % du débit d'Elysia seul. `@effect/sql-pg` reste intéressant si on a besoin de son écosystème (migrations, `SqlResolver` pour le batching, réactivité) et que le débit n'est pas critique.
