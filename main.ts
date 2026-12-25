// Solana 1H paper bot: cross-sectional 24h reversal.
//
// Every four hours (on the UTC quarter-day marks) the bot ranks the seven
// symbols by how far each has fallen over the trailing 24 hourly bars and
// holds the weakest names, sized in proportion to that weakness and capped
// at the harness weight limit. Names that rose over the day are left in
// cash; if fewer than two names fell, the two weakest are still held so the
// book keeps some exposure in a rising tape. Orders fill at the next bar's
// open under the harness latency rule, so every decision uses only bars
// that have already closed.
//
// The bot speaks the bars-replay line protocol directly: hello and batch
// messages arrive on stdin as newline-delimited JSON, and each batch gets
// exactly one reply line echoing its sequence number. It is deterministic:
// no clock, no randomness, no network, and ties break by symbol name.

type SymbolSpec = {
  symbol: string;
  priceScale: number;
  qtyScale: number;
};

type Order = {
  side: string;
  client_id: string;
  symbol: string;
  notional_quote_units?: string;
  qty?: string;
  max_slippage_bps: number;
};

const LOOKBACK = 24;
const PICKS = 4;
const FALLBACK_PICKS = 2;
// Target a shade under the 25% harness cap: fills land at the next bar's
// open, and a name that gaps up into its fill would otherwise breach the
// cap at fill time and have the whole order rejected.
const WEIGHT_CAP = 0.24;
const MIN_TRADE_USD = 25;
const SLIPPAGE_BPS = 500;

const specs = new Map<string, SymbolSpec>();
const closes = new Map<string, number[]>();
const lastPrice = new Map<string, number>();

function scaled(raw: string, scale: number): number {
  return Number(raw) / Math.pow(10, scale);
}

function weakness(symbol: string): number | null {
  const series = closes.get(symbol);
  if (!series || series.length <= LOOKBACK) return null;
  const now = series[series.length - 1];
  const then = series[series.length - 1 - LOOKBACK];
  if (!(now > 0) || !(then > 0)) return null;
  return -Math.log(now / then);
}

function targetWeights(): Map<string, number> {
  const scored: { symbol: string; score: number }[] = [];
  for (const symbol of specs.keys()) {
    const score = weakness(symbol);
    if (score !== null) scored.push({ symbol, score });
  }
  scored.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  let picks = scored.slice(0, PICKS).filter((entry) => entry.score > 0);
  if (picks.length < FALLBACK_PICKS) picks = scored.slice(0, FALLBACK_PICKS);
  const weights = new Map<string, number>();
  if (picks.length === 0) return weights;
  const total = picks.reduce((sum, entry) => sum + Math.max(entry.score, 0.002), 0);
  for (const entry of picks) {
    const share = (WEIGHT_CAP * PICKS * Math.max(entry.score, 0.002)) / total;
    weights.set(entry.symbol, Math.min(WEIGHT_CAP, share));
  }
  return weights;
}

function decide(batch: any): Order[] {
  const hourUtc = new Date(batch.t).getUTCHours();
  if (hourUtc % 4 !== 0) return [];
  const weights = targetWeights();
  if (weights.size === 0 && closes.size === 0) return [];

  const equityUsd = scaled(String(batch.account.equity_quote_units), 6);
  const cashUsd = scaled(String(batch.account.cash_quote_units), 6);
  if (!(equityUsd > 0)) return [];

  const heldQty = new Map<string, number>();
  for (const position of batch.account.positions) {
    heldQty.set(position.symbol, Number(position.qty));
  }

  const sells: Order[] = [];
  const buys: { order: Order; usd: number }[] = [];
  const symbols = Array.from(specs.keys()).sort();
  for (const symbol of symbols) {
    const spec = specs.get(symbol) as SymbolSpec;
    const price = lastPrice.get(symbol);
    if (!price || !(price > 0)) continue;
    const qtyRaw = heldQty.get(symbol) || 0;
    const heldUsd = (qtyRaw / Math.pow(10, spec.qtyScale)) * price;
    const wantUsd = (weights.get(symbol) || 0) * equityUsd;
    const diffUsd = wantUsd - heldUsd;
    if (diffUsd < -MIN_TRADE_USD && qtyRaw > 0) {
      let sellRaw = Math.floor((-diffUsd / price) * Math.pow(10, spec.qtyScale));
      if (wantUsd <= 0 || sellRaw > qtyRaw) sellRaw = qtyRaw;
      if (sellRaw > 0) {
        sells.push({
          side: "sell",
          client_id: "r" + batch.seq + "-" + symbol.toLowerCase(),
          symbol,
          qty: String(sellRaw),
          max_slippage_bps: SLIPPAGE_BPS,
        });
      }
    } else if (diffUsd > MIN_TRADE_USD) {
      buys.push({
        usd: diffUsd,
        order: {
          side: "buy",
          client_id: "r" + batch.seq + "-" + symbol.toLowerCase(),
          symbol,
          notional_quote_units: String(Math.floor(diffUsd * 1000000)),
          max_slippage_bps: SLIPPAGE_BPS,
        },
      });
    }
  }

  // Sells settle into cash before buys fill; estimate their proceeds at
  // the last close, shaved for fees and the next open moving, and keep the
  // buys inside cash plus that estimate so none bounce for lack of cash.
  let sellProceedsUsd = 0;
  for (const order of sells) {
    const spec = specs.get(order.symbol) as SymbolSpec;
    const price = lastPrice.get(order.symbol) || 0;
    sellProceedsUsd += (Number(order.qty) / Math.pow(10, spec.qtyScale)) * price;
  }
  const budget = Math.max(0, cashUsd * 0.995 + sellProceedsUsd * 0.97);
  const buyTotal = buys.reduce((sum, entry) => sum + entry.usd, 0);
  const orders: Order[] = sells.slice();
  for (const entry of buys) {
    let usd = entry.usd;
    if (buyTotal > budget && buyTotal > 0) usd = (usd * budget) / buyTotal;
    if (usd < MIN_TRADE_USD) continue;
    entry.order.notional_quote_units = String(Math.floor(usd * 1000000));
    orders.push(entry.order);
  }
  return orders.slice(0, 16);
}

function handle(message: any): void {
  if (message.type === "hello") {
    for (const entry of message.symbols) {
      specs.set(entry.symbol, {
        symbol: entry.symbol,
        priceScale: entry.price_scale,
        qtyScale: entry.qty_scale,
      });
      closes.set(entry.symbol, []);
    }
    return;
  }
  if (message.type === "batch") {
    for (const bar of message.bars) {
      const spec = specs.get(bar.symbol);
      if (!spec) continue;
      const close = scaled(String(bar.c), spec.priceScale);
      const series = closes.get(bar.symbol) as number[];
      series.push(close);
      if (series.length > LOOKBACK + 8) series.splice(0, series.length - LOOKBACK - 8);
      lastPrice.set(bar.symbol, close);
    }
    let orders: Order[] = [];
    try {
      orders = decide(message);
    } catch {
      orders = [];
    }
    process.stdout.write(JSON.stringify({ type: "reply", seq: message.seq, orders }) + "\n");
    return;
  }
  if (message.type === "done") {
    process.exit(0);
  }
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let cut = buffer.indexOf("\n");
  while (cut >= 0) {
    const line = buffer.slice(0, cut).trim();
    buffer = buffer.slice(cut + 1);
    if (line.length > 0) {
      try {
        handle(JSON.parse(line));
      } catch {
        // A malformed line must not kill the run; the next batch still
        // gets its reply from the state gathered so far.
      }
    }
    cut = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
