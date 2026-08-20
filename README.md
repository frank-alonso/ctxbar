# ctxbar

A context-window meter for the Claude Code status line.

```
Opus 5 │ my-project │ ███████░░░ 72%
```

Claude Code tells you the model and the directory. It does not tell you how close
you are to running out of room — until it compacts mid-thought and you lose the
thread. `ctxbar` puts that number in front of you, and, optionally, in front of
the model as well.

---

## What it does

**A meter that measures the right thing.** Claude Code holds back part of the
context window to run auto-compaction in. That reserve is not yours to spend, so a
bar drawn straight from the reported percentage reads comfortable right up until
the moment it isn't. `ctxbar` rescales against the reserve: **100% means
auto-compaction is firing now**, not "the raw window is theoretically full."

**Colour that escalates.** Green under 50%, yellow at 50, orange at 65, and a
blinking red 💀 at 80 — the point past which you want to be finishing something,
not starting it.

**A model that knows too.** An optional `PostToolUse` hook reads the same numbers
and quietly tells Claude when context is running low, so it can wrap up instead of
launching a fresh subsystem tour at 92%. Advisory only — it informs the model and
tells it to raise the matter with you; it never orders it to abandon your work or
start writing handoff files on its own.

---

## Install

```bash
npx ctxbar install
```

That writes a `statusLine` entry and a `PostToolUse` hook into
`~/.claude/settings.json`, then you restart Claude Code. Nothing else is touched,
and an existing status line from another tool is left alone unless you pass
`--force`.

From a clone:

```bash
git clone https://github.com/frank-alonso/ctxbar.git
cd ctxbar
node bin/ctxbar.js install
```

### Options

| Flag | Effect |
| --- | --- |
| `-g, --global` | Install to your user config directory (default). Honours `CLAUDE_CONFIG_DIR`. |
| `-l, --local` | Install to `./.claude/settings.json` for one project only. |
| `--no-monitor` | Status line only — skip the agent-facing warnings. |
| `--force` | Replace a status line configured by something else. |

### Other commands

```bash
npx ctxbar preview     # render the bar at several usage levels
npx ctxbar doctor      # report what is currently wired up
npx ctxbar uninstall   # take it back out, leaving your other settings intact
```

`uninstall` only removes entries pointing at `ctxbar`'s own hooks, so hooks you
added yourself survive it.

---

## Configuring

Drop a `.ctxbar.json` in your project root (or your home directory — the nearest
one up the tree wins) and override whatever you like. Every field is optional.

```json
{
  "segments": ["model", "dir", "branch", "context"],
  "bar": {
    "width": 20,
    "showTokens": true,
    "thresholds": { "ok": 40, "warn": 60, "high": 75 }
  }
}
```

### Segments

The line is built from `segments`, in order, with empty ones dropped so you never
get a dangling separator. Default: `["model", "dir", "context"]`.

| Segment | Renders |
| --- | --- |
| `model` | Shortened model name, e.g. `Opus 5` |
| `dir` | Basename of the working directory |
| `branch` | Current git branch, if any |
| `context` | The meter |

### Bar options

| Key | Default | Notes |
| --- | --- | --- |
| `width` | `10` | Cells in the bar. Clamped to 1–80. |
| `filledChar` / `emptyChar` | `█` / `░` | Any single character. |
| `showPercent` | `true` | Print the number next to the bar. |
| `showTokens` | `false` | Append the absolute count, e.g. `(156k)`. |
| `color` | `true` | Set `false`, or export `NO_COLOR`, for plain text. |
| `blinkCritical` | `true` | Blink in the top band. Some terminals ignore this. |
| `criticalEmoji` | `💀` | Set `""` to drop it. |
| `thresholds` | `50 / 65 / 80` | Used-percent at which each colour takes over. |
| `autoCompactBufferPct` | `16.5` | The reserve to rescale against. Overridden automatically when `CLAUDE_CODE_AUTO_COMPACT_WINDOW` is set. |
| `contextWindowFallback` | `1000000` | Window size assumed when the host reports none. |

### Monitor options

| Key | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | Turn the agent-facing warnings off entirely. |
| `warnRemaining` | `35` | Remaining-percent at which the first advisory fires. |
| `criticalRemaining` | `25` | Remaining-percent for the escalated one. |
| `debounceCalls` | `5` | Tool calls to stay quiet for between advisories. |
| `staleSeconds` | `60` | Ignore metrics older than this. |

### Environment variables

Every one of these overrides the config file, which makes them handy for a
one-off session or a shell profile.

```
CTXBAR_WIDTH=20
CTXBAR_SEGMENTS=context,dir
CTXBAR_SEPARATOR=" | "
CTXBAR_FILLED_CHAR=■
CTXBAR_EMPTY_CHAR=·
CTXBAR_THRESHOLDS=40,60,75
CTXBAR_SHOW_TOKENS=1
CTXBAR_SHOW_PERCENT=0
CTXBAR_EMOJI=🔥
CTXBAR_BLINK=0
CTXBAR_COLOR=0
CTXBAR_BUFFER_PCT=20
CTXBAR_WINDOW_SIZE=1000000
CTXBAR_MONITOR=0
CTXBAR_MONITOR_WARN=40
CTXBAR_MONITOR_CRITICAL=20
CTXBAR_MONITOR_DEBOUNCE=10
```

`NO_COLOR` is honoured as well, and `CTXBAR_COLOR=1` overrides it if you want
colour back in a `NO_COLOR` environment.

---

## How it works

Claude Code pipes a JSON payload to the status line command on every repaint:

```json
{
  "model":   { "display_name": "Claude Opus 5" },
  "workspace": { "current_dir": "/home/you/project" },
  "context_window": {
    "remaining_percentage": 40,
    "context_window_size": 1000000,
    "total_input_tokens": 558000,
    "current_usage": { "input_tokens": 156000, "cache_read_input_tokens": 402000 }
  },
  "session_id": "…"
}
```

`hooks/ctxbar-statusline.js` renders that to a line. The normalization is one
expression:

```js
const usableRemaining = Math.max(0, ((remaining - bufferPct) / (100 - bufferPct)) * 100);
const used = Math.round(100 - usableRemaining);
```

The monitor hook runs on a different event and never sees the context window at
all, so the status line leaves it a small JSON file in the temp directory keyed by
session id — remaining percentage, used percentage, and a timestamp. The monitor
reads it after each tool call and decides whether to speak.

Token counts, when enabled, are **input-only** — input plus cache reads and
writes, excluding output tokens. That is how Claude Code calculates its own
percentage, and a bar that counted differently would quietly disagree with
`/context`.

One deliberate wrinkle: the bridge file records the **raw** used-percentage, not
the normalized one. The bar answers "how much usable room is left"; a warning
shown to the model should quote the same figure Claude Code's own `/context`
reports, or the two disagree by double digits and the model trusts neither.

### Failure behaviour

Both hooks run on every prompt and every tool call respectively, so both are
written to fail silently. A malformed payload, an unreadable config, a missing
temp directory — every error path prints nothing and exits 0. The status line
disappears; it never shows you a stack trace, and the monitor never blocks a tool
call. Both guard against a stdin that never closes, which happens with some pipe
setups on Windows and Git Bash.

Session ids are refused rather than sanitized if they contain path separators or
`..`, since they end up in a temp filename.

---

## Development

```bash
npm test              # 95 assertions, no dependencies
node bin/ctxbar.js preview
```

The rendering logic is pure — `lib/meter.js`, `lib/statusline.js`, and
`lib/monitor.js` take plain values and return strings, with all I/O confined to
the hook wrappers and `lib/bridge.js`. That is what lets the suite cover the whole
renderer without feeding stdin to a subprocess.

```
bin/ctxbar.js              CLI: install, uninstall, preview, doctor
hooks/ctxbar-statusline.js status line hook (stdin → line)
hooks/ctxbar-monitor.js    PostToolUse hook (stdin → advisory)
lib/meter.js               normalization, bar rendering, colour
lib/statusline.js          segment composition
lib/monitor.js             warn/escalate/debounce decisions
lib/bridge.js              the temp file between the two hooks
lib/config.js              defaults ← config file ← environment
```

## License

MIT
