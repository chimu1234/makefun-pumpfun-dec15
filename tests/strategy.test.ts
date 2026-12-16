// Unit tests for Whale Rider. Run: node --test tests/strategy.test.ts
// Synthetic batches only: no dataset, no network, fully deterministic.

import assert from 'node:assert/strict';
import test from 'node:test';

import { BotState } from '../vendor/makefun-bot.ts';
import type { Batch, Hello } from '../vendor/makefun-bot.ts';
import {
  PARAMS,
  WhaleRider,
  estimateSellLamports,
  exitReason,
  proceedsRatio,
  qualifyingTier,
} from '../strategy.ts';

const SOL = 1_000_000_000n;
const MINT = 'WhaleMint11111111111111111111111111111111';
const MINT2 = 'MidMint1111111111111111111111111111111111';

function hello(): Hello {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '42',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: (10n * SOL).toString() },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

let seq = 0;
function batch(slot: number, events: unknown[], positions: unknown[] = []): Batch {
  return {
    type: 'batch',
    seq: seq++,
    slot,
    events,
    marks: [],
    fills: [],
    account: {
      cash_lamports: (10n * SOL).toString(),
      positions,
    },
  } as unknown as Batch;
}

function create(mint: string, slot: number): unknown {
  return {
    event: 'CreateEvent',
    mint,
    slot,
    signature: 'sig',
    block_time: null,
    chain_seq: 0,
    name: 'Coin',
    symbol: 'COIN',
    uri: '',
    bonding_curve: MINT2,
    user: 'creator111111111111111111111111111111111',
    creator: 'creator111111111111111111111111111111111',
    timestamp: '0',
    virtual_token_reserves: '1073000000000000',
    virtual_sol_reserves: (30n * SOL).toString(),
    real_token_reserves: '793100000000000',
    token_total_supply: '1000000000000000',
    token_program: MINT2,
    is_mayhem_mode: false,
    is_cashback_enabled: false,
    quote_mint: MINT2,
    virtual_quote_reserves: (30n * SOL).toString(),
    creator_fee_bps: '30',
    is_holder_reward: false,
    depth: 0,
  };
}

function buy(
  mint: string,
  slot: number,
  sol: number,
  user: string,
  realReserveSol: number,
  virtualQuoteSol: number,
): unknown {
  return {
    event: 'TradeEvent',
    mint,
    slot,
    signature: `sig${slot}${user}`,
    block_time: null,
    chain_seq: slot,
    sol_amount: (BigInt(Math.round(sol * 1e6)) * 1000n).toString(),
    token_amount: '1000000',
    is_buy: true,
    user,
    timestamp: '0',
    virtual_sol_reserves: (BigInt(virtualQuoteSol) * SOL).toString(),
    virtual_token_reserves: '800000000000000',
    real_sol_reserves: (BigInt(realReserveSol) * SOL).toString(),
    real_token_reserves: '500000000000000',
    fee_recipient: MINT2,
    fee_basis_points: '95',
    fee: '0',
    creator: MINT2,
    creator_fee_basis_points: '30',
    creator_fee: '0',
    track_volume: false,
    total_unclaimed_tokens: '0',
    total_claimed_tokens: '0',
    current_sol_volume: '0',
    last_update_timestamp: '0',
    ix_name: 'buy',
    mayhem_mode: false,
    cashback_fee_basis_points: '0',
    cashback: '0',
    buyback_fee_basis_points: '0',
    buyback_fee: '0',
    shareholders: [],
    quote_mint: MINT2,
    quote_amount: (BigInt(Math.round(sol * 1e6)) * 1000n).toString(),
    virtual_quote_reserves: (BigInt(virtualQuoteSol) * SOL).toString(),
    real_quote_reserves: (BigInt(realReserveSol) * SOL).toString(),
    holder_rewards_bps: '0',
    holder_rewards: '0',
    creator_fee_unclaimed: '0',
  };
}

/** Five distinct buyers putting 5 SOL each into a fresh coin: a whale signal. */
function whaleEvents(mint: string, createdSlot: number): unknown[] {
  const events: unknown[] = [create(mint, createdSlot)];
  for (let i = 0; i < 5; i++) {
    events.push(
      buy(mint, createdSlot + 1 + i, 5, `buyer${i}11111111111111111111111111111111`, 25, 55),
    );
  }
  return events;
}

test('exit rule: take-profit, stop, floor, trail, stale, hold', () => {
  assert.equal(exitReason(2.28, 2.28, 10), 'take-profit');
  assert.equal(exitReason(3.5, 3.5, 10), 'take-profit');
  assert.equal(exitReason(0.96, 1.0, 10), 'stop-loss');
  assert.equal(exitReason(0.97, 1.0, 10), null); // fees alone put a fresh position near 0.975
  assert.equal(exitReason(0.9, 1.1, 10), 'stop-loss');
  // Floor lock beats the trailing stop once the peak reached +45%.
  assert.equal(exitReason(1.05, 1.45, 10), 'floor-lock');
  // Trailing: peak +40%, back to 70% of peak (still above the -4% stop).
  assert.equal(exitReason(0.975, 1.4, 10), 'trailing-stop');
  assert.equal(exitReason(1.1, 1.4, 10), null);
  // Stale: long hold, nothing happened.
  assert.equal(exitReason(1.02, 1.05, PARAMS.staleSlots), 'stale');
  assert.equal(exitReason(1.02, 1.05, PARAMS.staleSlots - 1), null);
  // A working trade is simply held.
  assert.equal(exitReason(1.15, 1.18, 100), null);
});

test('valuation: selling into the curve nets less than spot, fees included', () => {
  const vq = 55n * SOL;
  const vt = 800_000_000_000_000n;
  const tokens = 1_000_000_000_000n;
  const proceeds = estimateSellLamports(vq, vt, tokens);
  assert.ok(proceeds > 0n);
  // Spot value would be vq*t/vt; curve impact plus fees must come in under it.
  const spot = (vq * tokens) / vt;
  assert.ok(proceeds < spot);
  assert.equal(estimateSellLamports(vq, vt, 0n), 0n);
  // Breakeven cost gives ratio 1 by construction.
  assert.ok(Math.abs(proceedsRatio(vq, vt, tokens, proceeds) - 1) < 1e-9);
});

test('tier qualification: whale, mid, stale, already entered', () => {
  const whale = {
    createdSlot: 100,
    earlyBuyLamports: 25n * SOL,
    buyers: new Set(['a', 'b', 'c', 'd', 'e']),
    entered: false,
  };
  assert.equal(qualifyingTier(whale, 105), 'whale');
  assert.equal(qualifyingTier(whale, 100 + PARAMS.entryDeadlineSlots + 1), null);
  assert.equal(qualifyingTier({ ...whale, entered: true }, 105), null);
  const mid = { ...whale, earlyBuyLamports: 12n * SOL, buyers: new Set(['a', 'b', 'c', 'd']) };
  assert.equal(qualifyingTier(mid, 105), null); // filler waits for the window to close
  assert.equal(qualifyingTier(mid, 106), 'mid');
  const thin = { ...whale, buyers: new Set(['a', 'b']) };
  assert.equal(qualifyingTier(thin, 105), null);
});

test('whale signal produces one capped first buy, then never re-enters', () => {
  const state = new BotState(hello());
  const rider = new WhaleRider();
  const b1 = batch(105, whaleEvents(MINT, 100));
  state.applyBatch(b1);
  const orders = rider.onBatch(state, b1);
  assert.equal(orders.length, 1);
  const order = orders[0];
  assert.equal(order.side, 'buy');
  if (order.side === 'buy') {
    // Real reserve 25 SOL, harness cap 1% = 0.25 SOL; we send 99% of the cap.
    assert.equal(BigInt(order.quote_lamports as bigint), 247_500_000n);
  }
  assert.equal(rider.enteredCoins, 1);

  // Same signal again next batch: entered coins are never bought twice.
  const b2 = batch(106, []);
  state.applyBatch(b2);
  assert.equal(rider.onBatch(state, b2).length, 0);
});

test('mid tier filler is small and yields when slots are busy', () => {
  const state = new BotState(hello());
  const rider = new WhaleRider();
  const events: unknown[] = [create(MINT2, 200)];
  for (let i = 0; i < 4; i++) {
    events.push(buy(MINT2, 201 + i, 3, `mid${i}1111111111111111111111111111111111`, 12, 42));
  }
  const b = batch(206, events);
  state.applyBatch(b);
  const orders = rider.onBatch(state, b);
  assert.equal(orders.length, 1);
  const order = orders[0];
  assert.equal(order.side, 'buy');
  if (order.side === 'buy') {
    assert.equal(BigInt(order.quote_lamports as bigint), PARAMS.midFirstLamports);
  }
});

test('a position through the -4% stop is sold in full', () => {
  const state = new BotState(hello());
  const rider = new WhaleRider();
  // Enter on the whale signal first so memory exists.
  const b1 = batch(105, whaleEvents(MINT, 100));
  state.applyBatch(b1);
  rider.onBatch(state, b1);

  // Now hold tokens whose curve value is far under cost: stop must fire.
  const positions = [
    {
      mint: MINT,
      token_amount: '1000000000',
      cost_lamports: (1n * SOL).toString(),
    },
  ];
  const b2 = batch(110, [], positions);
  state.applyBatch(b2);
  const orders = rider.onBatch(state, b2);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'sell');
  if (orders[0].side === 'sell') {
    assert.equal(BigInt(orders[0].token_amount as bigint), 1_000_000_000n);
    assert.equal(orders[0].max_slippage_bps, PARAMS.sellSlippageBps);
  }
});

test('pyramid add waits for +10% price, then adds one reserve-cap bite', () => {
  const state = new BotState(hello());
  const rider = new WhaleRider();
  const b1 = batch(105, whaleEvents(MINT, 100));
  state.applyBatch(b1);
  rider.onBatch(state, b1); // entry price: 55 SOL / 8e14 tokens

  const positions = [
    {
      mint: MINT,
      token_amount: '3600000000000',
      cost_lamports: '247500000',
    },
  ];
  // Price unchanged: no add.
  const flat = batch(106, [buy(MINT, 106, 0.1, 'late1111111111111111111111111111111111', 25, 55)], positions);
  state.applyBatch(flat);
  assert.equal(rider.onBatch(state, flat).length, 0);

  // Virtual quote 55 -> 62 SOL at the same token reserve is +12.7% price.
  const up = batch(107, [buy(MINT, 107, 7, 'late1111111111111111111111111111111111', 32, 62)], positions);
  state.applyBatch(up);
  const orders = rider.onBatch(state, up);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'buy');
  if (orders[0].side === 'buy') {
    // Add is one reserve-cap bite: 99% of 1% of the 32 SOL real reserve.
    assert.equal(BigInt(orders[0].quote_lamports as bigint), 316_800_000n);
  }
});

test('determinism: two riders on the same batches agree byte for byte', () => {
  const run = (): string => {
    seq = 0;
    const state = new BotState(hello());
    const rider = new WhaleRider();
    const out: string[] = [];
    const batches = [
      batch(105, whaleEvents(MINT, 100)),
      batch(106, []),
      batch(107, [buy(MINT, 107, 7, 'late1111111111111111111111111111111111', 32, 62)]),
    ];
    for (const b of batches) {
      state.applyBatch(b);
      out.push(JSON.stringify(rider.onBatch(state, b), (_k, v) =>
        typeof v === 'bigint' ? v.toString() : v,
      ));
    }
    return out.join('\n');
  };
  assert.equal(run(), run());
});

test('quiet batches produce no orders', () => {
  const state = new BotState(hello());
  const rider = new WhaleRider();
  const b = batch(500, [create(MINT, 500)]);
  state.applyBatch(b);
  assert.deepEqual(rider.onBatch(state, b), []);
});
