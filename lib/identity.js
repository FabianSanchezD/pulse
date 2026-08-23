// Pulse identity.
//
// There is no account service, no email, no password and no username registry.
// An installation *is* an ed25519 key pair sitting in the application's
// persistent storage directory:
//
//   public key   -> the Pulse identity (globally meaningful, shared freely)
//   secret key   -> local signing authority (never leaves this machine)
//   displayName  -> human-readable metadata, deliberately NOT unique
//
// Everything internal keys off the public key. `displayName` exists only so
// humans can read the feed, and two people are allowed to pick the same one --
// the `@fingerprint` suffix is what tells them apart.
//
// This module owns storage and the secret key. It knows nothing about
// Hyperswarm, protomux or the Pulse event protocol.

const fs = require('bare-fs').promises
const path = require('bare-path')
const crypto = require('hypercore-crypto')
const b4a = require('b4a')

const { sanitizeText, charLength, LIMITS, toBytes } = require('./protocol.js')

const IDENTITY_FILE = 'identity.json'

// Bump only for a breaking change to the on-disk shape. An unknown version is
// refused rather than migrated, because the alternative is destroying a key.
const IDENTITY_VERSION = 1

const HEX_KEY = /^[0-9a-f]{64}$/
const HEX_SECRET = /^[0-9a-f]{128}$/

// Length of the short fingerprint shown as `@84ac19`. Six hex characters is 24
// bits: plenty for telling apart the handful of people in one physical room,
// and never used for anything security-relevant.
const FINGERPRINT_LENGTH = 6

function identityFile(dir) {
  return path.join(dir, IDENTITY_FILE)
}

function toHex(key) {
  return typeof key === 'string' ? key : b4a.toString(key, 'hex')
}

// Accepts a hex string or a buffer, so callers can hand it either a local
// identity or the `author` field off the wire.
function fingerprint(publicKey) {
  return toHex(publicKey).slice(0, FINGERPRINT_LENGTH)
}

// The one canonical way to render a Pulse identity: `fabian - @84ac19`.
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

/* -------------------------------------------------------------- identity --- */

class Identity {
  constructor(dir, record) {
    this.dir = dir
    this.publicKeyHex = record.publicKey
    this.publicKey = b4a.from(record.publicKey, 'hex')
    this.displayName = record.displayName
    this.createdAt = record.createdAt

    // Not enumerated on the instance so it never lands in a log line or an IPC
    // payload by accident.
    Object.defineProperty(this, 'secretKey', {
      value: b4a.from(record.secretKey, 'hex'),
      enumerable: false
    })
  }

  getFingerprint() {
    return fingerprint(this.publicKeyHex)
  }

  // Exactly what is safe to hand to the foreground CLI or to a remote peer.
  getPublicIdentity() {
    return {
      publicKey: this.publicKeyHex,
      displayName: this.displayName,
      fingerprint: this.getFingerprint(),
      label: label(this.displayName, this.publicKeyHex),
      createdAt: this.createdAt
    }
  }

  // Signs raw bytes (or a utf8 string). The caller decides what the bytes mean;
  // lib/protocol.js is what turns an event into a deterministic byte string.
  sign(data) {
    return crypto.sign(toBytes(data), this.secretKey)
  }

  verify(data, signature, publicKey) {
    return verify(data, signature, publicKey)
  }

  async setDisplayName(raw) {
    const result = validateDisplayName(raw)
    if (result.ok === false) return result

    this.displayName = result.displayName
    await writeRecord(this.dir, this._record())

    return { ok: true, displayName: this.displayName }
  }

  _record() {
    return {
      version: IDENTITY_VERSION,
      publicKey: this.publicKeyHex,
      secretKey: b4a.toString(this.secretKey, 'hex'),
      displayName: this.displayName,
      createdAt: this.createdAt
    }
  }
}

// Standalone so untrusted input can be checked without a local identity loaded.
// Never throws: signature and key both come off the wire.
function verify(data, signature, publicKey) {
  try {
    const sig = typeof signature === 'string' ? b4a.from(signature, 'hex') : signature
    const key = typeof publicKey === 'string' ? b4a.from(publicKey, 'hex') : publicKey

    return crypto.verify(toBytes(data), sig, key)
  } catch {
    return false
  }
}

/* --------------------------------------------------------------- storage --- */

async function writeRecord(dir, record) {
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })

  // Write-then-rename: a crash mid-write leaves the previous identity intact
  // rather than a truncated file we would have to refuse to load.
  const target = identityFile(dir)
  const temp = target + '.tmp'

  await fs.writeFile(temp, JSON.stringify(record, null, 2) + '\n', { mode: 0o600 })
  await fs.rename(temp, target)

  return record
}

// Returns null when there is simply no identity yet -- the first-run case.
// Throws when a file exists but cannot be trusted, because silently replacing
// an unreadable key file would destroy an identity the user may still recover.
async function loadIdentity(dir) {
  let raw = null

  try {
    raw = await fs.readFile(identityFile(dir), 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return null
    throw err
  }

  let record = null
  try {
    record = JSON.parse(raw)
  } catch {
    throw new Error(`identity file at ${identityFile(dir)} is not valid JSON`)
  }

  if (record === null || typeof record !== 'object') {
    throw new Error('identity file is malformed')
  }
  if (record.version !== IDENTITY_VERSION) {
    throw new Error(`unsupported identity version ${record.version}`)
  }
  if (typeof record.publicKey !== 'string' || HEX_KEY.test(record.publicKey) === false) {
    throw new Error('identity file has a malformed public key')
  }
  if (typeof record.secretKey !== 'string' || HEX_SECRET.test(record.secretKey) === false) {
    throw new Error('identity file has a malformed secret key')
  }

  const keyPair = {
    publicKey: b4a.from(record.publicKey, 'hex'),
    secretKey: b4a.from(record.secretKey, 'hex')
  }

  // The public key on disk must actually be the one this secret key derives, or
  // every signature we produce would be attributed to a key we cannot sign for.
  if (crypto.validateKeyPair(keyPair) === false) {
    throw new Error('identity key pair does not match')
  }

  const name = validateDisplayName(record.displayName)

  return new Identity(dir, {
    publicKey: record.publicKey,
    secretKey: record.secretKey,
    displayName: name.ok ? name.displayName : 'anonymous',
    createdAt: Number.isSafeInteger(record.createdAt) ? record.createdAt : Date.now()
  })
}

async function createIdentity(dir, displayName) {
  const name = validateDisplayName(displayName)
  if (name.ok === false) throw new Error(name.reason)

  const keyPair = crypto.keyPair()

  const record = await writeRecord(dir, {
    version: IDENTITY_VERSION,
    publicKey: b4a.toString(keyPair.publicKey, 'hex'),
    secretKey: b4a.toString(keyPair.secretKey, 'hex'),
    displayName: name.displayName,
    createdAt: Date.now()
  })

  return new Identity(dir, record)
}

// The named entry point from the milestone spec. Only usable when a display
// name is already known; the interactive first-run path calls loadIdentity()
// and createIdentity() separately so it can prompt in between.
async function loadOrCreateIdentity(dir, { displayName } = {}) {
  const existing = await loadIdentity(dir)
  if (existing !== null) return existing

  return createIdentity(dir, displayName)
}

// Deliberately explicit and only reachable behind `--reset-identity`: this
// throws away the installation's identity for good.
async function resetIdentity(dir) {
  const target = identityFile(dir)

  try {
    await fs.rm(target)
    await fs.rm(target + '.tmp', { force: true })
    return true
  } catch (err) {
    if (err.code === 'ENOENT') return false
    throw err
  }
}

module.exports = {
  Identity,
  IDENTITY_FILE,
  IDENTITY_VERSION,
  FINGERPRINT_LENGTH,
  identityFile,
  fingerprint,
  label,
  validateDisplayName,
  loadIdentity,
  createIdentity,
  loadOrCreateIdentity,
  resetIdentity,
  verify
}
