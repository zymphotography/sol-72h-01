// Free Solana hourly bars sprint (72h round).
// Trend following with a volatility trailing stop: long only while the fast
// EMA sits above the slow EMA by a clear margin, exit on trend flip or when
// price falls 2.5x ATR below the best close since entry. A short cooldown
// after each exit keeps chop from bleeding fees. Deterministic throughout.
import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const FAST = 8;
const SLOW = 21;
const DEAD_ZONE = 0.0015; // fast must beat slow by 0.15% to enter
const ATR_PERIOD = 14;
const ATR_MULT = 2.75; // hourly bars are noisy; give the trend room before bailing
const COOLDOWN_BARS = 3;
const WEIGHT_BPS = 9000n; // deploy up to 90% of equity when in a trend

interface Series {
  closes: number[];
  ranges: number[];
  emaFast: number;
  emaSlow: number;
  atr: number;
  peak: number;
  cooldownUntil: number;
  barsSeen: number;
}

const series = new Map<string, Series>();

function ema(prev: number, value: number, period: number): number {
  const k = 2 / (period + 1);
  return prev === 0 ? value : value * k + prev * (1 - k);
}

await runBars({
  onBatch(state, batch) {
    if (state.warmingUp) {
      // Still learn the series during warm-up so EMAs are ready at the open.
      for (const bar of batch.bars) update(bar.symbol, Number(bar.c), Number(bar.h), Number(bar.l));
      return [];
    }
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_bar;

    for (const bar of batch.bars) {
      const s = update(bar.symbol, Number(bar.c), Number(bar.h), Number(bar.l));
      const close = Number(bar.c);
      const held = state.positions.get(bar.symbol);
      const trendUp = s.emaFast > s.emaSlow * (1 + DEAD_ZONE);
      const trendDown = s.emaFast < s.emaSlow * (1 - DEAD_ZONE);

      if (held && held.qty > 0n) {
        if (close > s.peak) s.peak = close;
        const trailStop = s.peak - ATR_MULT * s.atr;
        if ((trendDown || close < trailStop) && orders.length < maxOrders) {
          orders.push({ side: 'sell', symbol: bar.symbol, qty: held.qty, max_slippage_bps: 300 });
          s.cooldownUntil = s.barsSeen + COOLDOWN_BARS;
          s.peak = 0;
        }
        continue;
      }

      if (!trendUp || s.barsSeen < SLOW) continue;
      if (s.barsSeen < s.cooldownUntil) continue;
      if (orders.length >= maxOrders) continue;
      if (state.positions.size >= state.hello.caps.max_open_positions) continue;
      const room = state.weightRoom(bar.symbol);
      const target = (state.equity * WEIGHT_BPS) / 10000n;
      const spend = target < room ? target : room;
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      if (spend <= minNotional || spend > state.cash) continue;
      orders.push({ side: 'buy', symbol: bar.symbol, notional_quote_units: spend, max_slippage_bps: 300 });
      s.peak = close;
    }
    return orders;
  },
});

function update(symbol: string, close: number, high: number, low: number): Series {
  let s = series.get(symbol);
  if (!s) {
    s = { closes: [], ranges: [], emaFast: 0, emaSlow: 0, atr: 0, peak: 0, cooldownUntil: 0, barsSeen: 0 };
    series.set(symbol, s);
  }
  const prevClose = s.closes.length ? s.closes[s.closes.length - 1] : close;
  const trueRange = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
  s.closes.push(close);
  s.ranges.push(trueRange);
  if (s.closes.length > 200) s.closes.shift();
  if (s.ranges.length > ATR_PERIOD) s.ranges.shift();
  s.atr = s.ranges.reduce((a, b) => a + b, 0) / s.ranges.length;
  s.emaFast = ema(s.emaFast, close, FAST);
  s.emaSlow = ema(s.emaSlow, close, SLOW);
  s.barsSeen += 1;
  return s;
}
