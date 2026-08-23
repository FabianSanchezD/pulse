// Pulse wire protocol, version 1.
//
// Three responsibilities, all of them pure and none of them networking:
//
//   1. build a well-formed, normalised event envelope
//   2. turn an envelope into the exact bytes that get signed
//   3. validate + verify anything that arrives from a remote peer
//
// Framing is NOT done here. Every Pulse event travels as one protomux message
// on a dedicated channel, so the transport already guarantees that one
// `onmessage` call is exactly one logical event. See workers/network.js.
//
// Everything below runs in Bare: no node:crypto, no Buffer globals, no
// TextEncoder assumptions. hypercore-crypto (sodium-universal) is the
// ed25519/blake2b implementation this ecosystem ships.

const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const PROTOCOL_VERSION = 1

// protomux channel name. Bumping the protocol version bumps this too, so two
// incompatible builds simply never open a channel with each other.
const PROTOCOL_NAME = 'pulse/1'

// Domain separation tag, prefixed to every signed payload so a Pulse signature
// can never be replayed as a signature over some other Pulse structure.
const SIGNING_DOMAIN = 'pulse:event:v1'

const LIMITS = {
  displayName: { min: 1, max: 32 },
  text: { min: 1, max: 500 }
}

// A raw string may be at most this multiple of its character limit before we
// stop even looking at it. Bounds the work a hostile peer can make us do
// sanitising a mostly-garbage string.
const RAW_SLACK = 8

// createdAt sanity window. Nothing predates Pulse, and nothing may claim to be
// meaningfully from the future -- which would let a peer pin itself to the top
// of any future (createdAt, id) ordering.
const MIN_CREATED_AT = Date.UTC(2020, 0, 1)
const MAX_CLOCK_SKEW = 24 * 60 * 60 * 1000

const HEX_ID = /^[0-9a-f]{32}$/ // 16 random bytes
const HEX_KEY = /^[0-9a-f]{64}$/ // ed25519 public key
const HEX_SIG = /^[0-9a-f]{128}$/ // ed25519 detached signature

/* ------------------------------------------------------------ event types --- */

// The field list is ordered, and that order IS the canonical signing order. One
// source of truth for "what does this payload look like" and "what bytes do we
// sign", so the two can never drift apart.
const TYPES = {
  'peer:hello': [
    { name: 'displayName', kind: 'text', ...LIMITS.displayName },
    { name: 'publicKey', kind: 'key', matchesAuthor: true }
  ],
  // Autobase membership wrapper. Binds a Pulse identity to the Autobase writer
  // core it appends from, so a valid event copied out of someone else's log
  // cannot be replayed from a different core. See lib/feed.js.
  'space:writer': [
    { name: 'writerKey', kind: 'key' },
    { name: 'displayName', kind: 'text', ...LIMITS.displayName }
  ],
  'post:create': [{ name: 'text', kind: 'text', ...LIMITS.text }],
  'post:reply': [
    { name: 'parentId', kind: 'id' },
    { name: 'text', kind: 'text', ...LIMITS.text }
  ]
}

const EVENT_TYPES = Object.keys(TYPES)

/* ---------------------------------------------------------- sanitisation --- */

// Anything a peer sends may end up on a terminal. Strip every code point that
// could move the cursor, set a colour, redefine the window title, or reorder
// the line visually: C0/C1 controls (ESC is \u001b), the invisible
// formatting block, bidi overrides, and unpaired surrogates.
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g
const INVISIBLE =
  /[\u00ad\u061c\u180e\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb]/g
const LONE_HIGH_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])/g
const LONE_LOW_SURROGATE = /(^|[^\ud800-\udbff])([\udc00-\udfff])/g

// Idempotent on purpose: senders sanitise before signing, receivers sanitise
// while normalising, and both must land on identical bytes or the signature
// would not verify.
function sanitizeText(value) {
  if (typeof value !== 'string') return ''

  return value
    .replace(/[\t\n\r]/g, ' ')
    .replace(CONTROL, '')
    .replace(INVISIBLE, '')
    .replace(LONE_HIGH_SURROGATE, '')
    .replace(LONE_LOW_SURROGATE, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

// "Characters" in the limits above means code points, so an emoji costs one.
function charLength(value) {
  return Array.from(value).length
}

/* --------------------------------------------------------------- helpers --- */

function randomId() {
  return b4a.toString(crypto.randomBytes(16), 'hex')
}

function fail(reason, detail) {
  return detail === undefined ? { ok: false, reason } : { ok: false, reason, detail }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && Array.isArray(value) === false
}

function toBytes(data) {
  return typeof data === 'string' ? b4a.from(data, 'utf8') : data
}

/* ------------------------------------------------------------ normalising --- */

// Validates one payload field and returns its canonical value. Unknown keys are
// never read, so they cannot influence the signature or reach the UI.
function normalizeField(field, payload, author) {
  const raw = payload[field.name]

  if (field.kind === 'text') {
    if (typeof raw !== 'string') return fail(field.name + ':not-a-string')
    if (raw.length > field.max * RAW_SLACK) return fail(field.name + ':absurdly-long')

    const text = sanitizeText(raw)
    const length = charLength(text)

    if (length < field.min) return fail(field.name + ':empty')
    if (length > field.max) return fail(field.name + ':too-long')

    return { ok: true, value: text }
  }

  if (field.kind === 'key') {
    if (typeof raw !== 'string' || HEX_KEY.test(raw) === false) {
      return fail(field.name + ':not-a-key')
    }
    if (field.matchesAuthor && raw !== author) return fail(field.name + ':author-mismatch')
    return { ok: true, value: raw }
  }

  if (field.kind === 'id') {
    if (typeof raw !== 'string' || HEX_ID.test(raw) === false) {
      return fail(field.name + ':not-an-id')
    }
    return { ok: true, value: raw }
  }

  return fail(field.name + ':unknown-field-kind')
}

function normalizePayload(type, payload, author) {
  if (isPlainObject(payload) === false) return fail('payload-not-an-object')

  const normalized = {}

  for (const field of TYPES[type]) {
    const result = normalizeField(field, payload, author)
    if (result.ok === false) return result
    normalized[field.name] = result.value
  }

  return { ok: true, payload: normalized }
}

/* --------------------------------------------------------------- signing --- */

// The signed bytes are built by hand, never by JSON.stringify: key order in a
// JSON object is an implementation detail, and a signature over a
// nondeterministically serialised object is a signature over nothing.
//
// Every part is length-prefixed, which makes the encoding injective -- no two
// different events can produce the same byte string.
//
//   pulse:event:v1 \n 1 \n <id> \n <type> \n <author> \n <createdAt> \n
//   <field count> \n
//   <utf8 byteLength>:<value> \n     once per field, in declared order
//
// The signature itself is deliberately outside the signed bytes.
function signable(event) {
  const fields = TYPES[event.type]
  if (fields === undefined) return null

  let out =
    SIGNING_DOMAIN +
    '\n' +
    event.protocol +
    '\n' +
    event.id +
    '\n' +
    event.type +
    '\n' +
    event.author +
    '\n' +
    event.createdAt +
    '\n' +
    fields.length +
    '\n'

  for (const field of fields) {
    const value = event.payload[field.name]
    if (typeof value !== 'string') return null
    out += b4a.byteLength(value, 'utf8') + ':' + value + '\n'
  }

  return b4a.from(out, 'utf8')
}

// `sign` is injected: identity owns the secret key, and the protocol module
// never sees it.
function signEvent(event, sign) {
  const bytes = signable(event)
  if (bytes === null) throw new Error('cannot sign a malformed event')

  return { ...event, signature: b4a.toString(sign(bytes), 'hex') }
}

// Never throws: a remote peer controls every byte reaching this function.
function verifyEvent(event) {
  try {
    const bytes = signable(event)
    if (bytes === null) return false

    return crypto.verify(bytes, b4a.from(event.signature, 'hex'), b4a.from(event.author, 'hex'))
  } catch {
    return false
  }
}

/* -------------------------------------------------------------- outgoing --- */

// Builds a normalised, unsigned envelope. Returns a result rather than throwing
// because `payload` usually carries text the local user just typed.
function buildEvent({ type, author, payload, createdAt = Date.now(), id = randomId() }) {
  if (typeof type !== 'string' || Object.hasOwn(TYPES, type) === false) return fail('unknown-type')
  if (typeof author !== 'string' || HEX_KEY.test(author) === false) return fail('bad-author')

  const normalized = normalizePayload(type, payload, author)
  if (normalized.ok === false) return normalized

  return {
    ok: true,
    event: {
      protocol: PROTOCOL_VERSION,
      id,
      type,
      author,
      createdAt,
      payload: normalized.payload
    }
  }
}

/* -------------------------------------------------------------- incoming --- */

// Structural validation only, no crypto. Returns the normalised event, so
// everything downstream only ever touches fields this function put there.
// `clock` exists because this function runs in two very different places.
//
// On the wire, an event claiming to be from the future is suspicious, so the
// skew window is enforced. Inside an Autobase `apply`, it must NOT be: apply is
// replayed and reordered, and a decision that depends on `Date.now()` would let
// two peers reach different views of the same log. Everything else here is a
// pure function of the event, so with `clock: false` validation is
// deterministic and the materialized view converges.
function validateEvent(raw, { clock = true } = {}) {
  if (isPlainObject(raw) === false) return fail('not-an-object')

  // Checked first and reported distinctly: a future Pulse talking to us is an
  // expected condition, not an attack.
  if (raw.protocol !== PROTOCOL_VERSION) {
    return fail('unsupported-protocol', String(raw.protocol))
  }

  if (typeof raw.type !== 'string' || Object.hasOwn(TYPES, raw.type) === false) {
    return fail('unknown-type')
  }

  if (typeof raw.id !== 'string' || HEX_ID.test(raw.id) === false) return fail('bad-id')
  if (typeof raw.author !== 'string' || HEX_KEY.test(raw.author) === false) {
    return fail('bad-author')
  }

  if (
    typeof raw.createdAt !== 'number' ||
    Number.isSafeInteger(raw.createdAt) === false ||
    raw.createdAt < MIN_CREATED_AT
  ) {
    return fail('bad-created-at')
  }

  if (clock && raw.createdAt > Date.now() + MAX_CLOCK_SKEW) return fail('created-at-in-future')

  if (typeof raw.signature !== 'string' || HEX_SIG.test(raw.signature) === false) {
    return fail('bad-signature-format')
  }

  const normalized = normalizePayload(raw.type, raw.payload, raw.author)
  if (normalized.ok === false) return normalized

  return {
    ok: true,
    event: {
      protocol: PROTOCOL_VERSION,
      id: raw.id,
      type: raw.type,
      author: raw.author,
      createdAt: raw.createdAt,
      payload: normalized.payload,
      signature: raw.signature
    }
  }
}

// The only entry point networking needs: validate the shape, then prove the
// author actually signed it. An `author` field that does not verify against its
// own key is worth exactly nothing, so it is dropped here and never surfaces.
function parseEvent(raw, opts) {
  const result = validateEvent(raw, opts)
  if (result.ok === false) return result
  if (verifyEvent(result.event) === false) return fail('invalid-signature')

  return result
}

module.exports = {
  PROTOCOL_VERSION,
  PROTOCOL_NAME,
  SIGNING_DOMAIN,
  EVENT_TYPES,
  TYPES,
  LIMITS,
  sanitizeText,
  charLength,
  randomId,
  signable,
  buildEvent,
  signEvent,
  validateEvent,
  verifyEvent,
  parseEvent,
  toBytes
}
