// Pulse wire protocol (milestone: hyperswarm proof of concept).
//
// Framing is NOT done by hand. Every Pulse message travels as one protomux
// message on a dedicated channel, so the transport already guarantees that one
// `onmessage` call == one logical Pulse event. See network.js.

const PROTOCOL_VERSION = 1
const PROTOCOL_NAME = 'pulse/dev/1'

const TYPES = new Set(['hello'])

// Builds a well formed Pulse event. `id` is per-message, not per-user.
function createEvent(type, payload, id) {
  return { protocol: PROTOCOL_VERSION, type, id, payload }
}

// Minimal validation of anything arriving from a remote peer. Returns null for
// anything we do not recognise so callers can drop it without throwing.
function validateEvent(event) {
  if (event === null || typeof event !== 'object') return null
  if (event.protocol !== PROTOCOL_VERSION) return null
  if (!TYPES.has(event.type)) return null
  if (typeof event.id !== 'string' || event.id.length === 0) return null
  if (event.payload === null || typeof event.payload !== 'object') return null
  if (typeof event.payload.message !== 'string') return null

  return event
}

module.exports = { PROTOCOL_VERSION, PROTOCOL_NAME, createEvent, validateEvent }
