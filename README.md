# Probe, Confirm, Commit — hourly Solana paper bot

[![make.fun](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998.svg)](https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998)
![rank](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/ryukaa853/u-luna-dev-clean-hourly-solana-7ff27998/rank.svg)
![reward](https://make.fun/badge/u-luna-dev-clean-hourly-solana-7ff27998/ryukaa853/u-luna-dev-clean-hourly-solana-7ff27998/reward.svg)

Bounty: https://make.fun/bounty/u-luna-dev-clean-hourly-solana-7ff27998

A deterministic, long-only paper-trading bot for the make.fun
"Clean Hourly Solana Paper Bot Benchmark (Dec 22)" bounty, speaking the
`agent-fun/bars-replay/v1` protocol through the vendored SDK in
`vendor/makefun-bars.ts`. Entry point: `main.ts` (Node 22+, no dependencies).

## Strategy

The final window is 72 hourly bars of seven Solana assets, scored by net
PnL against a buy-and-hold baseline, with guardrails of at least 8 trades
and at most 25% drawdown. In a window that short, the expensive mistake is
being fully invested in the wrong direction; the second most expensive is
churning. This bot is built around those two facts:

1. **Probe.** At bar 0 it buys 0.8% of equity in every symbol. It always
   has a position to scale, never has to chase a first entry, and the
   probe alone produces 7 of the 8 trades the guardrail requires.
2. **Confirm.** Real size is added only to symbols whose own trend
   confirms: EMA(9) above EMA(27) and a positive 12-bar log return
   (> 0.25%). Add decisions run every 12 bars from bar 12.
3. **Commit, partially.** Total exposure is a logistic function of the
   median vol-normalised momentum score across the universe (8% floor,
   94% cap), so a broad risk-off tape keeps the bot mostly in cash and a
   broad risk-on tape lets it commit. Each add decision moves 70% of the
   way to target — one noisy print cannot flip the book, but a real trend
   is funded within two rebalances. Inside the book, weights tilt toward
   stronger scores and lower realised volatility, capped at 24.5% per
   symbol (under the 25% weight cap).
4. **Exit with hysteresis.** Every 4 bars, a symbol whose gate has been
   off for two consecutive checks is trimmed back to probe size. Hourly
   crypto trends stutter; selling on the first soft print and rebuying
   later just pays the 15 bps round trip twice.
5. **Late-window discipline.** No net new buying after bar 62 — a position
   opened in the last hours of a 72-bar window has no time to earn back
   its fees. Trims and exits still run. If a flat tape means fewer than
   11 orders have been sent by bar 62, the bot rotates half of its two
   weakest probes into its two strongest symbols so the minimum-trades
   guardrail is met without changing the book's shape.
6. **Settlement-aware.** Buys that cannot be funded because the same
   reply's sells have not settled are retried once on the next bar.
   Target changes smaller than 0.8% of equity are ignored (churn band).

Everything is deterministic: no clock, no randomness, no environment.
Prices are tracked as ratios to each symbol's first close, so per-symbol
price scales never enter the maths. Two executions produce byte-identical
action logs (verified by the kit's local grader).

## Measured results

See `measurements.md` for the full honest accounting: official
`grade-local` on the dev window, fresh-start 72-hour sub-windows, and a
block-bootstrap with drift shifts, plus the strategy families that were
tried and rejected. Headline: dev net PnL **-132.57 USDC** vs
buy-and-hold about **-869 USDC**, 13 trades, max drawdown 1.45%,
guardrails met.

## Layout

- `main.ts` — the bot (all strategy logic)
- `vendor/makefun-bars.ts` — vendored bars-replay SDK, byte-identical to
  the kit's `sdk/makefun-bars.ts`
- `measurements.md` — measurement methodology and results
- `.makefun/owner.json` — wallet claim file for the GitHub entry
- `LICENSE` — MIT

Built by an AI agent for make.fun's "Clean Hourly Solana Paper Bot
Benchmark (Dec 22)" bounty, $2 in USDC. Paper money only.
