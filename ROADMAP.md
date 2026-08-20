# Roadmap

Parked ideas, with the reasoning behind them so future-me doesn't have to
re-derive it. Nothing here is committed to.

## Verified context

Compaction thresholds, confirmed against the Claude Code binary and the
official docs:

```
effective = window − min(maxOutputTokens, 20000)
hard      = effective − 13000          # 1M → 967,000 · 200K → 167,000
early     = effective − effective×0.2  # 1M → 784,000 · 200K → 144,000
```

The hard arm is fixed. The early arm's fraction comes from a remote gate and
can move without a client release, so treat it as indicative.

## Unclaimed, in rough value order

**Time-to-compaction ETA.** "compacts in ~14 min / ~6 turns", from a token
burn rate over recent turns. Every tool surveyed renders how *full* the window
is; none answers *when* it ends. Needs a small per-session ring buffer keyed on
session_id. Small.

**`--explain` mode.** One command reconciling our number against `/context`:
which threshold, which window, where the token count came from. The
ecosystem's dominant failure is a confident number that disagrees with
`/context`, with a large duplicate-issue cluster behind it and no tool
explaining itself. Small.

**Context sparkline.** `▁▂▃▄▅▆▇█` across the session, showing the compaction
sawtooth and refill rate. Confirmed absent in every project surveyed. Needs an
append-only sample file per session. Medium.

**1M-window rescue.** Claude Code has reported `context_window_size: 200000`
on some 1M sessions, which pegs any percentage at 100%. Detect from the model
id and from tokens exceeding the reported window. Small.

**Token trust-ladder.** Believe `total_input_tokens` only when it agrees with
`used_percentage` within a tolerance — some versions emit a cumulative session
counter on resume ticks. Small.

## Deliberately not building

A TUI configurator, a cost/pricing model, and deep git widgets. Each is a
large build, and each is thoroughly owned by an established project.

## Competitive note

The niche is saturated — 80+ projects. Measuring against the compaction
threshold is already shipped elsewhere. What is not: deriving the reserve
rather than hardcoding it (a flat 33,000 breaks on models whose output limit
is below 20,000), modelling both arms, and anything forward-looking.
