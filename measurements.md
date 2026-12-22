# Measurements

All figures are paper PnL in USDC on 10,000 USDC starting capital, long
only, 10 bps fee + 5 bps slippage per side. The dev window is the kit's
published 136 hourly bars (a down tape: every symbol fell, -2.9% to
-14.7%); the final window is a fresh 72-hour forward window that does not
exist yet, so the measurements below weight fresh-start 72-hour behaviour
over dev-window fit.

## Official local grade (kit grader, dev window)

`node cli/makefun.mjs grade-local --kit . --bot <entry> --driver process`
(docker driver unavailable on the build machine: no docker binary).

- Net PnL **-132.57 USDC** (return -1.33%), 90% interval -204.92 .. -68.81
- 13 trades over 7 symbols, 0 rejected, max drawdown **1.45%**
- Fees 10.91 USDC; net PnL at 2x fees -143.19 USDC
- Guardrails met (>= 8 trades, drawdown <= 25%)
- L1 regrade reproduced byte for byte (deterministic)
- Buy-and-hold baseline on the same dev window: about **-869 USDC**
  (house baseline; local simulator reproduces -858)

So on the dev window the bot keeps roughly 85% of the buy-and-hold loss
off the book while still trading enough to clear the guardrails.

## Local simulator (validated against the grader)

A small Python simulator (next-open fills, 15 bps/side, sell proceeds do
not fund same-reply buys, unfunded buys retry next bar) reproduces the
grader's dev result within ~8 USDC (-124.5 simulated vs -132.6 graded;
the gap is pool-impact/flatten details). It was used for the trials
below; every number is a mean over the stated set, not a best case.

### Fresh-start 72-hour sub-windows of the dev data

Nine overlapping 72-bar slices (starts every 8 bars), bot restarted from
cash on each slice, exactly as in the final:

- Mean PnL **-51.5 USDC** vs buy-and-hold mean **-279.4 USDC**
  (mean excess **+227.9**), beating buy-and-hold on 7 of 9 slices
- Mean 21.6 trades per slice, worst max drawdown 1.33%

### Block bootstrap with drift shifts

Joint circular block bootstrap (6-hour blocks, cross-asset correlation
preserved), 72-hour paths, with an added per-hour drift to probe tapes
the dev window does not contain. Mean excess over buy-and-hold and mean
PnL, 12 paths per drift:

| drift/hour | mean PnL | mean excess vs buy-and-hold |
|-----------:|---------:|-----------------------------:|
| -0.05%     |  -162.1  |                       +1042  |
| +0.03%     |  -117.7  |                        +572  |
| +0.11%     |   -22.9  |                        +123  |

The bootstrap paths are resampled from a down tape, so absolute PnL stays
negative even at positive drift shift; the point is the excess column:
the bot beats buy-and-hold across down, flat and up drifts, with the
margin shrinking as the tape rises — the expected shape for a
confirmation-gated book, and the reason the exposure cap is 94% rather
than something defensive.

## Families tried and rejected

Same simulator, same sub-windows and bootstrap:

- **Constant 35% exposure**, rebalanced every 12 bars: dev -307.5,
  sub-window mean -97.4 (excess +182), bootstrap excess +778/+452/+104.
  Simple and decent in a down tape, but it never commits in an up tape
  and never hides in a crash.
- **Portfolio regime exposure** (median momentum -> total exposure, no
  per-symbol gate): dev -374.0, sub-window mean -102.2 (excess +177),
  26 trades/slice. Scaling the whole book whipsaws: it buys bounces in
  every symbol at once and pays for it in churn (42 dev trades).
- **Per-symbol EMA/momentum gates without a regime cap** and hard top-k
  rotation were also tried in earlier rounds of this search; both churn
  (tens of extra trades) for no excess gain.
- **Chosen hybrid** (probe + per-symbol confirmation + regime-capped
  exposure + hysteresis exits + partial adjustment): dev -124.5
  simulated / -132.6 graded, sub-window mean -51.5 (excess +228),
  bootstrap excess +1042/+572/+123, ~22 trades per 72 hours.

## Neighbourhood check (not a knife-edge)

One-at-a-time parameter neighbours of the chosen configuration, same
simulator. Dev PnL / sub-window mean PnL:

- Probe 0.5% / 1.2% (chosen 0.8%): -107.3/-46.4 and -147.4/-58.3
- Adjustment 0.55 / 0.85 (chosen 0.70): -108.2/-45.7 and -140.7/-56.0
- Exit confirm 3 checks (chosen 2): -124.5/-48.4
- EMA 6/18 and 12/36 (chosen 9/27): -104.2/-51.8 and -124.5/-55.0
- Momentum floor 0 (chosen 0.25%): -131.3/-44.1
- Exposure cap 85% / 98% (chosen 94%): -123.9/-50.4 and -124.5/-51.9
- No score/vol tilt: -124.5/-52.0

Every neighbour sits in the same band; the chosen point is a middle of
the plateau, not its peak, which is deliberate for a forward window.

## Known limitations

- The dev tape is one down-trending sample; the bootstrap mitigates but
  cannot invent a sustained bull tape. In a violent melt-up from bar 0,
  the probe-plus-confirmation design will lag buy-and-hold for the first
  12-24 bars and may not catch up — that is the price of the downside
  protection, accepted explicitly.
- Trade count relies on the probe (7 buys) plus adds/exits; a perfectly
  flat tape is covered by the bar-62 rotation floor (orders >= 11).
- Simulator fills ignore pool price impact; at these notionals against
  the recorded pool depths the grader shows the effect is small
  (the ~8 USDC dev gap above).
