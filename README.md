# Pump Replay Launch-Inflow Bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Kkajasd/pump-replay-20261213/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Kkajasd/pump-replay-20261213/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2` harness
(10 SOL paper bankroll, ranked by net PnL). No real funds are traded.

## Strategy

Two tiers:

- **Tier A — launch inflow.** Coins whose first slots after creation already
  show a broad crowd buying hard (at least 10 distinct buyers, buy volume at
  least 3× sell volume and at least 1.5× the curve's real reserves, real
  reserves 1.5–12 SOL, price not yet vertical) are disproportionately the ones
  that keep running. The bot buys those immediately at the harness cap of 1% of
  real reserves and exits mechanically: +80% take-profit, a trailing stop that
  arms at +18% and exits on a 9% give-back, a −10% stop-loss, a time stop, and
  immediate exit on creator selling or reserve collapse. Thresholds relax
  slightly after a long stretch with no qualifying launch.
- **Tier B — guardrail scalps.** The minimum bar needs a ≥0.01 SOL round trip
  on ≥20 coins inside the 6h window, and tier A signals are too rare to clear
  it alone. Spare slots therefore run minimum-size (~0.013 SOL) momentum
  scalps on fresh coins until 34 distinct round trips are banked, always
  keeping one slot free for tier A.

Stakes stay tiny against the 10 SOL bankroll (at most 5 open positions), so
drawdown stays far from the 50% guardrail. The bot is a pure function of the
event stream — no clock, no randomness, no network — so two executions
produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts` on Node 22.18+)
- `vendor/makefun-bot.ts` — the kit's zero-dependency bot shim, vendored as-is

## License

MIT
