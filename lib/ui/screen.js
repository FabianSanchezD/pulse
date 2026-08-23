// The only thing in Pulse that touches the terminal.
//
// It owns four pieces of global state -- the alternate screen buffer, the
// cursor, stdin's line discipline, and stdin's raw mode -- and all four of them
// outlive the process if they are not put back. That is why they are all in one
// object with one `restore()`: a full-screen app that exits leaving the terminal
// in raw mode with no cursor is a bug the user has to fix with `reset`.
//
// Everything above this file deals in arrays of strings.
//
// -------------------------------------------------------------------------
// Why not a TUI framework
// -------------------------------------------------------------------------
//
// Bare is not Node. It has no `require('tty')`, no `process.binding`, no
// `child_process`, and no npm-installed native modules unless they ship Bare
// prebuilds. So blessed (which shells out to `tput` and reads terminfo off the
// filesystem) and Ink (React, a custom reconciler, and Node's `stream`) are not
// "heavy" here, they are non-starters -- and finding that out after the app is
// written to their API is expensive.
//
// What Bare *does* have is the two modules this file uses, both Holepunch's own
// and both already in Pulse's dependency tree before this milestone:
//
//   bare-tty             raw mode, `columns`/`rows`, and a `resize` event that
//                        is really SIGWINCH via bare-signals
//   bare-ansi-escapes    escape sequence constants, and a key decoder that
//                        turns terminal bytes into named keys
//
// Together that is everything a full-screen renderer needs, with no filesystem
// access, no subprocesses, and nothing that behaves differently in a standalone
// `bare-build` binary than it does under `bare bin.mjs`. The renderer on top is
// ours, which is a few hundred lines -- and the reason it is worth those lines
// is that they cannot break in a way we cannot fix.

const process = require('bare-process')
const KeyDecoder = require('bare-ansi-escapes/key-decoder')
const EventEmitter = require('bare-events')

const ansi = require('./ansi.js')

// Fallbacks for when the size cannot be read, which is every non-TTY case.
const DEFAULT_COLUMNS = 80
const DEFAULT_ROWS = 24

module.exports = class Screen extends EventEmitter {
  constructor({ stdin = process.stdin, stdout = process.stdout } = {}) {
    super()

    this.stdin = stdin
    this.stdout = stdout

    // A TTY on both ends is the condition for the whole TUI: without it there
    // is no size to lay out to and no raw mode to read keys from. Piping Pulse
    // into `tee` or running it in CI lands here, and it must not hang or spew
    // escape sequences into a log file.
    this.interactive = stdout.isTTY === true && stdin.isTTY === true

    this.opened = false
    this.restored = false

    // Last painted frame, for diffing. A repaint that writes only the rows that
    // changed is what makes a full re-render on every feed update cheap enough
    // to be the only rendering strategy -- which matters because Autobase can
    // reorder the feed, so there is no correct incremental update to do.
    this._frame = []

    this._decoder = null
    this._onkey = null
    this._onresize = null
  }

  get columns() {
    return this.interactive ? this.stdout.columns || DEFAULT_COLUMNS : DEFAULT_COLUMNS
  }

  get rows() {
    return this.interactive ? this.stdout.rows || DEFAULT_ROWS : DEFAULT_ROWS
  }

  open() {
    if (this.opened) return
    this.opened = true

    if (this.interactive === false) return

    // Order matters on the way in and reverses on the way out: buffer, then
    // cursor, then input mode.
    this._write(ansi.enterAltScreen + ansi.cursorHide)

    this.stdin.setRawMode(true)

    // Raw mode means every byte arrives here, including the ones that used to be
    // the terminal's job. The decoder turns them into named keys; interpreting
    // those is lib/ui/keys.js, and acting on them is bin.mjs.
    this._decoder = new KeyDecoder()
    this._onkey = (key) => this.emit('key', key)
    this._decoder.on('data', this._onkey)

    // A read error on stdin is not worth taking the app down for -- it happens
    // on ordinary teardown when the pty goes away.
    this.stdin.on('error', noop)
    this._decoder.on('error', noop)

    this.stdin.pipe(this._decoder)

    // bare-tty raises this off SIGWINCH, which is the whole of resize handling:
    // the layout is a pure function of size, so a resize is a new size and a
    // repaint. The frame cache is dropped because every row moved.
    this._onresize = () => {
      this._frame = []
      this.emit('resize', { columns: this.columns, rows: this.rows })
    }
    this.stdout.on('resize', this._onresize)
  }

  // Paints a frame, writing only the rows that differ from the last one.
  //
  // Rows are drawn with an explicit cursor move and an erase-to-end-of-line, so
  // a row that got shorter does not leave the tail of its predecessor behind and
  // the paint does not depend on where the cursor happened to be.
  paint(lines) {
    if (this.interactive === false || this.opened === false) return

    let out = ''
    const rows = Math.min(lines.length, this.rows)

    for (let i = 0; i < rows; i++) {
      if (this._frame[i] === lines[i]) continue
      out += ansi.moveTo(i + 1, 1) + lines[i] + ansi.eraseLineEnd
    }

    // The frame shrank -- a resize down, or a view with fewer rows. Clear what
    // is left rather than leaving the previous frame's tail on screen.
    if (this._frame.length > rows) out += ansi.moveTo(rows + 1, 1) + ansi.eraseDisplayEnd

    if (out === '') return

    this._frame = lines.slice(0, rows)
    this._write(out)
  }

  // A plain line of output, for when there is no frame to put it in. In
  // interactive mode this is deliberately silent: the caller has already put the
  // message somewhere in the frame, and writing it here would tear the screen.
  note(text) {
    if (this.interactive) return
    this._write(String(text) + '\n')
  }

  // Puts the terminal back exactly as it was found.
  //
  // Idempotent and non-throwing, because it is called from the normal exit path,
  // from signal handlers, and from the uncaught exception handler -- and the
  // last of those is the one where it matters most and where the process is
  // least healthy.
  restore() {
    if (this.restored) return
    this.restored = true

    if (this.interactive === false) return

    try {
      if (this._onresize !== null) this.stdout.off('resize', this._onresize)
      if (this._decoder !== null) {
        this.stdin.unpipe(this._decoder)
        this._decoder.off('data', this._onkey)
      }
    } catch {}

    // Cooked mode before the buffer goes away, so a shell prompt drawn straight
    // after this behaves.
    try {
      this.stdin.setRawMode(false)
    } catch {}

    this._write(ansi.cursorShow + ansi.reset + ansi.leaveAltScreen)
  }

  // stdin holds the Bare event loop open, so it has to be let go explicitly or
  // the process lingers after the swarm is gone. Separate from `restore()`
  // because restore runs on the crash path too, where destroying streams is not
  // what we want.
  release() {
    try {
      this.stdin.pause()
      this.stdin.destroy()
    } catch {}
  }

  _write(text) {
    try {
      this.stdout.write(text)
    } catch {}
  }
}

function noop() {}
