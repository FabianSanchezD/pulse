// The Pulse frame.
//
// One pure function: `render(state, now)` takes the UI projection and returns an
// array of exactly `state.rows` strings, each exactly `state.columns` columns
// wide once styling is discounted. No I/O, no timers, no terminal handles --
// which is what makes the whole layout testable, and what makes a resize nothing
// more interesting than calling this again with different numbers.
//
// Two rules hold everywhere below.
//
// 1. Every string that came from a peer goes through `safe()` at the point it
//    enters a cell. The worker sanitises on the way in and the protocol refuses
//    to verify a signature over unsanitised bytes, but this is the layer where a
//    control byte would actually be executed, so it is checked here too.
//
// 2. Cells are sized with `pad` and `truncate` from lib/ui/ansi.js, which
//    measure display columns and see through the styling this file applies.
//    Nothing here counts characters by hand.

const ansi = require('./ansi.js')
const { VIEWS, INPUT, NETWORK } = require('./state.js')

const { box, safe, pad, truncate, width, wrap } = ansi

// The sidebar exists to say that Spaces are a concept. Fixed-width because a
// proportional one would reflow "General" on every resize for no reason.
const SIDEBAR = 15

// Below this the sidebar is dropped rather than squeezed: sixteen columns of
// chrome out of fifty is a worse trade than losing the word "SPACES".
const SIDEBAR_MIN_COLUMNS = 56

// Under either of these there is no frame worth drawing, so we say so in words
// instead of emitting a broken one.
const MIN_COLUMNS = 24
const MIN_ROWS = 10

// Rows of chrome around the body: top, header, divider, divider, composer,
// divider, status, bottom.
const CHROME = 8

// The shortcuts strip is the first thing to go when the window is short.
const SHORTCUTS_MIN_ROWS = 15

// Gutter in front of every feed line, carrying the selection marker.
const GUTTER = 2

const PLACEHOLDER = "What's happening?"

const SHORTCUTS = 'p post · r reply · j/k move · u people · ? help · q quit'

/* ------------------------------------------------------------------ time --- */

// Relative time, in the shortest form that is still true. Computed in the
// foreground from a timestamp the worker sent, because "2m" is a fact about when
// the post is being *looked at* -- it is not something to store.
function ago(createdAt, now) {
  const seconds = Math.floor((now - createdAt) / 1000)

  if (!Number.isFinite(seconds) || seconds < 45) return 'now'
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm'
  if (seconds < 86400) return Math.floor(seconds / 3600) + 'h'

  return Math.floor(seconds / 86400) + 'd'
}

/* ------------------------------------------------------------------ rows --- */

// A content row: border, content padded to the inner width, border.
function row(content, inner) {
  return box.vertical + pad(content, inner) + box.vertical
}

// A horizontal rule, with an optional tee where the sidebar divider meets it.
// `at` is the sidebar width, or 0 for no divider.
function rule(inner, { left, right, tee = null, at = 0 }) {
  if (at <= 0 || at >= inner) return left + box.horizontal.repeat(Math.max(0, inner)) + right

  return (
    left +
    box.horizontal.repeat(at) +
    tee +
    box.horizontal.repeat(Math.max(0, inner - at - 1)) +
    right
  )
}

// Centres a single styled line in `inner` columns.
function centre(line, inner) {
  const left = Math.max(0, Math.floor((inner - width(line)) / 2))
  return ' '.repeat(left) + line
}

// Left content, right content, as much space between them as there is. Falls
// back to just the left when they will not both fit, because the left is always
// the more important half.
function spread(left, right, inner) {
  const gap = inner - width(left) - width(right)
  if (gap < 1) return truncate(left, inner)
  return left + ' '.repeat(gap) + right
}

/* -------------------------------------------------------------- presence --- */

// `● 12 peers`, coloured by how much of the network we can actually see. The dot
// is filled only when a real peer has introduced itself over a real connection.
function presence(state) {
  const count = state.people.length
  const label = count + (count === 1 ? ' peer' : ' peers')

  if (state.networkStatus === NETWORK.P2P) return ansi.green('● ' + label)
  if (state.networkStatus === NETWORK.SEARCHING) return ansi.yellow('◌ ' + label)

  return ansi.grey('○ ' + label)
}

function header(state, inner) {
  const space = safe(state.currentSpace?.name ?? 'General')

  return row(
    ' ' + spread(ansi.boldCyan('PULSE · ' + space), presence(state), inner - 2) + ' ',
    inner
  )
}

/* --------------------------------------------------------------- sidebar --- */

// One Space, drawn as if there were going to be several. The selected row is the
// only one with a marker, so adding a second Space later is a data change and
// not a layout change.
function sidebarLines(state, height) {
  const name = safe(state.currentSpace?.name ?? 'General')

  const lines = [' ' + ansi.grey('SPACES'), '', ' ' + ansi.boldCyan('> ') + ansi.boldWhite(name)]

  while (lines.length < height) lines.push('')

  return lines.slice(0, height).map((line) => pad(line, SIDEBAR))
}

/* ------------------------------------------------------------------ feed --- */

// Turns the feed into rendered lines, remembering which post each line belongs
// to so the viewport can keep a selection visible. Posts are cards rather than
// chat lines: an author row, the text, its replies, and air around it.
function feedLines(state, inner, now) {
  const text = inner - GUTTER
  const lines = []
  const index = new Map()

  let first = true

  for (const post of state.posts) {
    if (first === false) {
      lines.push({ id: null, text: ansi.grey(box.horizontal.repeat(Math.max(0, text))) })
      lines.push({ id: null, text: '' })
    }
    first = false

    const start = lines.length

    lines.push({
      id: post.id,
      text: spread(ansi.boldWhite(safe(post.label)), ansi.grey(ago(post.createdAt, now)), text)
    })

    for (const line of wrap(safe(post.text), text)) {
      lines.push({ id: post.id, text: line })
    }

    for (const reply of post.replies ?? []) {
      lines.push({ id: post.id, text: '' })
      lines.push({ id: post.id, text: '  ' + ansi.cyan('↳ ' + safe(reply.label)) })

      for (const line of wrap(safe(reply.text), Math.max(1, text - 4))) {
        lines.push({ id: post.id, text: '    ' + ansi.dim(line) })
      }
    }

    lines.push({ id: post.id, text: '' })
    index.set(post.id, { start, end: lines.length - 1 })
  }

  return { lines, index }
}

// Being alone in a Space is the normal first experience, so it gets real copy
// rather than a blank pane.
function emptyLines(state, inner) {
  const space = safe(state.currentSpace?.name ?? 'General')

  return [
    '',
    ansi.boldCyan('PULSE · ' + space),
    '',
    ansi.boldWhite("You're the first one here."),
    '',
    ansi.grey('Pulse is looking for peers in this Space.'),
    ansi.grey('Post something while you wait.'),
    '',
    ansi.dim('Press ') + ansi.boldWhite('p') + ansi.dim(' to post.')
  ].map((line) => ({ id: null, text: truncate(line, inner - GUTTER) }))
}

// Picks the window of feed lines to show. Derived from the selection rather than
// stored, so the scroll position can never disagree with what is selected --
// which is the usual way a list view ends up highlighting something off-screen.
function viewport(lines, index, selected, height) {
  if (lines.length <= height) return 0

  const bottom = lines.length - height
  const span = index.get(selected)

  // No selection, or one that just vanished from the view: show the newest.
  if (span === undefined) return bottom

  // Already visible in the resting position: do not move.
  if (span.start >= bottom) return bottom

  // Otherwise scroll to its first line. A post taller than the pane shows its
  // head and runs off the bottom, which is the readable half.
  return Math.max(0, Math.min(bottom, span.start))
}

function feedPane(state, inner, height, now) {
  const { lines, index } =
    state.posts.length === 0
      ? { lines: emptyLines(state, inner), index: new Map() }
      : feedLines(state, inner, now)

  const offset = viewport(lines, index, state.selectedPost, height)
  const out = []

  for (let i = 0; i < height; i++) {
    const line = lines[offset + i]

    if (line === undefined) {
      out.push(' '.repeat(inner))
      continue
    }

    const marker = line.id !== null && line.id === state.selectedPost ? ansi.cyan('▌') + ' ' : '  '

    // A window that happens to open on the rule between two posts would start
    // with a divider dividing nothing. Blank it rather than shifting the offset,
    // which would put the selection somewhere it was not asked to be.
    const text = i === 0 && line.id === null ? '' : line.text

    out.push(pad(marker + text, inner))
  }

  return out
}

/* -------------------------------------------------------------- overlays --- */

// A centred card over the body region, used for both People and Help so the two
// cannot drift apart visually.
function card(title, body, inner, height) {
  const widest = body.reduce((most, line) => Math.max(most, width(line)), 0)
  const outer = Math.min(inner, Math.max(30, widest + 4, width(title) + 8))
  const content = outer - 2

  const heading = ' ' + title + ' '
  const rows = [
    ansi.cyan(
      box.roundTopLeft +
        box.horizontal +
        heading +
        box.horizontal.repeat(Math.max(0, content - 1 - width(heading))) +
        box.roundTopRight
    )
  ]

  const blank = ansi.cyan(box.vertical) + ' '.repeat(content) + ansi.cyan(box.vertical)

  rows.push(blank)
  for (const line of body) {
    rows.push(
      ansi.cyan(box.vertical) + ' ' + pad(line, content - 2) + ' ' + ansi.cyan(box.vertical)
    )
  }
  rows.push(blank)
  rows.push(ansi.cyan(box.roundBottomLeft + box.horizontal.repeat(content) + box.roundBottomRight))

  // A card taller than the pane loses body rows from the bottom, never its
  // bottom border: a box with three sides reads as a rendering bug, whereas a
  // list that visibly stops short reads as a list that did not fit.
  const trimmed =
    rows.length <= height
      ? rows
      : [...rows.slice(0, Math.max(1, height - 1)), rows[rows.length - 1]]

  const top = Math.max(0, Math.floor((height - trimmed.length) / 2))
  const out = []

  for (let i = 0; i < top; i++) out.push('')
  for (const line of trimmed) out.push(centre(line, inner))
  while (out.length < height) out.push('')

  return out.slice(0, height).map((line) => pad(line, inner))
}

function peopleCard(state, inner, height) {
  const body = []

  // Ourselves first and marked, so the header count is explainable: it is the
  // number of *other* people here, and this list is that plus you.
  if (state.identity !== null) {
    body.push(
      ansi.green('●') + ' ' + ansi.boldWhite(safe(state.identity.label)) + ansi.grey('  (you)')
    )
  }

  for (const person of state.people) {
    body.push(ansi.green('●') + ' ' + safe(person.label))
  }

  if (state.people.length === 0) {
    body.push('')
    body.push(ansi.grey('No one else here yet.'))
  }

  body.push('')
  body.push(
    ansi.grey(state.people.length === 1 ? '1 peer online' : state.people.length + ' peers online')
  )
  body.push(ansi.dim('esc to close'))

  return card('PEOPLE HERE', body, inner, height)
}

const HELP_KEYS = [
  ['j / ↓', 'next post'],
  ['k / ↑', 'previous post'],
  ['g / G', 'first / last post'],
  ['p', 'write a post'],
  ['r', 'reply to selected post'],
  ['u', 'who is here'],
  ['?', 'this help'],
  ['esc', 'back / cancel'],
  ['q', 'quit']
]

function helpCard(state, inner, height) {
  const gutter = HELP_KEYS.reduce((most, [key]) => Math.max(most, width(key)), 0)

  const body = [ansi.grey('The local social network.'), '']

  for (const [key, what] of HELP_KEYS) {
    body.push(ansi.boldWhite(pad(key, gutter)) + '   ' + ansi.grey(what))
  }

  body.push('')
  body.push(ansi.dim('Pulse v' + safe(state.version)))

  return card('PULSE · HELP', body, inner, height)
}

/* -------------------------------------------------------------- composer --- */

// The input line. Draws its own caret rather than moving the real cursor: the
// frame is painted from strings, and a caret inside one of them cannot end up
// somewhere the frame is not.
function composer(state, inner) {
  const available = inner - 2

  if (state.composing === false) {
    return row(' ' + ansi.grey('> ') + ansi.dim(truncate(PLACEHOLDER, available - 2)) + ' ', inner)
  }

  const prefix =
    state.inputMode === INPUT.REPLY && state.replyTo !== null
      ? '↳ ' + safe(state.replyTo.label) + '  '
      : '> '

  // The counter appears only when it starts to matter, so the composer is not
  // permanently reminding you of a limit you are nowhere near.
  const counter = state.remaining <= 80 ? String(state.remaining) : ''
  const room = Math.max(
    1,
    available - width(prefix) - 1 - (counter === '' ? 0 : width(counter) + 1)
  )

  // Long input scrolls: keep the tail visible, because that is where the caret
  // is and where the user is looking.
  const text = safe(state.inputText)
  const tail = width(text) <= room ? text : ansi.split(text, width(text) - room)[1]

  const body = ansi.cyan(prefix) + ansi.white(tail) + ansi.cyan('▏')

  const count = counter === '' ? '' : (state.remaining < 0 ? ansi.red : ansi.grey)(counter)

  return row(' ' + spread(body, count, available) + ' ', inner)
}

/* ---------------------------------------------------------------- footer --- */

// Precise wording, deliberately.
//
// "Offline" is a claim about the machine's connectivity, and Pulse does not know
// whether the machine is online. What it knows is how many Pulse peers it can
// currently see, which is a different fact -- a laptop on hotel wifi with no
// other Pulse user in range is fully online and has zero peers. So: P2P once
// somebody has introduced themselves, SEARCHING once we are announced on the
// topic and still alone, LOCAL before that. None of the three claims anything
// about the internet, and none of them says the history is unavailable, because
// it is on disk either way.
function status(state, inner) {
  const peers = state.people.length
  let left

  if (state.networkStatus === NETWORK.P2P) {
    left =
      ansi.green('● P2P') +
      ansi.grey(' · ') +
      (peers + (peers === 1 ? ' peer' : ' peers')) +
      ansi.grey(' · synced')
  } else if (state.networkStatus === NETWORK.SEARCHING) {
    left = ansi.yellow('◌ SEARCHING') + ansi.grey(' · 0 peers · local history available')
  } else {
    left = ansi.grey('○ LOCAL · 0 peers · local history available')
  }

  const right = ansi.grey(updateLabel(state) ?? 'Pulse v' + safe(state.version))

  return row(' ' + spread(left, right, inner - 2) + ' ', inner)
}

// Surfaces the Pear updater states the worker already reports. Pulse does not
// have a second updater and this does not start one.
function updateLabel(state) {
  const update = state.updateStatus
  if (update === null || update === undefined) return null

  switch (update.state) {
    case 'SCHEDULED':
    case 'AVAILABLE':
      return '↑ update available'
    case 'DOWNLOADING':
      return '↑ receiving update'
    case 'READY':
      return '↑ Pulse v' + safe(update.version) + ' ready'
    case 'APPLIED':
      return '✓ updated to v' + safe(update.version) + ' · restart'
    case 'ERROR':
      return '! update failed'
    default:
      return null
  }
}

// The shortcuts strip doubles as the notice line: a transient message is more
// worth the row than a reminder of keys you just used.
function shortcuts(state, inner) {
  if (state.notice !== null) {
    return row(' ' + ansi.yellow(truncate(safe(state.notice.text), inner - 2)) + ' ', inner)
  }

  return row(' ' + ansi.grey(truncate(SHORTCUTS, inner - 2)) + ' ', inner)
}

/* ------------------------------------------------------------ whole views --- */

// A bordered full-screen panel with `body` centred in it. Used by the two states
// that have no feed to show yet.
function panel(body, columns, rows) {
  const inner = columns - 2
  const lines = [rule(inner, { left: box.topLeft, right: box.topRight })]

  const height = rows - 2
  const top = Math.max(0, Math.floor((height - body.length) / 2))

  for (let i = 0; i < height; i++) {
    const line = i < top ? '' : (body[i - top] ?? '')
    lines.push(row(centre(line, inner), inner))
  }

  lines.push(rule(inner, { left: box.bottomLeft, right: box.bottomRight }))

  return lines.slice(0, rows)
}

// First run. A full-screen panel, because there is nothing else to show yet and
// asking for a name over an empty feed would look like an error.
function naming(state, columns, rows) {
  const body = [
    ansi.boldCyan('Welcome to Pulse.'),
    '',
    ansi.grey('The local social network.'),
    '',
    ansi.boldWhite('Choose a display name:'),
    '',
    ansi.cyan('> ') + ansi.white(safe(state.inputText)) + ansi.cyan('▏'),
    '',
    ansi.dim('enter to continue · ctrl+c to quit')
  ]

  if (state.notice !== null) {
    body.push('')
    body.push(ansi.yellow(safe(state.notice.text)))
  }

  return panel(body, columns, rows)
}

// Before the worker has said anything. Brief, but it is the difference between
// "starting" and "hung".
function booting(state, columns, rows) {
  return panel([ansi.boldCyan('PULSE'), ansi.grey('starting…')], columns, rows)
}

// No frame is worth drawing at this size, so say so instead of emitting a broken
// one. This is the whole of the small-terminal story: it does not crash, it does
// not corrupt, and it comes back the moment the window grows.
function tooSmall(columns, rows) {
  const message = truncate('Pulse needs a bigger window', columns)
  const middle = Math.floor(rows / 2)
  const lines = []

  for (let i = 0; i < rows; i++) {
    lines.push(i === middle ? pad(message, columns) : ' '.repeat(columns))
  }

  return lines
}

/* ---------------------------------------------------------------- render --- */

function render(state, now = Date.now()) {
  const columns = Math.max(1, state.columns | 0)
  const rows = Math.max(1, state.rows | 0)

  if (columns < MIN_COLUMNS || rows < MIN_ROWS) return tooSmall(columns, rows)

  if (state.view === VIEWS.BOOT) return booting(state, columns, rows)
  if (state.view === VIEWS.NAMING) return naming(state, columns, rows)

  const inner = columns - 2
  const sidebar = columns >= SIDEBAR_MIN_COLUMNS
  const strip = rows >= SHORTCUTS_MIN_ROWS
  const height = Math.max(1, rows - CHROME - (strip ? 1 : 0))

  const at = sidebar ? SIDEBAR : 0
  const paneWidth = sidebar ? inner - SIDEBAR - 1 : inner

  const pane = body(state, paneWidth, height, now)
  const rail = sidebar ? sidebarLines(state, height) : null

  const lines = [rule(inner, { left: box.topLeft, right: box.topRight }), header(state, inner)]

  lines.push(rule(inner, { left: box.teeRight, right: box.teeLeft, tee: box.teeDown, at }))

  for (let i = 0; i < height; i++) {
    lines.push(row(sidebar ? rail[i] + ansi.grey(box.vertical) + pane[i] : pane[i], inner))
  }

  lines.push(rule(inner, { left: box.teeRight, right: box.teeLeft, tee: box.teeUp, at }))
  lines.push(composer(state, inner))
  lines.push(rule(inner, { left: box.teeRight, right: box.teeLeft }))
  if (strip) lines.push(shortcuts(state, inner))
  lines.push(status(state, inner))
  lines.push(rule(inner, { left: box.bottomLeft, right: box.bottomRight }))

  return lines.slice(0, rows)
}

// The body region is whichever of the three things is currently in front. An
// overlay replaces the feed rather than floating over it, so there is exactly one
// thing on screen that responds to keys.
function body(state, paneWidth, height, now) {
  if (state.view === VIEWS.PEOPLE) return peopleCard(state, paneWidth, height)
  if (state.view === VIEWS.HELP) return helpCard(state, paneWidth, height)

  return feedPane(state, paneWidth, height, now)
}

module.exports = {
  render,
  ago,
  updateLabel,
  SIDEBAR,
  SIDEBAR_MIN_COLUMNS,
  MIN_COLUMNS,
  MIN_ROWS,
  SHORTCUTS,
  PLACEHOLDER,
  HELP_KEYS
}
