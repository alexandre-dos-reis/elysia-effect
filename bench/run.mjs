// Usage : node bench/run.mjs [durée_s=4] [connexions=100] [tours=5]
// Prérequis : Linux, wrk (`apt-get install wrk`) et au moins 2 cœurs.
import { execFile, spawn } from "node:child_process"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import { availableParallelism } from "node:os"
import { resolve } from "node:path"
import { promisify } from "node:util"

const [DURATION = 4, CONNECTIONS = 100, ROUNDS = 5] = process.argv.slice(2).map(Number)

const servers = [
  { name: "Elysia seul", file: "elysia.ts" },
  { name: "HttpApi sur Elysia", file: "effect-elysia.ts" },
  { name: "HttpApi sur serveur Effect", file: "effect-native.ts" }
]
const scenarios = [
  { name: "GET /users/:id", mode: "get" },
  { name: "GET /users?limit=50", mode: "list" },
  { name: "POST /users", mode: "post" }
]

// Le serveur a le cœur 0 pour lui ; wrk prend les autres et ne le ralentit pas.
const loadCores = availableParallelism() - 1

let port = 5000
const start = async (server) => {
  const p = ++port
  const proc = spawn("taskset", ["-c", "0", "bun", resolve(import.meta.dirname, "servers", server.file)], {
    env: { ...process.env, BUN_OPTIONS: "", PORT: String(p), NODE_ENV: "production" },
    stdio: ["ignore", "ignore", "inherit"]
  })
  const url = `http://127.0.0.1:${p}`
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/users/1`).then((r) => r.ok, () => false)) return { proc, url }
    if (i === 100) throw new Error(`${server.name} ne démarre pas`)
    await sleep(50)
  }
}
const stop = async (proc) => {
  const exited = new Promise((done) => proc.once("exit", done))
  proc.kill()
  await Promise.race([exited, sleep(5000).then(() => proc.kill("SIGKILL"))])
}

// ---------- Avant de mesurer : tous les serveurs répondent-ils pareil ? ----------
const post = (body, type = "application/json") => ({ method: "POST", headers: { "content-type": type }, body })
const checks = [
  ["/users/1"], ["/users/10000"], ["/users/99999"], ["/users/abc"], ["/users/0"],
  ["/users?limit=50&offset=120"], ["/users"], ["/users?limit=0"], ["/users?limit=101"],
  ["/users", post(`{"name":"Ada","email":"ada@example.com"}`)],
  ["/users", post(`{"name":"Ada","email":"user1@example.com"}`)],
  ["/users", post(`{"name":"A","email":"nope"}`)], ["/users", post("{")],
  ["/nope"]
]
const probe = async (url) => {
  const out = []
  for (const [path, init] of checks) {
    const r = await fetch(url + path, init)
    const body = (await r.text()).replace(/"createdAt":"[^"]+"/g, (s) => path === "/users" && init ? `"createdAt":"…"` : s)
    out.push({ request: `${init?.method ?? "GET"} ${path} ${init?.body ?? ""}`, status: r.status, headers: Object.fromEntries([...r.headers].filter(([k]) => k !== "date")), body })
  }
  return out
}
const answers = []
for (const server of servers) {
  const { proc, url } = await start(server)
  answers.push(await probe(url))
  await stop(proc)
}
const [elysia, onElysia, onEffect] = answers
assert.deepEqual(onElysia, onEffect, "les deux serveurs HttpApi doivent répondre à l'identique, en-têtes compris")
// Elysia seul n'est qu'un repère : même statut et même corps suffisent.
const lax = (list) => list.map(({ request, status, body }) => ({ request, status, body }))
assert.deepEqual(lax(elysia), lax(onEffect), "Elysia seul doit faire le même travail")
console.log(`Réponses identiques (${checks.length} requêtes comparées)`)

// ---------- Mesures ----------
const rssMB = (pid) => Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))[1]) / 1024
const cpuTicks = (pid) => { const f = readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" "); return +f[11] + +f[12] }
const load = async (url, mode, duration) => {
  const { stdout } = await promisify(execFile)("taskset", ["-c", `1-${loadCores}`, "wrk", `-t${loadCores}`, `-c${CONNECTIONS}`,
    `-d${duration}s`, "-s", resolve(import.meta.dirname, "load.lua"), url, "--", mode])
  return JSON.parse(/^JSON (.*)$/m.exec(stdout)[1])
}

const results = []
for (let round = 1; round <= ROUNDS; round++) {
  for (const scenario of scenarios) {
    // Ordre tournant : aucun serveur ne passe toujours en premier.
    const order = servers.map((_, i) => servers[(i + round - 1) % servers.length])
    for (const server of order) {
      const { proc, url } = await start(server)
      await load(url, scenario.mode, 4) // chauffe (JIT)
      const cpu0 = cpuTicks(proc.pid), t0 = performance.now()
      const r = await load(url, scenario.mode, DURATION)
      const cpuS = (cpuTicks(proc.pid) - cpu0) / 100, elapsed = (performance.now() - t0) / 1000
      const row = {
        round, scenario: scenario.name, server: server.name,
        rps: Math.round(r.requests / r.seconds), p50: +r.p50.toFixed(2), p99: +r.p99.toFixed(2), errors: r.errors,
        cpuUsPerReq: +(cpuS * 1e6 / r.requests).toFixed(1), cpuPct: Math.round(cpuS / elapsed * 100), rssMB: Math.round(rssMB(proc.pid))
      }
      results.push(row)
      console.log(JSON.stringify(row))
      await stop(proc)
    }
  }
}
writeFileSync(resolve(import.meta.dirname, "results.json"), JSON.stringify(results, null, 2) + "\n")

const median = (xs) => xs.toSorted((a, b) => a - b)[Math.floor(xs.length / 2)]
console.log(`\n| Scénario | ${servers.map((s) => s.name).join(" | ")} |\n|---|${servers.map(() => "---").join("|")}|`)
for (const scenario of scenarios) {
  const of = (server, key) => median(results.filter((r) => r.scenario === scenario.name && r.server === server.name).map((r) => r[key]))
  const base = of(servers[0], "rps")
  console.log(`| ${scenario.name} | ${servers.map((s) => {
    const rps = of(s, "rps")
    return `${rps.toLocaleString("fr-FR")} req/s${s === servers[0] ? "" : ` (${Math.round((rps / base - 1) * 100)} %)`} · ${of(s, "cpuUsPerReq")} µs CPU · p99 ${of(s, "p99")} ms`
  }).join(" | ")} |`)
}
