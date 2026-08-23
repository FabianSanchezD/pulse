// Pulse networking. Runs in the Bare worker, never in the foreground CLI.

const ReadyResource = require('ready-resource')
const Protomux = require('protomux')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const { PROTOCOL_NAME, createEvent, validateEvent } = require('./protocol.js')

// One fixed development Space for this milestone. Every Pulse instance hashes
// the same string, so every instance derives the same 32-byte topic without
// any coordination. blake2b via hypercore-crypto (sodium-universal) is the
// Bare-compatible hash in this ecosystem -- node's `crypto` is not available.
const DEV_SPACE = 'pulse-dev-space-v1'

function deriveTopic(name) {
  return crypto.hash(b4a.from(name))
}

// Short, human-readable peer fingerprint. Temporary: it is just the head of the
// noise public key, and will be replaced by a real Pulse identity later.
function fingerprint(publicKey) {
  return b4a.toString(publicKey, 'hex').slice(0, 6)
}

module.exports = class PulseNetwork extends ReadyResource {
  constructor({ swarm, nick, space = DEV_SPACE }) {
    super()

    this.swarm = swarm
    this.nick = nick
    this.space = space
    this.topic = deriveTopic(space)
    this.discovery = null

    // fingerprint -> { channel, message, connection }
    this.peers = new Map()

    this._seq = 0
    this._onconnection = this._handleConnection.bind(this)
  }

  get peerCount() {
    return this.peers.size
  }

  get topicHex() {
    return b4a.toString(this.topic, 'hex')
  }

  async _open() {
    this.swarm.on('connection', this._onconnection)

    // Both client and server: any two Pulse instances must be able to find each
    // other regardless of which started first or who is behind NAT.
    this.discovery = this.swarm.join(this.topic, { client: true, server: true })
    await this.discovery.flushed()

    this.emit('joined', { space: this.space, topic: this.topicHex })
  }

  async _close() {
    this.swarm.off('connection', this._onconnection)

    for (const peer of this.peers.values()) peer.connection.destroy()
    this.peers.clear()

    // Leave the topic explicitly so we stop being announced to the DHT before
    // the swarm itself goes away.
    await this.swarm.leave(this.topic)
    this.discovery = null
  }

  // A single swarm is shared with the Pear updater, which runs hypercore
  // replication over the same sockets. Rather than fight over the raw stream we
  // open our own protomux channel: protomux is message-oriented, so one
  // `onmessage` is exactly one Pulse event -- no manual framing, and no
  // assumption that a `data` chunk is a whole message.
  _handleConnection(connection) {
    const id = fingerprint(connection.remotePublicKey)
    const mux = Protomux.from(connection)

    if (mux.opened({ protocol: PROTOCOL_NAME })) return

    let message = null

    const channel = mux.createChannel({
      protocol: PROTOCOL_NAME,
      onopen: () => this._addPeer(id, connection, channel, message),
      onclose: () => this._removePeer(id)
    })

    // Remote already has this protocol open, or the mux is gone.
    if (channel === null) return

    message = channel.addMessage({
      encoding: c.json,
      onmessage: (event) => this._handleEvent(id, event)
    })

    channel.open()

    connection.on('error', () => {}) // swarm connections error on normal teardown
    connection.on('close', () => this._removePeer(id))
  }

  _addPeer(id, connection, channel, message) {
    if (this.peers.has(id)) return

    this.peers.set(id, { connection, channel, message })
    this.emit('peer-connected', { id, peers: this.peerCount })
  }

  _removePeer(id) {
    if (!this.peers.delete(id)) return

    this.emit('peer-disconnected', { id, peers: this.peerCount })
  }

  _handleEvent(id, raw) {
    const event = validateEvent(raw)
    if (event === null) {
      this.emit('invalid-event', { id })
      return
    }

    // `kind` not `type`: the IPC envelope owns `type`, and a collision here
    // would silently overwrite it when the worker spreads this object.
    this.emit('event', {
      peer: id,
      id: event.id,
      kind: event.type,
      from: typeof event.payload.nick === 'string' ? event.payload.nick : id,
      message: event.payload.message
    })
  }

  // Sends a `hello` event to every connected Pulse peer. Returns how many peers
  // it reached so the foreground can tell the user when nobody was listening.
  broadcast(text) {
    if (this.closing !== null || this.closed) return 0

    const event = createEvent('hello', { message: text, nick: this.nick }, this._nextId())

    let sent = 0
    for (const peer of this.peers.values()) {
      peer.message.send(event)
      sent++
    }

    return sent
  }

  _nextId() {
    return `${this.nick}-${++this._seq}`
  }
}

module.exports.DEV_SPACE = DEV_SPACE
module.exports.deriveTopic = deriveTopic
module.exports.fingerprint = fingerprint
