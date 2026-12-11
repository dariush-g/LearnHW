// HTTP API for the Java Garbage Collector Visualizer: POST a program, get back its trace.
//
//   POST /java-trace   body: {"source": "void main() { ... }"}
//     200  the trace JSON (traces/FORMAT.md in the widget)
//     422  {"compileErrors": [{line, column, message}]}
//     400  {"error": "..."}   bad request or nothing runnable
//     429  {"error": "..."}   too many runs from this address
//     503  {"error": "..."}   server busy
//   GET /health        200 "ok"
//
// Each run happens in a fresh runner container with no network, capped
// memory, CPU and processes, a read-only filesystem and a wall-clock
// limit. No dependencies beyond Node. Settings come from the environment;
// see ../README.md.

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'

const env = process.env
const PORT = Number(env.PORT ?? 8787)
const HOST = env.HOST ?? '127.0.0.1' // only this machine; a proxy in front (Caddy) serves the public side
// How each run is fenced in:
//   'docker'  a throwaway container (needs Docker)
//   'bwrap'   bubblewrap + a systemd user scope (no Docker, no sudo; see setup.sh)
//   'local'   plain java, NO sandbox (development on your own machine only)
const RUNNER = env.RUNNER ?? 'docker'
const RUNNER_IMAGE = env.RUNNER_IMAGE ?? 'java-trace-runner'
const RUNNER_CLASSPATH = env.RUNNER_CLASSPATH ?? '' // bwrap/local: folder with Sandbox.class and friends
const JDK_HOME = env.JDK_HOME ?? '' // bwrap: the JDK 25 to run (setup.sh puts one in server/.jdk)
const ALLOWED_ORIGINS = (env.ALLOWED_ORIGINS ?? '*').split(',').map(s => s.trim()).filter(Boolean)
const TRUST_PROXY = env.TRUST_PROXY === '1'
const RATE_PER_MIN = Number(env.RATE_PER_MIN ?? 12)
const MAX_CONCURRENT = Number(env.MAX_CONCURRENT ?? 3)
const MAX_QUEUE = Number(env.MAX_QUEUE ?? 12)
const RUN_TIMEOUT_MS = Number(env.RUN_TIMEOUT_MS ?? 25_000)
const MAX_SOURCE_BYTES = 64 * 1024
const MAX_OUTPUT_BYTES = 40 * 1024 * 1024

/* ---------- limits ---------- */

const recent = new Map() // ip -> timestamps of runs in the last minute

function allow(ip) {
  const now = Date.now()
  const times = (recent.get(ip) ?? []).filter(t => now - t < 60_000)
  if (times.length >= RATE_PER_MIN) {
    recent.set(ip, times)
    return false
  }
  times.push(now)
  recent.set(ip, times)
  return true
}

setInterval(() => {
  const now = Date.now()
  for (const [ip, times] of recent) if (times.every(t => now - t >= 60_000)) recent.delete(ip)
}, 60_000).unref()

let running = 0
const waiting = []

/** Wait for a free run slot. Resolves to a release function, or null if the queue is full. */
function slot() {
  if (running < MAX_CONCURRENT) {
    running++
    return Promise.resolve(release)
  }
  if (waiting.length >= MAX_QUEUE) return Promise.resolve(null)
  return new Promise(resolve => waiting.push(() => resolve(release)))
}

function release() {
  const next = waiting.shift()
  if (next) next()
  else running--
}

/* ---------- running one program ---------- */

function runnerCommand(name) {
  if (RUNNER === 'local') return ['java', ['-cp', RUNNER_CLASSPATH, 'Sandbox']]
  if (RUNNER === 'bwrap') {
    // systemd caps memory, CPU and processes for the whole run (both JVMs);
    // bwrap gives it no network, no view of /home, /etc or anything else
    // but /usr, the JDK and the runner classes (all read-only), and a
    // private /tmp. Its own PID namespace means killing it kills everything.
    return ['systemd-run', [
      '--user', '--scope', '--quiet', '--collect', `--unit=${name}`,
      '-p', 'MemoryMax=512M', '-p', 'TasksMax=256', '-p', 'CPUQuota=100%',
      'bwrap',
      '--unshare-all', '--die-with-parent', '--new-session', '--cap-drop', 'ALL',
      '--ro-bind', '/usr', '/usr',
      '--symlink', 'usr/lib', '/lib', '--symlink', 'usr/lib64', '/lib64', '--symlink', 'usr/bin', '/bin',
      '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp',
      '--ro-bind', JDK_HOME, '/opt/jdk',
      '--ro-bind', RUNNER_CLASSPATH, '/opt/trace/bin',
      '--clearenv', '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/opt/jdk/bin:/usr/bin', '--chdir', '/tmp',
      '/opt/jdk/bin/java', '-Xmx256m', '-XX:-UsePerfData', '-cp', '/opt/trace/bin', 'Sandbox',
    ]]
  }
  return ['docker', [
    'run', '--rm', '-i', '--name', name,
    '--network', 'none',
    '--memory', '512m', '--memory-swap', '512m',
    '--cpus', '1',
    '--pids-limit', '256',
    '--ulimit', 'nofile=256:256',
    '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,size=64m',
    '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
    '--user', '65534:65534',
    RUNNER_IMAGE,
  ]]
}

function run(source) {
  return new Promise(resolve => {
    const name = `jt-${randomUUID()}`
    const [cmd, args] = runnerCommand(name)
    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    const chunks = []
    let size = 0
    let tooBig = false
    let timedOut = false
    let stderr = ''

    const kill = () => {
      if (RUNNER === 'docker') spawn('docker', ['kill', name], { stdio: 'ignore' }).on('error', () => {})
      if (RUNNER === 'bwrap') spawn('systemctl', ['--user', 'kill', '--signal=SIGKILL', `${name}.scope`], { stdio: 'ignore' }).on('error', () => {})
      child.kill('SIGKILL')
    }
    const timer = setTimeout(() => { timedOut = true; kill() }, RUN_TIMEOUT_MS)

    child.stdout.on('data', chunk => {
      size += chunk.length
      if (size > MAX_OUTPUT_BYTES) { tooBig = true; kill(); return }
      chunks.push(chunk)
    })
    child.stderr.on('data', chunk => { if (stderr.length < 4000) stderr += chunk })
    child.on('error', err => {
      clearTimeout(timer)
      resolve({ status: 500, body: json({ error: `Could not start the runner: ${err.message}` }) })
    })
    child.on('close', code => {
      clearTimeout(timer)
      const out = Buffer.concat(chunks).toString('utf8')
      if (timedOut) return resolve({ status: 400, body: json({ error: 'The program took too long and was stopped.' }) })
      if (tooBig) return resolve({ status: 400, body: json({ error: 'The program produced too much to show.' }) })
      if (!out.trimStart().startsWith('{')) {
        console.error(`runner exited ${code}: ${stderr.trim()}`)
        return resolve({ status: 500, body: json({ error: 'The runner failed. Try again in a moment.' }) })
      }
      const head = out.trimStart().slice(0, 20)
      const status = head.startsWith('{"compileErrors"') ? 422 : head.startsWith('{"error"') ? 400 : 200
      resolve({ status, body: out })
    })

    child.stdin.on('error', () => {})
    child.stdin.end(source)
  })
}

/* ---------- HTTP ---------- */

const json = value => JSON.stringify(value)

function clientIp(req) {
  if (TRUST_PROXY) {
    const forwarded = req.headers['x-forwarded-for']
    if (typeof forwarded === 'string' && forwarded) return forwarded.split(',')[0].trim()
  }
  return req.socket.remoteAddress ?? 'unknown'
}

function cors(req, res) {
  const origin = req.headers.origin
  if (ALLOWED_ORIGINS.includes('*')) res.setHeader('Access-Control-Allow-Origin', '*')
  else if (origin && ALLOWED_ORIGINS.includes(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Access-Control-Max-Age', '600')
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
  res.end(body)
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', chunk => {
      size += chunk.length
      if (size > MAX_SOURCE_BYTES) { reject(new Error('too large')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

const server = createServer(async (req, res) => {
  cors(req, res)
  const path = new URL(req.url ?? '/', 'http://x').pathname.replace(/\/+$/, '')

  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return }
  if (req.method === 'GET' && path === '/health') { res.writeHead(200); res.end('ok'); return }
  if (path !== '/java-trace') return send(res, 404, json({ error: 'Not found' }))
  if (req.method !== 'POST') return send(res, 405, json({ error: 'Use POST' }))

  let source
  try {
    const body = JSON.parse(await readBody(req))
    source = body?.source
  } catch {
    return send(res, 400, json({ error: 'Send JSON like {"source": "..."} (at most 64 KB).' }))
  }
  if (typeof source !== 'string' || !source.trim()) return send(res, 400, json({ error: 'There is no code to run.' }))

  if (!allow(clientIp(req))) {
    res.setHeader('Retry-After', '60')
    return send(res, 429, json({ error: 'Too many runs from here. Wait a minute and try again.' }))
  }

  const done = await slot()
  if (!done) return send(res, 503, json({ error: 'The server is busy. Try again in a moment.' }))
  try {
    const { status, body } = await run(source)
    send(res, status, body)
  } finally {
    done()
  }
})

server.requestTimeout = RUN_TIMEOUT_MS * 3
if (RUNNER === 'bwrap' && (!JDK_HOME || !RUNNER_CLASSPATH)) {
  console.error('RUNNER=bwrap needs JDK_HOME and RUNNER_CLASSPATH (setup.sh sets both up).')
  process.exit(1)
}
server.listen(PORT, HOST, () => console.log(`java-trace API on ${HOST}:${PORT} (runner: ${RUNNER})`))
