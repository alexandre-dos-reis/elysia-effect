// POST /users avec un email unique
let n = 0
const tag = `${process.pid}-${Math.random().toString(36).slice(2, 8)}`
module.exports = (req) => ({
  ...req,
  method: "POST",
  path: "/users",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ name: "bench user", email: `b-${tag}-${n++}@bench.dev` })
})
