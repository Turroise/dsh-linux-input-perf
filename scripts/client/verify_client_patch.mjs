#!/usr/bin/env node
// Static + version verification for client-input-debounce-cache-v1 patch artifacts.
// Usage:
//   node verify_client_patch.mjs --root <installed @deepseek-ai/dsh root> --expect pristine|patched [--out <json>]
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const args = {}
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i]
  if (a === '--root') args.root = process.argv[++i]
  else if (a === '--expect') args.expect = process.argv[++i]
  else if (a === '--out') args.out = process.argv[++i]
  else throw new Error('unknown arg ' + a)
}
if (!args.root || !['pristine', 'patched'].includes(args.expect)) {
  console.error('usage: verify_client_patch.mjs --root <dsh root> --expect pristine|patched [--out file]')
  process.exit(2)
}
const root = path.resolve(args.root)
const here = path.dirname(new URL(import.meta.url).pathname)
const patchScript = path.join(here, 'client_input_patch.py')
const checks = []
const check = (name, ok, detail = '') => { checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 500) }) }

const py = spawnSync('python3', [patchScript, '--root', root, '--check', '--json'], { encoding: 'utf8' })
check('patch-script-check-exit', py.status === 0, 'status=' + py.status + ' stderr=' + (py.stderr || '').slice(0, 200))
let report = null
try { report = JSON.parse(py.stdout) } catch (e) { check('patch-script-json', false, String(e) + ' stdout=' + py.stdout.slice(0, 200)) }
if (report) {
  const supported = ['0.4.0-rc.1', '0.4.0-rc.2']
  check(
    'dsh-version-supported',
    supported.includes(report.dsh_version) && Array.isArray(report.supported_dsh_versions) && supported.every(v => report.supported_dsh_versions.includes(v)),
    report.dsh_version
  )
  for (const t of report.targets) {
    const expectedStatus = args.expect
    check('status:' + t.package, t.status === expectedStatus, 'status=' + t.status + ' sha=' + t.sha256)
    const file = t.path
    const syntax = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
    check('node-check:' + t.package, syntax.status === 0, (syntax.stderr || '').slice(0, 300))
    const text = readFileSync(file, 'utf8')
    if (args.expect === 'patched') {
      check('marker-once:' + t.package, text.split('dsh-client-patch:client-input-debounce-cache-v1').length - 1 === 1, 'marker count')
    } else {
      check('marker-absent:' + t.package, !text.includes('dsh-client-patch:client-input-debounce-cache-v1'))
    }
  }
}
const read = rel => {
  try { return readFileSync(path.join(root, 'node_modules', rel), 'utf8') } catch { return '' }
}
const trigger = read('@deepseek-ai/dsh-client-input-trigger/lib/client.js')
const reference = read('@deepseek-ai/dsh-client-ui-reference/lib/client.js')
const commands = read('@deepseek-ai/dsh-client-ui-commands/lib/client.js')
const skill = read('@deepseek-ai/dsh-client-ui-skill/lib/client.js')
const patched = args.expect === 'patched'
check('input-trigger:debounce-logic', patched ? trigger.includes('debounceMs') && trigger.includes('cachedCandidates') && trigger.includes('source.debounceEmptyQuery') : !trigger.includes('debounceMs'))
check('input-trigger:abort-clears-debounce-timer', patched ? trigger.includes('clearTimeout(timer)') && trigger.includes('signal.addEventListener("abort",cancel') : true)
check('input-trigger:scope-birth-warm-call', trigger.includes('warm?.'), 'controller still calls source.warm at scope birth')
check('ui-reference:debounceMs-120', patched ? reference.includes('debounceMs:120') : !reference.includes('debounceMs:120'))
check('ui-reference:request-cache', patched ? reference.includes('const referenceCache=new Map') && reference.includes('cachedCandidates(session,req)') && reference.includes('referenceCache.set(') : !reference.includes('const referenceCache=new Map'))
check('ui-reference:no-warm-prefetch', !/warm\s*\(/.test(reference) && !reference.includes('warm:'), 'ui-reference must not define a warm hook')
check('commands:warm-hook-present', commands.includes('warm') && commands.includes('directory.warm'), 'existing scope-birth prewarm for / commands')
check('skill:warm-hook-present', skill.includes('warm(session)') && skill.includes('fetchCatalog(session.sessionId)'), 'existing scope-birth prewarm for / skills')
const ok = checks.every(c => c.ok)
const result = { ok, root, expect: args.expect, checkedAt: new Date().toISOString(), checks }
if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2))
console.log(JSON.stringify({ ok, checks: checks.map(c => (c.ok ? 'PASS ' : 'FAIL ') + c.name) }, null, 2))
process.exitCode = ok ? 0 : 1
