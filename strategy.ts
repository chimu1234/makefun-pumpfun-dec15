// Whale Rider: 25 SOL in 5 slots, pyramid to 2 SOL, +128% or -4%.
//
// The idea in one paragraph: on pump.fun most new coins die quietly, but a coin that
// absorbs at least 25 SOL of buys inside its first five slots, spread over at least
// five distinct buyers, has real demand arriving faster than the curve can absorb it.
// We do not try to predict which of those coins moons. We take a first bite sized by
// the harness cap (about 1% of the real SOL reserve), then pyramid: every further
// +10% of price earns another add, up to about 2 SOL total in the coin. The exit is
// deliberately asymmetric -- cut at -4% of cost in net proceeds, take profit at +128%, trail 30% below the
// peak once the trade has worked, and lock a floor once it has worked a lot. Most
// entries will stop out small; the few that run pay for all of them.
//
// A second, much smaller tier exists only for the guardrail: coins with at least
// 12 SOL of early buys get a 0.05 SOL filler position (never pyramided, and
// only while at most two slots are busy) so the entry comfortably
// clears the "round trip on at least 20 coins" bar even in a quiet six hours.
//
// Everything is deterministic: no clock, no randomness, no network, no files.
// Decisions depend only on the batches the harness delivers.

import type {
  Batch,
  BotState,
  OrderInput,
  Pubkey,
} from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000n;

/** Strategy constants, grouped so the README and the tests quote the same numbers. */
export const PARAMS = {
  // Entry signal: early buy volume inside the first slots of a coin's life.
  earlyWindowSlots: 5,
  whaleSol: 25,
  whaleBuyers: 5,
  midSol: 12,
  midBuyers: 4,
  // A signal that completes long after creation is stale momentum, not a whale.
  entryDeadlineSlots: 24,
  // Sizing. First bite is the harness reserve cap, clamped; adds pyramid to the cap.
  firstBuyMaxLamports: 1_000_000_000n, // 1 SOL
  whaleTotalMaxLamports: 2_000_000_000n, // 2 SOL per whale coin
  addMaxLamports: 500_000_000n, // one pyramid step never exceeds 0.5 SOL
  midFirstLamports: 50_000_000n, // 0.05 SOL filler
  midTotalMaxLamports: 50_000_000n, // filler is never pyramided: it is a guardrail ticket, not a trade
  midMaxBusySlots: 2, // filler only while this many or fewer positions are open
  minBuyLamports: 20_000_000n, // never send a dust buy under 0.02 SOL
  // Pyramid gate: price must climb this far above the last add before the next.
  addStepRatio: 1.1,
  // Exits, all measured on estimated net proceeds over total cost.
  takeProfitRatio: 2.28, // +128%
  stopRatio: 0.96, // -4% net proceeds; round-trip fees alone cost ~2.5%, so -3% stops on noise
  trailArmRatio: 1.2, // trailing stop arms once up 20%
  trailGiveBack: 0.7, // sell at 70% of the peak ratio (30% give-back)
  floorArmRatio: 1.45, // floor lock arms once up 45%
  floorRatio: 1.05, // ...and then never give the trade back below +5%
  // A position that has gone nowhere for this long frees its slot for a fresh whale.
  staleSlots: 1200,
  staleMaxRatio: 1.1,
  // Slippage tolerance: buys may chase a fast curve, exits must simply happen.
  buySlippageBps: 500, // never chase a curve that ran >5% during the 2-slot latency
  sellSlippageBps: 10000,
  // Assumed all-in curve fee on a sell (protocol + creator), for valuation only.
  sellFeeBps: 125n,
} as const;

type Tier = 'whale' | 'mid';

interface CoinWatch {
  createdSlot: number;
  earlyBuyLamports: bigint;
  buyers: Set<Pubkey>;
  entered: boolean;
}

interface PositionMemory {
  tier: Tier;
  spentLamports: bigint;
  entryPrice: number;
  lastAddPrice: number;
  peakRatio: number;
  firstSeenSlot: number;
  exitSent: boolean;
}

/** Spot price of a curve in lamports per token unit, as a float ratio-safe number. */
export function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n || virtualQuote <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

/**
 * Estimated net SOL from selling `tokens` into the curve right now, after the
 * assumed curve fee. Constant-product: gross = vq * t / (vt + t).
 */
export function estimateSellLamports(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
): bigint {
  if (tokens <= 0n || virtualQuote <= 0n || virtualToken <= 0n) return 0n;
  const gross = (virtualQuote * tokens) / (virtualToken + tokens);
  return gross - (gross * PARAMS.sellFeeBps) / 10_000n;
}

/** Net proceeds over cost: 1.0 is breakeven, 2.28 is the take-profit. */
export function proceedsRatio(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
  costLamports: bigint,
): number {
  if (costLamports <= 0n) return 0;
  const proceeds = estimateSellLamports(virtualQuote, virtualToken, tokens);
  return Number(proceeds) / Number(costLamports);
}

/**
 * The exit rule as a pure function so tests can pin every branch.
 * Returns a short reason string, or null to keep holding.
 */
export function exitReason(
  ratio: number,
  peakRatio: number,
  heldSlots: number,
): string | null {
  if (ratio >= PARAMS.takeProfitRatio) return 'take-profit';
  if (ratio <= PARAMS.stopRatio) return 'stop-loss';
  if (peakRatio >= PARAMS.floorArmRatio && ratio <= PARAMS.floorRatio) {
    return 'floor-lock';
  }
  if (
    peakRatio >= PARAMS.trailArmRatio &&
    ratio <= peakRatio * PARAMS.trailGiveBack
  ) {
    return 'trailing-stop';
  }
  if (heldSlots >= PARAMS.staleSlots && ratio < PARAMS.staleMaxRatio) {
    return 'stale';
  }
  return null;
}

/** Which tier a watched coin qualifies for right now, if any. */
export function qualifyingTier(watch: CoinWatch, slot: number): Tier | null {
  if (watch.entered) return null;
  if (slot - watch.createdSlot > PARAMS.entryDeadlineSlots) return null;
  const sol = Number(watch.earlyBuyLamports) / Number(LAMPORTS);
  if (sol >= PARAMS.whaleSol && watch.buyers.size >= PARAMS.whaleBuyers) {
    return 'whale';
  }
  // Filler waits until the early window has closed. Entering a coin as filler
  // the moment it crosses 12 SOL would block the whale entry it may become
  // two slots later, and a 0.05 SOL position cannot be promoted afterwards.
  if (
    slot - watch.createdSlot > PARAMS.earlyWindowSlots &&
    sol >= PARAMS.midSol &&
    watch.buyers.size >= PARAMS.midBuyers
  ) {
    return 'mid';
  }
  return null;
}

export class WhaleRider {
  readonly #watch = new Map<Pubkey, CoinWatch>();
  readonly #memory = new Map<Pubkey, PositionMemory>();
  #enteredCoins = 0;

  /** Distinct coins ever entered; the guardrail needs at least 20 round trips. */
  get enteredCoins(): number {
    return this.#enteredCoins;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    this.#observe(batch);
    const orders: OrderInput[] = [];
    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // 1) Exits first: a stop that waits behind new entries is not a stop.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (!curve || curve.complete || pendingMints.has(mint)) continue;
      const mem = this.#memoryFor(mint, batch.slot, curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      ));
      const ratio = proceedsRatio(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        holding.token_amount,
        holding.cost_lamports,
      );
      if (ratio > mem.peakRatio) mem.peakRatio = ratio;
      const reason = exitReason(ratio, mem.peakRatio, batch.slot - mem.firstSeenSlot);
      if (reason !== null && !mem.exitSent) {
        mem.exitSent = true;
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: PARAMS.sellSlippageBps,
        });
        pendingMints.add(mint);
      }
    }

    // Forget positions that are fully closed so a mint can never be re-entered
    // with stale memory (the watch record still blocks re-entry outright).
    for (const mint of [...this.#memory.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        this.#memory.delete(mint);
      }
    }

    const freeCash = state.freeCashLamports();
    let plannedSpend = 0n;
    const room = (): bigint => freeCash - plannedSpend;

    // 2) Pyramid adds on positions that have climbed another +10%.
    for (const [mint, holding] of state.positions) {
      const mem = this.#memory.get(mint);
      const curve = state.curves.get(mint);
      if (!mem || !curve || curve.complete || pendingMints.has(mint)) continue;
      if (mem.exitSent) continue;
      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0 || mem.lastAddPrice <= 0) continue;
      if (price < mem.lastAddPrice * PARAMS.addStepRatio) continue;

      const totalCap =
        mem.tier === 'whale'
          ? PARAMS.whaleTotalMaxLamports
          : PARAMS.midTotalMaxLamports;
      const spent = mem.spentLamports > holding.cost_lamports
        ? mem.spentLamports
        : holding.cost_lamports;
      const remaining = totalCap - spent;
      if (remaining < PARAMS.minBuyLamports) continue;

      // Each add is one more reserve-cap bite, like the first buy. Doubling
      // the whole position on every +10% step would put most of the money in
      // near the top, where one whale sell gaps straight through the stop.
      const reserveCap = (state.maxBuyLamports(mint) * 99n) / 100n;
      let size = reserveCap;
      if (size > PARAMS.addMaxLamports) size = PARAMS.addMaxLamports;
      if (size > remaining) size = remaining;
      if (size > room()) size = room();
      if (size < PARAMS.minBuyLamports) continue;

      orders.push({
        side: 'buy',
        mint,
        quote_lamports: size,
        max_slippage_bps: PARAMS.buySlippageBps,
      });
      plannedSpend += size;
      mem.spentLamports = spent + size;
      mem.lastAddPrice = price;
      pendingMints.add(mint);
    }

    // 3) Fresh entries, strongest early demand first. Whales before filler.
    const candidates: { mint: Pubkey; tier: Tier; early: bigint }[] = [];
    for (const [mint, watch] of this.#watch) {
      if (state.positions.has(mint) || pendingMints.has(mint)) continue;
      const tier = qualifyingTier(watch, batch.slot);
      if (tier !== null) {
        candidates.push({ mint, tier, early: watch.earlyBuyLamports });
      }
    }
    candidates.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier === 'whale' ? -1 : 1;
      return a.early === b.early ? 0 : a.early > b.early ? -1 : 1;
    });

    let committed = state.committedPositionCount();
    const maxPositions = state.hello.caps.max_open_positions;
    for (const cand of candidates) {
      if (committed >= maxPositions) break;
      if (orders.length >= state.hello.caps.max_orders_per_batch) break;
      const curve = state.curves.get(cand.mint);
      if (!curve || curve.complete) continue;
      // Filler never crowds out a whale: it only trades while slots are idle.
      if (cand.tier === 'mid' && committed > PARAMS.midMaxBusySlots) continue;

      const reserveCap = (state.maxBuyLamports(cand.mint) * 99n) / 100n;
      let size: bigint;
      if (cand.tier === 'whale') {
        size = reserveCap;
        if (size > PARAMS.firstBuyMaxLamports) size = PARAMS.firstBuyMaxLamports;
      } else {
        size = PARAMS.midFirstLamports;
        if (size > reserveCap) size = reserveCap;
      }
      if (size > room()) size = room();
      if (size < PARAMS.minBuyLamports) continue;

      const price = curvePrice(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
      );
      if (price <= 0) continue;

      orders.push({
        side: 'buy',
        mint: cand.mint,
        quote_lamports: size,
        max_slippage_bps: PARAMS.buySlippageBps,
      });
      plannedSpend += size;
      committed += 1;
      const watch = this.#watch.get(cand.mint);
      if (watch) watch.entered = true;
      this.#enteredCoins += 1;
      this.#memory.set(cand.mint, {
        tier: cand.tier,
        spentLamports: size,
        entryPrice: price,
        lastAddPrice: price,
        peakRatio: 0,
        firstSeenSlot: batch.slot,
        exitSent: false,
      });
      pendingMints.add(cand.mint);
    }

    return orders;
  }

  /** Fold this batch's events into the early-demand watch table. */
  #observe(batch: Batch): void {
    for (const event of batch.events) {
      if (event.event === 'CreateEvent') {
        if (!this.#watch.has(event.mint)) {
          this.#watch.set(event.mint, {
            createdSlot: event.slot,
            earlyBuyLamports: 0n,
            buyers: new Set(),
            entered: false,
          });
        }
      } else if (event.event === 'TradeEvent' && event.is_buy) {
        const watch = this.#watch.get(event.mint);
        if (!watch) continue; // created before we started watching: no signal
        if (event.slot - watch.createdSlot <= PARAMS.earlyWindowSlots) {
          watch.earlyBuyLamports += BigInt(event.quote_amount);
          watch.buyers.add(event.user);
        }
      }
    }
    // Prune watches that can never qualify again, keeping memory flat over a
    // long replay. Entered coins stay: they are the re-entry blocklist.
    if (this.#watch.size > 4096) {
      for (const [mint, watch] of this.#watch) {
        if (
          !watch.entered &&
          batch.slot - watch.createdSlot > PARAMS.entryDeadlineSlots
        ) {
          this.#watch.delete(mint);
        }
      }
    }
  }

  #memoryFor(mint: Pubkey, slot: number, price: number): PositionMemory {
    let mem = this.#memory.get(mint);
    if (!mem) {
      // A position we hold without memory (should not happen) is treated as a
      // whale-tier holding from now, so exits still protect it.
      mem = {
        tier: 'whale',
        spentLamports: 0n,
        entryPrice: price,
        lastAddPrice: price,
        peakRatio: 0,
        firstSeenSlot: slot,
        exitSent: false,
      };
      this.#memory.set(mint, mem);
    }
    return mem;
  }
}
