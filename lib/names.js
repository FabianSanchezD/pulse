// How a Pulse identity is rendered and validated.
//
// Pure string and key handling, deliberately free of storage and networking, so
// that anything which merely needs to *display* an identity -- the materialized
// feed, the foreground CLI -- can use it without pulling in the module that
// owns the secret key. lib/identity.js re-exports all of it.

const b4a = require('b4a')

const { sanitizeText, charLength, LIMITS } = require('./protocol.js')

// Length of the short fingerprint shown as `@84ac19`. Six hex characters is 24
// bits: plenty for telling apart the handful of people in one physical room,
// and never used for anything security-relevant.
const FINGERPRINT_LENGTH = 6

// Accepts a hex string or a buffer, so callers can hand it either a local
// identity or the `author` field off the wire.
function toHex(key) {
  return typeof key === 'string' ? key : b4a.toString(key, 'hex')
}

function fingerprint(publicKey) {
  return toHex(publicKey).slice(0, FINGERPRINT_LENGTH)
}

// The one canonical way to render a Pulse identity: `fabian · @84ac19`.
// displayName is sanitised again here because remote names reach this function.
function label(displayName, publicKey) {
  return `${sanitizeText(displayName)} · @${fingerprint(publicKey)}`
}

// Local user input, so it gets a reason string rather than a bare null.
function validateDisplayName(raw) {
  if (typeof raw !== 'string') return { ok: false, reason: 'display name must be text' }

  const displayName = sanitizeText(raw)
  const length = charLength(displayName)

  if (length < LIMITS.displayName.min) return { ok: false, reason: 'display name cannot be empty' }
  if (length > LIMITS.displayName.max) {
    return {
      ok: false,
      reason: `display name must be at most ${LIMITS.displayName.max} characters`
    }
  }

  return { ok: true, displayName }
}

module.exports = { FINGERPRINT_LENGTH, toHex, fingerprint, label, validateDisplayName }
