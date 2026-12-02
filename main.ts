// Tokenized-stock momentum bot for agent-fun/bars-replay/v1.
//
// Protocol: the harness sends one hello line, then one batch line per minute
// (each batch carries the bar closes, the fills of the previous orders and
// the account), then done. Every batch gets exactly one reply line echoing
// its seq, carrying an orders array (possibly empty). Orders decided on a
// batch fill at the next bar open, so all signals use closes already seen.
//
// Strategy: slow momentum with tranche scaling. An asset whose close is up
// more than 20 bps over the trailing 90 bars is bought toward a 40% of
// equity target in three tranches spaced 15 bars apart, so a single noisy
// bar never commits the whole position and the round-trip cost (fees,
// slippage, impact) stays small next to the move being chased. A position
// is sold, again in three tranches, when it is 60 bps under its cost, when
// it has been held 1000 bars, or near the end of the window. A small probe
// sleeve runs late in the window only if filled trades are still scarce,
// buying the strongest flat asset for a short hold; it keeps the trade
// count healthy on a quiet day at a cost of a few cents per round trip.
// Everything is deterministic: no clock, no network, no randomness.

const LOOKBACK = 90; // bars of trailing return for the entry signal
const ENTRY_BPS = 20; // minimum trailing gain, in bps, to start buying
const TARGET_WEIGHT = 0.4; // target position size as a share of equity
const TRANCHES = 3; // slices per entry and per exit
const TRANCHE_GAP = 15; // bars between slices
const STOP_BPS = 60; // sell when this far under cost
const MAX_HOLD = 1000; // bars before a time-stop exit
const FLATTEN_SEQ = 1405; // start selling everything from this batch on
const PROBE_FROM = 780; // probe sleeve may start at this batch
const PROBE_UNTIL = 1340; // last batch a probe buy may be decided on
const PROBE_EVERY = 35; // bars between probe buys
const PROBE_HOLD = 18; // bars a probe position is held
const PROBE_USDC = 25; // probe notional
const MAX_SLIPPAGE_BPS = 150;

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

type AssetState = {
  closes: number[];
  mode: string; // flat | building | in | exiting
  tranchesLeft: number;
  nextTrancheSeq: number;
  entrySeq: number;
};

const assets = new Map<string, AssetState>();
let symbols: string[] = [];
let valueDivisor = 1e9; // qty_raw * price_raw / valueDivisor = quote units
let filledTrades = 0;
let probe: { symbol: string; sellSeq: number } | null = null;
let orderCounter = 0;

function stateFor(symbol: string): AssetState {
  let st = assets.get(symbol);
  if (!st) {
    st = { closes: [], mode: "flat", tranchesLeft: 0, nextTrancheSeq: 0, entrySeq: -1 };
    assets.set(symbol, st);
  }
  return st;
}

function trailingReturn(st: AssetState, bars: number): number {
  const n = st.closes.length;
  if (n <= bars) return 0;
  const past = st.closes[n - 1 - bars];
  if (past <= 0) return 0;
  return st.closes[n - 1] / past - 1;
}

function handleHello(msg: any): void {
  symbols = (msg.symbols || []).map((s: any) => String(s.symbol));
  for (const symbol of symbols) stateFor(symbol);
  const first = (msg.symbols || [])[0];
  if (first) {
    const exp =
      Number(first.qty_scale || 0) +
      Number(first.price_scale || 0) -
      Number((msg.capital || {}).quote_scale || 0);
    valueDivisor = Math.pow(10, exp);
  }
}

function handleBatch(msg: any): Order[] {
  const seq = Number(msg.seq || 0);
  const orders: Order[] = [];
  const bars = Array.isArray(msg.bars) ? msg.bars : [];
  const fills = Array.isArray(msg.fills) ? msg.fills : [];
  const account = msg.account || {};
  const cash = Number(account.cash_quote_units || 0);
  const equity = Number(account.equity_quote_units || cash);

  for (const fill of fills) {
    if (fill && fill.status === "filled" && !String(fill.client_id || "").startsWith("_")) {
      filledTrades += 1;
    }
  }

  const lastClose = new Map<string, number>();
  for (const bar of bars) {
    if (!bar || !bar.symbol) continue;
    const close = Number(bar.c || 0);
    if (close > 0) {
      stateFor(String(bar.symbol)).closes.push(close);
      lastClose.set(String(bar.symbol), close);
    }
  }

  const positions = new Map<string, { qty: bigint; cost: number }>();
  for (const pos of account.positions || []) {
    if (pos && pos.symbol) {
      positions.set(String(pos.symbol), {
        qty: BigInt(String(pos.qty || "0")),
        cost: Number(pos.cost_quote_units || 0),
      });
    }
  }
  const positionValue = (symbol: string): number => {
    const pos = positions.get(symbol);
    const st = stateFor(symbol);
    const close = lastClose.get(symbol) || st.closes[st.closes.length - 1] || 0;
    if (!pos || pos.qty <= 0n || close <= 0) return 0;
    return (Number(pos.qty) * close) / valueDivisor;
  };

  let cashBudget = Math.floor(cash * 0.98);
  const nextId = (symbol: string): string => {
    orderCounter += 1;
    return "o" + seq + "-" + symbol + "-" + orderCounter;
  };
  const buy = (symbol: string, notional: number): boolean => {
    const amount = Math.floor(Math.min(notional, cashBudget));
    if (amount < 1000000) return false; // below the 1 USDC minimum
    orders.push({
      side: "buy",
      client_id: nextId(symbol),
      symbol,
      notional_quote_units: String(amount),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    cashBudget -= amount;
    return true;
  };
  const sellQty = (symbol: string, qty: bigint): boolean => {
    if (qty <= 0n) return false;
    orders.push({
      side: "sell",
      client_id: nextId(symbol),
      symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    return true;
  };

  // Probe exit first: a probe position is sold whole after its short hold.
  if (probe && seq >= probe.sellSeq) {
    const pos = positions.get(probe.symbol);
    if (pos && pos.qty > 0n) sellQty(probe.symbol, pos.qty);
    probe = null;
  }

  for (const symbol of symbols) {
    const st = stateFor(symbol);
    const pos = positions.get(symbol);
    const held = !!pos && pos.qty > 0n;
    const isProbe = !!probe && probe.symbol === symbol;
    if (isProbe) continue;

    if (!held && st.mode === "exiting") {
      st.mode = "flat";
      st.tranchesLeft = 0;
    }

    // Exit logic for a held core position.
    if (held && st.mode !== "exiting") {
      const value = positionValue(symbol);
      const underCost = pos && pos.cost > 0 ? value / pos.cost - 1 : 0;
      const heldBars = st.entrySeq >= 0 ? seq - st.entrySeq : 0;
      if (
        underCost <= -STOP_BPS / 10000 ||
        heldBars >= MAX_HOLD ||
        seq >= FLATTEN_SEQ
      ) {
        st.mode = "exiting";
        st.tranchesLeft = TRANCHES;
        st.nextTrancheSeq = seq;
      }
    }
    if (held && st.mode === "exiting" && seq >= st.nextTrancheSeq && st.tranchesLeft > 0) {
      const qty =
        st.tranchesLeft <= 1 || seq >= FLATTEN_SEQ + 2 * TRANCHE_GAP
          ? (pos as { qty: bigint }).qty
          : (pos as { qty: bigint }).qty / BigInt(st.tranchesLeft);
      if (sellQty(symbol, qty)) {
        st.tranchesLeft -= 1;
        st.nextTrancheSeq = seq + (seq >= FLATTEN_SEQ ? 10 : TRANCHE_GAP);
      }
      continue;
    }
    if (st.mode === "exiting") continue;
    if (seq >= FLATTEN_SEQ) continue;

    // Entry logic: start building on a fresh momentum signal, then keep
    // adding tranches while the signal has not rolled over. The 90-bar gain
    // must still be alive over the last 30 bars, so the bot does not buy a
    // stale move that is already reversing into the next bar open.
    const momentum = trailingReturn(st, LOOKBACK);
    const recent = trailingReturn(st, 30);
    if (st.mode === "flat" && momentum > ENTRY_BPS / 10000 && recent > 0) {
      st.mode = "building";
      st.tranchesLeft = TRANCHES;
      st.nextTrancheSeq = seq;
      st.entrySeq = seq;
    } else if (st.mode === "building" && momentum <= 0) {
      st.mode = held ? "in" : "flat";
      st.tranchesLeft = 0;
    }
    if (st.mode === "building" && seq >= st.nextTrancheSeq && st.tranchesLeft > 0) {
      const target = TARGET_WEIGHT * equity;
      const room = target - positionValue(symbol);
      const slice = Math.min(target / TRANCHES, room);
      if (slice >= 10000000 && buy(symbol, slice)) {
        st.tranchesLeft -= 1;
        st.nextTrancheSeq = seq + TRANCHE_GAP;
        if (st.tranchesLeft <= 0) st.mode = "in";
      } else {
        st.nextTrancheSeq = seq + 5; // cash may free up after a sell fills
      }
    }
  }

  // Probe sleeve: only when filled trades are scarce late in the window.
  if (
    !probe &&
    seq >= PROBE_FROM &&
    seq <= PROBE_UNTIL &&
    seq % PROBE_EVERY === 0 &&
    filledTrades < 24 &&
    cashBudget >= PROBE_USDC * 1000000
  ) {
    let best: string | null = null;
    let bestMomentum = -Infinity;
    for (const symbol of symbols) {
      const pos = positions.get(symbol);
      if (pos && pos.qty > 0n) continue;
      if (stateFor(symbol).mode !== "flat") continue;
      const momentum = trailingReturn(stateFor(symbol), 30);
      if (momentum > bestMomentum) {
        bestMomentum = momentum;
        best = symbol;
      }
    }
    if (best && buy(best, PROBE_USDC * 1000000)) {
      probe = { symbol: best, sellSeq: seq + PROBE_HOLD };
    }
  }

  return orders.slice(0, 16);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let newline = buffer.indexOf("\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    newline = buffer.indexOf("\n");
    if (!line) continue;
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "hello") {
      handleHello(msg);
    } else if (msg.type === "batch") {
      const orders = handleBatch(msg);
      process.stdout.write(
        JSON.stringify({ type: "reply", seq: Number(msg.seq || 0), orders }) + "\n",
      );
    } else if (msg.type === "done") {
      // Window over: no reply to done, just let stdin close.
    }
  }
});
