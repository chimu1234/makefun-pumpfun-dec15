# Whale Rider: 25 SOL in 5 slots, pyramid to 2 SOL, +128% or -4%

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)
![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/chimu1234/makefun-pumpfun-dec15/rank.svg)
![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/chimu1234/makefun-pumpfun-dec15/reward.svg)

Entry for [Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
on make.fun: a deterministic paper-trading bot for the `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL, 10 SOL paper capital, at most 5 open
positions, each buy capped at 1% of a coin's real SOL reserve).

## The verdict

Most new pump.fun coins die quietly. The ones worth trading announce themselves:
at least **25 SOL of buys inside the first 5 slots**, spread over at least
**5 distinct buyers**. That is demand arriving faster than the bonding curve can
absorb it, and it is visible before any chart pattern exists. This bot does not
try to pick which whale coin moons. It takes a small first bite, pyramids only
into strength, and lets an asymmetric exit do the work: **+128% or -4%**.

## How it trades

- **Signal.** Every `CreateEvent` starts a watch. Buys landing within 5 slots of
  creation are summed per coin with their distinct buyers. A coin qualifies as a
  whale at 25 SOL / 5 buyers; the signal must complete within 24 slots of
  creation or it is stale momentum and ignored. Each coin is entered at most once.
- **First bite.** Sized by the harness cap itself -- about 1% of the coin's real
  SOL reserve (99% of the cap, clamped to 1 SOL). The cap is the market's own
  statement of how much size the coin can take.
- **Pyramid.** Every further +10% of curve price above the last add earns another
  add of one more reserve-cap bite (never over 0.5 SOL), up to **2 SOL
  total per coin**. Adds only ever follow strength; a falling coin is never
  averaged down.
- **Exits** (on estimated net proceeds over total cost, curve fees included):
  take profit at **+128%**, stop loss at **-4%** of cost in net proceeds
  (round-trip curve fees alone cost about 2.5%, so a tighter proceeds stop
  would fire on noise; buys also refuse to chase a curve that ran more than
  5% during the two-slot fill latency), a 30% trailing stop once the
  trade is up 20%, a floor lock at +5% once it has been up 45%, and a stale exit
  after 1200 slots of going nowhere so the slot frees for a fresh whale.
  Exits are evaluated before adds and entries in every batch.
- **Guardrail filler.** Coins with at least 12 SOL / 4 buyers early -- judged only after the
  5-slot window closes, so filler never blocks a whale entry -- get a small
  0.05 SOL position (never pyramided, only while at most two slots
  are busy, so filler never crowds out a whale). This keeps the entry comfortably
  past the "round trip of at least 0.01 SOL on at least 20 coins" bar even in a
  quiet six hours, at a size too small to hurt.

Most entries stop out for about -4% of a small first bite. The rare coin that
keeps climbing gets pyramided to 2 SOL and exits near +128% of a much larger
cost base. That asymmetry, not prediction, is the edge.

## Layout

- `main.ts` -- wires the strategy to the harness over stdin/stdout.
- `strategy.ts` -- the whole strategy: signal, sizing, pyramid, exits.
- `vendor/makefun-bot.ts` -- the official SDK shim from the competition kit,
  byte-identical to `sdk/ts/makefun-bot.ts`.
- `tests/strategy.test.ts` -- unit tests on synthetic batches (signal tiers,
  every exit branch, pyramid gating, determinism).

## Run it

```sh
node --test tests/strategy.test.ts   # unit tests
node main.ts                          # speak agent-fun/replay/v2 on stdin/stdout
```

Deterministic by construction: no clock, no randomness, no network, no file
writes. The same batches always produce byte-identical replies, which the
harness requires (each entry is executed twice and the action logs must match).

## Local grade

Graded with the official kit (`makefun grade-local`, process driver) on the
published 24-hour dev window: **net PnL +3.855 SOL** on 10 SOL capital, max
drawdown 15.2%, 112 distinct coins with 112 counted round trips (guardrail is
20), win rate 16.1%, 256 fills, and +3.170 SOL at double fees. The 90%
bootstrap interval is wide (-3.71 to +12.32 SOL), and the final window is six
hours of chain data that does not exist yet, so the dev grade is a sanity
check on guardrails and drawdown, not a promise. Two parameters were tuned on
this dev window because the plateau was broad, not a spike: buy slippage
tolerance 5% (250-1000 bps all graded within about 0.5 SOL of each other) and
the -4% proceeds stop (0.955-0.965 all similar), while lowering the +128%
take-profit or raising the 25 SOL whale bar both graded far worse.

MIT licensed. Paper money only; nothing here trades real funds.
