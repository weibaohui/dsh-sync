/**
 * Host-plane test: the /{prefix}/api route must sit behind the connection
 * trust fence (Host/Origin + browser auth) — cross-site calls get refused
 * with the rejection status before reaching any endpoint logic.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')

// 隔离 DSH_HOME：apply 会落 askpass/settings 并在启动时触发自动同步检查，测试不能碰 ~/.dsh。
// 整套测试（--experimental-test-isolation=none）里其它测试文件已在模块顶层设置 DSH_HOME，
// 此时沿用同一隔离目录；单独运行本文件时才自建临时 HOME。
const selfHome = process.env.DSH_HOME ? null : mkdtempSync(join(tmpdir(), 'dsh-sync-fence-'))
if (selfHome) process.env.DSH_HOME = selfHome
process.on('exit', () => {
  if (!selfHome) return
  delete process.env.DSH_HOME
  try { rmSync(selfHome, { recursive: true, force: true }) } catch {}
})

function makeHarness(options = {}) {
  const routes = []
  const disposables = []
  const authCalls = { requestRejection: 0, admit: 0 }
  let connection
  if (Object.prototype.hasOwnProperty.call(options, 'connection')) {
    connection = options.connection
  } else if (options.mode === 'new') {
    connection = {
      requestRejection: () => { authCalls.requestRejection += 1; return 403 },
      admit: () => { authCalls.admit += 1; return { rejection: 403 } },
    }
  } else {
    connection = {
      admit() { return options.rejection },
      requestRejection() {
        authCalls.requestRejection += 1
        return this.admit()
      },
    }
  }
  const ctx = {
    logger: { info() {}, warn() {}, error() {} },
    settings: { register: (ns, schema, opts) => ({ get: () => ({ ...((opts && opts.base) || {}) }), update: async () => {}, watch: () => {} }) },
    effect: (factory) => { const d = factory(); if (typeof d === 'function') disposables.push(d); return d },
    on: () => () => {},
    get: () => undefined,
    sessions: {},
    webServer: { register: (route) => { routes.push(route); return () => {} } },
  }
  if (connection !== undefined) ctx.connection = connection
  plugin.apply(ctx, options.config || {})
  const route = routes.find((item) => item.path === '/dsh-sync/api')
  assert.ok(route, 'API route must be registered')
  return {
    route,
    ctx,
    routes,
    getAuthCalls: () => ({ ...authCalls }),
    dispose: () => { for (const d of disposables) try { d() } catch {} },
  }
}

function fakeReq(url) { return { method: 'GET', url, headers: {} } }
function fakeRes() {
  return {
    status: 0,
    headers: {},
    body: '',
    writeHead(status, headers) {
      this.status = status
      this.headers = {}
      for (const [key, value] of Object.entries(headers || {})) this.headers[key.toLowerCase()] = value
    },
    write(chunk) { this.body += String(chunk); return true },
    end(chunk) { if (chunk !== undefined) this.body += String(chunk) },
  }
}

async function callRoute(route, options = {}) {
  const req = fakeReq(options.url || '/dsh-sync/api/status')
  const res = fakeRes()
  if (options.mode === 'new') await route.handler(req, res, options.peer)
  else await route.handler(req, res)
  let json = null
  if (res.body) {
    try { json = JSON.parse(res.body) } catch { /* 非 JSON 响应留给断言 */ }
  }
  return { status: res.status, headers: res.headers, rawBody: res.body, json }
}

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

function assertJsonAuthError(res, status, pattern) {
  assert.equal(res.status, status)
  assert.match(res.headers['content-type'] || '', /^application\/json/)
  assert.match(res.headers['cache-control'] || '', /no-store/)
  assert.notEqual(res.rawBody, '', '拒绝响应必须是非空 JSON')
  assert.equal(typeof res.json.error, 'string')
  assert.ok(res.json.error.length > 0)
  if (pattern) assert.match(res.json.error, pattern)
}

test('plugin injects the connection service for the trust fence', () => {
  assert.ok(plugin.inject.includes('connection'))
})

test('every route sits behind the connection trust fence', () => {
  const env = makeHarness({ rejection: 401 })
  try {
    assert.ok(env.routes.length >= 1)
    for (const route of env.routes) {
      assert.equal(route.auth, 'required')
    }
  } finally {
    env.dispose()
  }
})

test('auth 契约：路由声明 auth required，新宿主 owner peer 正常访问且不触碰旧 connection API', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    assert.equal(env.route.auth, 'required')
    assert.equal(env.route.kind, 'prefix')
    const res = await callRoute(env.route, { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
    assert.equal(typeof res.json.gitAvailable, 'boolean')
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('auth 契约：新宿主缺失/非 owner/已中止 peer 返回非空 JSON 403/401', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    const cases = [
      { peer: undefined, status: 403, pattern: /peer/i },
      { peer: null, status: 403, pattern: /peer/i },
      { peer: {}, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'guest' } }, status: 403, pattern: /owner/i },
      { peer: { principal: { kind: 'owner' }, signal: AbortSignal.abort() }, status: 401, pattern: /unauthorized/i },
      { peer: { principal: { kind: 'guest' }, signal: AbortSignal.abort() }, status: 403, pattern: /owner/i },
      { peer: { get principal() { throw new Error('peer getter exploded') } }, status: 403, pattern: /forbidden/i },
    ]
    for (const item of cases) {
      const res = await callRoute(env.route, { mode: 'new', peer: item.peer })
      assertJsonAuthError(res, item.status, item.pattern)
    }
    assert.deepEqual(env.getAuthCalls(), { requestRejection: 0, admit: 0 })
  } finally {
    env.dispose()
  }
})

test('auth 契约：新宿主下 connection getter 抛错也不影响 owner peer', async () => {
  const env = makeHarness({ mode: 'new' })
  try {
    Object.defineProperty(env.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    const res = await callRoute(env.route, { mode: 'new', peer: ownerPeer() })
    assert.equal(res.status, 200)
  } finally {
    env.dispose()
  }
})

test('auth 契约：旧宿主 requestRejection 状态码保留且拒绝返回非空 JSON', async () => {
  for (const status of [401, 403, 503]) {
    const env = makeHarness({ rejection: status })
    try {
      const res = await callRoute(env.route)
      assertJsonAuthError(res, status, status === 401 ? /unauthorized/i : status === 503 ? /unavailable/i : /forbidden/i)
      assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      env.dispose()
    }
  }
  for (const rejection of [undefined, null]) {
    const allowed = makeHarness({ rejection })
    try {
      const ok = await callRoute(allowed.route)
      assert.equal(ok.status, 200)
      assert.deepEqual(allowed.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      allowed.dispose()
    }
  }
})

test('auth 契约：旧宿主 connection 缺失放行，仅 admit 或抛错 fail-closed 403 JSON', async () => {
  for (const connection of [undefined, null, {}, { requestRejection: 'not-a-function' }]) {
    const env = makeHarness({ connection })
    try {
      const res = await callRoute(env.route)
      assert.equal(res.status, 200)
    } finally {
      env.dispose()
    }
  }
  const admitOnly = makeHarness({ connection: { admit: () => ({ rejection: 403 }) } })
  try {
    assertJsonAuthError(await callRoute(admitOnly.route), 403, /peer/i)
  } finally {
    admitOnly.dispose()
  }
  const throwingCall = makeHarness({ connection: { requestRejection: () => { throw new Error('trust service exploded') } } })
  try {
    assertJsonAuthError(await callRoute(throwingCall.route), 403, /trust check failed/i)
  } finally {
    throwingCall.dispose()
  }
  const throwingGetter = makeHarness()
  try {
    Object.defineProperty(throwingGetter.ctx, 'connection', {
      configurable: true,
      get() { throw new Error('connection getter exploded') },
    })
    assertJsonAuthError(await callRoute(throwingGetter.route), 403, /trust check failed/i)
  } finally {
    throwingGetter.dispose()
  }
})

test('auth 契约：旧宿主非法 requestRejection 状态码一律回落 403 非空 JSON', async () => {
  for (const status of [200, 302, 399, 600, 999, '401', NaN, true, false, 0]) {
    const env = makeHarness({ rejection: status })
    try {
      const res = await callRoute(env.route)
      assertJsonAuthError(res, 403, /forbidden/i)
      assert.deepEqual(env.getAuthCalls(), { requestRejection: 1, admit: 0 })
    } finally {
      env.dispose()
    }
  }
})
