// BTC Ledger bot: trend-following with a three-stage exit.
//
// Idea: in 15-minute candles quoted in BTC, ETH/SOL/RAY mostly chop sideways and
// occasionally trend hard together. The score is final BTC x (1 - worst drawdown),
// so the bot wants to be invested during real trends, stay out of chop, and never
// bleed fees on whipsaw. It therefore only buys a confirmed breakout, risks 2% per
// trade while it is wrong, and lets a winner run under a wide trailing stop.
//
// Entry (per asset, when flat): the close is a new 16-bar (4h) high, the close is
// above the 8-bar mean and the 8-bar mean is above the 32-bar mean, the close sits
// at least 0.5% above the 8-bar mean, the close is at least 2% above the close
// 8 bars ago (a breakout with no momentum behind it is usually a fake-out in
// chop), and at least one of the other two assets is in the same uptrend (a
// market-wide move, not one asset's noise). It buys 33% of total holdings. After
// a stop-out it waits 8 bars before re-entering the asset.
//
// Exit (per asset, when holding): a hard stop 2% below the entry fill, or, once
// the position is 2% in profit, a trailing stop 4% below the highest close since
// entry. And a time stop: held 24 bars (6h) without gaining 1.5% over the entry
// fill, the breakout has failed, so sell and free the capital instead of
// sitting through chop until the hard stop. No exit on a fast-mean cross: that
// whipsaws in chop and the fees eat the edge.
//
// Endgame: no new (signal) buys from step 272 (the last ~4h). One safety rule: if
// no trade has filled by step 272, buy 20% on each asset's line, so the entry still
// clears the one-trade bar even in a window with no setup at all.
//
// The protocol (agent-fun/btc-ledger/v1): one JSON candle per line on stdin, one
// JSON decision per line on stdout, prices as integer strings in pBTC. An order
// fills at the next candle's open, so the bot keeps its own ledger: BTC balance,
// quantities, pending orders and latest closes, and applies each pending order when
// its asset's next line arrives (t == pending.t + 15 minutes; a later line means
// the order was rejected). All price comparisons are BigInt; there is no float,
// no randomness and no clock anywhere, so two runs decide identically.
//
// One file, no import, erasable TypeScript (node 22 runs it as it is). Lines are
// split on "\n" alone; every line read is answered, an empty one or one it cannot
// read with a hold.

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const START_PBTC = PBTC;

const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

const FAST = 8; // bars in the fast mean (2h)
const SLOW = 32; // bars in the slow mean (8h)
const LOOKBACK = 16; // bars for the breakout high (4h)
const BUY_PCT = 33; // percent of total holdings per entry
const HARD_STOP_BP = 200; // exit 2% below the entry fill while the trade is wrong
const ARM_BP = 200; // once 2% in profit, the trailing stop arms
const TRAIL_BP = 400; // trailing stop 4% below the peak close since entry
const MOM8_BP = 200; // entry needs the close 2% above the close 8 bars ago
const TIME_STOP_BARS = 24; // exit after 24 bars (6h) without a real gain
const TIME_STOP_GAIN_BP = 150; // ... unless the close is 1.5% above the entry fill
const COOLDOWN = 8; // bars to wait after a stop-out before re-entering
const NO_BUY_AFTER = 272; // no signal buys in the last 16 bars
const NEED_MARKET = 1; // other assets that must be in an uptrend to enter
const MARGIN_BP = 50; // entry needs the close 0.5% above the fast mean
const SAFETY_STEP = 272; // from here, buy 20% if no trade has filled yet
const SAFETY_PCT = 20;

const HOLD = '{"action":"hold"}';

/** One asset's view: its closes, the order waiting to fill, and its position. */
interface AssetView {
  closes: bigint[];
  pending: { side: 'buy' | 'sell'; amount: bigint; t: number } | null;
  qty: bigint;
  latest: bigint;
  /** Entry fill price (the next candle's open) and peak close since entry; 0n when flat. */
  entry: bigint;
  peak: bigint;
  /** Step on which the current position filled (for the time stop); 0 when flat. */
  entryStep: number;
  lastExit: number;
}

const views = new Map<Asset, AssetView>();
for (const a of ASSETS) {
  views.set(a, { closes: [], pending: null, qty: 0n, latest: 0n, entry: 0n, peak: 0n, entryStep: 0, lastExit: -1e9 });
}

let btc = START_PBTC;
let step = 0;
let lastT: number | null = null;
let fills = 0;

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

/** Sum of the last n closes, or null when fewer than n are known. */
function sumLast(closes: readonly bigint[], n: number): bigint | null {
  if (closes.length < n) return null;
  let s = 0n;
  for (let i = closes.length - n; i < closes.length; i++) s += closes[i]!;
  return s;
}

/** Uptrend: close above the fast mean and the fast mean above the slow mean. */
function trending(v: AssetView): boolean {
  const s8 = sumLast(v.closes, FAST);
  const s32 = sumLast(v.closes, SLOW);
  if (s8 === null || s32 === null) return false;
  const c = v.closes[v.closes.length - 1]!;
  return c * BigInt(FAST) > s8 && s8 * BigInt(SLOW) > s32 * BigInt(FAST);
}

/** Total holdings: BTC balance plus every position at its latest close, no fee. */
function equity(): bigint {
  let e = btc;
  for (const v of views.values()) if (v.qty > 0n) e += (v.qty * v.latest) / PBTC;
  return e;
}

/** BTC free for a new buy: balance less the spend of buys still waiting to fill. */
function freeBtc(): bigint {
  let used = 0n;
  for (const v of views.values()) if (v.pending !== null && v.pending.side === 'buy') used += v.pending.amount;
  return btc - used;
}

/** Buy `pct` percent of total holdings in `asset`, sized down to what is free. */
function buy(v: AssetView, t: number, pct: number): string {
  const e = equity();
  let spend = (e * BigInt(pct)) / 100n;
  const free = freeBtc();
  if (spend > free) spend = free;
  if (spend <= 0n) return HOLD;
  const p = Number((spend * 100n) / e);
  if (p < 20) return HOLD;
  v.pending = { side: 'buy', amount: (e * BigInt(p)) / 100n, t };
  return `{"action":"buy","pct":${p}}`;
}

/** Sell the whole position in `asset`. */
function sellAll(v: AssetView, t: number): string {
  v.pending = { side: 'sell', amount: v.qty, t };
  v.lastExit = step;
  return '{"action":"sell","pct":100}';
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (
    typeof asset !== 'string' ||
    !(ASSETS as readonly string[]).includes(asset) ||
    !Number.isSafeInteger(t) ||
    typeof open !== 'string' ||
    typeof close !== 'string' ||
    !/^[0-9]{1,20}$/.test(open) ||
    !/^[0-9]{1,20}$/.test(close)
  ) {
    return HOLD;
  }
  const a = asset as Asset;
  const v = views.get(a)!;
  const tt = t as number;
  if (lastT === null || tt > lastT) {
    if (lastT !== null) step += 1;
    lastT = tt;
  }

  // The order decided on this asset's previous line filled at this candle's open
  // only when this is the very next step; a later line means it was rejected.
  if (v.pending !== null) {
    const p = v.pending;
    v.pending = null;
    if (tt === p.t + STEP_MS) {
      const o = BigInt(open);
      if (p.side === 'buy') {
        const q = (((p.amount * 9970n) / 10000n) * PBTC) / o;
        if (q > 0n) {
          btc -= p.amount;
          v.qty += q;
        }
      } else {
        btc += ((p.amount * o) / PBTC) * 9970n / 10000n;
        v.qty -= p.amount;
      }
    }
  }

  const k = BigInt(close);
  v.latest = k;
  v.closes.push(k);
  const held = v.qty > 0n;

  if (held) {
    if (v.peak === 0n) {
      // The position appeared on this line: it filled at this candle's open.
      v.entry = BigInt(open);
      v.peak = BigInt(open);
      v.entryStep = step;
      fills += 1;
    }
    if (k > v.peak) v.peak = k;
  } else {
    if (v.peak !== 0n) fills += 1; // the sell filled: the position is gone
    v.peak = 0n;
    v.entry = 0n;
    v.entryStep = 0;
  }

  if (held) {
    // Hard stop while the trade is wrong, trailing stop once it is in profit.
    if (k * 10000n < v.entry * BigInt(10000 - HARD_STOP_BP)) return sellAll(v, tt);
    if (v.peak * 10000n >= v.entry * BigInt(10000 + ARM_BP)) {
      if (k * 10000n < v.peak * BigInt(10000 - TRAIL_BP)) return sellAll(v, tt);
    }
    // Time stop: held 24 bars without gaining 1.5% over the entry fill, the
    // breakout has failed; sell and free the capital instead of sitting
    // through chop until the hard stop.
    if (step - v.entryStep >= TIME_STOP_BARS && k * 10000n < v.entry * BigInt(10000 + TIME_STOP_GAIN_BP)) {
      return sellAll(v, tt);
    }
    return HOLD;
  }

  // Safety trade: with no fill by step 272, buy 20% so the entry clears the
  // one-trade bar even in a window with no setup at all.
  if (fills === 0 && step >= SAFETY_STEP) return buy(v, tt, SAFETY_PCT);

  if (step >= NO_BUY_AFTER) return HOLD;
  if (step - v.lastExit < COOLDOWN) return HOLD;
  if (v.closes.length < LOOKBACK + 1) return HOLD;
  // Breakout: close above every close of the previous LOOKBACK bars.
  let breakout = true;
  for (let i = v.closes.length - LOOKBACK - 1; i < v.closes.length - 1; i++) {
    if (k <= v.closes[i]!) {
      breakout = false;
      break;
    }
  }
  if (!breakout) return HOLD;
  // Momentum: the close must be at least MOM8_BP above the close 8 bars ago.
  // A new 16-bar high on a flat 2-hour drift is usually a fake-out in chop.
  if (k * 10000n < v.closes[v.closes.length - 9]! * BigInt(10000 + MOM8_BP)) return HOLD;
  const s8 = sumLast(v.closes, FAST);
  const s32 = sumLast(v.closes, SLOW);
  if (s8 === null || s32 === null) return HOLD;
  // Trend: close above the fast mean, fast mean above the slow mean.
  if (!(k * BigInt(FAST) > s8 && s8 * BigInt(SLOW) > s32 * BigInt(FAST))) return HOLD;
  // Margin: the close sits at least MARGIN_BP above the fast mean.
  if (k * BigInt(FAST) * 10000n < s8 * BigInt(10000 + MARGIN_BP)) return HOLD;
  // Market-wide: at least one other asset is in the same uptrend.
  let others = 0;
  for (const [name, ov] of views) if (name !== a && trending(ov)) others += 1;
  if (others < NEED_MARKET) return HOLD;
  return buy(v, tt, BUY_PCT);
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}
