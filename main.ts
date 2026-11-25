// Momentum bot for agent-fun/replay/v2.
//
// Watches every coin from its CreateEvent, keeping a rolling tape of the last 25
// TradeEvents (side + SOL) and the fee bps of the latest trade. Buys into coins
// whose tape is buy-heavy while real quote reserves sit in a mid band, marks
// positions to market off the virtual-reserve constant product each batch, and
// exits on take-profit / stop-loss / dead-money / flat-timeout. Deterministic: no clock, no
// randomness, iteration only over insertion-ordered maps, exits before entries.

import { runBot, BPS, LAMPORTS_PER_SOL } from './vendor/makefun-bot.ts';
import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const TAPE_LEN = 25;
const MIN_TAPE_BUYS = 3;
const RESERVE_MIN = 2n * LAMPORTS_PER_SOL; // 2 SOL
const RESERVE_MAX = 60n * LAMPORTS_PER_SOL; // 60 SOL
const BUY_QUOTE = LAMPORTS_PER_SOL / 20n; // 0.05 SOL
const BUY_MIN = LAMPORTS_PER_SOL / 100n; // 0.01 SOL
const FEE_RESERVE = LAMPORTS_PER_SOL / 200n; // 0.005 SOL kept back for fees
const TP_PCT = 160n; // mark >= 160% of cost basis -> take profit (+60%)
const SL_PCT = 82n; // mark <= 82% of cost basis -> stop loss (-18%)
const DEAD_SLOTS = 3_000;
const DEAD_BAND_PCT = 3n; // mark within +/-3% of cost basis -> dead money
const FLAT_SLOTS = 15_000;
const SLIP_BUY = 2_000;
const SLIP_TP = 1_500;
const SLIP_SL = 10_000;
const SLIP_DEAD = 2_000;
const SLIP_FLAT = 2_000;

interface TapeItem {
  buy: boolean;
  sol: bigint;
}

interface Tape {
  items: TapeItem[];
  buys: number;
  buySol: bigint;
  sellSol: bigint;
}

// Per-coin tape, created on the coin's CreateEvent (insertion-ordered).
const tapes = new Map<Pubkey, Tape>();
// Latest trade's total fee bps (protocol + creator) per coin.
const lastFeeBps = new Map<Pubkey, bigint>();
// Slot each held position's buy filled at (for the age-based exits).
const entrySlot = new Map<Pubkey, number>();
// Mints that ever produced a filled position: never bought again.
const everHeld = new Set<Pubkey>();

function tapePush(t: Tape, buy: boolean, sol: bigint): void {
  t.items.push({ buy, sol });
  if (buy) {
    t.buys += 1;
    t.buySol += sol;
  } else {
    t.sellSol += sol;
  }
  if (t.items.length > TAPE_LEN) {
    const old = t.items.shift() as TapeItem;
    if (old.buy) {
      t.buys -= 1;
      t.buySol -= old.sol;
    } else {
      t.sellSol -= old.sol;
    }
  }
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const txFee = state.txFeeLamports();
  const fallbackFeeBps = BigInt(state.hello.fees.protocol_bps_fallback) + BigInt(state.hello.fees.creator_bps_fallback);

  // Ingest this batch's events: extend tapes, refresh fee bps, note traded mints.
  const traded = new Map<Pubkey, true>();
  for (const e of batch.events) {
    if (e.event === 'CreateEvent') {
      if (!tapes.has(e.mint)) tapes.set(e.mint, { items: [], buys: 0, buySol: 0n, sellSol: 0n });
    } else if (e.event === 'TradeEvent') {
      const t = tapes.get(e.mint);
      if (t !== undefined) {
        tapePush(t, e.is_buy, BigInt(e.sol_amount));
        lastFeeBps.set(e.mint, BigInt(e.fee_basis_points) + BigInt(e.creator_fee_basis_points));
      }
      traded.set(e.mint, true);
    }
  }

  // Book entries from filled buys; drop bookkeeping for positions that are gone
  // (our sells, harness _complete_/_flatten_/_writeoff_ closes).
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') {
      everHeld.add(f.mint);
      entrySlot.set(f.mint, f.slot);
    }
  }
  for (const mint of entrySlot.keys()) {
    if (!state.positions.has(mint)) entrySlot.delete(mint);
  }

  const pendingBuy = new Map<Pubkey, true>();
  const pendingSell = new Map<Pubkey, true>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'buy') pendingBuy.set(p.order.mint, true);
    else pendingSell.set(p.order.mint, true);
  }

  const orders: OrderInput[] = [];
  const orderCap = state.hello.caps.max_orders_per_batch;
  let cash = state.freeCashLamports();

  // ---- exits first ----
  for (const [mint, pos] of state.positions) {
    if (orders.length >= orderCap) break;
    if (pendingSell.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;

    // Mark to market: constant product on virtual reserves, minus the latest
    // trade's fee bps (hello fallbacks until a trade reports real ones) and one
    // tx fee. Cost basis is fill cost_lamports plus one tx fee.
    const vt = curve.virtual_token_reserves;
    const vq = curve.virtual_quote_reserves;
    const tokens = pos.token_amount;
    const gross = (vq * tokens) / (vt + tokens);
    const feeBps = lastFeeBps.get(mint) ?? fallbackFeeBps;
    const mark = (gross * (BPS - feeBps)) / BPS - txFee;
    const basis = pos.cost_lamports + txFee;

    let slip = 0;
    const age = batch.slot - (entrySlot.get(mint) ?? batch.slot);
    if (mark * 100n >= basis * TP_PCT) slip = SLIP_TP;
    else if (mark * 100n <= basis * SL_PCT) slip = SLIP_SL;
    else if (age >= DEAD_SLOTS && mark * 100n >= basis * (100n - DEAD_BAND_PCT) && mark * 100n <= basis * (100n + DEAD_BAND_PCT)) slip = SLIP_DEAD;
    else if (age >= FLAT_SLOTS) slip = SLIP_FLAT;
    if (slip === 0) continue;

    // Clip the sell to what the curve's real reserves can pay with 10% headroom.
    let amount = tokens;
    const head = (curve.real_quote_reserves * 9n) / 10n;
    if (vq > head) {
      const tMax = (head * vt) / (vq - head);
      if (tMax < amount) amount = tMax;
    }
    if (amount <= 0n) continue;

    orders.push({ side: 'sell', mint, token_amount: amount, max_slippage_bps: slip });
    cash -= txFee;
  }

  // ---- entries ----
  const maxOpen = state.hello.caps.max_open_positions;
  let open = state.committedPositionCount();
  for (const mint of traded.keys()) {
    if (orders.length >= orderCap || open >= maxOpen) break;
    const t = tapes.get(mint);
    if (t === undefined) continue; // only coins watched from their CreateEvent
    if (everHeld.has(mint) || state.positions.has(mint) || pendingBuy.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) continue;
    const rq = curve.real_quote_reserves;
    if (rq < RESERVE_MIN || rq > RESERVE_MAX) continue;
    if (t.buys < MIN_TAPE_BUYS) continue;
    if (t.buySol * 4n < t.sellSol * 5n) continue; // buy SOL >= 1.25x sell SOL

    // Size: min(0.05 SOL, maxBuyLamports, affordable) with 0.005 SOL kept back.
    let quote = BUY_QUOTE;
    const sizeCap = state.maxBuyLamports(mint);
    if (sizeCap < quote) quote = sizeCap;
    const room = cash - txFee - FEE_RESERVE;
    if (room < quote) quote = room;
    if (quote < BUY_MIN) continue;

    orders.push({ side: 'buy', mint, quote_lamports: quote, max_slippage_bps: SLIP_BUY });
    cash -= txFee + quote;
    open += 1;
  }

  return orders;
}

await runBot({ onBatch });
