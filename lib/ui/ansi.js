// Terminal primitives for the Pulse TUI.
//
// Everything the renderer is allowed to emit lives in this file. That is the
// point of it: the layout code above never writes an escape sequence of its own,
// so there is exactly one place where a byte can become a terminal command --
// and everything that arrives from a peer goes through `safe()` on the way in.
//
// Escapes come from `bare-ansi-escapes`, which is Holepunch's own and is already
// in the tree (bare-stylize and bare-inspect depend on it). Colours are the
// original sixteen rather than 256-colour or truecolour, because those sixteen
// are the ones every terminal Pulse might be demoed in actually has.

const esc = require('bare-ansi-escapes')

const protocol = require('../protocol.js')

/* --------------------------------------------------------------- escapes --- */

const cursorHide = esc.cursorHide
const cursorShow = esc.cursorShow

// `bare-ansi-escapes` counts from zero, which reads as an off-by-one at every
// call site. Wrapped once here in one-based terms so the layout code can say
// what it means.
const moveTo = (row, column) => esc.cursorPosition(column - 1, row - 1)

const eraseLineEnd = esc.eraseLineEnd
const eraseDisplayEnd = esc.eraseDisplayEnd

// Alternate screen buffer. Pulse draws a full-screen frame, so it gets its own
// buffer and gives the user their scrollback back untouched on exit. Not in
// `bare-ansi-escapes`, so it is spelled out -- and it is the only escape in
// Pulse that is.
const enterAltScreen = esc.constants.CSI + '?1049h'
const leaveAltScreen = esc.constants.CSI + '?1049l'

/* ---------------------------------------------------------------- styles --- */

const reset = esc.modifierReset

// A style is applied by wrapping, never by leaving the terminal in a mode: every
// helper here closes what it opens, so a truncated frame cannot bleed colour
// into whatever is drawn next.
const style = (open) => (text) => open + text + reset

const bold = style(esc.modifierBold)
const dim = style(esc.modifierDim)

const cyan = style(esc.colorCyan)
const green = style(esc.colorGreen)
const yellow = style(esc.colorYellow)
const red = style(esc.colorRed)
const grey = style(esc.colorBrightBlack)
const white = style(esc.colorBrightWhite)

const boldCyan = (text) => esc.modifierBold + esc.colorCyan + text + reset
const boldWhite = (text) => esc.modifierBold + esc.colorBrightWhite + text + reset

/* ------------------------------------------------------------------ safe --- */

// The last gate before peer-controlled text becomes part of a frame.
//
// The worker already sanitises on the way in and the protocol refuses a
// signature over unsanitised bytes, so this is the third check on the same
// string. It stays because this is the only one of the three that is positioned
// where the damage would happen: a control byte is harmless in an Autobase
// block and is a terminal command here.
function safe(value) {
  if (value === null || value === undefined) return ''
  return protocol.sanitizeText(String(value))
}

/* ----------------------------------------------------------------- width --- */

// Terminal cell width of a single code point. Not a full Unicode width table --
// that is a dependency and a data file -- but it covers the ranges that actually
// turn up in display names and posts: CJK, Hangul, kana, and emoji.
function codePointWidth(code) {
  if (code < 0x1100) return 1

  if (
    (code >= 0x1100 && code <= 0x115f) || // Hangul Jamo
    (code >= 0x2e80 && code <= 0xa4cf) || // CJK radicals .. Yi
    (code >= 0xac00 && code <= 0xd7a3) || // Hangul syllables
    (code >= 0xf900 && code <= 0xfaff) || // CJK compatibility ideographs
    (code >= 0xfe30 && code <= 0xfe6f) || // CJK compatibility forms
    (code >= 0xff00 && code <= 0xff60) || // fullwidth forms
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x1f300 && code <= 0x1f64f) || // emoji
    (code >= 0x1f900 && code <= 0x1f9ff) ||
    (code >= 0x20000 && code <= 0x3fffd) // CJK extensions
  ) {
    return 2
  }

  return 1
}

/* --------------------------------------------------- escape-aware widths --- */

// The width helpers have to see through the styling this module adds, because a
// cell is styled and *then* padded to fit a border. An SGR sequence occupies no
// columns, so counting its bytes as columns is what makes a box lean.
//
// This is only safe because of the asymmetry between the two sources of text:
// anything from a peer has been through `safe()`, which strips every byte that
// could begin an escape, so an escape found here is necessarily one Pulse put
// there. There is no string in a frame where skipping escapes could hide
// something a peer sent.
//
// Length in UTF-16 units of the escape sequence starting at `index`, or 0 if
// there is not one there. Recognises the CSI form (which is all this module
// emits) and stops at the first byte in the final range.
function escapeAt(text, index) {
  if (text.charCodeAt(index) !== 0x1b) return 0
  if (text[index + 1] !== '[') return 2 // lone ESC: consume it, never render it

  let i = index + 2
  while (i < text.length) {
    const code = text.charCodeAt(i)
    i++
    if (code >= 0x40 && code <= 0x7e) break
  }

  return i - index
}

// Walks a string a display cell at a time, yielding `[chunk, cells]` where a
// chunk is either one zero-width escape sequence or one code point. Every width
// helper below is written in terms of this, so they cannot disagree about where
// the boundaries are.
function* cells(text) {
  let i = 0

  while (i < text.length) {
    const escape = escapeAt(text, i)

    if (escape > 0) {
      yield [text.slice(i, i + escape), 0]
      i += escape
      continue
    }

    const code = text.codePointAt(i)
    const size = code >= 0x10000 ? 2 : 1
    yield [text.slice(i, i + size), codePointWidth(code)]
    i += size
  }
}

// Display width in terminal columns, ignoring styling.
function width(text) {
  let total = 0
  for (const [, size] of cells(text)) total += size
  return total
}

// Splits at the last boundary that still fits in `max` columns. Returns
// `[head, rest]`, so a surrogate pair is never halved, a double-width character
// never straddles a cell edge, and an escape sequence is never cut in half.
//
// `head` is closed with a reset when anything was dropped, so a truncated cell
// cannot bleed its colour across the border it was truncated to fit inside.
function split(text, max) {
  let head = ''
  let used = 0
  let index = 0
  let styled = false

  for (const [chunk, size] of cells(text)) {
    if (size === 0) {
      // Styling is free, so it always comes along -- otherwise truncating would
      // drop the escape that opens a colour and keep the one that closes it.
      head += chunk
      index += chunk.length
      styled = true
      continue
    }

    if (used + size > max) break

    head += chunk
    used += size
    index += chunk.length
  }

  const rest = text.slice(index)
  if (rest !== '' && styled) head += reset

  return [head, rest]
}

// Cuts a string to at most `max` columns, appending an ellipsis if anything was
// lost.
function truncate(text, max) {
  if (max <= 0) return ''
  if (width(text) <= max) return text
  if (max === 1) return '…'

  return split(text, max - 1)[0] + '…'
}

// Right-pads to an exact column count. Every cell of every frame goes through
// this or `truncate`, which is what keeps the box borders vertical.
function pad(text, size) {
  const current = width(text)
  if (current >= size) return truncate(text, size)
  return text + ' '.repeat(size - current)
}

// Greedy word wrap. Falls back to breaking mid-word for a single token longer
// than the line, so a 400-character URL cannot push the frame open.
function wrap(text, max) {
  if (max <= 0) return ['']

  const lines = []
  let line = ''

  for (const word of text.split(' ')) {
    if (word === '') continue

    if (line === '') {
      line = word
    } else if (width(line) + 1 + width(word) <= max) {
      line += ' ' + word
      continue
    } else {
      lines.push(line)
      line = word
    }

    // A single word wider than the line: emit full lines off the front of it
    // until what is left fits. `split` always makes progress as long as the
    // first code point fits, and `max >= 1` guarantees that.
    while (width(line) > max) {
      const [head, rest] = split(line, max)
      if (head === '') break
      lines.push(head)
      line = rest
    }
  }

  if (line !== '') lines.push(line)
  if (lines.length === 0) lines.push('')

  return lines
}

/* ----------------------------------------------------------------- boxes --- */

const box = {
  horizontal: '─',
  vertical: '│',
  topLeft: '┌',
  topRight: '┐',
  bottomLeft: '└',
  bottomRight: '┘',
  teeDown: '┬',
  teeUp: '┴',
  teeRight: '├',
  teeLeft: '┤',
  cross: '┼',
  roundTopLeft: '╭',
  roundTopRight: '╮',
  roundBottomLeft: '╰',
  roundBottomRight: '╯'
}

module.exports = {
  cursorHide,
  cursorShow,
  moveTo,
  eraseLineEnd,
  eraseDisplayEnd,
  enterAltScreen,
  leaveAltScreen,
  reset,
  bold,
  dim,
  cyan,
  green,
  yellow,
  red,
  grey,
  white,
  boldCyan,
  boldWhite,
  safe,
  width,
  split,
  truncate,
  pad,
  wrap,
  box
}
