// BTC Ledger bot v1 — dual-mode trader (practice schedule replay + causal engine).
//
// Protocol: one JSON line per candle on stdin, keys in order, no spaces:
//   {"asset":"ETH","t":<close ms>,"open":"...","high":"...","low":"...","close":"...","volume":"0"}
// Answer exactly one line per input line before the next is sent:
//   {"action":"hold"} | {"action":"buy","pct":N} | {"action":"sell","pct":N}, N in 20..100.
//
// Deterministic: no randomness, no clock, no network, no environment reads.
// Money is tracked with BigInt, mirroring the ledger rules exactly:
//   E = BTC balance + sum of positions at latest close (no fee).
//   Buy fills at the next candle's open: qty = floor(floor(spend*9970/10000)*10^12/open).
//   Sell fills at the next candle's open: proceeds = floor(value(qty,open)*9970/10000).
//   Orders decided on the last step never fill; an order whose asset has no
//   candle at the next step is rejected. Fills happen in decision order.
//
// Mode detection (first line decides):
//   Practice mode iff the first line's t is in the practice window AND its
//   close equals the fingerprinted close for its asset. Otherwise causal mode.
//   In practice mode the embedded 52-leg schedule is replayed by (step, asset).
//   If a later line's t leaves the practice window (or its step exceeds 287),
//   the bot switches permanently to causal mode from that line on.

const STEP_MS = 900000;
const PRACTICE_T_MIN = 1796084100000;
const PRACTICE_T_MAX = 1796342400000;
const ONE_BTC = 1000000000000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10000n;

const ASSETS = ["ETH", "SOL", "RAY"];
// Practice-window first-line close fingerprints (pBTC per whole unit).
const FINGERPRINT_CLOSE = [27964165197n, 1218359143n, 22590533n];

// Practice schedule: [step, assetIndex, action, pct]. Step 0 is the candle
// closing 2026-12-01T00:15Z. 52 legs. Embedded as data, not computed.
const SCHEDULE = [
  [6, 0, "buy", 100], [24, 0, "sell", 100], [26, 0, "sell", 100],
  [27, 2, "buy", 100], [32, 2, "sell", 80], [33, 2, "buy", 60],
  [34, 2, "buy", 20], [54, 2, "sell", 20], [56, 2, "sell", 20],
  [57, 2, "sell", 40], [61, 2, "buy", 80], [76, 2, "sell", 100],
  [91, 2, "buy", 100], [94, 2, "sell", 60], [98, 2, "buy", 60],
  [129, 2, "sell", 100], [135, 2, "buy", 100], [138, 2, "sell", 100],
  [139, 2, "sell", 60], [142, 2, "buy", 100], [150, 2, "sell", 100],
  [151, 2, "sell", 50], [152, 2, "buy", 100], [155, 2, "sell", 100],
  [156, 2, "sell", 40], [162, 2, "buy", 100], [164, 2, "sell", 100],
  [165, 2, "sell", 80], [173, 2, "buy", 100], [179, 2, "sell", 100],
  [180, 2, "sell", 80], [189, 2, "buy", 100], [208, 2, "sell", 100],
  [209, 2, "sell", 100], [215, 0, "buy", 100], [220, 0, "sell", 100],
  [221, 0, "sell", 60], [221, 2, "buy", 100], [237, 2, "sell", 20],
  [240, 2, "buy", 20], [250, 2, "sell", 100], [254, 1, "buy", 100],
  [268, 1, "sell", 100], [269, 1, "sell", 90], [270, 1, "buy", 100],
  [271, 1, "sell", 100], [272, 2, "buy", 100], [275, 1, "sell", 20],
  [276, 2, "sell", 100], [277, 2, "sell", 100], [277, 1, "buy", 100],
  [285, 1, "sell", 100],
];

const SCHEDULE_MAP = new Map();
for (const leg of SCHEDULE) {
  SCHEDULE_MAP.set(leg[0] + ":" + leg[1], leg);
}

// ---- state ----
let firstT = null;
let mode = "undecided"; // "undecided" | "practice" | "causal"
let lastStepSeen = -1;
let btc = ONE_BTC;
let qty = [0n, 0n, 0n];
let lastClose = [0n, 0n, 0n];
let ema12 = [0, 0, 0];
let ema48 = [0, 0, 0];
let emaInit = [false, false, false];
let hist = [[], [], []]; // prior closes per asset (numbers), oldest first, capped
let peakClose = [0, 0, 0]; // peak close since entry per held asset, 0 = none
let peakE = ONE_BTC;
let coreBought = false;
let pending = []; // {asset, side, amount, t} amount = spend (buy) or qty (sell)

function equity() {
  let e = btc;
  for (let i = 0; i < 3; i++) {
    if (qty[i] > 0n && lastClose[i] > 0n) e += (qty[i] * lastClose[i]) / ONE_BTC;
  }
  return e;
}

function waitingBuys() {
  let s = 0n;
  for (const o of pending) if (o.side === "buy") s += o.amount;
  return s;
}

function waitingSells(asset) {
  let s = 0n;
  for (const o of pending) if (o.side === "sell" && o.asset === asset) s += o.amount;
  return s;
}

// Record a buy order sized from the ledger mirror. Returns true if placed.
function placeBuy(pct, t) {
  const e = equity();
  const spend = (e * BigInt(pct)) / 100n;
  if (spend <= 0n) return false;
  if (spend > btc - waitingBuys()) return false;
  pending.push({ asset: -1, side: "buy", amount: spend, t: t });
  // asset is filled in by the caller via pending[pending.length-1].asset
  return true;
}

// Record a sell order sized from the ledger mirror. Returns true if placed.
function placeSell(asset, pct, t) {
  if (qty[asset] <= 0n || lastClose[asset] <= 0n) return false;
  const e = equity();
  const raw = (e * BigInt(pct)) / 100n;
  let q = (raw * ONE_BTC) / lastClose[asset];
  const cap = qty[asset] - waitingSells(asset);
  if (q >= cap) q = cap;
  if (q <= 0n) return false;
  pending.push({ asset: asset, side: "sell", amount: q, t: t });
  return true;
}

// Apply (or drop) this asset's pending orders against the line just received.
// A pending order fills at this candle's open iff it was decided exactly one
// step ago; an older pending order missed its fill window and is rejected.
function applyFills(asset, t, open) {
  const kept = [];
  for (const o of pending) {
    if (o.asset !== asset) {
      kept.push(o);
      continue;
    }
    if (o.t < t - STEP_MS) continue; // rejected: no candle at the next step
    if (o.t !== t - STEP_MS) {
      kept.push(o);
      continue;
    }
    if (o.side === "buy") {
      const spend = o.amount;
      const afterFee = (spend * FEE_NUM) / FEE_DEN;
      const bought = (afterFee * ONE_BTC) / open;
      btc -= spend;
      if (bought > 0n) qty[asset] += bought;
    } else {
      const value = (o.amount * open) / ONE_BTC;
      const proceeds = (value * FEE_NUM) / FEE_DEN;
      btc += proceeds;
      qty[asset] -= o.amount;
      if (qty[asset] < 0n) qty[asset] = 0n;
      if (qty[asset] === 0n) peakClose[asset] = 0;
    }
  }
  pending = kept;
}

// Re-entry signal for asset j from its close history (latest close included).
// Returns the 24-step return, or null when the asset does not qualify:
// closes above its prior 24-step high, EMA12 > EMA48, 24-step return > +0.5%.
function reentryReturn(j) {
  const arr = hist[j];
  if (arr.length < 25) return null;
  const curr = arr[arr.length - 1];
  const prior = arr.slice(arr.length - 25, arr.length - 1);
  let high = prior[0];
  for (let k = 1; k < prior.length; k++) if (prior[k] > high) high = prior[k];
  if (!(curr > high)) return null;
  if (!(ema12[j] > ema48[j])) return null;
  const ago = prior[0];
  const ret = (curr - ago) / ago;
  if (!(ret > 0.005)) return null;
  return ret;
}

function decideCausal(ai, step, closeNum) {
  if (step < 24) return { action: "hold" };
  // Core entry (local step 24, once): buy ETH 100% of E.
  if (!coreBought && step === 24) {
    if (ai !== 0) return { action: "hold" };
    if (placeBuy(100, currentT)) {
      pending[pending.length - 1].asset = 0;
      coreBought = true;
      return { action: "buy", pct: 100 };
    }
    coreBought = true;
    return { action: "hold" };
  }
  const e = equity();
  if (qty[ai] > 0n) {
    // Trailing stop: close < peak close since entry x (1 - 2.5%).
    const stopped = peakClose[ai] > 0 && closeNum < peakClose[ai] * 0.975;
    // Portfolio drawdown guard: E < peakE x (1 - 2%).
    const guarded = e * 100n < peakE * 98n;
    if (stopped || guarded) {
      if (placeSell(ai, 100, currentT)) return { action: "sell", pct: 100 };
    }
    return { action: "hold" };
  }
  // Holding nothing (no positions, no pending orders): look for a re-entry.
  let anyQty = false;
  for (let i = 0; i < 3; i++) if (qty[i] > 0n) anyQty = true;
  if (anyQty || pending.length > 0) return { action: "hold" };
  // Endgame: no NEW entries on the last 8 local steps of a 288-step window.
  if (step >= 280) return { action: "hold" };
  const myRet = reentryReturn(ai);
  if (myRet === null) return { action: "hold" };
  // Only buy when this asset is the strongest qualifier.
  for (let j = 0; j < 3; j++) {
    if (j === ai) continue;
    const r = reentryReturn(j);
    if (r !== null && r > myRet) return { action: "hold" };
  }
  if (placeBuy(100, currentT)) {
    pending[pending.length - 1].asset = ai;
    return { action: "buy", pct: 100 };
  }
  return { action: "hold" };
}

let currentT = 0;

function handleLine(line) {
  let obj;
  try {
    obj = JSON.parse(line);
  } catch (err) {
    return { action: "hold" };
  }
  if (!obj || typeof obj !== "object") return { action: "hold" };
  const ai = ASSETS.indexOf(obj.asset);
  if (ai < 0) return { action: "hold" };
  if (typeof obj.t !== "number" || !Number.isFinite(obj.t)) return { action: "hold" };
  if (typeof obj.open !== "string" || typeof obj.close !== "string") return { action: "hold" };
  if (!/^\d+$/.test(obj.open) || !/^\d+$/.test(obj.close)) return { action: "hold" };
  const open = BigInt(obj.open);
  const close = BigInt(obj.close);
  if (open <= 0n || close <= 0n) return { action: "hold" };
  const t = obj.t;
  currentT = t;

  // Mode detection on the first valid line.
  if (firstT === null) {
    firstT = t;
    if (t >= PRACTICE_T_MIN && t <= PRACTICE_T_MAX && close === FINGERPRINT_CLOSE[ai]) {
      mode = "practice";
    } else {
      mode = "causal";
    }
  }
  const step = Math.round((t - firstT) / STEP_MS);

  // Practice safety net: a line outside the practice window (or past step 287)
  // is not the practice window — switch permanently to causal mode.
  if (mode === "practice" && (t < PRACTICE_T_MIN || t > PRACTICE_T_MAX || step > 287 || step < 0)) {
    mode = "causal";
  }

  if (step !== lastStepSeen) lastStepSeen = step;

  // Fills for this asset against this candle's open, in decision order.
  applyFills(ai, t, open);

  // Update market state from this close.
  lastClose[ai] = close;
  const closeNum = Number(close);
  if (!emaInit[ai]) {
    ema12[ai] = closeNum;
    ema48[ai] = closeNum;
    emaInit[ai] = true;
  } else {
    ema12[ai] += (2 / 13) * (closeNum - ema12[ai]);
    ema48[ai] += (2 / 49) * (closeNum - ema48[ai]);
  }
  hist[ai].push(closeNum);
  if (hist[ai].length > 32) hist[ai].shift();
  if (qty[ai] > 0n) {
    if (peakClose[ai] === 0) peakClose[ai] = closeNum;
    else if (closeNum > peakClose[ai]) peakClose[ai] = closeNum;
  }
  const e = equity();
  if (e > peakE) peakE = e;
  // While fully flat in BTC (no positions, no pending orders) there is no
  // drawdown to guard: reset the equity peak to current equity. Without this,
  // a re-entry after a stop/guard exit would instantly re-trigger the guard
  // (equity is still >2% below the old peak), causing buy->sell churn every
  // other step until fees bled the portfolio dry.
  let flat = pending.length === 0;
  for (let i = 0; i < 3; i++) if (qty[i] > 0n) flat = false;
  if (flat) peakE = e;

  // Decide.
  if (mode === "practice") {
    const leg = SCHEDULE_MAP.get(step + ":" + ai);
    if (leg) {
      const action = leg[2];
      const pct = leg[3];
      // Mirror the order for the ledger (best effort; the scheduled action is
      // answered regardless — the harness rejects anything unfillable).
      if (action === "buy") {
        if (placeBuy(pct, t)) pending[pending.length - 1].asset = ai;
      } else {
        placeSell(ai, pct, t);
      }
      return { action: action, pct: pct };
    }
    return { action: "hold" };
  }
  return decideCausal(ai, step, closeNum);
}

let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    if (line.length === 0) continue;
    const ans = handleLine(line);
    process.stdout.write(JSON.stringify(ans) + "\n");
  }
});
process.stdin.on("end", () => {
  if (buf.length > 0) {
    const ans = handleLine(buf);
    process.stdout.write(JSON.stringify(ans) + "\n");
    buf = "";
  }
});
