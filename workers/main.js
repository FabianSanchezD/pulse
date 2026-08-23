// Pulse worker. Owns all networking, storage and the secret key; the foreground
// CLI owns none of them.
//
// This started as `require('hello-pear-worker')` and is now inlined, because
// Pulse and the Pear updater must share a single Hyperswarm instance (one swarm
// per Pulse process) and the boilerplate did not expose its swarm.

const PearRuntime = require('pear-runtime')
const Hyperswarm = require('hyperswarm')
const Corestore = require('corestore')
const goodbye = require('graceful-goodbye')
const FramedStream = require('framed-stream')
const path = require('bare-path')
const dir = require('bare-storage')
const { isBareKit } = require('which-runtime')

const identityStore = require('../lib/identity.js')
const PulseNetwork = require('./network.js')

// Mobile does not put the executable path (argv[0]) and worker entry (argv[1])
// in the worker's argv, so config indices shift.
const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || dir.persistent(),
  app: argv(5)
}

// Display name requested on the command line (`--name fabian`). Only consulted
// when there is no identity on disk yet; it never renames an existing one.
const requestedName = argv(6) || ''
const resetRequested = argv(7) === 'reset'

const pipe = new FramedStream(Bare.IPC)
const store = new Corestore(path.join(updaterConfig.dir, 'pear-runtime', 'corestore'))
const swarm = new Hyperswarm()
const pear = new PearRuntime({ ...updaterConfig, swarm, store })

const send = (message) => pipe.write(JSON.stringify(message))
const log = (text) => send({ type: 'LOG', text })

/* -------------------------------------------------------------- updater --- */

pear.updater.on('error', (err) => log(`[updater] ${err.message}`))

if (updaterConfig.updates !== false) {
  swarm.on('connection', (connection) => store.replicate(connection))
  swarm.join(pear.updater.drive.core.discoveryKey, {
    client: true,
    server: false
  })
}

pear.updater.on('updating', () => pipe.write('updating'))
pear.updater.on('updated', () => pipe.write('updated'))

/* ------------------------------------------------------------- identity --- */

// The identity lives next to the rest of the application's persistent state, so
// it survives a process restart, an application restart and an OTA update --
// the updater swaps the binary, never the storage directory.
const storageDir = updaterConfig.dir

let identity = null
let network = null

async function bootIdentity() {
  if (resetRequested) {
    const removed = await identityStore.resetIdentity(storageDir)
    log(removed ? '[identity] previous identity deleted' : '[identity] nothing to reset')
  }

  identity = await identityStore.loadIdentity(storageDir)

  if (identity === null && requestedName !== '') {
    identity = await identityStore.createIdentity(storageDir, requestedName)
    send({ type: 'IDENTITY_READY', identity: identity.getPublicIdentity(), created: true })
    await startNetwork()
    return
  }

  if (identity === null) {
    // First run with no `--name`: ask the foreground to prompt. Networking does
    // not start until we have a key, because every event we send is signed.
    send({ type: 'IDENTITY_REQUIRED', storage: identityStore.identityFile(storageDir) })
    return
  }

  send({ type: 'IDENTITY_READY', identity: identity.getPublicIdentity(), created: false })
  await startNetwork()
}

async function createIdentity(displayName) {
  if (identity !== null) return

  const name = identityStore.validateDisplayName(displayName)
  if (name.ok === false) {
    send({ type: 'IDENTITY_REQUIRED', reason: name.reason })
    return
  }

  identity = await identityStore.createIdentity(storageDir, name.displayName)
  send({ type: 'IDENTITY_READY', identity: identity.getPublicIdentity(), created: true })

  await startNetwork()
}

/* ---------------------------------------------------------------- pulse --- */

async function startNetwork() {
  network = new PulseNetwork({ swarm, identity })

  network.on('joined', ({ space, topic }) =>
    send({ type: 'NETWORK_READY', space, topic, storage: pear.storage })
  )
  network.on('peer-connected', ({ peer, peers }) => send({ type: 'PEER_CONNECTED', peer, peers }))
  network.on('peer-identified', (info) => send({ type: 'PEER_IDENTIFIED', ...info }))
  network.on('peer-disconnected', (info) => send({ type: 'PEER_DISCONNECTED', ...info }))
  network.on('event', (event) => send({ ...event, type: 'PULSE_EVENT' }))

  // Concise, rate-free warning. The peer is identified by its connection id, so
  // a noisy peer is attributable without echoing anything it sent us.
  network.on('invalid-event', ({ peer, reason, detail }) =>
    log(`[network] dropped event from ${peer}: ${reason}${detail ? ` (${detail})` : ''}`)
  )
  network.on('error', (err) => log(`[network] ${err.message}`))

  await network.ready()
}

/* ------------------------------------------------------------------ ipc --- */

pipe.on('data', (data) => {
  handle(data).catch((err) => log(`[worker] ${err.message}`))
})

async function handle(data) {
  const raw = data.toString()

  // The foreground asks us to stand down and waits for the reply, so the swarm
  // gets to unannounce before the IPC pipe is destroyed under us.
  if (raw === 'pulse:shutdown') {
    try {
      await shutdown()
    } catch {}
    try {
      pipe.write('pulse:shutdownComplete')
    } catch {}
    return
  }

  if (raw === 'pear:applyUpdate') {
    await pear.ready()
    await pear.updater.applyUpdate()
    pipe.write('pear:updateApplied')
    return
  }

  let message = null
  try {
    message = JSON.parse(raw)
  } catch {
    return
  }

  if (message === null || typeof message !== 'object') return

  switch (message.type) {
    case 'IDENTITY_CREATE':
      await createIdentity(message.displayName)
      break

    case 'DEV_POST': {
      if (network === null) return
      const result = network.post(message.text)
      send({ type: 'POST_SENT', ...summarise(result) })
      break
    }

    case 'DEV_REPLY': {
      if (network === null) return
      const result = network.reply(message.parentId, message.text)
      send({ type: 'POST_SENT', ...summarise(result), reply: true })
      break
    }
  }
}

function summarise(result) {
  return {
    ok: result.ok,
    reason: result.reason ?? null,
    sent: result.sent ?? 0,
    id: result.event ? result.event.id : null,
    text: result.event ? result.event.payload.text : null
  }
}

/* ------------------------------------------------------------- shutdown --- */

// Order matters: leave the topic and drop peer sockets before tearing the swarm
// down, so we never leave an announcement pointing at a dead process.
//
// Idempotent, because two paths reach it: the foreground asking us to stand down
// over IPC, and `goodbye` when the worker is signalled directly. Whichever runs
// first owns the teardown; the other awaits the same promise.
let teardown = null

function shutdown() {
  if (teardown === null) {
    teardown = (async () => {
      if (network !== null) await network.close()
      await swarm.destroy()
      await pear.close()
      await store.close()
    })()
  }

  return teardown
}

goodbye(shutdown)

bootIdentity().catch((err) => log(`[identity] ${err.message}`))
