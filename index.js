/**
 * System notifications — Host half.
 *
 * Turns three things the Host already knows into operating-system
 * notifications, so a user who switched to another application learns when
 * work finished or when the agent is blocked on them:
 *
 *   - `turn/end` with reason `completed` — the task finished.
 *   - `turn/end` with reason `max-tokens` — the task stopped at the output limit.
 *   - `turn/end` with reason `error`     — the task failed.
 *   - `user-questions/request`           — the agent asks a question.
 *   - `approval/request`                 — a tool waits for permission.
 *
 * Both request waterfalls are observed without claiming: the listener calls
 * `next()` and returns its answer unchanged. A request only notifies when it
 * is still unanswered after a short grace period, so an answerer that resolves
 * immediately (an auto-approving policy, or a user who is already reading the
 * prompt) stays silent.
 *
 * Delivery prefers the connected Web page, which raises a browser notification
 * that macOS attributes to DeepSeek Harness and draws with the application
 * icon. The page subscribes to `/dsh-system-notify/events` (Server-Sent
 * Events) and claims `?notify=granted` only when it can actually notify.
 *
 * A write into a stream is not proof of delivery: a page that reloaded, went
 * to sleep, or was closed leaves its socket writable while nothing reads it.
 * Every frame therefore carries an id and the page acknowledges it on
 * `/dsh-system-notify/ack`; when no page acknowledges within
 * {@link ACK_TIMEOUT_MS} the Host falls back to the platform notifier instead
 * of going silent, and a stream that ignores several frames is dropped.
 *
 * Without a notifying page the plugin falls back to a platform command:
 *   macOS   `osascript` `display notification`
 *   Linux   `notify-send`
 * That fallback works headless, but the operating system attributes it to the
 * helper process, so macOS draws a generic script icon instead of the
 * application's.
 *
 * macOS additionally suppresses the notification while DeepSeek Harness is the
 * frontmost application, because a user watching the conversation does not
 * need to be told what just happened on screen.
 */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'

export const name = 'dsh-system-notify'
export const inject = ['sessions']

/**
 * Optional Loader schema: the vendored schemastery package exists in a source
 * checkout only. Without it the plugin still runs on the defaults below and
 * accepts the same keys from `cordis.patch.yml`.
 */
let Config
try {
  const { default: z } = await import('@deepseek-ai/schemastery')
  Config = z.object({
    turnComplete: z.boolean().default(true),
    turnError: z.boolean().default(true),
    turnMaxTokens: z.boolean().default(true),
    userQuestion: z.boolean().default(true),
    approval: z.boolean().default(true),
    subagents: z.boolean().default(false),
    sound: z.boolean().default(true),
    skipWhenForeground: z.boolean().default(true),
    foregroundApps: z.array(z.string()).default(['DeepSeek Harness', 'Electron']),
    requestGraceMs: z.number().min(0).default(1200),
  })
} catch {
  // No source checkout: defaults plus runtime coercion only.
}
export { Config }

/** Effective defaults, applied with or without a projected Config schema. */
const DEFAULTS = {
  turnComplete: true,
  turnError: true,
  turnMaxTokens: true,
  userQuestion: true,
  approval: true,
  subagents: false,
  sound: true,
  skipWhenForeground: true,
  foregroundApps: ['DeepSeek Harness', 'Electron'],
  requestGraceMs: 1200,
}

const APP_TITLE = 'DeepSeek Harness'
/** Server-Sent Events route the Web page subscribes to. */
const EVENT_STREAM_PATH = '/dsh-system-notify/events'
/** Read-only route reporting whether a page is connected. */
const STATUS_PATH = '/dsh-system-notify/status'
/** Manual check route that raises one sample notification. */
const TEST_PATH = '/dsh-system-notify/test'
/** Route a page acknowledges one delivered frame on. */
const ACK_PATH = '/dsh-system-notify/ack'
/** Comment frames keep idle proxies from closing the stream. */
const HEARTBEAT_MS = 20_000
/** How long a page has to acknowledge a frame before the Host falls back. */
const ACK_TIMEOUT_MS = 700
/** Unacknowledged frames after which a stream is presumed dead and dropped. */
const STALE_MISSES = 3
/** Largest acknowledgement body accepted from a page. */
const ACK_BODY_LIMIT = 1_024
const BODY_LIMIT = 160
const SUBTITLE_LIMIT = 60
const EXEC_TIMEOUT_MS = 4_000
const FRONT_TIMEOUT_MS = 1_500
/** Events scanned back from `turn/end` when looking for the closing answer. */
const TAIL_SCAN = 8

/**
 * Merge untrusted Loader config over the defaults, dropping wrong types.
 * @param {unknown} raw - the row's `config`, possibly absent or unvalidated.
 * @returns the effective notification settings.
 */
function resolveConfig(raw) {
  const input = raw !== null && typeof raw === 'object' ? raw : {}
  const config = { ...DEFAULTS }
  for (const key of ['turnComplete', 'turnError', 'turnMaxTokens', 'userQuestion', 'approval', 'subagents', 'sound', 'skipWhenForeground']) {
    if (typeof input[key] === 'boolean') config[key] = input[key]
  }
  if (Array.isArray(input.foregroundApps)) {
    const apps = input.foregroundApps.filter(app => typeof app === 'string' && app.length > 0)
    if (apps.length > 0) config.foregroundApps = apps
  }
  if (typeof input.requestGraceMs === 'number' && Number.isFinite(input.requestGraceMs) && input.requestGraceMs >= 0) {
    config.requestGraceMs = input.requestGraceMs
  }
  return config
}

/**
 * Collapse text to one line and cap it, so a notification body stays readable.
 * @param {unknown} value - candidate text.
 * @param {number} limit - maximum characters.
 * @returns the normalized text, or an empty string.
 */
function compact(value, limit) {
  if (typeof value !== 'string') return ''
  const text = value.replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(1, limit - 1)).trimEnd()}…`
}

/**
 * Quote one string for an AppleScript string literal.
 * @param {string} text - already-compacted text.
 * @returns the escaped literal body.
 */
function appleScriptString(text) {
  return text.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Report one shell failure without letting a notification break the turn.
 * @param {string} stage - what was being attempted.
 * @param {unknown} error - the failure.
 * @param {object} ctx - plugin context carrying the optional logger.
 */
function warn(ctx, stage, error) {
  const reason = error instanceof Error ? error.message : String(error)
  try {
    ctx.logger.warn(`system-notify: ${stage} failed: ${reason}`)
  } catch {
    // A broken log sink must never fail a notification.
  }
}

/**
 * Read the frontmost application name on macOS.
 * @returns the application name, or `undefined` when unavailable.
 */
function frontmostApp() {
  return new Promise((resolve) => {
    execFile('lsappinfo', ['front'], { timeout: FRONT_TIMEOUT_MS }, (frontError, frontOut) => {
      const asn = String(frontOut ?? '').trim()
      if (frontError || asn === '') { resolve(undefined); return }
      execFile('lsappinfo', ['info', '-only', 'name', asn], { timeout: FRONT_TIMEOUT_MS }, (infoError, infoOut) => {
        if (infoError) { resolve(undefined); return }
        const match = /"([^"]+)"/.exec(String(infoOut ?? ''))
        resolve(match ? match[1] : undefined)
      })
    })
  })
}

/**
 * Decide whether the user is already looking at Harness.
 * @param {object} config - effective settings.
 * @returns true when the notification should be suppressed.
 */
async function isForeground(config) {
  if (!config.skipWhenForeground || process.platform !== 'darwin') return false
  const name = await frontmostApp()
  // An unreadable frontmost application fails open: a late notification is
  // better than a missing one.
  if (name === undefined) return false
  const current = name.toLowerCase()
  // Exact names only: a substring test silently matched every app whose name
  // happens to contain a configured word, and the notification then vanished
  // while the user was looking at something else entirely.
  return config.foregroundApps.some((app) => {
    const wanted = app.toLowerCase()
    return current === wanted || current.startsWith(`${wanted} `) || current.startsWith(`${wanted} -`)
  })
}

/**
 * Deliver one notification through the platform's own command.
 *
 * This is the fallback used when no Harness page is connected: the operating
 * system attributes such a notification to the helper process that posted it,
 * so macOS shows a generic script icon instead of the application's own.
 *
 * @param {object} ctx - plugin context, for diagnostics only.
 * @param {object} config - effective settings.
 * @param {{ title: string, subtitle: string, body: string, sound: boolean }} payload - content.
 */
function platformNotify(ctx, config, payload) {
  // Other platforms have no dependency-free notifier; the plugin stays
  // installed and silent rather than pulling in a native module.
  if (process.platform !== 'darwin' && process.platform !== 'linux') return
  try {
    if (process.platform === 'darwin') {
      const script = [
        `display notification "${appleScriptString(payload.body)}" with title "${appleScriptString(payload.title)}"`,
        payload.subtitle === '' ? '' : ` subtitle "${appleScriptString(payload.subtitle)}"`,
        payload.sound ? ' sound name "Glass"' : '',
      ].join('')
      execFile('osascript', ['-e', script], { timeout: EXEC_TIMEOUT_MS }, (error) => {
        if (error) warn(ctx, 'osascript', error)
      })
      return
    }
    const args = ['--app-name', APP_TITLE, payload.subtitle === '' ? payload.title : `${payload.title} · ${payload.subtitle}`, payload.body]
    if (payload.sound) args.unshift('--hint=string:sound-name:message-new-instant')
    execFile('notify-send', args, { timeout: EXEC_TIMEOUT_MS }, (error) => {
      if (error) warn(ctx, 'notify-send', error)
    })
  } catch (error) {
    warn(ctx, 'delivery', error)
  }
}

/** Monotonic frame identity, unique within one plugin load. */
let frameSeq = 0

/**
 * Read the page identity claimed on the stream query, minting one for an older
 * page that sends none.
 * @param {object} req - the incoming request.
 * @returns a stable identity for acknowledgements.
 */
function clientId(req) {
  try {
    const sid = new URL(req.url ?? '/', 'http://localhost').searchParams.get('sid')
    if (typeof sid === 'string' && /^[A-Za-z0-9_-]{4,64}$/u.test(sid)) return sid
  } catch {
    // Fall through to a minted identity.
  }
  return `anon-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Forget one stream and close its response.
 * @param {Map<string, object>} clients - open streams by page identity.
 * @param {string} sid - the page to drop.
 */
function dropClient(clients, sid) {
  const client = clients.get(sid)
  if (client === undefined) return
  clients.delete(sid)
  try {
    client.res.end()
  } catch {
    // The page is already gone.
  }
}

/**
 * Write one frame to every open stream, without waiting for anyone.
 *
 * A writable socket proves nothing: a page that reloaded, slept, or closed
 * leaves its response writable while no reader exists. The frame carries an
 * id, and {@link waitForAck} decides whether it actually reached a page.
 *
 * @param {Map<string, object>} clients - open streams by page identity.
 * @param {object} payload - the wire payload, including its `id`.
 * @returns the page identities the frame was written to.
 */
function broadcast(clients, payload) {
  const frame = `data: ${JSON.stringify(payload)}\n\n`
  const sent = []
  for (const [sid, client] of [...clients]) {
    const { res } = client
    if (res.writableEnded === true || res.destroyed === true) {
      clients.delete(sid)
      continue
    }
    try {
      res.write(frame)
      sent.push(sid)
    } catch {
      clients.delete(sid)
    }
  }
  return sent
}

/**
 * Resolve once a page acknowledges one frame, or when the ack window expires.
 *
 * Pages that stay silent are counted as misses and dropped after
 * {@link STALE_MISSES}, so a leaked connection cannot keep claiming delivery
 * and suppressing the fallback.
 *
 * @param {Map<string, object>} clients - open streams by page identity.
 * @param {Map<number, object>} acks - acknowledgement waiters by frame id.
 * @param {number} frameId - the frame being awaited.
 * @param {string[]} sent - page identities the frame was written to.
 * @returns {Promise<boolean>} whether any page reported showing the notification.
 */
function waitForAck(clients, acks, frameId, sent) {
  return new Promise((resolve) => {
    /** Answers collected for this frame, by page identity. */
    const answers = new Map()
    let resolved = false
    let swept = false
    /**
     * Count one miss for every recipient that never answered this frame, so a
     * dead stream is eventually dropped instead of claiming delivery forever.
     */
    const sweep = () => {
      if (swept) return
      swept = true
      for (const sid of sent) {
        const client = clients.get(sid)
        if (client === undefined || answers.has(sid)) continue
        client.misses += 1
        if (client.misses >= STALE_MISSES) dropClient(clients, sid)
      }
    }
    /**
     * Fulfil the delivery decision once.
     * @param {boolean} shown - whether a page reported showing the notification.
     */
    const settle = (shown) => {
      if (resolved) return
      resolved = true
      acks.delete(frameId)
      resolve(shown)
    }
    /**
     * Record one page's answer.
     * @param {string} sid - the answering page identity.
     * @param {boolean} shown - whether it raised the notification.
     */
    const answer = (sid, shown) => {
      if (resolved) return
      answers.set(sid, shown)
      const client = clients.get(sid)
      if (client !== undefined) {
        client.canNotify = shown
        client.misses = 0
      }
      if (shown) { settle(true); return }
      // Every recipient answered "cannot notify": the fallback is needed now.
      if (answers.size >= sent.length) {
        sweep()
        settle(false)
      }
    }
    // The window runs to the end even after a page answers, so the silent
    // streams beside it are still counted once.
    const timer = setTimeout(() => {
      sweep()
      settle(false)
    }, ACK_TIMEOUT_MS)
    timer.unref?.()
    acks.set(frameId, {
      answer,
      // Unloading the plugin must not turn a waited frame into a fallback.
      cancel: () => {
        if (resolved) return
        swept = true
        acks.delete(frameId)
        resolved = true
        resolve(true)
      },
    })
  })
}

/**
 * Compose the wire payload and deliver it: to an acknowledging page when one
 * is connected, otherwise through the platform notifier.
 * @param {object} ctx - plugin context, for diagnostics only.
 * @param {object} config - effective settings.
 * @param {Map<string, object>} clients - open streams by page identity.
 * @param {Map<number, object>} acks - acknowledgement waiters by frame id.
 * @param {{ title: string, subtitle?: string, body: string, sessionId?: string }} message - content.
 */
async function deliver(ctx, config, clients, acks, message) {
  if (await isForeground(config)) return
  const payload = {
    id: (frameSeq += 1),
    title: compact(message.title, SUBTITLE_LIMIT) || APP_TITLE,
    subtitle: compact(message.subtitle, SUBTITLE_LIMIT),
    body: compact(message.body, BODY_LIMIT) || ' ',
    sound: config.sound,
    sessionId: typeof message.sessionId === 'string' ? message.sessionId : undefined,
  }
  const sent = broadcast(clients, payload)
  if (sent.length === 0) {
    platformNotify(ctx, config, payload)
    return
  }
  if (!await waitForAck(clients, acks, payload.id, sent)) platformNotify(ctx, config, payload)
}

/**
 * Strip the port and IPv6 brackets from a Host header.
 * @param {string} host - the raw `host` header.
 * @returns the bare host name.
 */
function hostName(host) {
  if (host.startsWith('[')) {
    const end = host.indexOf(']')
    return end === -1 ? host : host.slice(1, end)
  }
  return host.split(':')[0]
}

/**
 * Whether one request may reach a plugin route: same origin, and a Host that
 * is this machine rather than a name a DNS-rebinding page could point here.
 * @param {object} ctx - plugin context, for the advertised origin.
 * @param {object} req - the incoming request.
 * @returns true for a local same-origin request.
 */
function trusted(ctx, req) {
  const host = req.headers.host
  if (typeof host !== 'string' || host === '') return false
  const origin = req.headers.origin
  if (origin !== undefined) {
    try {
      if (new URL(origin).host !== host) return false
    } catch {
      return false
    }
  }
  const name = hostName(host)
  if (name === '127.0.0.1' || name === 'localhost' || name === '::1') return true
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/u.test(name) || name.includes(':')) return true
  try {
    return host === new URL(ctx.webServer.getOrigin()).host
  } catch {
    return false
  }
}

/**
 * Hold one Server-Sent Events response open and register it for broadcast.
 * @param {object} ctx - plugin context, for the advertised origin.
 * @param {object} req - the incoming request; `?notify=granted` marks a page that can raise notifications.
 * @param {object} res - the response owned until the page disconnects.
 * @param {Map<string, object>} clients - open event-stream responses by page identity.
 */
function openEventStream(ctx, req, res, clients) {
  if (!trusted(ctx, req)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('cross-origin request rejected')
    return
  }
  if (req.method !== 'GET') {
    res.writeHead(405, { allow: 'GET' })
    res.end()
    return
  }
  const sid = clientId(req)
  let canNotify = false
  try {
    canNotify = new URL(req.url ?? '/', 'http://localhost').searchParams.get('notify') === 'granted'
  } catch {
    // An unparsable query only costs the capability claim.
  }
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  })
  res.write(': dsh-system-notify\n\n')
  const previous = clients.get(sid)
  const client = { res, canNotify, misses: 0 }
  clients.set(sid, client)
  // A reconnect reuses the page identity. Only this exact response may remove
  // it, or the stale stream's close would unregister its replacement.
  const drop = () => { if (clients.get(sid) === client) clients.delete(sid) }
  req.on('close', drop)
  res.on('close', drop)
  res.on('error', drop)
  // Replace rather than orphan: the previous response for this page is ended
  // here, so it can no longer be written to or leak its socket.
  if (previous !== undefined) {
    try { previous.res.end() } catch { /* the page is already gone */ }
  }
}

/**
 * Read one small JSON request body.
 * @param {object} req - the request to drain.
 * @param {number} limit - maximum accepted bytes.
 * @returns the parsed body, or undefined when it is absent, oversized, or malformed.
 */
function readJson(req, limit) {
  return new Promise((resolve) => {
    let size = 0
    let settled = false
    const chunks = []
    const finish = (value) => {
      if (settled) return
      settled = true
      resolve(value)
    }
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > limit) { finish(undefined); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        finish(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        finish(undefined)
      }
    })
    req.on('error', () => { finish(undefined) })
  })
}

/**
 * Accept one page's acknowledgement of a frame.
 *
 * The answer is the only proof that a notification reached a page, so it also
 * clears that stream's miss counter and refreshes its capability claim.
 *
 * @param {object} ctx - plugin context, for the origin check only.
 * @param {object} req - the acknowledgement request.
 * @param {object} res - its response.
 * @param {Map<string, object>} clients - open streams by page identity.
 * @param {Map<number, object>} acks - acknowledgement waiters by frame id.
 */
async function handleAck(ctx, req, res, clients, acks) {
  if (!trusted(ctx, req)) { sendJson(res, 403, { error: 'cross-origin request rejected' }); return }
  if (req.method !== 'POST') {
    res.writeHead(405, { allow: 'POST' })
    res.end()
    return
  }
  const body = await readJson(req, ACK_BODY_LIMIT)
  const id = typeof body?.id === 'number' ? body.id : undefined
  const sid = typeof body?.sid === 'string' ? body.sid : undefined
  if (id === undefined || sid === undefined) { sendJson(res, 400, { error: 'id and sid are required' }); return }
  const client = clients.get(sid)
  if (client !== undefined) client.misses = 0
  acks.get(id)?.answer(sid, body?.shown === true)
  sendJson(res, 200, { ok: true })
}

/**
 * Answer one JSON response without caching.
 * @param {object} res - the response to complete.
 * @param {number} status - HTTP status.
 * @param {unknown} body - JSON-serializable payload.
 */
function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/**
 * Whether one Session belongs to a child run rather than the user's own work.
 * A user fork also carries `parentSession`, so only `origin` marks a subagent.
 * @param {object} session - the Session that emitted the event.
 * @returns true for subagent Sessions.
 */
function isSubagent(session) {
  return session?.header?.origin === 'subagent'
}

/**
 * Compose the notification title for one Session: its title, then its folder.
 * @param {object} ctx - plugin context.
 * @param {object} session - the Session being reported.
 * @returns a short human label.
 */
function sessionLabel(ctx, session) {
  try {
    const title = ctx.get('sessionTitle')?.get(session)?.title
    if (typeof title === 'string' && title.trim() !== '') return title
  } catch {
    // Title folding is optional; the folder below is always available.
  }
  const cwd = session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') return basename(cwd)
  return APP_TITLE
}

/**
 * Recover the text of the answer that just closed the turn.
 * @param {object} session - the Session that emitted `turn/end`.
 * @param {number} endSeq - the `turn/end` sequence number.
 * @returns the closing answer text, or `undefined`.
 */
function closingAnswer(session, endSeq) {
  try {
    for (let seq = endSeq - 1; seq >= 0 && seq >= endSeq - TAIL_SCAN; seq -= 1) {
      const previous = session.eventAt(seq)
      if (previous === undefined) continue
      if (previous.type === 'turn/start' || previous.type === 'turn/end') {
        // A turn can end `completed` without entering a step (`turn/start`
        // then `turn/end`). Reading past that boundary would preview the
        // previous turn's answer as this turn's result.
        return undefined
      }
      if (previous.type === 'assistant/message') {
        const content = previous.data?.message?.content
        if (!Array.isArray(content)) return undefined
        const text = content
          .filter(block => block?.type === 'text' && typeof block.text === 'string')
          .map(block => block.text)
          .join(' ')
        const answer = compact(text, BODY_LIMIT)
        return answer === '' ? undefined : answer
      }
      if (previous.type === 'tool/result' || previous.type === 'user/message') return undefined
    }
  } catch {
    // A projection miss only costs the preview text.
  }
  return undefined
}

/**
 * Notify for one request only when it is still unanswered after the grace
 * period, so auto-answered requests stay silent.
 * @param {object} ctx - plugin context.
 * @param {object} config - effective settings.
 * @param {Map<string, object>} clients - open streams by page identity.
 * @param {Map<number, object>} acks - acknowledgement waiters by frame id.
 * @param {Set<object>} timers - grace timers owned by this plugin instance.
 * @param {() => object | undefined} describe - builds the notification content.
 * @param {Promise<unknown>} pending - the delegated request answer.
 */
function notifyIfStillPending(ctx, config, clients, acks, timers, describe, pending) {
  let settled = false
  void Promise.resolve(pending).then(() => { settled = true }, () => { settled = true })
  const timer = setTimeout(() => {
    timers.delete(timer)
    if (settled) return
    const message = describe()
    if (message === undefined) return
    void deliver(ctx, config, clients, acks, message).catch(() => {
      // A failed notification must never disturb the turn that caused it.
    })
  }, config.requestGraceMs)
  timers.add(timer)
  // Node keeps the process alive for a pending timer; this one is short and
  // must not delay Host shutdown.
  timer.unref?.()
}

/**
 * Register the notification listeners on the plugin context.
 * @param {object} ctx - plugin context.
 * @param {unknown} rawConfig - the row's `config`.
 */
export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  /** Open event-stream responses by page identity, with their ack bookkeeping. */
  const clients = new Map()
  /** Frame ids waiting for a page acknowledgement. */
  const acks = new Map()
  /** Grace timers of unanswered requests, cleared when the plugin unloads. */
  const timers = new Set()

  // The stream lets the page post notifications as the application, which is
  // what gives them the DeepSeek Harness icon. Profiles without a Web server
  // keep the platform-notifier fallback.
  ctx.inject(['webServer'], (scope) => {
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: EVENT_STREAM_PATH,
      handler: (req, res) => { openEventStream(ctx, req, res, clients) },
    }))
    // Delivery acknowledgement: the only proof that a frame reached a page.
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: ACK_PATH,
      handler: (req, res) => {
        void handleAck(ctx, req, res, clients, acks).catch(() => {
          // A page that vanished mid-acknowledgement costs only its fallback.
        })
      },
    }))
    // Diagnostic: which delivery path a notification would take right now.
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: STATUS_PATH,
      handler: (req, res) => {
        if (!trusted(ctx, req)) { sendJson(res, 403, { error: 'cross-origin request rejected' }); return }
        sendJson(res, 200, {
          clients: clients.size,
          notifying: [...clients.values()].filter(client => client.canNotify).length,
          stream: EVENT_STREAM_PATH,
        })
      },
    }))
    // Manual check: `POST /dsh-system-notify/test` raises one sample notification
    // through exactly the path a real event takes.
    scope.effect(() => scope.webServer.register({
      kind: 'exact',
      path: TEST_PATH,
      handler: (req, res) => {
        if (!trusted(ctx, req)) { sendJson(res, 403, { error: 'cross-origin request rejected' }); return }
        if (req.method !== 'POST') {
          res.writeHead(405, { allow: 'POST' })
          res.end()
          return
        }
        void deliver(ctx, config, clients, acks, {
          title: '系统通知测试',
          subtitle: '通道正常',
          body: '任务完成与等待回答时会像这样提醒你。',
        }).then(() => {
          sendJson(res, 200, { clients: clients.size })
        }, () => {
          sendJson(res, 500, { error: 'notification failed' })
        })
      },
    }))
  })

  const heartbeat = setInterval(() => {
    for (const [sid, client] of [...clients]) {
      const { res } = client
      if (res.writableEnded === true || res.destroyed === true) { clients.delete(sid); continue }
      try { res.write(': ping\n\n') } catch { clients.delete(sid) }
    }
  }, HEARTBEAT_MS)
  heartbeat.unref?.()

  ctx.effect(() => () => {
    clearInterval(heartbeat)
    for (const entry of [...acks.values()]) entry.cancel()
    acks.clear()
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
    for (const client of clients.values()) {
      try { client.res.end() } catch { /* the page is already gone */ }
    }
    clients.clear()
  })

  ctx.on('session/event', (session, event) => {
    if (event?.type !== 'turn/end') return
    const kind = event.data?.reason?.kind
    let subtitle
    let fallback
    if (kind === 'completed') {
      if (!config.turnComplete) return
      subtitle = '任务完成'
      fallback = '这一轮已结束，可以查看结果。'
    } else if (kind === 'max-tokens') {
      if (!config.turnMaxTokens) return
      subtitle = '输出达到上限'
      fallback = '这一轮因输出上限结束，可以让它接着完成剩下的部分。'
    } else if (kind === 'error') {
      if (!config.turnError) return
      subtitle = '任务出错'
      fallback = '这一轮因错误结束，请打开会话查看。'
    } else {
      // `aborted`, `interrupted`, `forked`, and `blocked` are the user's own
      // doing or a mid-flight hand-off.
      return
    }
    if (!config.subagents && isSubagent(session)) return
    const label = sessionLabel(ctx, session)
    const answer = closingAnswer(session, event.seq)
    void deliver(ctx, config, clients, acks, {
      title: label,
      subtitle,
      body: answer ?? fallback,
      sessionId: session.id,
    }).catch(() => {
      // A failed notification must never disturb the turn that caused it.
    })
  })

  ctx.on('user-questions/request', (request, next) => {
    const pending = next()
    if (!config.userQuestion) return pending
    notifyIfStillPending(ctx, config, clients, acks, timers, () => {
      const question = Array.isArray(request?.questions) ? request.questions[0] : undefined
      if (question === undefined) return undefined
      const session = request.agent === undefined ? undefined : ctx.sessions.get(request.agent.id)
      const text = compact([question.header, question.question].filter(part => typeof part === 'string' && part !== '').join('：'), BODY_LIMIT)
      return {
        title: session === undefined ? APP_TITLE : sessionLabel(ctx, session),
        subtitle: '需要你的回答',
        body: text === '' ? 'Agent 正在等待你的回答。' : text,
        sessionId: request.agent?.id,
      }
    }, pending)
    return pending
  })

  ctx.on('approval/request', (request, next) => {
    const pending = next()
    if (!config.approval) return pending
    notifyIfStillPending(ctx, config, clients, acks, timers, () => {
      const session = request?.agent === undefined ? undefined : ctx.sessions.get(request.agent.id)
      const reason = compact(request?.displayReason?.zh ?? request?.displayReason?.en ?? request?.reason, BODY_LIMIT)
      const tool = typeof request?.toolName === 'string' ? request.toolName : ''
      return {
        title: session === undefined ? APP_TITLE : sessionLabel(ctx, session),
        subtitle: '需要你的授权',
        body: reason !== '' ? `${tool === '' ? '' : `${tool}：`}${reason}` : `工具 ${tool || '调用'} 正在等待你的批准。`,
        sessionId: request?.agent?.id,
      }
    }, pending)
    return pending
  })
}
