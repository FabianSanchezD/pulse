// A Pulse Space.
//
// For this milestone Pulse has exactly one Space, "General", and one Space is
// one Autobase. The interesting part is how every device agrees on *which*
// Autobase without a server, an invite or a founder.
//
// An Autobase is identified by its bootstrap core's public key. Normally the
// first peer creates that core, and everyone else has to be told its key out of
// band -- which is what pairing and invite flows exist to solve.
//
// Pulse instead derives the bootstrap keypair from the Space name, so every
// device computes the same 32-byte Space key from a string that is compiled
// into the binary. Nobody is the founder, there is nothing to exchange, and two
// devices that have never met cannot end up on two different "General"s.
//
// The secret half of that keypair is deliberately thrown away below and never
// reaches a Corestore. If it did, whichever peer held it would become the
// genesis writer and two of them appending would fork the core. Because no peer
// can write to it, the genesis core stays empty forever and every real device is
// a read-only member of the base that authorises itself per-block -- see
// lib/feed.js for how that works.

const crypto = require('hypercore-crypto')
const b4a = require('b4a')

// Bumping this abandons every Space derived from it, storage and topic
// included. It is the version of the *Space addressing scheme*, not of the wire
// protocol.
const SPACE_VERSION = 1

// Domain separated so a Space key can never collide with some other Pulse hash.
const GENESIS_DOMAIN = 'pulse:space:v' + SPACE_VERSION + ':'

// The single development Space. Deliberately not configurable yet: multi-space
// is explicitly out of scope for this milestone.
const SPACE_NAME = 'General'

// The Corestore namespace a Space's cores live under, so a future second Space
// cannot collide with this one's `local` writer core -- and neither can the
// Pear updater, which shares the root store.
function namespace(name = SPACE_NAME) {
  return GENESIS_DOMAIN + name
}

// The Space's Autobase bootstrap key. Public half only: see the note above.
function genesisKey(name = SPACE_NAME) {
  return crypto.keyPair(crypto.hash(b4a.from(GENESIS_DOMAIN + name, 'utf8'))).publicKey
}

// The Hyperswarm topic. Using the base's discovery key rather than an unrelated
// hash means discovery and replication are keyed on the same thing: any peer we
// meet on this topic is by definition a peer of this Autobase.
function topic(name = SPACE_NAME) {
  return crypto.discoveryKey(genesisKey(name))
}

// Short human-facing id, for the header line and for telling two builds apart.
function shortId(name = SPACE_NAME) {
  return b4a.toString(genesisKey(name), 'hex').slice(0, 12)
}

module.exports = {
  SPACE_VERSION,
  SPACE_NAME,
  GENESIS_DOMAIN,
  namespace,
  genesisKey,
  topic,
  shortId
}
