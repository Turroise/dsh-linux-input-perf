// Minimal Chrome DevTools Protocol client over Node's built-in WebSocket (Node >= 22).
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

export async function launchChrome({ chromePath, userDataDir, extraArgs = [] }) {
  mkdirSync(userDataDir, { recursive: true })
  const args = [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
    '--disable-component-update', '--disable-sync', '--metrics-recording-only',
    '--mute-audio', '--window-size=1440,1000', '--remote-debugging-port=0',
    `--user-data-dir=${userDataDir}`, ...extraArgs, 'about:blank',
  ]
  const child = spawn(chromePath, args, { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] })
  let stderr = ''
  child.stderr.on('data', d => { stderr += String(d) })
  const portFile = path.join(userDataDir, 'DevToolsActivePort')
  const deadline = Date.now() + 30000
  while (!existsSync(portFile)) {
    if (Date.now() > deadline) { child.kill('SIGKILL'); throw new Error('chrome did not open DevToolsActivePort: ' + stderr.slice(-500)) }
    if (child.exitCode !== null) throw new Error('chrome exited early: ' + stderr.slice(-1000))
    await sleep(100)
  }
  const lines = readFileSync(portFile, 'utf8').trim().split('\n')
  const port = Number(lines[0])
  let target
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://localhost:${port}/json/list`)).json()
      target = list.find(t => t.type === 'page')
      if (target) break
    } catch {}
    await sleep(100)
  }
  if (!target) { child.kill('SIGKILL'); throw new Error('no page target') }
  const cdp = new CDP(target.webSocketDebuggerUrl)
  await cdp.open()
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Network.enable')
  return {
    child, port, cdp,
    async close() {
      try { cdp.send('Browser.close').catch(() => {}) } catch {}
      cdp.close()
      await sleep(250)
      try { child.kill('SIGKILL') } catch {}
      try { spawnSync('pkill', ['-f', userDataDir], { stdio: 'ignore' }) } catch {}
    },
  }
}

export class CDP {
  constructor(url) {
    this.url = url
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    this.events = []
  }
  open() {
    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(this.url)
      this.ws.addEventListener('open', () => resolve())
      this.ws.addEventListener('error', e => reject(new Error('ws error: ' + (e.message ?? 'unknown'))))
      this.ws.addEventListener('message', ev => {
        const msg = JSON.parse(typeof ev.data === 'string' ? ev.data : String(ev.data))
        if (msg.id !== undefined) {
          const p = this.pending.get(msg.id)
          if (!p) return
          this.pending.delete(msg.id)
          if (msg.error) p.reject(new Error(msg.error.message + ' (' + (msg.error.data ?? '') + ')'))
          else p.resolve(msg.result)
        } else if (msg.method) {
          this.events.push(msg)
          for (const cb of this.listeners.get(msg.method) ?? []) {
            try { cb(msg.params) } catch {}
          }
        }
      })
    })
  }
  on(method, cb) {
    const set = this.listeners.get(method) ?? new Set()
    set.add(cb)
    this.listeners.set(method, set)
    return () => set.delete(cb)
  }
  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.ws.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.get(id)) { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)) }
      }, 60000)
    })
  }
  async evaluate(expression, { awaitPromise = true, returnByValue = true } = {}) {
    const res = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue, userGesture: true })
    if (res.exceptionDetails) {
      throw new Error('page evaluate failed: ' + (res.exceptionDetails.exception?.description ?? res.exceptionDetails.text))
    }
    return res.result?.value
  }
  close() {
    try { this.ws?.close() } catch {}
  }
}

export { sleep }
