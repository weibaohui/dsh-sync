/**
 * DSH 0.3 进程内 /api 通道回归：替代已删除的 connection.authenticatedUrl。
 * 用 connection.browserPeer + connection.createSharedFetchHandler('/api') 直接调
 * 共享 /api RPC，不经 HTTP、不需要 BrowserAuth cookie；旧宿主仍走原 cookie 路径。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const I = require('../src/index.js').__internals

const ownerPeer = () => ({ principal: { kind: 'owner' }, signal: new AbortController().signal })

test('0.3 进程内 /api：localApiCaller 用 browserPeer 直连共享 fetch handler，协议为 client-request', async () => {
  const seen = []
  const peer = ownerPeer()
  let handlerCreates = 0
  const connection = {
    browserPeer: peer,
    createSharedFetchHandler: (channel) => {
      handlerCreates += 1
      assert.equal(channel, '/api')
      return {
        fetch: async (request, gotPeer) => {
          assert.equal(gotPeer, peer)
          const body = JSON.parse(await request.text())
          seen.push({ url: request.url, method: request.method, body })
          return Response.json({ type: 'server-response', rpcId: body.rpcId, result: { ok: true, value: { sessionId: 's-local-1' } } })
        },
      }
    },
  }
  const call = I.localApiCaller(connection)
  assert.equal(typeof call, 'function')
  const out = await call('session/create', { cwd: '/tmp' })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, 'http://dsh.internal/api/session/create')
  assert.equal(seen[0].method, 'POST')
  assert.equal(seen[0].body.type, 'client-request')
  assert.equal(seen[0].body.method, 'session/create')
  assert.deepEqual(seen[0].body.payload, { args: { request: { cwd: '/tmp' } } })
  assert.deepEqual(out.res, { ok: true, value: { sessionId: 's-local-1' } })
  assert.equal(handlerCreates, 1, '同一 connection 的共享 handler 应复用')
  // 再次绑定同一 connection 不应重建 handler
  assert.equal(typeof I.localApiCaller(connection), 'function')
  assert.equal(handlerCreates, 1)

  // 旧宿主/缺接口时返回 null（回退 HTTP cookie 路径）
  assert.equal(I.localApiCaller(null), null)
  assert.equal(I.localApiCaller({}), null)
  assert.equal(I.localApiCaller({ createSharedFetchHandler: () => ({ fetch: async () => Response.json({}) }) }), null)
  assert.equal(I.localApiCaller({ browserPeer: peer, createSharedFetchHandler: () => ({}) }), null)
  assert.equal(I.localApiCaller({ browserPeer: peer, createSharedFetchHandler: () => { throw new Error('handler init failed') } }), null)
  assert.equal(I.localApiCaller({ get browserPeer() { throw new Error('peer getter exploded') }, createSharedFetchHandler: () => ({ fetch: async () => Response.json({}) }) }), null)
})

test('0.3 进程内 /api：apiproxy 走 localApiCaller，不调用网络 fetch', async () => {
  const realFetch = globalThis.fetch
  let networkCalls = 0
  globalThis.fetch = async () => { networkCalls += 1; throw new Error('network fetch must not be called') }
  const peer = ownerPeer()
  const calls = []
  const connection = {
    browserPeer: peer,
    createSharedFetchHandler: () => ({
      fetch: async (request) => {
        const body = JSON.parse(await request.text())
        calls.push(body)
        if (body.method === 'session/create') {
          return Response.json({ result: { ok: true, value: { sessionId: 's-local-9' } } })
        }
        return Response.json({ result: { ok: true, value: { prompted: true } } })
      },
    }),
  }
  I.__resetApiproxyCache()
  I.__setConnection(connection)
  try {
    assert.deepEqual(await I.apiproxy('session/create', { cwd: '/tmp' }), { sessionId: 's-local-9' })
    assert.deepEqual(await I.apiproxy('session/prompt', { sessionId: 's-local-9' }), { prompted: true })
    assert.equal(networkCalls, 0, '进程内通道不得走全局 fetch')
    assert.deepEqual(calls.map((c) => c.method), ['session/create', 'session/prompt'])
    assert.deepEqual(calls[0].payload, { args: { request: { cwd: '/tmp' } } })
  } finally {
    I.__setConnection(null)
    I.__resetApiproxyCache()
    globalThis.fetch = realFetch
  }
})

test('0.3 进程内 /api：apiproxy 解析失败结果、403 与 404', async () => {
  const peer = ownerPeer()
  let mode = 'fail'
  const connection = {
    browserPeer: peer,
    createSharedFetchHandler: () => ({
      fetch: async () => {
        if (mode === 'fail') return Response.json({ result: { ok: false, error: { code: 'x', message: 'denied by gateway' } } })
        if (mode === '403') return new Response('forbidden', { status: 403 })
        if (mode === '401') return new Response('unauthorized', { status: 401 })
        if (mode === '500') return new Response('boom', { status: 500 })
        return new Response('not found', { status: 404 })
      },
    }),
  }
  I.__resetApiproxyCache()
  I.__setConnection(connection)
  try {
    await assert.rejects(() => I.apiproxy('session/create', {}), /denied by gateway/)
    mode = '403'
    await assert.rejects(() => I.apiproxy('session/create', {}), /in-process peer 被拒绝 \(403\)/)
    mode = '401'
    await assert.rejects(() => I.apiproxy('session/create', {}), /in-process peer 被拒绝 \(401\)/)
    mode = '500'
    await assert.rejects(() => I.apiproxy('session/create', {}), /HTTP 500/)
    mode = '404'
    await assert.rejects(() => I.apiproxy('session/create', {}), /endpoint not found/)
  } finally {
    I.__setConnection(null)
    I.__resetApiproxyCache()
  }
})

test('0.3 进程内 /api：共享 handler 抛错时 fail-closed 并保留原始错误信息', async () => {
  const connection = {
    browserPeer: ownerPeer(),
    createSharedFetchHandler: () => ({
      fetch: async () => { throw new Error('gateway exploded') },
    }),
  }
  I.__resetApiproxyCache()
  I.__setConnection(connection)
  try {
    await assert.rejects(() => I.apiproxy('session/create', {}), /apiproxy session\/create 失败: gateway exploded/)
  } finally {
    I.__setConnection(null)
    I.__resetApiproxyCache()
  }
})

test('0.3 进程内 /api：宿主无任何认证通道时 fail-closed 且错误信息清晰', async () => {
  const realFetch = globalThis.fetch
  let calls = 0
  globalThis.fetch = async () => { calls += 1; return { status: 401, headers: {}, json: async () => ({}) } }
  I.__resetApiproxyCache()
  I.__setConnection(null)
  try {
    await assert.rejects(() => I.apiproxy('session/create', {}),
      /无 connection\.createSharedFetchHandler.*也无 connection\.authenticatedUrl.*无可用认证通道/)
    assert.equal(calls, 1, '无 cookie 先试一次 HTTP，拿到 401 后 fail-closed')
    // 旧宿主有 authenticatedUrl 但铸不到 cookie 时，提示走旧路径失败
    I.__resetApiproxyCache()
    I.__setConnection({ authenticatedUrl: () => { throw new Error('nope') } })
    await assert.rejects(() => I.apiproxy('session/create', {}), /无法铸造 BrowserAuth cookie/)
  } finally {
    I.__setConnection(null)
    I.__resetApiproxyCache()
    globalThis.fetch = realFetch
  }
})
