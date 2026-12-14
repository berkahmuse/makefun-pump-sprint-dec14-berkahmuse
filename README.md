# Breadth-confirmed two-sleeve Pump.fun paper trader


[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/berkahmuse/makefun-pump-sprint-dec14-berkahmuse/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/berkahmuse/makefun-pump-sprint-dec14-berkahmuse/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

Entry for the make.fun competition
[Pump.fun 6H Paper Sprint (Dec 14)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
(`u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2`, `pumpfun-replay/v2`,
ranked by net PnL on 10 SOL of paper money).

![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)

## Strategy

Medium-low risk, breadth first. One entry per coin, no adds — pyramiding into
a bonding curve after the first fill was consistently negative in dev
backtests, as were unconditional momentum, launch sniping without a breadth
filter, and dip-buying.

- **Sleeve A, early breadth.** A launch in its first 3 slots with 8+ buy
  trades from 6–12 distinct buyers, zero sells, a creator buy of 0.15–5 SOL
  in the create slot, and 2–65 SOL of real reserve. Stake up to 0.3 SOL
  (capped at 1% of real reserve), take profit +9%, stop −12%, trailing stop
  30% armed at +15%, time exit after 120 slots.
- **Sleeve B, mature burst.** A coin at least 1500 slots old whose last 60
  slots show ≥ 0.8 SOL net inflow from ≥ 12 distinct buyers, price within 7%
  of the window high and up at most 35% in the window, 1–40 SOL real
  reserve. Stake up to 0.7 SOL (same cap), take profit +40%, stop −22%, time
  exit after 300 slots.
- **Creator-sell block.** Both sleeves skip a coin whose creator sold within
  the last 10000 slots; that filter separated most dev losers.
- **Guardrail probe.** If distinct coins traded lag a 24-coin / 6-hour pace
  (by block time), buy 0.02 SOL of a liquid, creator-clean coin and sell it
  a few slots later, so the 20-coin round-trip minimum stays reachable in a
  quiet window.

Deterministic: no clock, no randomness, no I/O, no network. The bot is
`main.ts` plus the vendored make.fun SDK shim in `vendor/`.

## Dev backtest

Tuned by systematic sweeps on the kit dev window (128k events, 1222 coins)
with an offline simulator, then graded with `makefun grade-local`. See the
commit history and the entry record for the graded dev score.
