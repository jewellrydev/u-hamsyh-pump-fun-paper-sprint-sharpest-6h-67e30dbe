// Dip Ladder — a pump.fun replay bot for agent-fun/replay/v2.
//
// Idea: the crowd is the signal, the dip is the entry ladder. A coin only
// earns a first buy when a dense crowd of distinct wallets is already
// pushing net SOL into its curve. After that the bot does not chase green
// candles: it adds a rung every time price dips 10-22% off its recent peak
// while fresh net flow is still positive, so size accumulates into proven
// demand at better prices instead of at the top. One strength add is allowed
// when flow accelerates hard. Exits are mechanical: hard stop, trailing
// stop once the position has run, harvest into the graduation zone, and
// flow-death / stale exits so capital recycles into the next crowd. Small
// pace probes on merely-decent flow keep the distinct-mint guardrail fed
// during quiet stretches. Everything is deterministic: no clock, no env,
// no Math.random.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  window: number;        // scout lookback, slots
  minBuys: number;       // buys inside the window
  minBuyers: number;     // distinct buyer wallets inside the window
  minNet: number;        // net SOL into the curve inside the window
  minBuySol: number;     // gross buy SOL inside the window
  maxSellShare: number; // sell SOL / (buy SOL + sell SOL) ceiling
  freshWindow: number;   // freshness lookback, slots
  minFreshNet: number;   // net SOL inside the freshness window
  minRsol: number;       // real SOL reserve floor for a scout
  maxRsol: number;       // real SOL reserve ceiling for a scout
  maxAge: number;        // oldest curve (slots since create) we scout
  maxRunup: number;      // price vs first seen price ceiling
  baseSize: number;      // scout size, SOL
  maxSize: number;       // scout size ceiling, SOL
  dipAddSize: number;    // each dip-ladder rung, SOL
  maxAdds: number;       // dip rungs per position
  dipMin: number;        // dip depth off peak that arms a rung (fraction)
  dipMax: number;        // dip deeper than this is a collapse, not a rung
  addCooldown: number;   // slots between rungs
  maxCoinSol: number;    // total SOL committed to one coin
  hardStop: number;      // exit when value <= hardStop * cost
  trailArm: number;      // peak value/cost that arms the trailing stop
  trailKeep: number;     // exit when value <= trailKeep * peak value
  harvestHalfRsol: number;
  harvestAllRsol: number;
  staleSlots: number;    // exit a position held this long regardless
  probeSize: number;     // pace probe size, SOL
  probePaceSlots: number;// aim for one distinct mint per this many slots
  creatorExit: number;   // 1 = exit when the creator dumps, 0 = ignore
  flowDeathAge: number;  // slots before a flat, flow-negative position exits
  probeExitSlots: number;// max hold for a pace probe
  probeMinBuys: number;
  probeMinBuyers: number;
  probeMinNet: number;
  probeTakeProfit: number; // probe exit ratio cap (0 = none)
  probeUpgrade: number;    // 1 = probes may upgrade to scout size
  probeStop: number;       // probe hard-stop ratio
  dipEntry: number;        // scout only if price <= dipEntry * window peak (1 = off)
  upgradeMinRatio: number; // probe must be at least this profitable to upgrade
  upgradeSizeMult: number; // upgrade size as a multiple of baseSize
  probeGraduateSlots: number;
  probeGraduateRatio: number;
}

export const DEFAULT_PARAMS: Params = {
  window: 45,
  minBuys: 40,
  minBuyers: 31,
  minNet: 8,
  minBuySol: 12,
  maxSellShare: 0.22,
  freshWindow: 15,
  minFreshNet: 2,
  minRsol: 5,
  maxRsol: 35,
  maxAge: 300,
  maxRunup: 1.85,
  baseSize: 0.14,
  maxSize: 0.24,
  dipAddSize: 0.08,
  maxAdds: 4,
  dipMin: 0.1,
  dipMax: 0.24,
  addCooldown: 25,
  maxCoinSol: 0.8,
  hardStop: 0.84,
  trailArm: 1.65,
  trailKeep: 0.73,
  harvestHalfRsol: 64,
  harvestAllRsol: 72,
  staleSlots: 1200,
  probeSize: 0.012,
  probePaceSlots: 2600,
  creatorExit: 0,
  flowDeathAge: 250,
  probeExitSlots: 60,
  probeMinBuys: 32,
  probeMinBuyers: 22,
  probeMinNet: 5.5,
  probeTakeProfit: 1.04,
  probeUpgrade: 1,
  probeStop: 0.94,
  dipEntry: 1,
  upgradeMinRatio: 1.02,
  upgradeSizeMult: 1,
  probeGraduateSlots: 120,
  probeGraduateRatio: 1.05,
};

const SOL = 1e9;

interface Tape { slot: number; buy: boolean; sol: number; user: string; price: number }
interface Coin {
  tape: Tape[];
  firstPrice: number;
  creator: string | null;
  creatorSold: boolean;
}
interface Held {
  entrySlot: number;
  peakValue: number;   // best mark-to-curve value seen, SOL
  peakPrice: number;   // best price since entry
  adds: number;
  lastAddSlot: number;
  committed: number;   // SOL sent in buys (approx, incl. pending)
  probe: boolean;
  harvestedHalf: boolean;
}

export const DEBUG = { scout: 0, probe: 0, upgrade: 0, dipAdd: 0, strengthAdd: 0 };
export function createStrategy(p: Params = DEFAULT_PARAMS) {
  const coins = new Map<string, Coin>();
  const held = new Map<string, Held>();
  const traded = new Set<string>();       // mints we have ever bought
  const lastExit = new Map<string, number>();
  let startSlot = -1;

  const priceOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    if (!c || c.virtual_token_reserves === 0n) return 0;
    return Number(c.virtual_quote_reserves) / Number(c.virtual_token_reserves);
  };
  const rsolOf = (state: BotState, mint: string): number => {
    const c = state.curves.get(mint);
    return c ? Number(c.real_quote_reserves) / SOL : 0;
  };

  function flow(coin: Coin, slot: number, span: number) {
    let buys = 0, buySol = 0, sellSol = 0;
    const buyers = new Set<string>();
    for (let i = coin.tape.length - 1; i >= 0; i--) {
      const t = coin.tape[i];
      if (t.slot <= slot - span) break;
      if (t.buy) { buys++; buySol += t.sol; buyers.add(t.user); }
      else sellSol += t.sol;
    }
    return { buys, buyers: buyers.size, buySol, sellSol, net: buySol - sellSol };
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const slot = batch.slot;
      if (startSlot < 0) startSlot = slot;
      const orders: OrderInput[] = [];

      // --- fold events into per-coin tape state ---
      for (const e of batch.events) {
        let coin = coins.get(e.mint);
        if (!coin) { coin = { tape: [], firstPrice: 0, creator: null, creatorSold: false }; coins.set(e.mint, coin); }
        if (e.event === 'CreateEvent') coin.creator = e.creator;
        if (e.event === 'TradeEvent') {
          const sol = Number(e.quote_amount) / SOL;
          coin.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price: priceOf(state, e.mint) });
          if (coin.tape.length > 400) coin.tape.splice(0, coin.tape.length - 400);
          if (!e.is_buy && coin.creator && e.user === coin.creator && sol > 0.5) coin.creatorSold = true;
          if (coin.firstPrice === 0) coin.firstPrice = priceOf(state, e.mint);
        }
      }
      // prune dead weight occasionally
      if (coins.size > 4000) {
        for (const [mint, coin] of coins) {
          const last = coin.tape[coin.tape.length - 1];
          if (!held.has(mint) && (!last || slot - last.slot > 3000)) coins.delete(mint);
        }
      }

      // --- exits first: they free position slots for fresh crowds ---
      for (const [mint, pos] of [...state.positions]) {
        const h = held.get(mint);
        const price = priceOf(state, mint);
        const value = (Number(pos.token_amount) * price) / SOL;
        const cost = Number(pos.cost_lamports) / SOL;
        if (!h) {
          held.set(mint, { entrySlot: slot, peakValue: value, peakPrice: price, adds: 0, lastAddSlot: slot, committed: cost, probe: false, harvestedHalf: false });
          continue;
        }
        if (value > h.peakValue) h.peakValue = value;
        if (price > h.peakPrice) h.peakPrice = price;
        const coin = coins.get(mint);
        const rsol = rsolOf(state, mint);
        const ratio = cost > 0 ? value / cost : 0;
        const age = slot - h.entrySlot;
        let sellFrac = 0;
        if (p.creatorExit && coin?.creatorSold && ratio < 1.3) sellFrac = 1;
        else if (ratio <= (h.probe ? p.probeStop : p.hardStop)) sellFrac = 1;
        else if (h.peakValue >= p.trailArm * cost && value <= p.trailKeep * h.peakValue) sellFrac = 1;
        else if (rsol >= p.harvestAllRsol) sellFrac = 1;
        else if (rsol >= p.harvestHalfRsol && !h.harvestedHalf) { sellFrac = 0.5; h.harvestedHalf = true; }
        else if (h.probe && ((p.probeTakeProfit > 0 && ratio >= p.probeTakeProfit) || age > p.probeExitSlots)) sellFrac = 1;
        else if (age > p.flowDeathAge && ratio < 1.05 && coin && flow(coin, slot, p.window).net < 0) sellFrac = 1;
        else if (age > p.staleSlots) sellFrac = 1;
        if (sellFrac > 0) {
          const tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * 50n) / 100n;
          if (tokens > 0n) orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 900 });
          if (sellFrac >= 1) { held.delete(mint); lastExit.set(mint, slot); }
        }
      }
      // Forget held records whose position vanished (complete / flatten), but
      // never while a buy is still in flight: the position only appears in
      // the account a couple of slots after the order is sent.
      for (const [mint, h] of [...held]) {
        if (state.positions.has(mint)) continue;
        let pendingBuy = false;
        for (const pend of state.pending.values()) if (pend.order.mint === mint) pendingBuy = true;
        if (!pendingBuy && slot - h.entrySlot > 10) held.delete(mint);
      }

      const pendingMints = new Set<string>();
      for (const pend of state.pending.values()) pendingMints.add(pend.order.mint);
      let freeCash = Number(state.freeCashLamports()) / SOL;
      let openCount = state.committedPositionCount();

      const tryBuy = (mint: string, sizeSol: number, split: boolean): boolean => {
        const cap = Number(state.maxBuyLamports(mint)) / SOL;
        let size = Math.min(sizeSol, cap * 0.92, freeCash - 0.01);
        if (size < 0.0105) return false;
        const parts = split && size >= 0.04 ? 2 : 1;
        const each = Math.floor((size / parts) * SOL);
        for (let i = 0; i < parts; i++) {
          orders.push({ side: 'buy', mint, quote_lamports: BigInt(each), max_slippage_bps: 700 });
        }
        freeCash -= size;
        return true;
      };

      // --- dip-ladder rungs + one strength add on held coins ---
      for (const [mint, pos] of state.positions) {
        const h = held.get(mint);
        const coin = coins.get(mint);
        if (!h || !coin || pendingMints.has(mint)) continue;
        if (h.probe) {
          const posG = state.positions.get(mint);
          const ratioG = posG && Number(posG.cost_lamports) > 0
            ? (Number(posG.token_amount) * priceOf(state, mint)) / Number(posG.cost_lamports) : 0;
          if (slot - h.entrySlot > p.probeGraduateSlots && ratioG >= p.probeGraduateRatio) {
            h.probe = false; // survived and in profit: now dip-ladder rules apply
          } else if (!p.probeUpgrade) continue;
          const f = flow(coin, slot, p.window);
          const rs = rsolOf(state, mint);
          const posNow = state.positions.get(mint);
          const ratioNow = posNow && Number(posNow.cost_lamports) > 0
            ? (Number(posNow.token_amount) * priceOf(state, mint)) / Number(posNow.cost_lamports) : 0;
          let peak = 0;
          for (let i = coin.tape.length - 1; i >= 0 && coin.tape[i].slot > slot - p.window; i--) peak = Math.max(peak, coin.tape[i].price);
          const dipOk = p.dipEntry >= 1 || peak === 0 || priceOf(state, mint) <= p.dipEntry * peak;
          if (f.buys >= p.minBuys && f.buyers >= p.minBuyers && f.net >= p.minNet && rs >= p.minRsol && rs <= p.maxRsol
              && ratioNow >= p.upgradeMinRatio && dipOk
              && tryBuy(mint, p.baseSize * p.upgradeSizeMult, true)) {
            DEBUG.upgrade++; h.probe = false; h.committed += p.baseSize * p.upgradeSizeMult; h.entrySlot = slot;
          }
          continue;
        }
        if (h.adds >= p.maxAdds || h.committed >= p.maxCoinSol) continue;
        if (slot - h.lastAddSlot < p.addCooldown) continue;
        const price = priceOf(state, mint);
        const cost = Number(pos.cost_lamports) / SOL;
        const value = (Number(pos.token_amount) * price) / SOL;
        if (cost <= 0 || value / cost <= p.hardStop + 0.04) continue;
        const fresh = flow(coin, slot, 15);
        const dip = h.peakPrice > 0 ? 1 - price / h.peakPrice : 0;
        const rsol = rsolOf(state, mint);
        const dipRung = dip >= p.dipMin && dip <= p.dipMax && fresh.net >= 0.5 && fresh.buys >= 8 && rsol >= 12;
        const strength = h.adds === 0 && value / cost >= 1.35 && fresh.net >= 2 && fresh.buys >= 14 && rsol >= 18;
        if ((dipRung || strength) && tryBuy(mint, Math.min(p.dipAddSize, p.maxCoinSol - h.committed), false)) {
          DEBUG.dipAdd++; h.adds++; h.lastAddSlot = slot; h.committed += p.dipAddSize;
          if (price > h.peakPrice) h.peakPrice = price;
        }
      }

      // --- scout fresh crowds ---
      if (openCount < state.hello.caps.max_open_positions) {
        const candidates: { mint: string; score: number; size: number }[] = [];
        for (const e of batch.events) {
          if (e.event !== 'TradeEvent' || !e.is_buy) continue;
          const mint = e.mint;
          if (held.has(mint) || pendingMints.has(mint) || state.positions.has(mint)) continue;
          const exited = lastExit.get(mint);
          if (exited !== undefined && slot - exited < 150) continue;
          const curve = state.curves.get(mint);
          const coin = coins.get(mint);
          if (!curve || !coin || curve.complete || coin.creatorSold) continue;
          const rsol = rsolOf(state, mint);
          if (rsol < p.minRsol || rsol > p.maxRsol) continue;
          if (curve.created_slot !== null && slot - curve.created_slot > p.maxAge) continue;
          const f = flow(coin, slot, p.window);
          if (f.buys < p.minBuys || f.buyers < p.minBuyers || f.net < p.minNet || f.buySol < p.minBuySol) continue;
          if (f.sellSol / Math.max(0.001, f.buySol + f.sellSol) > p.maxSellShare) continue;
          const fresh = flow(coin, slot, p.freshWindow);
          if (fresh.net < p.minFreshNet) continue;
          const price = priceOf(state, mint);
          if (coin.firstPrice > 0 && price / coin.firstPrice > p.maxRunup) continue;
          if (p.dipEntry < 1) {
            let peak = 0;
            for (let i = coin.tape.length - 1; i >= 0 && coin.tape[i].slot > slot - p.window; i--) peak = Math.max(peak, coin.tape[i].price);
            if (peak > 0 && price > p.dipEntry * peak) continue;
          }
          const size = Math.min(p.maxSize, p.baseSize + 0.02 * Math.floor(f.net / 4) + 0.02 * Math.floor(f.buyers / 16));
          candidates.push({ mint, score: f.net + f.buyers * 0.2, size });
        }
        candidates.sort((a, b) => b.score - a.score);
        const seen = new Set<string>();
        for (const c of candidates) {
          if (seen.has(c.mint)) continue;
          seen.add(c.mint);
          if (openCount >= state.hello.caps.max_open_positions) break;
          if (tryBuy(c.mint, c.size, true)) {
            DEBUG.scout++;
            openCount++;
            traded.add(c.mint);
            held.set(c.mint, { entrySlot: slot, peakValue: 0, peakPrice: priceOf(state, c.mint), adds: 0, lastAddSlot: slot, committed: c.size, probe: false, harvestedHalf: false });
          }
        }
      }

      // --- pace probes: keep distinct-mint count ahead of the guardrail ---
      const elapsed = slot - startSlot;
      const wantDistinct = Math.floor(elapsed / p.probePaceSlots) + 2;
      if (traded.size < wantDistinct && openCount < state.hello.caps.max_open_positions) {
        let probes = 0;
        for (const h of held.values()) if (h.probe) probes++;
        const behind = elapsed > 30000 ? wantDistinct - traded.size : 0;
        const pBuys = behind >= 8 ? 14 : behind >= 4 ? 22 : p.probeMinBuys;
        const pBuyers = behind >= 8 ? 9 : behind >= 4 ? 15 : p.probeMinBuyers;
        const pNet = behind >= 8 ? 1.5 : behind >= 4 ? 3.2 : p.probeMinNet;
        if (probes < 2) {
          for (const e of batch.events) {
            if (e.event !== 'TradeEvent' || !e.is_buy) continue;
            const mint = e.mint;
            if (traded.has(mint) || held.has(mint) || pendingMints.has(mint)) continue;
            const curve = state.curves.get(mint);
            const coin = coins.get(mint);
            if (!curve || !coin || curve.complete || coin.creatorSold) continue;
            const rsol = rsolOf(state, mint);
            if (rsol < 4 || rsol > 45) continue;
            const f = flow(coin, slot, p.window);
            if (f.buys < pBuys || f.buyers < pBuyers || f.net < pNet) continue;
            if (flow(coin, slot, p.freshWindow).net < 0.8) continue;
            if (tryBuy(mint, p.probeSize, false)) {
              DEBUG.probe++;
              traded.add(mint);
              held.set(mint, { entrySlot: slot, peakValue: 0, peakPrice: priceOf(state, mint), adds: 0, lastAddSlot: slot, committed: p.probeSize, probe: true, harvestedHalf: false });
              break;
            }
          }
        }
      }

      return orders.slice(0, state.hello.caps.max_orders_per_batch);
    },
  };
}
