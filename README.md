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

**A meter that measures the right thing.** Auto-compaction is what actually ends
a train of thought, and it does not fire when the window fills. Claude Code holds
back room for one full model response, capped at 20,000 tokens, plus 13,000 of
headroom — so on a 1M window it compacts at **967,000**, and on 200K at
**167,000**. `ctxbar` computes that reserve rather than hardcoding it, so it stays
right when your model's output limit or compaction window differs:

```
effective = window − min(maxOutputTokens, 20000)
compacts  = effective − 13000
```

**100% means compaction is firing now.** Not "the window is theoretically full",
which is a number nothing in your session actually reacts to.

**Both arms, not just one.** Compaction can also arm *early*, around 20% below
the hard threshold — 72% of a 200K window against the hard arm's 83.5%. That gap
is why compaction seems to fire at wildly different points, and the bar marks it:

```
████████╎░  the ╎ is where it may go early
```

**Colour that escalates.** Green under 50%, yellow at 50, orange at 65, and a
blinking red 💀 at 80 — the point past which you want to be finishing something,
not starting it.

**It tells you when, not just how much.** From the rate the window has actually
been filling, the bar projects how long is left:

```
███████░╎░ 72% ~14m
```

Every other status line answers "how full is it". The question people actually
have is "how long have I got", and that is the one this answers. It stays
silent until it has enough history to mean it, and forgets everything before a
compaction rather than averaging across the cliff.

**It remembers what the bar forgets.** After a compaction the bar drops back
near empty, which looks exactly like a fresh session — but the session is now
running on a summary, and after the second compaction on a summary of a
summary. The count stays on the line:

```
██░░░░░░╎░ 18% │ ⟲ 3 compactions · new session?
```

Low context with three compactions behind it is the moment to start fresh,
and nothing else on the line can tell you that.

**A model that knows too.** An optional `PostToolUse` hook reads those same
metrics and quietly tells Claude when context is running low, so it can wrap up instead of
launching a fresh subsystem tour at 92%. Advisory only — it informs the model and
tells it to raise the matter with you; it never orders it to abandon your work or
start writing handoff files on its own.

---

## Install

```bash
git clone https://github.com/frank-alonso/ctxbar.git
cd ctxbar
node bin/ctxbar.js install
```

That writes a `statusLine` entry and a `PostToolUse` hook into
`~/.claude/settings.json`, then you restart Claude Code. Your other settings are
preserved and an existing status line from another tool is left alone unless you
pass `--force`. The first write also leaves a `settings.json.bak` beside it.

Two caveats worth knowing: the file is rewritten with two-space indentation, so
a differently-formatted `settings.json` gets reformatted; and the command it
stores embeds absolute paths to this checkout and to your current `node`, so
moving either means re-running `install`. `ctxbar doctor` checks for exactly
that.

Once published to npm, `npm i -g ctxbar && ctxbar install` will be the shorter
route. Avoid `npx` for the install: it burns a path inside npm's transient cache
into your settings, and the status line dies silently when that cache is pruned.

### Options

| Flag | Effect |
| --- | --- |
| `-g, --global` | Install to your user config directory (default). Honours `CLAUDE_CONFIG_DIR`. |
| `-l, --local` | Install to `./.claude/settings.local.json` for one project only. |
| `--shared` | Install to the committed `./.claude/settings.json`. Bakes machine-specific paths into a shared file — rarely what you want. |
| `--no-monitor` | Status line only — skip the agent-facing warnings. |
| `--force` | Replace a status line configured by something else. |

### Other commands

```bash
node bin/ctxbar.js preview     # render the bar at several usage levels
node bin/ctxbar.js doctor      # report what is wired up, and whether it still resolves
node bin/ctxbar.js uninstall   # take it back out, leaving your other settings intact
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
get a dangling separator. Default: `["model", "dir", "context", "compactions"]`.

| Segment | Renders |
| --- | --- |
| `model` | Shortened model name, e.g. `Opus 5` |
| `dir` | Basename of the working directory |
| `branch` | Current git branch, if any |
| `context` | The meter |
| `session` | This session's cost and elapsed time — `$0.12 · 45m` |
| `limits` | Rate-limit usage — `5h 24%  7d 41%` |
| `compactions` | Times this session has compacted — `⟲ 2 compactions`, including `⟲ 0 compactions` for a clean one. |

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
| `autoCompactWindow` | `null` | Window to measure against, before the reserve is subtracted. `null` reads `CLAUDE_CODE_AUTO_COMPACT_WINDOW`, then your `autoCompactWindow` setting, then the model's limit. Accepts `200000`, `500k`, `1M`, or a bare `100`–`1000` meaning thousands. |
| `maxOutputTokens` | `null` | Your model's max output, which sets part of the reserve. Only matters below 20,000. Read from `CLAUDE_CODE_MAX_OUTPUT_TOKENS` when unset. |
| `showEarlyArm` | `true` | Mark where compaction may arm early. |
| `earlyArmChar` | `╎` | The mark. |
| `contextWindowFallback` | `1000000` | Window size assumed when the host reports none. |
| `showEta` | `true` | Project time until compaction from the fill rate. |
| `etaHorizonSeconds` | `14400` | Beyond this the estimate is suppressed — it isn't news yet. |
| `trustReportedWindow` | `false` | Take the host's window at face value. See below. |
| `windowOverride` | `null` | Force a window size outright. |

### When the host misreports the window

Claude Code has been observed reporting a 200K context window on sessions
actually running 1M, which pegs the meter at 100% within minutes. Two
independent signals correct it: a model naming itself extended-context
(`[1m]`, `1M context`), and a token count that already exceeds the window it
was supposedly capped at — which cannot happen, and so proves the report
wrong.

The correction only ever moves upward, and only to a window size the host
actually uses. Set `trustReportedWindow: true` to disable it, or
`windowOverride` to state the size yourself.

### Usage options

`session` reads the payload's `cost` block, which is always present. Cost is
Claude Code's own client-side estimate and resets when `/clear` starts a new
session, so treat it as indicative rather than a bill.

`limits` reads `rate_limits`, which appears **only for Claude.ai subscribers**
and **only after the first API response** — each window can be absent on its
own. When it's missing the segment renders nothing rather than a misleading
`0%`.

It stays quiet until there is something to say, then grows where the problem
is:

```
5h 32%  7d 35%           both comfortable
5h 62%⇡  7d 35%          the 5h window is running ahead of its clock
5h 88%⇡ (2h)  7d 35%     close enough that the reset time matters
5h 100% (15m)  7d 35%    spent; all that is left to know is when it returns
```

The `⇡` marks consumption running ahead of elapsed time — on course to exhaust
the window before it resets. Only the direction is shown, never a magnitude:
the gap between consumption and the clock is not proportional to anything you
can act on, and its range shrinks toward zero exactly as the outcome becomes
certain. It appears only past 50% consumed, only after the window is properly
under way, and never once the allowance is spent — because at that point
there is no pace left to run ahead of.

| Key | Default | Notes |
| --- | --- | --- |
| `showFiveHour` / `showSevenDay` | `true` | Which rate-limit windows to show. |
| `showReset` | `true` | Countdown to the window reset, `(2h)`. `'auto'` shows it once the number is worth acting on; `true`/`false` force it. |
| `resetFormat` | `'duration'` | `'clock'` renders the reset as a wall-clock time, `(3:45pm)`, instead of a countdown. |
| `detail` | `'compact'` | `'verbose'` swaps the `⇡` mark for the projected figure, `→155%`. |
| `showCost` / `showDuration` | `true` | Session cost and wall-clock time. |
| `showLines` | `false` | Lines added and removed, `+156/-23`. |

Rate limits get their own colour bands via `limitThresholds` (default
`50 / 75 / 90`), separate from the context bar's — 80% of a weekly allowance
warrants more alarm than 80% of one conversation.

### Compaction options

The count comes from the session's transcript, where Claude Code writes a
`compact_boundary` record each time it compacts, marked `auto` or `manual`. So
it includes compactions from before ctxbar was installed, and it resets with
`/clear`, which starts a new transcript. Transcripts run to tens of megabytes,
so only the part added since the last repaint is read; the position is kept in
a small file in the temp directory.

```
⟲ 0 compactions                    dim: nothing has compacted
⟲ 1 compaction                     dim
⟲ 2 compactions                    yellow
⟲ 3 compactions · new session?     orange: worth starting fresh
⟲ 3 compactions (1 manual)         manual /compact runs count too, and are named
⟲ 2 compactions · last 12m ago     with showLast
```

Zero is shown rather than left blank, so a clean session reads as "nothing
has compacted" and not as a segment that isn't installed. The segment is blank
only when the count genuinely can't be known — no transcript path in the
payload, or a file that can't be read — rather than showing a zero it can't
vouch for.

Manual compactions count toward the colour as well: a summary loses detail
however it was asked for. `label: "short"` trades the word for width: `⟲0`,
`⟲3 new session?`.

| Key | Default | Notes |
| --- | --- | --- |
| `warnAt` | `2` | Count at which the segment turns yellow. |
| `highAt` | `3` | Count at which it turns orange and suggests a new session. |
| `showLast` | `false` | Append how long ago the last compaction was. |
| `suggestNewSession` | `true` | Say `new session?` at `highAt`. |
| `showZero` | `true` | Show `⟲ 0 compactions` rather than nothing. |
| `label` | `'long'` | `'short'` drops the word: `⟲2`. |

These live under a `compactions` key in the config file.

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
CTXBAR_COMPACT_WINDOW=600k
CTXBAR_WINDOW_SIZE=1000000
CTXBAR_MAX_OUTPUT_TOKENS=4096
CTXBAR_EARLY_ARM=0
CTXBAR_EARLY_ARM_CHAR=|
CTXBAR_LIMIT_THRESHOLDS=50,75,90
CTXBAR_SHOW_5H=1
CTXBAR_SHOW_7D=1
CTXBAR_SHOW_RESET=auto
CTXBAR_RESET_FORMAT=clock
CTXBAR_SHOW_ETA=0
CTXBAR_ETA_HORIZON=7200
CTXBAR_TRUST_WINDOW=1
CTXBAR_WINDOW_OVERRIDE=1000000
CTXBAR_USAGE_DETAIL=verbose
CTXBAR_SHOW_COST=1
CTXBAR_SHOW_DURATION=1
CTXBAR_SHOW_LINES=1
CTXBAR_COMPACTIONS_THRESHOLDS=2,3
CTXBAR_COMPACTIONS_SHOW_LAST=1
CTXBAR_COMPACTIONS_SUGGEST=0
CTXBAR_COMPACTIONS_SHOW_ZERO=0
CTXBAR_COMPACTIONS_LABEL=short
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

`hooks/ctxbar-statusline.js` renders that to a line. The percentage is measured
against the compaction threshold rather than the window:

```js
const { hard, early } = compactionArms(windowSize, opts, env);
const used = Math.round((tokens / hard) * 100);
```

The window itself follows Claude Code's own precedence — the environment
variable, then your saved `autoCompactWindow` setting, then the model's limit —
and is capped at the model's window, as Claude Code caps it.

Token counts are **input-only** — input plus cache reads and writes, excluding
output — because that is how Claude Code derives its own percentage. Counting
differently would quietly disagree with `/context`.

The monitor hook runs on a different event and never sees the context window at
all, so the status line leaves it a small JSON file in the temp directory keyed by
session id — remaining percentage, used percentage, and a timestamp. The monitor
reads it after each tool call and decides whether to speak.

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
npm test              # 254 tests, no dependencies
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
lib/meter.js               compaction math, bar rendering, colour
lib/usage.js               session cost and rate-limit segments
lib/history.js             per-session fill rate, for the ETA
lib/compactions.js         compaction count, read incrementally from the transcript
lib/statusline.js          segment composition
lib/monitor.js             warn/escalate/debounce decisions
lib/bridge.js              the temp file between the two hooks
lib/config.js              defaults ← config file ← environment
```

## License

MIT
