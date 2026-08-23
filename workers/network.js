// Pulse presence. Runs in the Bare worker, never in the foreground CLI.
//
// This module answers exactly one question: who is in the room right now. It
// does that over a protomux channel on the Space's Hyperswarm connections, and
// it keeps the answer in memory only.
//
// Social state -- posts and replies -- does NOT travel through here any more.
// It is appended to the Space's Autobase and replicated by Corestore over these
// same sockets. See workers/space.js.
//
// The split is deliberate. A post is persistent, replicated, signed history. A
// peer being online is a fact about a TCP connection that stops being true
// without anybody writing anything, so persisting it would only ever produce a
// feed full of ghosts.

const ReadyResource = require('ready-resource')
const Protomux = require('protomux')
const c = require('compact-encoding')
const b4a = require('b4a')

const protocol = require('../lib/protocol.js')
const { fingerprint, label } = require('../lib/names.js')

// Short id for a *transport* connection, derived from the noise key. Distinct
// from a Pulse fingerprint, which is derived from a Pulse identity key: one
// identifies a socket, the other identifies a person.
function connectionId(publicKey) {
  return b4a.toString(publicKey, 'hex').slice(0, 6)
}

module.exports = class PulsePresence extends ReadyResource {
  constructor({ swarm, identity, topic, space }) {
    super()

    this.swarm = swarm
    this.identity = identity
    this.topic = topic
    this.space = space
    this.discovery = null

    // connectionId -> { connection, channel, message, identity }
    //
    // `identity` starts null and is filled in by a verified `peer:hello`. Purely
    // in-memory: gone when the process exits, by design.
    this.peers = new Map()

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

  /* ---------------------------------------------------------- connections --- */

  // The socket is shared: the Pear updater and the Space's Corestore both run
  // hypercore replication over it. Rather than fight over the raw stream we open
  // our own protomux channel -- message-oriented, so one `onmessage` is exactly
  // one Pulse event, with no manual framing.
  _handleConnection(connection) {
    const id = connectionId(connection.remotePublicKey)
    const mux = Protomux.from(connection)

    if (mux.opened({ protocol: protocol.PROTOCOL_NAME })) return

    let message = null

    const channel = mux.createChannel({
      protocol: protocol.PROTOCOL_NAME,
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

    const peer = { connection, channel, message, identity: null }
    this.peers.set(id, peer)

    this.emit('peer-connected', { peer: id, peers: this.peerCount })

    // Introduce ourselves the moment the channel is live. The remote learns who
    // we are from a signed event, not from a self-asserted string.
    this._sendTo(peer, 'peer:hello', {
      displayName: this.identity.displayName,
      publicKey: this.identity.publicKeyHex
    })
  }

  _removePeer(id) {
    const peer = this.peers.get(id)
    if (peer === undefined) return

    this.peers.delete(id)
    this.emit('peer-disconnected', {
      peer: id,
      identity: peer.identity,
      peers: this.peerCount
    })
  }

  /* -------------------------------------------------------------- sending --- */

  _sendTo(peer, type, payload) {
    const built = protocol.buildEvent({
      type,
      author: this.identity.publicKeyHex,
      payload
    })

    if (built.ok === false) return built

    const event = protocol.signEvent(built.event, (bytes) => this.identity.sign(bytes))

    try {
      peer.message.send(event)
    } catch {
      return { ok: false, reason: 'send-failed' }
    }

    return { ok: true, event }
  }

  /* ------------------------------------------------------------- incoming --- */

  // Everything arriving here is untrusted. `parseEvent` does shape validation,
  // sanitisation and signature verification; a failure is dropped with a reason
  // and never throws, so a peer cannot take the worker down with bad bytes.
  _handleEvent(id, raw) {
    const peer = this.peers.get(id)
    if (peer === undefined) return

    const result = protocol.parseEvent(raw)

    if (result.ok === false) {
      this.emit('invalid-event', { peer: id, reason: result.reason, detail: result.detail })
      return
    }

    const event = result.event

    // This channel carries presence and nothing else. Posts arrive as Autobase
    // blocks, so a post offered here is either an old build or someone probing.
    if (event.type !== 'peer:hello') {
      this.emit('invalid-event', { peer: id, reason: 'unexpected-type', detail: event.type })
      return
    }

    this._identifyPeer(id, peer, event)
  }

  _identifyPeer(id, peer, event) {
    // `payload.publicKey === author` is enforced by the protocol, and the
    // signature is verified against `author`, so this is the peer's own key.
    const identity = {
      publicKey: event.author,
      displayName: event.payload.displayName,
      fingerprint: fingerprint(event.author),
      label: label(event.payload.displayName, event.author)
    }

    // Re-introducing under a different key on the same connection is not
    // something an honest peer does.
    if (peer.identity !== null && peer.identity.publicKey !== identity.publicKey) {
      this.emit('invalid-event', { peer: id, reason: 'identity-changed' })
      return
    }

    peer.identity = identity
    this.emit('peer-identified', { peer: id, identity, peers: this.peerCount })
  }
}

module.exports.connectionId = connectionId
