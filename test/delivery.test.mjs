/**
 * Delivery reliability check for the notification plugin.
 *
 * Runs the Host half against a real HTTP server and real event streams, with
 * `osascript` replaced by a recorder, and asserts the three properties that
 * keep a missed notification from becoming a silent one:
 *
 *   1. an acknowledging page suppresses the platform fallback;
 *   2. a page that never acknowledges triggers it instead of swallowing the
 *      notification;
 *   3. a stream that keeps ignoring frames is dropped;
 *   4. a reconnecting page keeps its registration when the replaced stream
 *      closes afterwards.
 *
 * Run with `node test/delivery.test.mjs`.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const root = await mkdtemp(join(tmpdir(), 'dsh-notify-test-'))
const bin = join(root, 'bin')
const fallbackLog = join(root, 'osascript.log')
await mkdir(bin, { recursive: true })
await writeFile(join(bin, 'osascript'), `#!/bin/sh\nprintf '%s\\n' "$*" >> ${fallbackLog}\n`)
await chmod(join(bin, 'osascript'), 0o755)
process.env.PATH = `${bin}:${process.env.PATH}`

/** Registered plugin routes, by path. */
const routes = new Map()
let origin = ''

const scope = {
  effect(fn) { fn(); return () => {} },
  webServer: {
    register({ path, handler }) { routes.set(path, handler); return () => routes.delete(path) },
    getOrigin() { return origin },
  },
}

/** Host event listeners registered by the plugin. */
const listeners = new Map()
const ctx = {
  effect(fn) { fn() },
  inject(_names, callback) { callback(scope) },
  on(type, listener) { listeners.set(type, listener) },
  get() {},
  logger: { warn() {} },
  sessions: { get() {} },
}

const server = createServer((req, res) => {
  const path = new URL(req.url ?? '/', 'http://localhost').pathname
  const handler = routes.get(path)
  if (handler === undefined) { res.writeHead(404); res.end(); return }
  handler(req, res)
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
origin = `http://127.0.0.1:${server.address().port}`

const { apply } = await import('../index.js')
// Delivery must not depend on which macOS application happens to be frontmost:
// with the default `skipWhenForeground` the Host stays silent whenever Harness
// is in front, which is exactly where this test usually runs.
apply(ctx, { skipWhenForeground: false })

/**
 * Open one page stream.
 * @param {string} sid - page identity.
 * @param {boolean} acknowledge - whether frames are acknowledged.
 * @returns {Promise<{ frames: object[], close: () => void }>} the received frames.
 */
async function openStream(sid, acknowledge) {
  const controller = new AbortController()
  const response = await fetch(`${origin}/dsh-system-notify/events?notify=granted&sid=${sid}`, {
    signal: controller.signal,
    headers: { accept: 'text/event-stream' },
  })
  assert.equal(response.status, 200)
  const frames = []
  if (acknowledge) {
    void (async () => {
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = ''
      try {
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let boundary = buffer.indexOf('\n\n')
          while (boundary >= 0) {
            const frame = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            for (const line of frame.split('\n')) {
              if (!line.startsWith('data:')) continue
              const payload = JSON.parse(line.slice(5).trim())
              frames.push(payload)
              await fetch(`${origin}/dsh-system-notify/ack`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id: payload.id, sid, shown: true }),
              })
            }
            boundary = buffer.indexOf('\n\n')
          }
        }
      } catch {
        // Closed by the test.
      }
    })()
  }
  return { frames, close: () => controller.abort() }
}

/** Trigger one notification through the normal path. */
async function notify() {
  const response = await fetch(`${origin}/dsh-system-notify/test`, { method: 'POST' })
  assert.equal(response.status, 200)
}

/** Read the recorded platform fallbacks. */
async function fallbacks() {
  try {
    const text = await readFile(fallbackLog, 'utf8')
    return text.trim() === '' ? [] : text.trim().split('\n')
  } catch {
    return []
  }
}

const status = await fetch(`${origin}/dsh-system-notify/status`).then(response => response.json())
assert.deepEqual(status.clients, 0, 'no page starts connected')

// 1. An acknowledging page owns delivery; the platform notifier stays quiet.
const live = await openStream('live-page', true)
await notify()
await new Promise(resolve => setTimeout(resolve, 300))
assert.equal(live.frames.length, 1, 'the page received the frame')
assert.deepEqual(await fallbacks(), [], 'an acknowledged frame does not fall back')
live.close()
await new Promise(resolve => setTimeout(resolve, 100))

// 2. A stream that never answers is not delivery: the Host must fall back.
const ghost = await openStream('ghost-page', false)
await notify()
await new Promise(resolve => setTimeout(resolve, 1_200))
assert.equal((await fallbacks()).length, 1, 'a silent stream triggers the fallback')

// 3. A stream that keeps ignoring frames is dropped instead of counting forever.
await notify()
await notify()
await new Promise(resolve => setTimeout(resolve, 1_200))
const pruned = await fetch(`${origin}/dsh-system-notify/status`).then(response => response.json())
assert.equal(pruned.clients, 0, 'the silent stream was dropped after repeated misses')
ghost.close()

// 4. A reconnect reuses the page identity. The replaced stream's late close
//    must not unregister its replacement; that page still owns delivery.
const stale = await openStream('reused-page', false)
const reconnected = await openStream('reused-page', true)
stale.close()
await new Promise(resolve => setTimeout(resolve, 200))
const reused = await fetch(`${origin}/dsh-system-notify/status`).then(response => response.json())
assert.equal(reused.clients, 1, 'the reconnected page is still registered')
await notify()
await new Promise(resolve => setTimeout(resolve, 300))
assert.equal(reconnected.frames.length, 1, 'the reconnected page receives the next frame')
assert.equal((await fallbacks()).length, 3, 'the reconnected page suppresses the fallback')
reconnected.close()
await new Promise(resolve => setTimeout(resolve, 100))

// 5. No page at all still falls back.
await notify()
await new Promise(resolve => setTimeout(resolve, 300))
assert.equal((await fallbacks()).length, 4, 'a page-less Host uses the platform notifier')

// 6. A `completed` turn that entered no step previews the fallback, never the
//    previous turn's answer that sits just before its own `turn/start`.
const turnOne = {
  type: 'assistant/message',
  data: { turn: 1, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'PREVIOUS TURN ANSWER' }] } },
}
const log = [
  { type: 'system/message' },
  turnOne,
  { type: 'step/end' },
  { type: 'turn/end' },
  { type: 'turn/start' },
  { type: 'turn/end' },
]
const session = {
  id: 'accounted-session',
  header: { id: 'accounted-session', cwd: '/tmp/notify-work' },
  eventAt(seq) { return log[seq] },
}
const onSessionEvent = listeners.get('session/event')
const ended = (seq) => ({ type: 'turn/end', seq, data: { turn: 2, reason: { kind: 'completed' } } })
onSessionEvent(session, ended(5))
await new Promise(resolve => setTimeout(resolve, 400))
let recorded = (await fallbacks()).at(-1)
assert.ok(!recorded.includes('PREVIOUS TURN ANSWER'), 'an empty turn does not preview the previous answer')
assert.ok(recorded.includes('这一轮已结束'), 'an empty turn uses the fallback body')

// 7. A normal turn still previews its own closing answer.
log.push(
  { type: 'assistant/message', data: { turn: 2, step: 1, message: { role: 'assistant', content: [{ type: 'text', text: 'THIS TURN ANSWER' }] } } },
  { type: 'step/end' },
  { type: 'turn/end' },
)
onSessionEvent(session, ended(8))
await new Promise(resolve => setTimeout(resolve, 400))
recorded = (await fallbacks()).at(-1)
assert.ok(recorded.includes('THIS TURN ANSWER'), 'the closing answer becomes the body')

console.log('delivery reliability: ok')
server.close()
