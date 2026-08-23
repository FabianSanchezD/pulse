// Keystrokes to intentions.
//
// `bare-ansi-escapes/key-decoder` turns raw terminal bytes into `Key` objects;
// this turns a `Key` into what Pulse should do about it. Pure, so the whole
// keymap is testable without a terminal, and so the two questions -- "which key
// was that" and "what does that key mean here" -- stay separate.
//
// The one subtlety is that a key has both a `name` and a `sequence` and they are
// different things. Shift+A arrives as `{ name: 'a', shift: true, sequence: 'A' }`,
// so shortcuts must match on `name` and typed text must come from `sequence`.
// Matching text on `name` is how a TUI ends up unable to type capital letters.

const { VIEWS } = require('./state.js')

const ACTIONS = {
  NONE: 'none',
  QUIT: 'quit',
  POST: 'post',
  REPLY: 'reply',
  PEOPLE: 'people',
  HELP: 'help',
  BACK: 'back',
  UP: 'up',
  DOWN: 'down',
  TOP: 'top',
  BOTTOM: 'bottom',
  SUBMIT: 'submit',
  BACKSPACE: 'backspace',
  INSERT: 'insert',
  REFRESH: 'refresh'
}

const none = { action: ACTIONS.NONE }

// True when the key is a literal character the user meant to type, rather than a
// chord or a cursor key. `sequence` is checked against the C0/C1 control ranges
// because that is the byte range an escape sequence is built from: a key whose
// sequence contains one is a control key that this function has not named, and
// letting it through would put raw bytes into a post.
function typed(key) {
  if (key.ctrl || key.meta) return false
  if (typeof key.sequence !== 'string' || key.sequence === '') return false

  for (const character of key.sequence) {
    const code = character.codePointAt(0)
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) return false
  }

  return true
}

// `state` is read but never written: deciding is separate from doing, so a key
// that turns out to be meaningless costs nothing.
function map(key, state) {
  if (key === null || key === undefined) return none

  // Ctrl+C always quits, in every mode. In raw mode the terminal no longer does
  // this for us, and a full-screen app with no way out is worse than no app.
  if (key.ctrl && key.name === 'c') return { action: ACTIONS.QUIT }

  // Esc has to be tested before the mode split, because it is the way out of
  // both an overlay and a half-typed post.
  if (key.name === 'escape') return { action: ACTIONS.BACK }

  if (state.composing) return composing(key)

  return navigating(key, state)
}

// Text entry. Almost everything is a character; only Enter, Backspace and the
// keys handled above mean anything else, so a stray function key is dropped
// rather than being typed into the buffer.
function composing(key) {
  if (key.name === 'return' || key.name === 'enter') return { action: ACTIONS.SUBMIT }
  if (key.name === 'backspace') return { action: ACTIONS.BACKSPACE }
  if (key.name === 'space') return { action: ACTIONS.INSERT, text: ' ' }
  if (key.ctrl && key.name === 'u') return { action: ACTIONS.BACKSPACE, all: true }

  if (typed(key)) return { action: ACTIONS.INSERT, text: key.sequence }

  return none
}

function navigating(key, state) {
  switch (key.name) {
    case 'j':
    case 'down':
      return { action: ACTIONS.DOWN }

    case 'k':
    case 'up':
      return { action: ACTIONS.UP }

    // Shift arrives as a flag on the unshifted name, not as a capital, so `G`
    // has to be spelled `g` + shift. Checking for `'G'` here would never match.
    case 'g':
      return key.shift ? { action: ACTIONS.BOTTOM } : { action: ACTIONS.TOP }

    case 'home':
      return { action: ACTIONS.TOP }

    case 'end':
      return { action: ACTIONS.BOTTOM }

    case 'q':
      return { action: ACTIONS.QUIT }

    case 'p':
      return { action: ACTIONS.POST }

    case 'r':
      return { action: ACTIONS.REPLY }

    case 'u':
      // `u` opens the people view and, pressed again, closes it -- so the key
      // that got you somewhere also gets you back.
      return state.view === VIEWS.PEOPLE ? { action: ACTIONS.BACK } : { action: ACTIONS.PEOPLE }

    case '?':
      return state.view === VIEWS.HELP ? { action: ACTIONS.BACK } : { action: ACTIONS.HELP }

    case 'return':
    case 'enter':
      // Enter on the feed is the fast path into the composer: it is what a
      // chat client would do, and the muscle memory is worth honouring.
      return { action: ACTIONS.POST }

    case 'l':
      return key.ctrl ? { action: ACTIONS.REFRESH } : none

    default:
      return none
  }
}

module.exports = { map, typed, ACTIONS }
