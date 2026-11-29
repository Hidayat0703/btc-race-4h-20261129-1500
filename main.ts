import { runBars, type Batch, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const BPS = 10_000n;
const USDC = 1_000_000n;
const MIN_BUY = 100n * USDC;
const MAX_SLIPPAGE_BPS = 200;

type Sleeve = 'core' | 'scalp';

interface Tranche {
  id: string;
  sleeve: Sleeve;
  qty: bigint;
  entryPrice: bigint;
  fillBar: number;
}

const closes: bigint[] = [];
const tranches = new Map<string, Tranche>();
const pendingBuys = new Map<string, Sleeve>();
const pendingSells = new Map<string, string[]>();

function foldFills(fills: Batch['fills']): void {
  for (const fill of fills) {
    const sleeve = pendingBuys.get(fill.client_id);
    if (sleeve !== undefined) {
      pendingBuys.delete(fill.client_id);
      if (fill.status === 'filled' && fill.side === 'buy') {
        tranches.set(fill.client_id, {
          id: fill.client_id,
          sleeve,
          qty: BigInt(fill.qty),
          entryPrice: BigInt(fill.price),
          fillBar: fill.fill_bar,
        });
      }
      continue;
    }

    const exited = pendingSells.get(fill.client_id);
    if (exited !== undefined) {
      pendingSells.delete(fill.client_id);
      if (fill.status === 'filled' && fill.side === 'sell') {
        for (const id of exited) tranches.delete(id);
      }
    }
  }
}

function qtyHeld(): bigint {
  let qty = 0n;
  for (const tranche of tranches.values()) qty += tranche.qty;
  return qty;
}

function isExitDue(tranche: Tranche, close: bigint, barIndex: number): boolean {
  const elapsed = barIndex - tranche.fillBar;
  if (tranche.sleeve === 'core') {
    return close * BPS >= tranche.entryPrice * 10_120n
      || close * BPS <= tranche.entryPrice * 9_850n
      || elapsed >= 240;
  }
  return close * BPS >= tranche.entryPrice * 10_045n
    || close * BPS <= tranche.entryPrice * 9_980n
    || elapsed >= 25;
}

function coreEntrySignal(close: bigint): boolean {
  if (closes.length < 21) return false;
  let high = closes[closes.length - 21]!;
  for (let i = closes.length - 20; i <= closes.length - 2; i++) {
    if (closes[i]! > high) high = closes[i]!;
  }
  return close * BPS <= high * 9_950n;
}

function scalpEntrySignal(close: bigint): boolean {
  if (closes.length < 4) return false;
  const closeThreeBarsAgo = closes[closes.length - 4]!;
  return close * BPS <= closeThreeBarsAgo * 9_986n;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  foldFills(batch.fills);

  const bar = batch.bars.find((candidate) => candidate.symbol === 'CBBTC');
  if (bar === undefined) return [];
  const close = BigInt(bar.c);
  closes.push(close);

  if (state.warmingUp) return [];

  const heldQty = state.positions.get('CBBTC')?.qty ?? 0n;
  const trackedQty = qtyHeld();
  if (heldQty === 0n && trackedQty !== 0n) tranches.clear();
  else if (heldQty !== trackedQty) return [];

  const orders: OrderInput[] = [];
  let sellIndex = 0;
  for (const tranche of tranches.values()) {
    if (!isExitDue(tranche, close, batch.seq)) continue;
    const client_id = `sell_${batch.seq}_${sellIndex++}`;
    pendingSells.set(client_id, [tranche.id]);
    orders.push({
      side: 'sell',
      client_id,
      symbol: 'CBBTC',
      qty: tranche.qty,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  const coreOpen = [...tranches.values()].some((tranche) => tranche.sleeve === 'core');
  const scalpOpen = [...tranches.values()].filter((tranche) => tranche.sleeve === 'scalp').length;
  let sleeve: Sleeve | null = null;
  let notional = 0n;

  if (!coreOpen && state.cash >= 200n * USDC && coreEntrySignal(close)) {
    sleeve = 'core';
    notional = (state.cash * 3n) / 4n;
  } else if (scalpOpen < 3 && state.cash >= MIN_BUY && scalpEntrySignal(close)) {
    sleeve = 'scalp';
    notional = MIN_BUY;
  }

  if (sleeve !== null && orders.length < state.hello.caps.max_orders_per_bar) {
    const client_id = `buy_${batch.seq}`;
    pendingBuys.set(client_id, sleeve);
    orders.push({
      side: 'buy',
      client_id,
      symbol: 'CBBTC',
      notional_quote_units: notional,
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
  }

  return orders;
}

await runBars({ onBatch });
