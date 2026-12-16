import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test, { mock } from 'node:test'
import { apply, inject } from '../../src/index.js'

test('plugin declares the service dependencies it actually consumes', () => {
  assert.ok(inject.includes('settings'), 'settings is a real hard dependency for live config')
  assert.ok(inject.includes('sessions'), 'sessions events drive the whole companion feature')
})

test('package metadata exposes the DSH web client bundle', () => {
  const require = createRequire(import.meta.url)
  const metadata = require('agent-dafeiyu/package.json')
  assert.equal(metadata.exports['./client'], './src/dsh/client.js')
  assert.equal(metadata.dsh.client.platform, 'web')
  assert.deepEqual(metadata.bundleDependencies, [
    '@deepseek-ai/cosmokit',
    '@deepseek-ai/schemastery',
    '@standard-schema/spec',
  ])
})

test('activation failure degrades to a disabled pet instead of failing the host', () => {
  const errors = []
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error(message) { errors.push(message) } },
    settings: { register: () => { throw new Error('host settings API changed') } },
  }
  assert.doesNotThrow(() => apply(ctx, { desktopMode: 'standalone' }))
  assert.ok(errors.some((message) => message.includes('failed to activate')))
})

async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error('timed out waiting for plugin integration condition')
}

// Checks protocol semantics (message kind) rather than JSON whitespace, so
// both the Swift and Python helpers pass regardless of serializer formatting.
async function eventLogHasKind(eventLog, kind) {
  try {
    const lines = (await readFile(eventLog, 'utf8')).trim().split(/\r?\n/).filter(Boolean)
    return lines.some((line) => {
      try {
        return JSON.parse(line).kind === kind
      } catch {
        return false
      }
    })
  } catch {
    return false
  }
}

test('plugin forwards DSH-shaped session events and owns helper shutdown', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-dafeiyu-plugin-'))
  const eventLog = join(directory, 'events.jsonl')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const listeners = new Map()
  let dispose
  const ctx = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(name, callback) {
      listeners.set(name, callback)
    },
    effect(setup) {
      dispose = setup()
    },
  }

  apply(ctx, { desktopMode: 'standalone', balanceEnabled: false, helper: { headless: true, eventLog, logFile: null, tempDirectory: null } })
  const session = { header: { id: 'phase0-real-shape' } }
  listeners.get('session/event')(session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  listeners.get('session/event')(session, {
    type: 'tool/call',
    seq: 2,
    data: { callId: 'call-1', name: 'web_search' },
  })
  listeners.get('session/event')(session, {
    type: 'turn/end',
    seq: 3,
    data: { turn: 1, reason: { kind: 'completed' } },
  })
  dispose()

  await waitFor(async () => {
    return eventLogHasKind(eventLog, 'shutdown')
  })

  const messages = (await readFile(eventLog, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  // The director also sends `play` as it chooses clips; protocol semantics are
  // what this test owns, so assert the state sequence without pinning where
  // playback messages are interleaved.
  const kinds = messages.map((message) => message.kind).filter((kind) => kind !== 'play')
  assert.deepEqual(kinds, [
    'hello',
    'tasks',
    'state',
    'state',
    'state',
    'pulse',
    'shutdown',
  ])
  assert.equal(messages.filter((message) => message.kind === 'play').length, 4)
  assert.deepEqual(messages.map((message) => message.state).filter(Boolean), [
    'IDLE',
    'IDLE',
    'THINKING',
    'WORKING',
    'SUCCESS',
  ])
})

test('live settings keep the active project state without restarting the helper', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-dafeiyu-live-settings-'))
  const eventLog = join(directory, 'events.jsonl')
  t.after(() => rm(directory, { recursive: true, force: true }))
  const listeners = new Map()
  let dispose
  let settingsListener
  let settingsValue = {
    enabled: true,
    scale: 1,
    bubbleScale: 1,
    activityLevel: 'normal',
    reducedMotion: false,
    soundEnabled: true,
    includeSubagents: false,
  }
  const settings = {
    get: () => ({ ...settingsValue }),
    watch(callback) {
      settingsListener = callback
      return () => { settingsListener = undefined }
    },
  }
  const ctx = {
    settings: { register: () => settings },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(name, callback) {
      listeners.set(name, callback)
    },
    effect(setup) {
      dispose = setup()
    },
  }

  apply(ctx, { desktopMode: 'standalone', helper: { headless: true, eventLog, logFile: null, tempDirectory: null } })
  const activeSession = { header: { id: 'live-settings', cwd: 'D:\\work\\active-project' } }
  listeners.get('session/event')(activeSession, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  listeners.get('session/event')(activeSession, {
    type: 'todo/write',
    seq: 2,
    data: { todos: [{ content: '继续保留这个任务', status: 'in_progress' }] },
  })
  settingsValue = { ...settingsValue, scale: 0.9, bubbleScale: 0.8, soundEnabled: false }
  settingsListener(settingsValue)
  listeners.get('session/event')(activeSession, {
    type: 'tool/call',
    seq: 3,
    data: { callId: 'edit-after-settings', name: 'apply_patch' },
  })
  dispose()

  await waitFor(async () => {
    return eventLogHasKind(eventLog, 'shutdown')
  })

  const messages = (await readFile(eventLog, 'utf8')).trim().split(/\r?\n/).map(JSON.parse)
  assert.equal(messages.filter((message) => message.kind === 'hello').length, 1)
  assert.equal(messages.filter((message) => message.kind === 'config').length, 1)
  assert.equal(messages.find((message) => message.kind === 'config').soundEnabled, false)
  const working = messages.findLast((message) => message.state === 'WORKING')
  assert.equal(working.project, 'active-project')
  assert.equal(working.task, '继续保留这个任务')
})

test('helper context-menu changes persist through the DSH settings service', async () => {
  const fixture = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'settings-helper.js')
  const listeners = new Map()
  let dispose
  let settingsListener
  let persisted
  let settingsValue = {
    enabled: true,
    scale: 1,
    bubbleScale: 1,
    activityLevel: 'normal',
    reducedMotion: false,
    soundEnabled: true,
    bubbleMode: 'always',
    bubbleStates: ['SUCCESS', 'ERROR', 'WAITING'],
    includeSubagents: false,
  }
  const settings = {
    get: () => ({ ...settingsValue }),
    watch(callback) {
      settingsListener = callback
      return () => { settingsListener = undefined }
    },
    async update(patch) {
      persisted = patch
      settingsValue = { ...settingsValue, ...patch }
      settingsListener?.({ ...settingsValue })
    },
  }
  const ctx = {
    settings: { register: () => settings },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(name, callback) {
      listeners.set(name, callback)
    },
    effect(setup) {
      dispose = setup()
    },
  }

  apply(ctx, {
    desktopMode: 'standalone',
    helper: {
      command: process.execPath,
      args: [fixture],
      headless: false,
      heartbeatMs: 0,
    },
  })
  await waitFor(() => persisted !== undefined)
  assert.deepEqual(persisted, {
    scale: 0.6,
    bubbleScale: 0.9,
    reducedMotion: true,
  })
  assert.equal(settingsValue.scale, 0.6)
  assert.equal(settingsValue.bubbleScale, 0.9)
  assert.equal(settingsValue.reducedMotion, true)
  dispose()
})

function readMessages(eventLog) {
  return readFile(eventLog, 'utf8').catch((error) => {
    if (error.code === 'ENOENT') return ''
    throw error
  }).then((text) => text.trim().split(/\r?\n/).filter(Boolean).map((line) => {
    try {
      return JSON.parse(line)
    } catch {
      return undefined
    }
  }).filter(Boolean))
}

test('DSH plugin expires a failed turn after 15 minutes without another event', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-dafeiyu-plugin-sweep-'))
  const eventLog = join(directory, 'events.jsonl')
  const realNow = Date.now.bind(Date)
  const waitForReal = async (predicate, timeoutMs = 5000) => {
    const deadline = realNow() + timeoutMs
    while (realNow() < deadline) {
      if (await predicate()) return
      // Keep real time for the wait itself: Date is mocked in this test.
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('timed out waiting for plugin integration condition')
  }
  const listeners = new Map()
  const live = new Map()
  let dispose
  let disposed = false
  let registeredSweep = false
  t.after(async () => {
    if (!disposed) dispose?.()
    mock.timers.reset()
    await rm(directory, { recursive: true, force: true })
  })
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: realNow() })
  const setIntervalSpy = mock.method(globalThis, 'setInterval')
  const ctx = {
    sessions: { get: (id) => live.get(id) },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(name, callback) {
      listeners.set(name, callback)
    },
    effect(setup) {
      dispose = setup()
    },
  }
  const session = { header: { id: 'failed-session', cwd: 'D:\\work\\project' } }
  live.set(session.header.id, session)
  apply(ctx, {
    desktopMode: 'standalone',
    balanceEnabled: false,
    helper: { headless: true, eventLog, logFile: null, tempDirectory: null, heartbeatMs: 0 },
  })
  // The sweep must be a real periodic task, not only a public reducer method
  // that this host never calls.
  for (const call of setIntervalSpy.mock.calls) {
    if (call.arguments[1] === 60_000) registeredSweep = true
  }
  setIntervalSpy.mock.restore()
  assert.equal(registeredSweep, true, 'the plugin registers its reducer sweep')

  listeners.get('session/event')(session, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  listeners.get('session/event')(session, {
    type: 'turn/end',
    seq: 3,
    data: { turn: 1, reason: { kind: 'error', error: { code: 'INVALID_REQUEST', message: 'unsupported reasoning_effort' } } },
  })
  await waitForReal(async () => (await readMessages(eventLog)).some((message) => message.kind === 'state' && message.state === 'ERROR'))
  const failedState = (await readMessages(eventLog)).findLast((message) => message.kind === 'state' && message.state === 'ERROR')
  assert.equal(failedState.message, '任务好像遇到一点问题呢')
  assert.equal(failedState.stage, '需要处理')

  // TTL is strictly longer than 15 minutes of silence; the 15-minute tick is
  // not enough, the next one is.
  mock.timers.tick(15 * 60_000)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal((await readMessages(eventLog)).some((message) => message.kind === 'state' && message.phase === 'expired'), false)

  mock.timers.tick(60_000)
  await waitForReal(async () => (await readMessages(eventLog)).some((message) => message.kind === 'state' && message.phase === 'expired'))
  const expired = (await readMessages(eventLog)).findLast((message) => message.kind === 'state' && message.phase === 'expired')
  assert.equal(expired.state, 'IDLE')
  assert.equal(expired.sessionId, 'failed-session')

  dispose()
  disposed = true
  await waitForReal(async () => (await readMessages(eventLog)).some((message) => message.kind === 'shutdown'))
  const statesAfterDispose = (await readMessages(eventLog)).filter((message) => message.kind === 'state').length
  mock.timers.tick(2 * 60_000)
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal((await readMessages(eventLog)).filter((message) => message.kind === 'state').length, statesAfterDispose, 'disposal stops the sweep')
})

test('DSH plugin sweep drops a closed session instead of showing its last error', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-dafeiyu-plugin-closed-'))
  const eventLog = join(directory, 'events.jsonl')
  const realNow = Date.now.bind(Date)
  const waitForReal = async (predicate, timeoutMs = 5000) => {
    const deadline = realNow() + timeoutMs
    while (realNow() < deadline) {
      if (await predicate()) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    throw new Error('timed out waiting for plugin integration condition')
  }
  const listeners = new Map()
  const live = new Map()
  let dispose
  let disposed = false
  t.after(async () => {
    if (!disposed) dispose?.()
    mock.timers.reset()
    await rm(directory, { recursive: true, force: true })
  })
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: realNow() })
  const ctx = {
    sessions: { get: (id) => live.get(id) },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(name, callback) {
      listeners.set(name, callback)
    },
    effect(setup) {
      dispose = setup()
    },
  }
  const closed = { header: { id: 'closed-session', cwd: 'D:\\work\\old' } }
  const running = { header: { id: 'running-session', cwd: 'D:\\work\\current' } }
  live.set(closed.header.id, closed)
  live.set(running.header.id, running)
  apply(ctx, {
    desktopMode: 'standalone',
    balanceEnabled: false,
    helper: { headless: true, eventLog, logFile: null, tempDirectory: null, heartbeatMs: 0 },
  })
  listeners.get('session/event')(closed, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  listeners.get('session/event')(closed, { type: 'turn/end', seq: 2, data: { turn: 1, reason: { kind: 'error' } } })
  listeners.get('session/event')(running, { type: 'turn/start', seq: 1, data: { turn: 1 } })
  await waitForReal(async () => (await readMessages(eventLog)).some((message) => message.kind === 'state' && message.state === 'ERROR'))
  assert.ok((await readMessages(eventLog)).some((message) => message.kind === 'tasks' && message.tasks.some((task) => task.sessionId === 'closed-session')))

  // No session/disposed was observed for it, yet the host store says the
  // session is gone. One sweep (well before the error TTL) must clear it.
  live.delete(closed.header.id)
  mock.timers.tick(60_000)
  await waitForReal(async () => {
    const latestState = (await readMessages(eventLog)).findLast((message) => message.kind === 'state')
    return latestState?.state === 'THINKING' && latestState.sessionId === 'running-session'
  })
  const messages = await readMessages(eventLog)
  const latestTasks = messages.findLast((message) => message.kind === 'tasks')
  assert.equal(latestTasks.tasks.some((task) => task.sessionId === 'closed-session'), false)
  dispose()
  disposed = true
  await waitForReal(async () => (await readMessages(eventLog)).some((message) => message.kind === 'shutdown'))
})
