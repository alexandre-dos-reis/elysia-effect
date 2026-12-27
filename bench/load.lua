-- Requêtes wrk : `wrk -s bench/load.lua <url> -- get|list|post`
local nextThread = 0
function setup(thread)
  thread:set("tid", nextThread)
  nextThread = nextThread + 1
end

function init(args)
  mode = args[1]
  n = 0
  math.randomseed(os.time() + tid)
  tag = tid .. "-" .. os.time() .. "-" .. math.random(1e9)
end

local headers = { ["content-type"] = "application/json" }
function request()
  if mode == "get" then return wrk.format("GET", "/users/" .. math.random(10000)) end
  if mode == "list" then return wrk.format("GET", "/users?limit=50&offset=" .. math.random(0, 9949)) end
  n = n + 1
  return wrk.format("POST", "/users", headers, '{"name":"bench user","email":"b-' .. tag .. "-" .. n .. '@bench.dev"}')
end

function done(summary, latency)
  local e = summary.errors
  print(string.format('JSON {"requests":%d,"seconds":%f,"p50":%f,"p99":%f,"errors":%d}',
    summary.requests, summary.duration / 1e6, latency:percentile(50) / 1000, latency:percentile(99) / 1000,
    e.connect + e.read + e.write + e.status + e.timeout))
end
