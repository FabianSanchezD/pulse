// Pulse worker. Owns all networking and storage; the foreground CLI owns none.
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

const nick = argv(6) || 'pulse'

const pipe = new FramedStream(Bare.IPC)
const store = new Corestore(path.join(updaterConfig.dir, 'pear-runtime', 'corestore'))
const swarm = new Hyperswarm()
const pear = new PearRuntime({ ...updaterConfig, swarm, store })

const send = (message) => pipe.write(JSON.stringify(message))

/* -------------------------------------------------------------- updater --- */

pear.updater.on('error', (err) => send({ type: 'LOG', text: `[updater] ${err.message}` }))

if (updaterConfig.updates !== false) {
  swarm.on('connection', (connection) => store.replicate(connection))
  swarm.join(pear.updater.drive.core.discoveryKey, {
    client: true,
    server: false
  })
}

pear.updater.on('updating', () => pipe.write('updating'))
pear.updater.on('updated', () => pipe.write('updated'))

/* ---------------------------------------------------------------- pulse --- */

const network = new PulseNetwork({ swarm, nick })

network.on('joined', ({ space, topic }) =>
  send({ type: 'NETWORK_READY', space, topic, storage: pear.storage })
)
network.on('peer-connected', ({ id, peers }) => send({ type: 'PEER_CONNECTED', id, peers }))
network.on('peer-disconnected', ({ id, peers }) => send({ type: 'PEER_DISCONNECTED', id, peers }))
network.on('event', (event) => send({ ...event, type: 'PULSE_EVENT' }))
network.on('invalid-event', ({ id }) =>
  send({ type: 'LOG', text: `[network] dropped malformed event from ${id}` })
)
network.on('error', (err) => send({ type: 'LOG', text: `[network] ${err.message}` }))

network.ready().catch((err) => send({ type: 'LOG', text: `[network] join failed: ${err.message}` }))

/* ------------------------------------------------------------------ ipc --- */

pipe.on('data', async (data) => {
  const raw = data.toString()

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

  if (message.type === 'DEV_BROADCAST') {
    const sent = network.broadcast(message.text)
    send({ type: 'BROADCAST_SENT', sent, text: message.text })
  }
})

/* ------------------------------------------------------------- shutdown --- */

// Order matters: leave the topic and drop peer sockets before tearing the swarm
// down, so we never leave an announcement pointing at a dead process.
goodbye(async () => {
  await network.close()
  await swarm.destroy()
  await pear.close()
  await store.close()
})
