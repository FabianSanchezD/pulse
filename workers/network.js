// Pulse networking. Runs in the Bare worker, never in the foreground CLI.
//
// This module knows how to move signed Pulse events between peers. It does not
// know how identities are generated or stored: it is handed a ready `identity`
// and only ever calls `sign()` on it. See lib/identity.js and lib/protocol.js.

const ReadyResource = require('ready-resource')
const Protomux = require('protomux')
const c = require('compact-encoding')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const protocol = require('../lib/protocol.js')
const { fingerprint, label } = require('../lib/identity.js')

// One fixed development Space for this milestone. Every Pulse instance hashes
// the same string, so every instance derives the same 32-byte topic without any
// coordination. blake2b via hypercore-crypto (sodium-universal) is the
// Bare-compatible hash in this ecosystem -- node's `crypto` is not available.
//
// Bumped to v2 to abandon a topic that had accumulated ~12 stale announcements
// from processes that exited without unannouncing. Peers looking that topic up
// spent every connection attempt dialling dead addresses and never found each
// other. The leak itself is fixed in app.js/workers/main.js; this just gets us
// off the polluted topic rather than waiting out its DHT expiry.
const DEV_SPACE = 'pulse-dev-space-v2'

function deriveTopic(name) {
  return crypto.hash(b4a.from(name))
}

// Short id for a *transport* connection, derived from the noise key. Distinct
// from a Pulse fingerprint, which is derived from a Pulse identity key: one
// identifies a socket, the other identifies a person.
function connectionId(publicKey) {
  return b4a.toString(publicKey, 'hex').slice(0, 6)
}

module.exports = class PulseNetwork extends ReadyResource {
  constructor({ swarm, identity, space = DEV_SPACE }) {
    super()

    this.swarm = swarm
    this.identity = identity
    this.space = space
    this.topic = deriveTopic(space)
    this.discovery = null

    // connectionId -> { connection, channel, message, identity }
    //
    // `identity` starts null and is filled in by a verified `peer:hello`. This
    // is the connection -> Pulse identity mapping for this milestone: purely
    // in-memory, gone when the process exits, and not yet social presence.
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

  // A single swarm is shared with the Pear updater, which runs hypercore
  // replication over the same sockets. Rather than fight over the raw stream we
  // open our own protomux channel: protomux is message-oriented, so one
  // `onmessage` is exactly one Pulse event -- no manual framing, and no
  // assumption that a `data` chunk is a whole message.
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

  // Builds, signs and returns an event. Signing happens here and nowhere else,
  // so there is exactly one code path that can put our key behind a claim.
  _sign(type, payload) {
    const built = protocol.buildEvent({
      type,
      author: this.identity.publicKeyHex,
      payload
    })

    if (built.ok === false) return built

    return {
      ok: true,
      event: protocol.signEvent(built.event, (bytes) => this.identity.sign(bytes))
    }
  }

  _sendTo(peer, type, payload) {
    const signed = this._sign(type, payload)
    if (signed.ok === false) return signed

    try {
      peer.message.send(signed.event)
    } catch {
      return { ok: false, reason: 'send-failed' }
    }

    return signed
  }

  _broadcast(type, payload) {
    if (this.closing !== null || this.closed) return { ok: false, reason: 'closed', sent: 0 }

    const signed = this._sign(type, payload)
    if (signed.ok === false) return { ...signed, sent: 0 }

    let sent = 0
    for (const peer of this.peers.values()) {
      try {
        peer.message.send(signed.event)
        sent++
      } catch {
        // A peer whose socket died mid-send is removed by its own close handler.
      }
    }

    return { ok: true, event: signed.event, sent }
  }

  // Dev post command. Ephemeral by design: nothing is persisted this milestone.
  post(text) {
    return this._broadcast('post:create', { text })
  }

  reply(parentId, text) {
    return this._broadcast('post:reply', { parentId, text })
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

    if (event.type === 'peer:hello') {
      this._identifyPeer(id, peer, event)
      return
    }

    // A verified signature proves the author signed the event; it does not
    // prove the author is who is on the other end of this socket. Until we have
    // replication there is no legitimate reason for those to differ, so a post
    // from anyone other than this connection's introduced identity is dropped.
    if (peer.identity === null) {
      this.emit('invalid-event', { peer: id, reason: 'no-hello-yet' })
      return
    }

    if (peer.identity.publicKey !== event.author) {
      this.emit('invalid-event', { peer: id, reason: 'author-mismatch' })
      return
    }

    this.emit('event', {
      peer: id,
      kind: event.type,
      id: event.id,
      createdAt: event.createdAt,
      author: event.author,
      fingerprint: peer.identity.fingerprint,
      displayName: peer.identity.displayName,
      label: peer.identity.label,
      parentId: event.payload.parentId ?? null,
      text: event.payload.text
    })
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

module.exports.DEV_SPACE = DEV_SPACE
module.exports.deriveTopic = deriveTopic
module.exports.connectionId = connectionId
