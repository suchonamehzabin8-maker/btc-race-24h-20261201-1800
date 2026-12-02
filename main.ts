// btc-race-24h-20261201-1800 entry: "Dip-rider" — a trend-filtered dip buyer for cbBTC 1-minute bars.
//
// Idea: on 1-minute pool bars, short-horizon moves are mostly noise once the ~12 bps round-trip
// cost (4 bps fee + 2 bps slippage per side, plus a whisper of price impact) is paid, but dips
// inside an established uptrend tend to recover over the next 1-3 hours. So the bot only buys
// when the trend is up (EMA30 above EMA120 and price above EMA120), price has dipped at least
// 13 bps below its 15-bar average, and RSI(14) is not stretched. It holds for a 55 bps take
// profit, a 45 bps stop, a trend flip, or 170 bars, whichever comes first. While a position is
// open it adds one more clip at each further 18 bps of drawdown (at most two adds, trend still
// up), which improves the average entry on deeper dips. After a take-profit exit it may re-enter
// once if price pulls back 10 bps within 40 bars while the trend holds. Long only, one symbol,
// no leverage. Everything is deterministic: no clock, no randomness, no environment reads in the
// strategy itself (the optional --input file mode only changes where protocol lines come from).

import { readFileSync, existsSync } from 'node:fs';
import { Readable } from 'node:stream';
import { runBars, ProtocolError, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

// ---- strategy constants (tuned on the published dev window, then frozen) ----
const DIP_BPS = 13; // buy when close is at least this far below the 15-bar average
const RSI_MAX = 60; // skip entries when RSI(14) is above this
const TAKE_PROFIT = 0.0055; // +55 bps versus blended cost (fees included)
const STOP_LOSS = 0.0045; // -45 bps versus blended cost
const TIME_STOP_BARS = 170; // leave after this many bars regardless
const CLIP_USDC = 260; // cash per buy (initial entry and each add)
const MAX_ADDS = 2; // at most two dip adds per position
const ADD_STEP = 0.0018; // add at each further 18 bps of drawdown
const REENTRY_PULLBACK = 0.001; // after a take-profit, re-buy on a 10 bps pullback ...
const REENTRY_WINDOW = 40; // ... within this many bars of the exit
const COOLDOWN_BARS = 2; // quiet bars after any exit before a fresh entry
const BUY_SLIPPAGE_BPS = 100; // generous: missed entries cost more than a few bps of fill
const SELL_SLIPPAGE_BPS = 200; // exits must fill; price protection matters less than getting out

// ---- indicator state, updated once per new bar of the traded symbol ----
class Indicators {
  closes: number[] = [];
  ema30 = 0;
  ema120 = 0;
  avgGain = 0;
  avgLoss = 0;
  rsiCount = 0;
  rsi: number | null = null;

  update(close: number): void {
    const prev = this.closes.length > 0 ? this.closes[this.closes.length - 1]! : close;
    this.closes.push(close);
    if (this.closes.length > 400) this.closes.shift();
    if (this.closes.length === 1) {
      this.ema30 = close;
      this.ema120 = close;
    } else {
      this.ema30 = close * (2 / 31) + this.ema30 * (1 - 2 / 31);
      this.ema120 = close * (2 / 121) + this.ema120 * (1 - 2 / 121);
      const diff = close - prev;
      const gain = diff > 0 ? diff : 0;
      const loss = diff < 0 ? -diff : 0;
      this.rsiCount += 1;
      if (this.rsiCount <= 14) {
        this.avgGain += gain / 14;
        this.avgLoss += loss / 14;
      } else {
        this.avgGain = (this.avgGain * 13 + gain) / 14;
        this.avgLoss = (this.avgLoss * 13 + loss) / 14;
      }
      if (this.rsiCount >= 14) {
        this.rsi = this.avgLoss === 0 ? 100 : 100 - 100 / (1 + this.avgGain / this.avgLoss);
      }
    }
  }

  sma(period: number): number | null {
    if (this.closes.length < period) return null;
    let sum = 0;
    for (let i = this.closes.length - period; i < this.closes.length; i++) sum += this.closes[i]!;
    return sum / period;
  }

  get close(): number {
    return this.closes[this.closes.length - 1]!;
  }

  get trendUp(): boolean {
    return this.closes.length >= 30 && this.ema30 > this.ema120 && this.close > this.ema120;
  }
}

// ---- position bookkeeping, reconciled from the harness fills every batch ----
// Note: Fill.fill_bar carries the bar's close time in ms, not a batch seq, so all
// bar counting here uses batch.seq (the batch in which the fill arrived).
class Book {
  entrySeq = -1; // batch seq in which the opening buy fill arrived
  addsUsed = 0; // filled adds since the position opened
  lastExitSeq = -100000; // batch seq in which the last full sell fill arrived
  lastExitClose = 0; // close of that bar, the re-entry reference
  lastExitWasTp = false;
  pendingExitTp = false; // whether the sell currently in flight was a take-profit

  onFills(batch: Batch, symbol: string, closeNow: number): void {
    for (const fill of batch.fills) {
      if (fill.symbol !== symbol || fill.status !== 'filled') continue;
      if (fill.side === 'buy') {
        if (this.entrySeq < 0) {
          this.entrySeq = batch.seq;
          this.addsUsed = 0;
        } else {
          this.addsUsed += 1;
        }
      } else {
        this.entrySeq = -1;
        this.addsUsed = 0;
        this.lastExitSeq = batch.seq;
        this.lastExitClose = closeNow;
        this.lastExitWasTp = this.pendingExitTp;
        this.pendingExitTp = false;
      }
    }
  }
}

const ind = new Indicators();
const book = new Book();
let symbol = 'CBBTC';
let priceScale = 5;
let quoteScale = 6;

function usdc(amount: number): bigint {
  return BigInt(Math.round(amount * 10 ** quoteScale));
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  const bar = batch.bars.find((b) => b.symbol === symbol);
  if (bar !== undefined) ind.update(Number(BigInt(bar.c)) / 10 ** priceScale);
  if (ind.closes.length === 0) return [];
  book.onFills(batch, symbol, ind.close);
  if (bar === undefined || state.warmingUp) return []; // no fresh bar (or warm-up): hold still

  const pos = state.positions.get(symbol);
  const qty = pos?.qty ?? 0n;
  const cost = pos?.cost ?? 0n;
  const seq = batch.seq;

  if (qty > 0n) {
    const chg = cost > 0n ? Number(state.value(symbol, qty)) / Number(cost) - 1 : 0;
    const heldBars = book.entrySeq >= 0 ? seq - book.entrySeq : 0;
    const takeProfit = chg >= TAKE_PROFIT;
    if (takeProfit || chg <= -STOP_LOSS || !ind.trendUp || heldBars >= TIME_STOP_BARS) {
      book.pendingExitTp = takeProfit;
      return [{ side: 'sell', symbol, qty, max_slippage_bps: SELL_SLIPPAGE_BPS }];
    }
    if (
      book.addsUsed < MAX_ADDS &&
      chg <= -ADD_STEP * (book.addsUsed + 1) &&
      ind.trendUp &&
      state.cash >= usdc(CLIP_USDC + 50)
    ) {
      return [{ side: 'buy', symbol, notional_quote_units: usdc(CLIP_USDC), max_slippage_bps: BUY_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Flat: look for an entry.
  if (seq - book.lastExitSeq < COOLDOWN_BARS) return [];
  if (!ind.trendUp) return [];
  if (ind.rsi === null || ind.rsi > RSI_MAX) return [];
  const avg15 = ind.sma(15);
  if (avg15 === null) return [];
  const dip = ind.close / avg15 - 1 <= -DIP_BPS / 10000;
  const reentry =
    book.lastExitWasTp &&
    seq - book.lastExitSeq <= REENTRY_WINDOW &&
    book.lastExitClose > 0 &&
    ind.close / book.lastExitClose - 1 <= -REENTRY_PULLBACK;
  if (!dip && !reentry) return [];

  let spend = usdc(CLIP_USDC);
  if (spend > state.cash) spend = state.cash;
  const room = state.weightRoom(symbol);
  if (spend > room) spend = room;
  if (spend < usdc(100)) return []; // below the size this strategy is willing to trade
  return [{ side: 'buy', symbol, notional_quote_units: spend, max_slippage_bps: BUY_SLIPPAGE_BPS }];
}

// ---- entry point: protocol lines from stdin, or from a file when --input is given ----
function inputPathFromArgs(): string | null {
  const argv = process.argv.slice(2);
  const flag = argv.indexOf('--input');
  if (flag >= 0 && argv[flag + 1] !== undefined) return argv[flag + 1]!;
  // Interactive bare run with a snapshot directory configured: use its snapshot file.
  // The harness always pipes stdin, so this never changes grading behaviour.
  const dir = process.env.MAKEFUN_INPUT_DIR;
  if (dir !== undefined && process.stdin.isTTY && existsSync(`${dir}/snapshot.json`)) {
    return `${dir}/snapshot.json`;
  }
  return null;
}

async function main(): Promise<void> {
  const bot = {
    onHello(state: BarsState): void {
      const first = state.hello.symbols[0];
      if (first !== undefined) {
        symbol = first.symbol;
        priceScale = first.price_scale;
      }
      quoteScale = state.hello.capital.quote_scale;
    },
    onBatch,
  };
  const path = inputPathFromArgs();
  try {
    if (path !== null) {
      let text = '';
      try {
        text = readFileSync(path, 'utf8');
      } catch {
        console.error(`input file ${path} is unreadable; nothing to trade`);
        return; // exit 0: a missing optional input is not a failure
      }
      const lines = text.split('\n').filter((l) => l.trim() !== '').map((l) => `${l}\n`);
      await runBars(bot, { input: Readable.from(lines) });
    } else {
      await runBars(bot);
    }
  } catch (err) {
    // A bare run with no protocol input at all is a clean no-op, not a crash.
    if (err instanceof ProtocolError && err.message.includes('input ended before hello')) return;
    throw err;
  }
}

await main();
