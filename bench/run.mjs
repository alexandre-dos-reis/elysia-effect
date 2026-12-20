// Usage : node bench/run.mjs [durée_s=15] [connexions=100] [rounds=2]
import autocannon from "autocannon"
import { spawn } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { resolve } from "node:path"

const [DURATION = 15, CONNECTIONS = 100, ROUNDS = 2] = process.argv.slice(2).map(Number)
const hook = (f) => resolve(import.meta.dirname, "hooks", f)

const servers = [
  { name: "Elysia + Bun.SQL (référence)", file: "baseline.ts" },
  { name: "HttpApi Effect sur Elysia (ElysiaApiBuilder)", file: "effect-bunsql.ts" },
  { name: "HttpApi Effect sur serveur Effect (BunHttpServer)", file: "effect-native.ts" }
]
const scenarios = [
  { name: "GET /users/:id", hook: "random-id.cjs" },
  { name: "GET /users?limit=50", hook: "random-list.cjs" },
  { name: "POST /users", hook: "random-post.cjs" }
]

const rssMB = (pid) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024
const cpuTicks = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return +f[11] + +f[12] }

const load = (url, scenario, duration) =>
  autocannon({ url, connections: CONNECTIONS, duration, workers: 4, requests: [{ setupRequest: hook(scenario.hook) }] })

const results = []
let port = 5000
for (let round = 1; round <= ROUNDS; round++) {
  for (const scenario of scenarios) {
    for (const server of servers) {
      const p = ++port
      const proc = spawn("bun", [resolve(import.meta.dirname, "servers", server.file)], {
        env: { ...process.env, BUN_OPTIONS: "", PORT: String(p), NODE_ENV: "production" }, stdio: ["ignore", "ignore", "inherit"]
      })
      await sleep(1500)
      const url = `http://localhost:${p}`
      await load(url, scenario, 5) // warmup (JIT + pool)
      const cpu0 = cpuTicks(proc.pid), t0 = Date.now()
      const r = await load(url, scenario, DURATION)
      const cpuPct = ((cpuTicks(proc.pid) - cpu0) / 100) / ((Date.now() - t0) / 1000) * 100
      const row = {
        round, scenario: scenario.name, server: server.name,
        rps: Math.round(r.requests.average), p50: r.latency.p50, p99: r.latency.p99,
        errors: r.errors + r.timeouts + r.non2xx, rssMB: Math.round(rssMB(proc.pid)), cpuPct: Math.round(cpuPct)
      }
      results.push(row)
      console.log(JSON.stringify(row))
      proc.kill(); await sleep(500)
    }
  }
}
writeFileSync(resolve(import.meta.dirname, "results.json"), JSON.stringify(results, null, 2))
