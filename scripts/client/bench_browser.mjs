// Real-browser key-to-menu-stable benchmark for DSH slash/@ input.
// Runs against an isolated DSH_HOME + isolated dsh-root, drives Chromium via CDP.
//
// Usage:
//   node bench_browser.mjs --dsh-root <root> --label <label> --workspace <dir> --out <json>
//        [--slash-trials 7] [--at-trials 5] [--burst-interval 25]
//        [--at-burst-keys "@src/app"] [--slash-burst-keys "/dsh-doc"] [--keep-open]
import { launchChrome, sleep } from './lib/cdp.mjs'
import { startIsolatedWeb } from './lib/iso.mjs'
import path from 'node:path'
import os from 'node:os'
import { mkdirSync, writeFileSync } from 'node:fs'

const PATCH_MARKERS = [
  'dsh-client-patch:client-input-debounce-cache-v1:input-trigger',
  'dsh-client-patch:client-input-debounce-cache-v1:ui-reference',
]

function parseArgs(argv) {
  const out = {
    slashTrials: 7, atTrials: 5, burstInterval: 25,
    slashBurstKeys: '/dsh-doc', atBurstKeys: '@src/app',
    quietMs: 150, cacheQuietMs: 200,
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const next = () => argv[++i]
    if (a === '--dsh-root') out.dshRoot = next()
    else if (a === '--label') out.label = next()
    else if (a === '--workspace') out.workspace = next()
    else if (a === '--out') out.out = next()
    else if (a === '--slash-trials') out.slashTrials = Number(next())
    else if (a === '--at-trials') out.atTrials = Number(next())
    else if (a === '--burst-interval') out.burstInterval = Number(next())
    else if (a === '--slash-burst-keys') out.slashBurstKeys = next()
    else if (a === '--at-burst-keys') out.atBurstKeys = next()
    else if (a === '--keep-open') out.keepOpen = true
    else throw new Error('unknown arg: ' + a)
  }
  for (const k of ['dshRoot', 'label', 'workspace', 'out']) if (!out[k]) throw new Error('missing --' + k)
  return out
}

const args = parseArgs(process.argv.slice(2))
const WORK = process.env.BENCH_WORK_DIR || path.join(os.tmpdir(), 'dsh-slash-input-bench')
const ISO = path.join(WORK, 'iso')
const runStamp = new Date().toISOString().replace(/[:.]/g, '-')
const dshHome = path.join(ISO, 'homes', args.label + '-' + runStamp)
const userDataDir = path.join(ISO, 'chrome-profiles', args.label + '-' + runStamp)
mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true })

const INJECT_SCRIPT = `(() => {
  window.__benchNet = [];
  const record = entry => { window.__benchNet.push(entry); return entry };
  const origFetch = window.fetch.bind(window);
  window.fetch = function(input, init) {
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url.includes('/api/')) return origFetch(input, init);
    let rpc = null;
    try { rpc = JSON.parse((init && init.body) || '{}').method || null } catch {}
    const entry = { xhr: false, url, rpc, method: (init && init.method) || 'GET', start: performance.now(), headers: null, end: null, done: false, status: null };
    record(entry);
    return origFetch(input, init).then(res => {
      entry.headers = performance.now(); entry.status = res.status;
      try { res.clone().text().then(() => { entry.end = performance.now(); entry.done = true; }, () => { entry.end = performance.now(); entry.done = true; }); }
      catch { entry.end = performance.now(); entry.done = true; }
      return res;
    }, err => { entry.headers = performance.now(); entry.end = performance.now(); entry.done = true; throw err; });
  };
  const XHR = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
  if (XHR) {
    const origOpen = XHR.open;
    const origSend = XHR.send;
    XHR.open = function(method, url, ...rest) {
      this.__benchMeta = { method, url: String(url), xhr: true };
      return origOpen.call(this, method, url, ...rest);
    };
    XHR.send = function(body) {
      const meta = this.__benchMeta;
      if (meta && meta.url.includes('/api/')) {
        let rpc = null;
        try { rpc = JSON.parse(typeof body === 'string' ? body : '{}').method || null } catch {}
        const xhr = this;
        const entry = { xhr: true, url: meta.url, rpc, method: meta.method || 'POST', start: performance.now(), headers: null, end: null, done: false, status: null };
        record(entry);
        xhr.addEventListener('load', () => { entry.headers = performance.now(); entry.status = xhr.status; });
        xhr.addEventListener('loadend', () => { entry.end = performance.now(); entry.done = true; entry.status = entry.status ?? xhr.status; });
      }
      return origSend.call(this, body);
    };
  }
  window.__bench = {
    installed: false, kd: null, firstKd: null, first: null, firstOption: null, last: null, mut: 0,
    hasOptions() { const m = document.querySelector('[data-trigger-menu]'); return !!(m && m.querySelector('[role="option"]')); },
    install() {
      if (this.installed) return;
      this.installed = true;
      window.addEventListener('keydown', e => {
        const t = performance.now();
        if (this.firstKd === null) {
          this.firstKd = t; this.first = null; this.last = null; this.mut = 0;
          this.firstOption = this.hasOptions() ? t : null;
        }
        this.kd = t;
      }, true);
      new MutationObserver(list => {
        const t = performance.now();
        this.last = t; this.mut += list.length;
        if (this.first === null) this.first = t;
        if (this.firstOption === null && this.hasOptions()) this.firstOption = t;
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    },
    reset() { this.kd = null; this.firstKd = null; this.first = null; this.firstOption = null; this.last = null; this.mut = 0; },
    state() {
      const menu = document.querySelector('[data-trigger-menu]');
      const opts = menu ? [...menu.querySelectorAll('[role="option"]')] : [];
      const input = document.querySelector('[data-composer-input]');
      return {
        kd: this.kd, firstKd: this.firstKd, first: this.first, firstOption: this.firstOption, last: this.last, mut: this.mut, now: performance.now(),
        open: !!menu, rows: opts.length,
        firstRow: opts[0] ? opts[0].textContent.slice(0, 100) : null,
        rowNames: opts.slice(0, 10).map(o => o.textContent.slice(0, 80)),
        text: input ? (input.innerText ?? input.textContent ?? '') : null,
        net: (window.__benchNet || []).map(e => ({ rpc: e.rpc, xhr: e.xhr, start: e.start, headers: e.headers, end: e.end, done: e.done, status: e.status, url: e.url })),
      };
    },
  };
})();`

const server = await startIsolatedWeb({ dshRoot: args.dshRoot, dshHome, cwd: args.workspace })
const chrome = await launchChrome({ chromePath: process.env.CHROME_PATH, userDataDir })
const cdp = chrome.cdp
const apiReqs = []
const reqById = new Map()
cdp.on('Network.requestWillBeSent', p => {
  if (!p.request.url.includes('/api/')) return
  let rpc = null
  try { rpc = JSON.parse(p.request.postData || '{}').method || null } catch {}
  const entry = { requestId: p.requestId, url: p.request.url, method: p.request.method, rpc, wallTime: p.wallTime, startWall: Date.now(), done: false, endWall: null, failed: false, errorText: null, encodedDataLength: null }
  apiReqs.push(entry)
  reqById.set(p.requestId, entry)
})
cdp.on('Network.loadingFinished', p => {
  const e = reqById.get(p.requestId)
  if (e) { e.done = true; e.endWall = Date.now(); e.encodedDataLength = p.encodedDataLength }
})
cdp.on('Network.loadingFailed', p => {
  const e = reqById.get(p.requestId)
  if (e) { e.done = true; e.endWall = Date.now(); e.failed = true; e.errorText = p.errorText }
})
await cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: INJECT_SCRIPT })

const results = {
  label: args.label, workspace: args.workspace, dshRoot: args.dshRoot, startedAt: new Date().toISOString(),
  node: process.version, chrome: null,
}

async function clickButton(label, { exact = true } = {}) {
  return await cdp.evaluate(`(() => {
    const label = ${JSON.stringify(label)};
    const b = [...document.querySelectorAll('button')].find(x => {
      const t = (x.getAttribute('aria-label') || x.title || x.textContent || '').trim();
      return ${exact ? 't === label' : 't.includes(label)'};
    });
    if (!b) return 'missing';
    if (b.disabled) return 'disabled';
    b.click(); return 'clicked';
  })()`)
}

const keyDef = ch => {
  if (ch === '/') return { key: '/', code: 'Slash', vk: 191, text: '/' }
  if (ch === '@') return { key: '@', code: 'Digit2', vk: 50, text: '@' }
  if (ch === '-') return { key: '-', code: 'Minus', vk: 189, text: '-' }
  if (ch === '_') return { key: '_', code: 'Minus', vk: 189, text: '_' }
  if (/[A-Z]/.test(ch)) return { key: ch, code: 'Key' + ch, vk: ch.charCodeAt(0), text: ch }
  if (/[a-z]/.test(ch)) return { key: ch, code: 'Key' + ch.toUpperCase(), vk: ch.toUpperCase().charCodeAt(0), text: ch }
  if (/[0-9]/.test(ch)) return { key: ch, code: 'Digit' + ch, vk: ch.charCodeAt(0), text: ch }
  return { key: ch, code: '', vk: ch.charCodeAt(0), text: ch }
}

async function pressChar(ch) {
  const k = keyDef(ch)
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k.key, code: k.code, text: k.text, unmodifiedText: k.text, windowsVirtualKeyCode: k.vk })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k.key, code: k.code, windowsVirtualKeyCode: k.vk })
}

async function pressSpecial(key, code, vk, modifiers = 0) {
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: vk, modifiers })
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk, modifiers })
}

async function state() { return await cdp.evaluate('window.__bench.state()') }

async function clearDraft() {
  await cdp.evaluate(`(() => { const e = document.querySelector('[data-composer-input]'); if (e) e.focus(); })()`)
  for (let attempt = 0; attempt < 3; attempt++) {
    let st = await state()
    if ((st.text ?? '') === '' && !st.open) break
    await pressSpecial('a', 'KeyA', 65, 2)
    await pressSpecial('Backspace', 'Backspace', 8)
    await sleep(80)
    st = await state()
    if ((st.text ?? '') === '' && !st.open) break
    await cdp.evaluate(`(() => { const e = document.querySelector('[data-composer-input]'); if (!e) return; e.focus(); const r = document.createRange(); r.selectNodeContents(e); const s = getSelection(); s.removeAllRanges(); s.addRange(r); })()`)
    await pressSpecial('Backspace', 'Backspace', 8)
    await sleep(80)
  }
  await cdp.evaluate('window.__bench.reset()')
  await sleep(40)
}

async function waitLoop(fn, timeoutMs, intervalMs = 15) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v
    await sleep(intervalMs)
  }
  return null
}

function summarize(values) {
  const v = values.filter(x => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b)
  if (v.length === 0) return { n: 0 }
  const pick = p => v[Math.min(v.length - 1, Math.ceil(p * v.length) - 1)]
  return {
    n: v.length, min: +v[0].toFixed(2), median: +pick(0.5).toFixed(2), p95: +pick(0.95).toFixed(2), max: +v[v.length - 1].toFixed(2),
    mean: +(v.reduce((a, b) => a + b, 0) / v.length).toFixed(2),
  }
}

try {
  await cdp.send('Page.navigate', { url: server.url })
  await sleep(3500)
  results.chrome = await cdp.send('Browser.getVersion').then(v => v.product).catch(() => null)
  await clickButton('Continue'); await sleep(300)
  const cw = await clickButton('Choose workspace'); results.workspaceFlow = { choose: cw }
  await sleep(500)
  const ep = await clickButton('Edit path'); results.workspaceFlow.editPath = ep
  await sleep(300)
  await cdp.evaluate(`(() => {
    const inp = document.querySelector('input[aria-label="Edit path"]');
    if (!inp) return 'no-input';
    inp.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(inp, ${JSON.stringify(args.workspace)});
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    inp.dispatchEvent(new Event('change', { bubbles: true }));
    return inp.value;
  })()`)
  await sleep(300)
  await pressSpecial('Enter', 'Enter', 13)
  await sleep(500)
  const openRes = await clickButton('Open'); results.workspaceFlow.open = openRes
  const composerReady = await waitLoop(async () => await cdp.evaluate(`!!document.querySelector('[data-composer-input]')`), 15000, 100)
  if (!composerReady) throw new Error('composer not ready after workspace selection')
  await sleep(300)
  const closeBtn = await clickButton('Close')
  if (closeBtn === 'clicked') await sleep(200)
  await cdp.evaluate('window.__bench.install()')
  await waitLoop(async () => {
    const has = name => apiReqs.some(e => e.rpc === name && e.done)
    return has('commands/list') && has('skills/list')
  }, 8000, 100)
  await sleep(500)
  const preState = await state()
  const pageTimeOrigin = await cdp.evaluate('performance.timeOrigin')
  results.pageTimeOrigin = pageTimeOrigin
  const countRpc = (net, pred) => net.filter(pred).length
  results.prewarm = {
    beforeTyping: apiReqs.map(e => e.rpc).filter(Boolean),
    commandsList: countRpc(apiReqs, e => e.rpc === 'commands/list'),
    skillsList: countRpc(apiReqs, e => e.rpc === 'skills/list'),
    fileReferencesList: countRpc(apiReqs, e => /fileReferences\/list/.test(e.rpc || '')),
    atSessionReadyMenuOpen: preState.open,
  }
  await cdp.evaluate(`(() => { const e=document.querySelector('[data-composer-input]'); if(e) e.focus(); })()`)

  // ---------- Scenario 1: '/' first-open trials ----------
  results.slashOpen = []
  for (let i = 0; i < args.slashTrials; i++) {
    await clearDraft()
    const netMark = apiReqs.length
    await state()
    await pressChar('/')
    let last = null
    const hit = await waitLoop(async () => {
      const st = await state()
      last = st
      if (st.kd === null) return false
      if (st.open && st.rows > 0) {
        if (st.last !== null && st.now - st.last >= args.quietMs) return true
        if (st.now - st.kd > 1500) return true
      }
      return st.now - st.kd > 3000
    }, 4000, 15)
    if (!hit) last = await state()
    const netNew = apiReqs.slice(netMark)
    const rpcs = netNew.map(e => e.rpc).filter(Boolean)
    const latency = last.kd !== null && last.last !== null && last.last >= last.kd ? +(last.last - last.kd).toFixed(2) : null
    const firstRowMs = last.kd !== null && last.firstOption !== null && last.firstOption >= last.kd ? +(last.firstOption - last.kd).toFixed(2) : null
    results.slashOpen.push({ trial: i + 1, latencyMs: latency, firstRowMs, rows: last.rows, firstRow: last.firstRow, open: last.open, net: rpcs })
  }

  // ---------- Scenario 2: '/' rapid burst ----------
  {
    await clearDraft()
    const netMark = apiReqs.length
    const keys = [...args.slashBurstKeys]
    const tStartWall = Date.now()
    await cdp.evaluate('window.__bench.reset()')
    for (let i = 0; i < keys.length; i++) {
      await pressChar(keys[i])
      if (i < keys.length - 1) await sleep(args.burstInterval)
    }
    const tLastKey = Date.now()
    let last = null
    const hit = await waitLoop(async () => {
      const st = await state()
      last = st
      if (st.firstKd === null) return false
      const quiet = st.last !== null && st.now - st.last >= Math.max(args.quietMs, 200)
      const minElapsed = Date.now() - tLastKey >= 200
      if (st.open && st.rows > 0 && quiet && minElapsed) return true
      return Date.now() - tStartWall > 5000
    }, 6000, 20)
    if (!hit || !last) last = await state()
    const netNew = apiReqs.slice(netMark)
    results.slashBurst = {
      keys: args.slashBurstKeys, intervalMs: args.burstInterval,
      totalLatencyMs: last.firstKd !== null && last.last !== null ? +(last.last - last.firstKd).toFixed(2) : null,
      typingSpanMs: last.firstKd !== null && last.kd !== null ? +(last.kd - last.firstKd).toFixed(2) : null,
      lastKeyToSettleMs: last.kd !== null && last.last !== null && last.last >= last.kd ? +(last.last - last.kd).toFixed(2) : null,
      firstKeyToFirstOptionMs: last.firstKd !== null && last.firstOption !== null ? +(last.firstOption - last.firstKd).toFixed(2) : null,
      wallMs: Date.now() - tStartWall,
      open: last.open, rows: last.rows, firstRow: last.firstRow,
      requests: netNew.map(e => e.rpc).filter(Boolean),
      counts: {
        commands: countRpc(netNew, e => e.rpc === 'commands/list'),
        skills: countRpc(netNew, e => e.rpc === 'skills/list'),
        fileReferences: countRpc(netNew, e => /fileReferences\/list/.test(e.rpc || '')),
      },
    }
    await clearDraft()
  }

  // ---------- Scenario 3: '@' open trials ----------
  results.atOpen = []
  for (let i = 0; i < args.atTrials; i++) {
    await clearDraft()
    const netMark = apiReqs.length
    await state()
    await pressChar('@')
    let last = null
    const hit = await waitLoop(async () => {
      const st = await state()
      last = st
      if (st.firstKd === null) return false
      const netNew = apiReqs.slice(netMark)
      const fileReqs = netNew.filter(e => /fileReferences\/list/.test(e.rpc || ''))
      const rpcDone = fileReqs.length > 0 && fileReqs.every(e => e.done)
      const quiet = st.last !== null && st.now - st.last >= args.quietMs
      if (rpcDone && quiet) return true
      if (st.now - st.firstKd > 6000) return true
      return false
    }, 8000, 20)
    if (!hit || !last) last = await state()
    const netNew = apiReqs.slice(netMark)
    const fileReqs = netNew.filter(e => /fileReferences\/list/.test(e.rpc || ''))
    const keyAbs = pageTimeOrigin + (last.firstKd ?? 0)
    const latency = last.firstKd !== null && last.last !== null && last.last >= last.firstKd ? +(last.last - last.firstKd).toFixed(2) : null
    const rpcEnd = fileReqs.length ? +(Math.max(...fileReqs.map(e => e.endWall ?? Date.now())) - keyAbs).toFixed(2) : null
    const rpcStart = fileReqs.length ? +(Math.min(...fileReqs.map(e => (e.wallTime ?? 0) * 1000)) - keyAbs).toFixed(2) : null
    results.atOpen.push({
      trial: i + 1, latencyMs: latency, firstRowMs: last.firstKd !== null && last.firstOption !== null ? +(last.firstOption - last.firstKd).toFixed(2) : null, firstMutationMs: last.firstKd !== null && last.first !== null ? +(last.first - last.firstKd).toFixed(2) : null,
      rows: last.rows, firstRow: last.firstRow, open: last.open,
      fileRefRequests: fileReqs.length, rpcStartMs: rpcStart, rpcEndMs: rpcEnd,
      requestCounts: { commands: countRpc(netNew, e => e.rpc === 'commands/list'), skills: countRpc(netNew, e => e.rpc === 'skills/list') },
    })
  }

  // ---------- Scenario 4: '@' rapid burst ----------
  {
    await clearDraft()
    const netMark = apiReqs.length
    const keys = [...args.atBurstKeys]
    const tStartWall = Date.now()
    await cdp.evaluate('window.__bench.reset()')
    for (let i = 0; i < keys.length; i++) {
      await pressChar(keys[i])
      if (i < keys.length - 1) await sleep(args.burstInterval)
    }
    let last = null
    const hit = await waitLoop(async () => {
      const st = await state()
      last = st
      if (st.firstKd === null) return false
      const netNew = apiReqs.slice(netMark)
      const fileReqs = netNew.filter(e => /fileReferences\/list/.test(e.rpc || ''))
      const rpcDone = fileReqs.length > 0 && fileReqs.every(e => e.done)
      const quiet = st.last !== null && st.now - st.last >= args.cacheQuietMs
      if (rpcDone && quiet) return true
      return Date.now() - tStartWall > 8000
    }, 9000, 20)
    if (!hit || !last) last = await state()
    const netNew = apiReqs.slice(netMark)
    const fileReqs = netNew.filter(e => /fileReferences\/list/.test(e.rpc || ''))
    const burstKeyAbs = pageTimeOrigin + (last.firstKd ?? 0)
    results.atBurst = {
      keys: args.atBurstKeys, intervalMs: args.burstInterval,
      totalLatencyMs: last.firstKd !== null && last.last !== null ? +(last.last - last.firstKd).toFixed(2) : null,
      typingSpanMs: last.firstKd !== null && last.kd !== null ? +(last.kd - last.firstKd).toFixed(2) : null,
      lastKeyToSettleMs: last.kd !== null && last.last !== null && last.last >= last.kd ? +(last.last - last.kd).toFixed(2) : null,
      firstKeyToFirstOptionMs: last.firstKd !== null && last.firstOption !== null ? +(last.firstOption - last.firstKd).toFixed(2) : null,
      firstRowMs: last.firstKd !== null && last.firstOption !== null ? +(last.firstOption - last.firstKd).toFixed(2) : null,
      wallMs: Date.now() - tStartWall,
      open: last.open, rows: last.rows, firstRow: last.firstRow,
      requests: netNew.map(e => e.rpc).filter(Boolean),
      counts: {
        fileReferences: fileReqs.length,
        commands: countRpc(netNew, e => e.rpc === 'commands/list'),
        skills: countRpc(netNew, e => e.rpc === 'skills/list'),
      },
      fileRefStartsMs: fileReqs.map(e => (e.wallTime ?? 0) * 1000 - burstKeyAbs),
      fileRefDurationsMs: fileReqs.map(e => e.endWall !== null ? e.endWall - e.startWall : null),
      fileRefDone: fileReqs.map(e => e.done),
      fileRefFailed: fileReqs.map(e => e.failed),
    }
  }

  // ---------- Scenario 5: active-menu-only check (no background file refs) ----------
  await clearDraft()
  const idleMark = apiReqs.length
  const fileRefsBeforeIdle = countRpc(apiReqs, e => /fileReferences\/list/.test(e.rpc || ''))
  await sleep(900)
  results.idleNoPrefetch = {
    fileRefsBeforeIdle,
    fileRefsAfterIdle: countRpc(apiReqs, e => /fileReferences\/list/.test(e.rpc || '')),
    newApiRequestsDuringIdle: apiReqs.slice(idleMark).map(e => e.rpc).filter(Boolean),
  }

  // ---------- Bundle marker verification (served bytes in this page) ----------
  results.bundle = await cdp.evaluate(`(async () => {
    const urls = [...new Set([
      ...[...document.querySelectorAll('script[src]')].map(s => s.src),
      ...performance.getEntriesByType('resource').map(e => e.name),
    ])].filter(u => u.includes('plugins/') && /dsh-client-(ui-reference|input-trigger)/.test(u));
    const out = [];
    for (const u of urls.slice(0, 7)) {
      try {
        const res = await fetch(u);
        const text = await res.text();
        out.push({ url: u.slice(0, 200), bytes: text.length,
          inputTriggerMarker: text.includes(${JSON.stringify(PATCH_MARKERS[0])}),
          uiReferenceMarker: text.includes(${JSON.stringify(PATCH_MARKERS[1])}),
          hasDebounceMs: text.includes('debounceMs'),
          hasReferenceCache: text.includes('referenceCache'),
        });
      } catch (e) { out.push({ url: u.slice(0, 200), error: String(e) }); }
    }
    return out;
  })()`)

  results.summary = {
    slashOpenLatency: summarize(results.slashOpen.map(r => r.latencyMs)),
    slashBurstTotal: results.slashBurst.totalLatencyMs,
    slashBurstRequests: results.slashBurst.requests,
    atOpenLatencyAll: summarize(results.atOpen.map(r => r.latencyMs)),
    atOpenLatencyWarm: summarize(results.atOpen.slice(1).map(r => r.latencyMs)),
    atOpenFirstRowWarm: summarize(results.atOpen.slice(1).map(r => r.firstRowMs)),
    atOpenFirstEver: results.atOpen[0] ?? null,
    atOpenFileRefRequests: results.atOpen.map(r => r.fileRefRequests),
    atOpenCacheBeforeRpcEnd: results.atOpen.slice(1).map(r => r.firstRowMs !== null && r.rpcEndMs !== null ? +(r.rpcEndMs - r.firstRowMs).toFixed(1) : null),
    atBurstTotal: results.atBurst.totalLatencyMs,
    atBurstLastKeyToSettle: results.atBurst.lastKeyToSettleMs,
    slashBurstLastKeyToSettle: results.slashBurst.lastKeyToSettleMs,
    slashBurstCounts: results.slashBurst.counts,
    atBurstFileRefRequests: results.atBurst.counts.fileReferences,
    atBurstRequests: results.atBurst.requests,
    prewarmCommands: results.prewarm.commandsList,
    prewarmSkills: results.prewarm.skillsList,
    prewarmFileRefs: results.prewarm.fileReferencesList,
    idleNewApiRequests: results.idleNoPrefetch.newApiRequestsDuringIdle,
  }
  results.apiRequests = apiReqs
  results.ok = true
} catch (error) {
  results.ok = false
  results.error = String(error && error.stack || error)
} finally {
  writeFileSync(args.out, JSON.stringify(results, null, 2))
  if (!args.keepOpen) {
    await chrome.close()
    await server.stop()
  }
}
console.log(JSON.stringify({ ok: results.ok, out: args.out, summary: results.summary, error: results.error }, null, 2))
if (!results.ok) process.exitCode = 1
