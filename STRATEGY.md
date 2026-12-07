# Strategy: confirmed-breakout trend follower with a three-stage exit

## What it does

The bot trades ETH, SOL and RAY against BTC on 15-minute candles. It is a
trend follower, not a scalper: in the practice window the three assets mostly
chopped sideways for two and a half days and then rallied together, and the
baseline momentum bot lost 21% by buying every up candle and selling every
down one (440 trades of fee bleed). This bot waits for a real trend, buys once
per asset, and lets the winner run.

## Entry (per asset, when flat)

All of these must hold on the asset's line:

1. **Breakout** — the close is above every close of the previous 16 bars (4h).
2. **Trend** — the close is above the 8-bar mean (2h) and the 8-bar mean is
   above the 32-bar mean (8h).
3. **Margin** — the close sits at least 0.5% above the 8-bar mean, so a
   one-bar wiggle around the mean does not trigger a buy.
4. **Momentum** — the close is at least 2% above the close 8 bars ago.
   *(Reviser change 1.)* A new 16-bar high on a flat 2-hour drift is usually
   a fake-out in chop: the practice window's first losing RAY entry was up
   only 0.45% over 8 bars, while the real rally entries were up 1.9–2.7%.
   This filter removes that entry outright.
5. **Market-wide** — at least one of the other two assets is in the same
   uptrend (close > 8-bar mean > 32-bar mean). A move shared by the market is
   trusted; a lone asset's spike is usually noise.

Then it buys **33% of total holdings** *(reviser change 2: was 30%)*. When
all three assets confirm together the three buys come to ~99% of equity, so
the bot is nearly fully invested in a confirmed market-wide move instead of
leaving 10% idle; the rally positions each gained 7–9%, so the extra size is
worth ~0.5% of final BTC at a cost of ~0.16pp of drawdown. After a stop-out
it waits 8 bars before re-entering the same asset, and it makes no signal
buys from step 272 (the last ~4h of the 288-step window).

## Exit (per asset, when holding)

Three stages, all read off the close:

- **Hard stop** — if the close falls 2% below the entry fill price, sell
  everything. The trade was wrong; the loss is capped at ~2% of the stake.
- **Trailing stop** — once the position is 2% in profit, the stop arms: sell
  everything if the close falls 4% below the highest close since entry.
- **Time stop** — *(reviser change 3)* if the position has been held 24
  bars (6h) and the close is still below the entry fill + 1.5%, sell
  everything. A breakout that has gone nowhere in 6 hours is a failed
  breakout: in the practice window the second RAY entry sat 104 bars and
  bled to the −2% hard stop; the time stop exits the same trade at −0.06%
  after 25 bars instead. It never fires on the rally trades — they are up
  well over 1.5% by bar 24 — and it is what keeps a losing trade from tying
  up a third of the capital for a whole day.

There is deliberately no exit on a fast-mean cross or on a small pullback:
on the practice data those exits whipsawed in chop and the 0.3% fee per
trade ate the edge. The wide trail is what keeps the worst drawdown shallow
while the position rides a multi-day trend.

## Endgame and eligibility

- No signal buys from step 272: a buy that late has no time to earn back its
  0.3% fee before the forced closing sale.
- **Safety trade**: if no trade has filled by step 272, the bot buys 20% on
  each asset's line anyway. An entry with no filled trade ranks below every
  entry that traded and takes no prize, so this guarantees the entry clears
  the one-trade bar even in a window with no setup at all. The cost is one
  small position held for the last 15 bars.

## Bookkeeping (how it knows what it holds)

The replay never tells the bot its balance. The bot keeps its own exact
ledger: BTC balance, quantities, pending orders and latest closes. An order
fills at the next candle's open, so when an asset's next line arrives (its
`t` is exactly the pending order's `t` + 15 minutes) the bot applies the fill
at that candle's open — a buy adds `floor(spend x 0.997) / open` units and
subtracts the spend, a sell adds the after-fee proceeds. A later line means
the order was rejected (no candle) and nothing changes. Buys are sized off
total holdings but capped by the BTC actually free (balance less pending buy
spends), so a buy is never rejected for insufficient funds.

## Determinism and arithmetic

- No randomness, no clock, no network, no floating point. Every price
  comparison is exact `BigInt` integer arithmetic (e.g. "close above the
  8-bar mean" is `close x 8 > sum of last 8 closes`), so two runs decide
  identically on every line.
- State is tiny (a few hundred closes per asset); the bot answers each line
  in well under a millisecond.

## Backtest (practice window, 2026-12-01 to 2026-12-04, 288 steps)

Measured with an exact local replay of the ledger rules, then confirmed with
the kit's `grade-local`:

| bot | score (pBTC) | final BTC | worst drawdown | trades |
| --- | --- | --- | --- | --- |
| momentum baseline | 620,892,344,722 | 0.788 | 21.20% | 440 |
| buy-and-hold 33% x3 (ineligible, 0-trade bar aside) | 1,054,375,555,056 | 1.081 | 2.45% | 3 |
| **builder version** | **1,033,065,567,126** | **1.051** | **1.73%** | **7** |
| **revised version (this bot)** | **1,048,533,077,774** | **1.069** | **1.89%** | **5** |

The revised bot's trades: RAY bought step 119, time-stopped step 144 at
−0.06% (the builder's version held the same setup 104 bars to −2.00%);
RAY/SOL/ETH bought steps 230/231/232 at the start of the joint rally and
held to the end (+9.4%/+7.2%/+7.0% unrealised). The first fake RAY breakout
(step 64, −2.63% in the builder's version) never triggers under the momentum
filter. Total fees paid: 0.00796 BTC (5 trades).

## Reviser changes (what changed vs the builder version, and why)

1. **Momentum filter on entry** — the close must be ≥ 2% above the close 8
   bars ago. Kills the step-64 fake RAY breakout (8-bar return only +0.45%)
   while passing all three rally entries (+1.9% to +2.7%).
2. **Buy size 30% → 33%** — three confirming assets now invest ~99% of
   equity instead of ~90%.
3. **Time stop** — exit after 24 bars held with less than +1.5% gain over
   the entry fill. Turns the 104-bar −2.00% RAY bleed into a 25-bar −0.06%
   exit and frees the capital.

Each change was grid-tested on its own before combining. The time stop
alone scores 1,042,139,186,257 (+0.88% vs builder) and is the best of the
three on the sign-flipped (downtrend) window; the momentum filter alone
scores 1,037,379,500,073; size 33% alone scores 1,036,453,781,116. Things
tried and rejected: breakout-strength filter (≥100bp over the 16-bar high)
scores higher on the full window (1,045,277,738,984) but drops the demeaned
(choppy) window to 989,033,284,352, so it was not kept; add-on buys
(pyramiding +20% once +2% in profit) raised the drawdown to 2.47% and
lowered the score; a longer re-entry cooldown blocks the step-230 rally
re-entry that follows the step-220 stop-out, so the cooldown stays 8 bars.

## Robustness (same checks as the builder version)

| window | builder | revised |
| --- | --- | --- |
| full practice | 1,033,065,567,126 | 1,048,533,077,774 |
| sign-flipped (downtrend mirror) | 936,583,913,000 | 970,894,074,715 |
| demeaned (choppy, drift removed) | 1,018,717,080,133 | 1,020,605,204,123 |
| first half (144 steps) | 981,316,671,298 | 992,637,256,017 |
| second half (144 steps) | 1,048,987,884,241 | 1,049,917,317,942 |

The revised version is ahead of the builder version on every check, not just
the full window. Two caveats: the momentum filter is the tightest of the
three changes — a genuine rally that rises more slowly than 2% in 2 hours
would enter late or not at all, in which case only the step-272 safety trade
covers the one-trade bar; and the larger size lifts the worst drawdown from
1.73% to 1.89% (the late-window pullback now acts on ~99% invested instead
of ~90%). Both are accepted: the filter's 2% is a round threshold, not a
value tuned to a single bar, and the drawdown increase is 0.16pp for +1.5%
of score.

The bot gives up a little of buy-and-hold's final BTC in exchange for a
shallower drawdown and, more importantly, for protection the hold bot lacks:
on a sign-flipped (downtrend) copy of the practice window it scores
0.971 vs buy-and-hold's 0.821, and on a demeaned (choppy) copy 1.021 vs
0.913. Split-half checks (first/second 144 steps) score 0.993 / 1.050,
so the result is not one lucky stretch.
