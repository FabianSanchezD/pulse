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
const PulsePresence = require('./network.js')
const PulseSpace = require('./space.js')

// Mobile does not put the executable path (argv[0]) and worker entry (argv[1])
// in the worker's argv, so config indices shift.
const argv = (index) => Bare.argv[index + (isBareKit ? 0 : 2)]

// pear-runtime-updater picks a random delay up to this value before acting on a
// release that lands while Pulse is already running. (A release found during the
// first 60s after boot is taken immediately, and so is one already published when
// we start.) The library default is one hour, which is right for a long-lived
// desktop app and useless in a room where everyone updates at once.
const UPDATE_DELAY = 30_000

// `updating-delta` fires once per mirrored entry; forwarding every one would turn
// the status strip into a progress spammer, so it is sampled at this interval.
const UPDATE_DELTA_INTERVAL = 1000

const updaterConfig = {
  updates: argv(0) !== 'false',
  version: argv(1),
  upgrade: argv(2),
  name: argv(3),
  dir: argv(4) || dir.persistent(),
  app: argv(5),
  delay: UPDATE_DELAY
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

// Application update state, mapped from the real pear-runtime-updater event
// surface -- `update-scheduled`, `updating`, `updating-delta`, `updated`, `error`
// -- onto Pulse's own IPC vocabulary. No event here is invented, and none of it
// touches the social protocol: a release is a fact about this installation, not
// about the Space.
//
// The plain-string `updating`/`updated` writes below are a separate concern. They
// are the applyUpdate handshake the foreground drives, and they stay as they are.
// Remembered as well as sent, because the foreground can ask for a snapshot at
// any time -- including after a repaint that lost the transient message -- and
// "an update is waiting" is state, not just an event that happened once.
let lastUpdate = null

const sendUpdate = (state, extra = {}) => {
  lastUpdate = { state, ...extra }
  send({ type: 'UPDATE', ...lastUpdate })
}

let deltas = 0
let lastDelta = 0

pear.updater.on('error', (err) => sendUpdate('ERROR', { message: err.message }))

// One replication hookup for the whole root store, covering the updater drive
// and every core in the Space's namespace. Corestore multiplexes them onto the
// one socket, so this must happen exactly once per connection.
//
// Connections are remembered because the Space is not open yet during the
// first-run display name prompt, and a peer that connected in the meantime
// still needs its wakeup stream registered.
const connections = new Set()

swarm.on('connection', (connection) => {
  store.replicate(connection)

  connections.add(connection)
  connection.on('close', () => connections.delete(connection))

  if (space !== null) space.addStream(connection)
})

if (updaterConfig.updates !== false) {
  swarm.join(pear.updater.drive.core.discoveryKey, {
    client: true,
    server: false
  })
}

pear.updater.on('update-scheduled', (delay) => sendUpdate('SCHEDULED', { delay }))

// `updating` fires only after the updater has compared manifests and found a
// strictly newer version, so it is both "available" and "started downloading".
pear.updater.on('updating', () => {
  deltas = 0
  lastDelta = 0
  sendUpdate('AVAILABLE')
  sendUpdate('DOWNLOADING', { files: 0 })
  pipe.write('updating')
})

pear.updater.on('updating-delta', () => {
  deltas++

  const now = Date.now()
  if (now - lastDelta < UPDATE_DELTA_INTERVAL) return
  lastDelta = now

  sendUpdate('DOWNLOADING', { files: deltas })
})

// Downloaded and staged into pear-runtime/next, but not yet swapped in.
pear.updater.on('updated', () => {
  sendUpdate('READY', { version: pear.updater.nextVersion })
  pipe.write('updated')
})

/* ------------------------------------------------------------- identity --- */

// The identity lives next to the rest of the application's persistent state, so
// it survives a process restart, an application restart and an OTA update --
// the updater swaps the binary, never the storage directory.
const storageDir = updaterConfig.dir

let identity = null
let space = null
let presence = null

async function bootIdentity() {
  if (resetRequested) {
    const removed = await identityStore.resetIdentity(storageDir)
    log(removed ? '[identity] previous identity deleted' : '[identity] nothing to reset')
  }

  identity = await identityStore.loadIdentity(storageDir)

  if (identity === null && requestedName !== '') {
    identity = await identityStore.createIdentity(storageDir, requestedName)
    send({ type: 'IDENTITY_READY', identity: identity.getPublicIdentity(), created: true })
    await startSpace()
    return
  }

  if (identity === null) {
    // First run with no `--name`: ask the foreground to prompt. Networking does
    // not start until we have a key, because every event we send is signed.
    send({ type: 'IDENTITY_REQUIRED', storage: identityStore.identityFile(storageDir) })
    return
  }

  send({ type: 'IDENTITY_READY', identity: identity.getPublicIdentity(), created: false })
  await startSpace()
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

  await startSpace()
}

/* ---------------------------------------------------------------- pulse --- */

// Storage first, then networking. The Space must be able to materialize its
// feed from disk before a single peer is allowed to connect, so that a restart
// shows history immediately instead of waiting for the swarm.
async function startSpace() {
  space = new PulseSpace({ store, identity })

  space.on('error', (err) => log(`[space] ${err.message}`))
  space.on('warning', (err) => log(`[space] ${err.message}`))

  // Autobase reorders and reapplies blocks as causal information arrives, so
  // the only honest signal is "it changed" -- the foreground re-reads the feed
  // rather than trying to patch a list it does not own.
  space.on('feed-update', () => {
    sendFeed().catch((err) => log(`[space] ${err.message}`))
  })

  await space.ready()

  // Anything that connected while we were still booting.
  for (const connection of connections) space.addStream(connection)

  send({
    type: 'READY',
    identity: identity.getPublicIdentity(),
    space: { name: space.name, id: space.shortId, writerKey: space.writerKey },
    storage: storageDir
  })

  await sendFeed()
  await startPresence()
}

async function startPresence() {
  presence = new PulsePresence({
    swarm,
    identity,
    topic: space.topic,
    space: space.name
  })

  // The granular events stay: they are what the debug log is written from, and
  // they say things a count cannot ("marco left"). The foreground renders from
  // PEERS_UPDATED instead, so a peer arriving is one snapshot rather than three
  // events the UI has to reassemble in the right order.
  presence.on('peer-connected', ({ peer, peers }) => send({ type: 'PEER_CONNECTED', peer, peers }))
  presence.on('peer-identified', (info) => send({ type: 'PEER_IDENTIFIED', ...info }))
  presence.on('peer-disconnected', (info) => send({ type: 'PEER_DISCONNECTED', ...info }))

  presence.on('presence', () => sendPresence())

  // Concise, rate-free warning. The peer is identified by its connection id, so
  // a noisy peer is attributable without echoing anything it sent us.
  presence.on('invalid-event', ({ peer, reason, detail }) =>
    log(`[presence] dropped event from ${peer}: ${reason}${detail ? ` (${detail})` : ''}`)
  )
  presence.on('error', (err) => log(`[presence] ${err.message}`))

  await presence.ready()
  sendPresence()
}

/* ------------------------------------------------------------- presence --- */

// Network state, stated precisely.
//
// None of these three says anything about whether the machine has internet: we
// do not know that and must not imply it. What we know is how much of the Pulse
// network we can currently see.
//
//   LOCAL      not announced on the topic yet. Nothing has been looked for.
//   SEARCHING  announced, and nobody has introduced themselves. Normal when you
//              are the first person in the room, and it is not an error.
//   P2P        at least one authenticated peer.
//
// Note this keys off *identified* peers, not open sockets. A socket to someone
// who has not completed a signed `peer:hello` is not a peer we can name, and
// counting it would make the number jump and then jump back.
function networkState() {
  if (presence === null || presence.joined === false) return 'LOCAL'
  if (presence.peopleCount > 0) return 'P2P'
  return 'SEARCHING'
}

// Presence and network status travel together because they are derived from the
// same thing, and sending them separately would let the UI paint a frame where
// the count and the label disagree.
let lastNetwork = null

function sendPresence() {
  if (presence === null) return

  const network = networkState()

  send({
    type: 'PEERS_UPDATED',
    peers: presence.people,
    connections: presence.peerCount
  })

  if (network === lastNetwork) return
  lastNetwork = network
  send({ type: 'NETWORK_STATUS', network })
}

// The materialized feed is the only shape the foreground ever sees. No Autobase,
// no Hypercore, no Hyperbee.
async function sendFeed() {
  if (space === null) return
  send({ type: 'FEED_UPDATED', feed: await space.getFeed() })
}

// Everything the foreground needs to draw a complete screen, in one message.
//
// This exists so the UI has no accumulated state it depends on: it can throw its
// projection away -- on a resize, after an error, on a whim -- ask for this, and
// be correct again. Which is also the property that keeps the boundary honest,
// because a UI that can always re-derive never has a reason to patch its own copy
// of the feed.
async function sendState() {
  send({
    type: 'STATE',
    identity: identity === null ? null : identity.getPublicIdentity(),
    space:
      space === null ? null : { name: space.name, id: space.shortId, writerKey: space.writerKey },
    posts: space === null ? [] : await space.getFeed(),
    peers: presence === null ? [] : presence.people,
    connections: presence === null ? 0 : presence.peerCount,
    network: networkState(),
    update: lastUpdate,
    storage: storageDir
  })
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
    // The version has to be read before applyUpdate(), which clears `next` once
    // the binary is swapped.
    const version = pear.updater.nextVersion

    try {
      await pear.ready()
      await pear.updater.applyUpdate()
    } catch (err) {
      sendUpdate('ERROR', { message: err.message })
      return
    }

    pipe.write('pear:updateApplied')
    sendUpdate('APPLIED', { version })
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
    // Answers the first-run display name prompt. `INIT` in the contract is
    // implicit: the worker starts booting the moment it is spawned, and the
    // foreground is told with READY.
    case 'IDENTITY_CREATE':
      await createIdentity(message.displayName)
      break

    case 'CREATE_POST':
      await write(() => space.post(message.text))
      break

    case 'CREATE_REPLY':
      await write(() => space.reply(message.parentId, message.text))
      break

    case 'GET_FEED':
      await sendFeed()
      break

    case 'GET_STATE':
      await sendState()
      break
  }
}

// A write is local and synchronous from the user's point of view: it lands in
// this device's Autobase writer core and the view updates, whether or not any
// peer is currently connected. Replication is somebody else's problem, later.
//
// Autobase emits `update` after applying, which is what actually pushes the new
// FEED_UPDATED -- so the happy path deliberately sends nothing here.
async function write(op) {
  if (space === null) {
    send({ type: 'ERROR', reason: 'space-not-ready' })
    return
  }

  const result = await op()

  if (result.ok === false) {
    send({ type: 'ERROR', reason: result.reason, detail: result.detail ?? null })
    return
  }

  // The view is rebuilt from the log, so a write that applied is already
  // reflected. This covers the case where `apply` had nothing new to emit.
  await sendFeed()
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
      // Presence first: it leaves the DHT topic, so we stop being announced
      // before the sockets go. Then the Space, so no apply is mid-flight when
      // the store closes underneath it.
      if (presence !== null) await presence.close()
      if (space !== null) await space.close()
      await swarm.destroy()
      await pear.close()
      await store.close()
    })()
  }

  return teardown
}

goodbye(shutdown)

bootIdentity().catch((err) => log(`[identity] ${err.message}`))
