/**
 * System notifications — Web page.
 *
 * Holds `/dsh-system-notify/events` open and raises a browser notification for
 * every frame. The shell turns that into a native notification carrying the
 * DeepSeek Harness icon, which the Host's `osascript` fallback cannot do: that
 * one belongs to the helper process, so macOS draws a generic script icon.
 *
 * Two things keep the Host from mistaking a dead connection for a working one:
 *
 *   - every frame is acknowledged on `/dsh-system-notify/ack`, including when
 *     this page cannot notify, so the Host can fall back instead of going
 *     silent;
 *   - the stream is declared dead when no byte — a frame or a heartbeat
 *     comment — arrives within {@link STALL_MS}, which is what a laptop
 *     wake-up leaves behind: a socket that is open, writable, and unread.
 */
window.__ModuleLoader__.load({
  id: 'dsh-system-notify',
  factory() {
    const PATH = '/dsh-system-notify/events'
    const ACK_PATH = '/dsh-system-notify/ack'
    const RECONNECT_MIN_MS = 1_000
    const RECONNECT_MAX_MS = 30_000
    /** The Host pings every 20 s; two missed pings mean the stream is dead. */
    const STALL_MS = 45_000
    /** How often the watchdog compares the clock with the last received byte. */
    const WATCH_MS = 10_000

    return {
      name: 'dsh-system-notify-client',
      inject: ['uiWorkspace'],
      apply(ctx) {
        ctx.effect(() => {
          if (typeof window === 'undefined' || typeof Notification === 'undefined') return undefined
          let disposed = false
          let controller
          let timer
          let watchdog
          let delay = RECONNECT_MIN_MS
          let lastByteAt = Date.now()
          /** Identity echoed in acknowledgements, so the Host can drop this stream alone. */
          const sid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`

          /**
           * Tell the Host whether this page actually raised the notification.
           * @param {number} id - the frame being acknowledged.
           * @param {boolean} shown - whether `new Notification` succeeded.
           */
          const ack = (id, shown) => {
            try {
              void fetch(ACK_PATH, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ id, sid, shown }),
                keepalive: true,
              }).catch(() => {
                // A lost acknowledgement only costs a possible fallback.
              })
            } catch {
              // Never disturb the page over bookkeeping.
            }
          }

          /**
           * Raise one notification for a Host frame.
           * @param {object} payload - `{ id, title, subtitle, body, sound, sessionId }`.
           * @returns whether the notification was created.
           */
          const show = (payload) => {
            try {
              if (Notification.permission === 'default') void Notification.requestPermission()
              if (Notification.permission !== 'granted') return false
              const parts = [payload.subtitle, payload.body]
                .filter(part => typeof part === 'string' && part !== '')
              const title = typeof payload.title === 'string' && payload.title !== ''
                ? payload.title
                : 'DeepSeek Harness'
              const notification = new Notification(title, {
                body: parts.join('：'),
                silent: payload.sound === false,
              })
              notification.onclick = () => {
                window.focus()
                if (typeof payload.sessionId === 'string' && payload.sessionId !== '') {
                  try {
                    ctx.uiWorkspace.openSession(payload.sessionId)
                  } catch {
                    // A Session from another workspace still just focuses.
                  }
                }
                notification.close()
              }
              return true
            } catch {
              // A rejected notification must never disturb the page.
              return false
            }
          }

          /**
           * Consume the event stream until it closes, then reconnect.
           */
          const connect = async () => {
            controller = new AbortController()
            let connected = false
            try {
              // Ask first and wait: the capability claim below must describe the
              // permission this page ends up with, not the one it started with.
              if (Notification.permission === 'default') {
                try { await Notification.requestPermission() } catch { /* keep 'default' */ }
              }
              // The Host counts only a page that can actually raise
              // notifications, and falls back to the platform notifier
              // otherwise instead of going silent.
              const url = `${PATH}?notify=${encodeURIComponent(Notification.permission)}&sid=${encodeURIComponent(sid)}`
              const response = await fetch(url, {
                signal: controller.signal,
                cache: 'no-store',
                headers: { accept: 'text/event-stream' },
              })
              if (!response.ok || response.body === null) throw new Error(`HTTP ${response.status}`)
              connected = true
              delay = RECONNECT_MIN_MS
              lastByteAt = Date.now()
              const reader = response.body.getReader()
              const decoder = new TextDecoder()
              let buffer = ''
              for (;;) {
                const { value, done } = await reader.read()
                if (done) break
                lastByteAt = Date.now()
                buffer += decoder.decode(value, { stream: true })
                let boundary = buffer.indexOf('\n\n')
                while (boundary >= 0) {
                  const frame = buffer.slice(0, boundary)
                  buffer = buffer.slice(boundary + 2)
                  for (const line of frame.split('\n')) {
                    if (!line.startsWith('data:')) continue
                    let payload
                    try {
                      payload = JSON.parse(line.slice(5).trim())
                    } catch {
                      // One malformed frame does not close the stream.
                      continue
                    }
                    const shown = show(payload)
                    if (typeof payload?.id === 'number') ack(payload.id, shown)
                  }
                  boundary = buffer.indexOf('\n\n')
                }
              }
            } catch {
              // Aborts on disposal and transport errors both land here.
            }
            if (disposed) return
            if (!connected) delay = Math.min(delay * 2, RECONNECT_MAX_MS)
            timer = window.setTimeout(() => { void connect() }, delay)
          }

          /**
           * Drop a stream that stopped delivering bytes. A wake-up from sleep
           * leaves the socket open without an error, so nothing else notices.
           */
          const checkStall = () => {
            if (disposed || controller === undefined) return
            if (Date.now() - lastByteAt < STALL_MS) return
            try { controller.abort() } catch { /* already gone */ }
          }

          /** Reconnect at once after the page becomes active again, if stale. */
          const resume = () => {
            if (Date.now() - lastByteAt >= STALL_MS) checkStall()
          }
          const onVisibility = () => {
            if (document.visibilityState === 'visible') resume()
          }

          window.addEventListener('online', resume)
          window.addEventListener('focus', resume)
          window.addEventListener('pageshow', resume)
          document.addEventListener('visibilitychange', onVisibility)
          watchdog = window.setInterval(checkStall, WATCH_MS)

          void connect()
          return () => {
            disposed = true
            controller?.abort()
            if (timer !== undefined) window.clearTimeout(timer)
            if (watchdog !== undefined) window.clearInterval(watchdog)
            window.removeEventListener('online', resume)
            window.removeEventListener('focus', resume)
            window.removeEventListener('pageshow', resume)
            document.removeEventListener('visibilitychange', onVisibility)
          }
        }, 'dsh-system-notify: event stream')
      },
    }
  },
})
