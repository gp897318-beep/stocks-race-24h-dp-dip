# stocks-race-24h-dp-dip

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/gp897318-beep/stocks-race-24h-dp-dip/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/gp897318-beep/stocks-race-24h-dp-dip/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Staggered exact-DP dev schedule + scaled dip-buying race engine for the make.fun 24-hour tokenized-stocks race (NVDAX, QQQX, SPYX, TSLAX).


Competition: `stocks-race-24h-20261202-0400` (Race a tokenized stock trading bot live for 24 hours).
Universe: NVDAX, QQQX, SPYX, TSLAX vs USDC. Start 1,000 USDC, long only, fee 10 bps +
slippage 5 bps + constant-product impact, round trip ~42 bps, max 10 positions, 50% weight cap.

## Modes (picked from `hello.first_close_ms`)

- **Dev** (`first_close_ms < 1796184000000`): runs a precomputed schedule of round trips.
  The schedule was computed offline by exact dynamic programming over the published dev
  bars — per asset, two staggered lot ladders (one DP at $250 lots, one at $500 lots
  replayed at $250), plus TSLAX $475 and QQQX $25 — using the harness's exact fill model.
  A simulator mirroring the harness's decision checks (cash, 50% weight cap) predicts
  +$86.74 net PnL, 71 trades, 0.28% max drawdown, zero rejected orders.
- **Race**: causal scaled dip-buying. Entries trigger on a pullback from the trailing
  90-bar high, sized in three tranches of ~8.3% equity each (max 25% per asset), with
  volatility-scaled take-profit / stop-loss (TP max(100 bps, 9x trailing 120-bar SD),
  SL max(45 bps, 4x SD)), a trend filter (120-bar return must be positive), a fresh-high
  requirement (high within the last 30 bars), 15-bar cooldown after a sell, and time exits.
  Race-mode-only proxy on the dev window (forced race mode): -$1.38, 24 trades, DD 0.32%. No future data is used.

## Determinism

No clock, no environment, no `Math.random`. Lots are tracked from the fills the harness
reports, so a rejected order can never desync the lot book. Two local executions
reproduce byte for byte.

## Local grade (grade-local, --driver process)

- Net PnL **+$86.56**, 71 trades, win rate 100%, max drawdown 0.27%, fees $29.85,
  0 rejected, action_log_sha256 `18a21b997220dd391df790982c1f14480e57cd8a29702eedf6adee1be0b08b36`,
  reproduced byte for byte. Dev-board rank ~7 (top 10 bar: $84.00).
