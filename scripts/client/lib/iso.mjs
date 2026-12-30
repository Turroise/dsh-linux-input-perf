// Launch an isolated DSH web instance (separate DSH_HOME, random port, --no-open)
// and wait for its tokenized URL. Never touches the live profile or ~/.dsh.
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import path from 'node:path'
import { sleep } from './cdp.mjs'

export async function startIsolatedWeb({ dshRoot, dshHome, cwd = process.cwd(), timeoutMs = 60000, env = {} }) {
  mkdirSync(dshHome, { recursive: true })
  const child = spawn(process.execPath, [path.join(dshRoot, 'lib', 'bin.js'), 'web', '--no-open', '--host', 'localhost', '--port', '0'], {
    cwd,
    env: { ...process.env, DSH_HOME: dshHome, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let log = ''
  const urlPattern = /(http:\/\/[^\s/]+:\d+\/\?token=[^\s]+)/
  let url = null
  const onData = chunk => {
    log += String(chunk)
    const m = urlPattern.exec(log)
    if (m) url = m[1]
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  const deadline = Date.now() + timeoutMs
  while (!url) {
    if (Date.now() > deadline || child.exitCode !== null) {
      try { child.kill('SIGKILL') } catch {}
      throw new Error('isolated dsh web did not print URL (exit=' + child.exitCode + '):\n' + log.replace(/token=[^\s]+/g, 'token=<redacted>').slice(-2000))
    }
    await sleep(100)
  }
  const m = /^http:\/\/[^/]+:(\d+)\/\?token=(.+)$/.exec(url)
  return {
    child, url, port: Number(m[1]), token: m[2],
    log: () => log,
    async stop() {
      if (child.exitCode !== null) return
      child.kill('SIGTERM')
      for (let i = 0; i < 50 && child.exitCode === null; i++) await sleep(100)
      if (child.exitCode === null) child.kill('SIGKILL')
    },
  }
}

/** Log in over HTTP using the launch token and return the Cookie header value. */
export async function loginCookie(url) {
  const res = await fetch(url, { redirect: 'manual' })
  const cookies = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  const cookie = cookies.map(c => c.split(';')[0]).join('; ')
  return { status: res.status, cookie, location: res.headers.get('location') }
}
