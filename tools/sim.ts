// Local replay simulator for Dip Ladder against the kit's dev dataset.
// Approximates the house harness: 2-slot latency, 125 bps curve fees
// (x fee multiplier), 0.000105 SOL tx fee per order, 2% failed txs
// (seeded), 1%-of-real-reserve buy cap, flatten at the end.
// Usage: node tools/sim.ts <kitDir> [feeMult] [seed] [sliceStartHour] [sliceHours] [paramsJson]

import { readFileSync, readdirSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { BotState } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS, DEBUG } from '../strategy.ts';

const kitDir = process.argv[2];
const feeMult = Number(process.argv[3] ?? 1);
const seed = Number(process.argv[4] ?? 1);
const sliceStartH = Number(process.argv[5] ?? 0);
const sliceHours = Number(process.argv[6] ?? 24);
const params = { ...DEFAULT_PARAMS, ...(process.argv[7] ? JSON.parse(process.argv[7]) : {}) };

let rngState = seed >>> 0;
const rnd = () => { rngState = (rngState * 1664525 + 1013904223) >>> 0; return rngState / 4294967296; };

const parts = readdirSync(`${kitDir}/dataset/events`).filter((f) => f.endsWith('.ndjson.gz')).sort();
const events: any[] = [];
for (const part of parts) {
  const text = gunzipSync(readFileSync(`${kitDir}/dataset/events/${part}`)).toString('utf8');
  for (const line of text.split('\n')) if (line.trim()) events.push(JSON.parse(line));
}
events.sort((a, b) => a.slot - b.slot || a.chain_seq - b.chain_seq);
const t0 = Math.min(...events.slice(0, 5000).map((e) => Number(e.timestamp ?? 0)).filter((x) => x > 0));
const lo = t0 + sliceStartH * 3600, hi = lo + sliceHours * 3600;
const tape = events.filter((e) => { const t = Number(e.timestamp ?? 0); return t >= lo && t < hi; });

const hello: any = {
  type: 'hello', protocol: 'agent-fun/replay/v2', seed: String(seed),
  universe: { program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P', quote: 'SOL', mayhem: 'excluded', exclude_cashback: true, sample: { hash: 'sha256', modulus: 16, residue: 15 } },
  capital: { lamports: '10000000000' },
  caps: { max_open_positions: 5, max_order_bps_of_real_reserve: 100, max_orders_per_batch: 16, shorts: false, leverage: false },
  latency_slots: 2,
  fees: { protocol_bps_fallback: 95, creator_bps_fallback: 30, base_fee_lamports: '5000', priority_fee_lamports: '100000', failed_tx_bps: 200 },
};

const state = new BotState(hello);
const strat = createStrategy(params);
const SOL = 1e9, TX = 105000, FEE = 0.0125 * feeMult;
let cash = 10 * SOL;
const positions = new Map<string, { tokens: number; cost: number }>();
const reserves = new Map<string, { vq: number; vt: number; rq: number }>();
const pending: { execSlot: number; order: any }[] = [];
let fills = 0, roundTrips = 0;
const boughtMints = new Set<string>(), soldMints = new Set<string>();
let peakEq = 10, maxDD = 0;
const perMintPnl = new Map<string, number>();
const mintBuys = new Map<string, number>(); const mintSpent = new Map<string, number>();

function account() {
  return {
    cash_lamports: String(Math.max(0, Math.floor(cash))),
    positions: [...positions].filter(([, p]) => p.tokens > 0).map(([mint, p]) => ({
      mint, token_amount: String(Math.floor(p.tokens)), cost_lamports: String(Math.floor(p.cost)),
    })),
  };
}

function doSell(mint: string, tokens: number, fillsOut: any[], id: string, slot: number, decided: number) {
  const r = reserves.get(mint); const pos = positions.get(mint);
  if (!r || !pos || tokens <= 0) return;
  tokens = Math.min(tokens, pos.tokens);
  const gross = (r.vq * tokens) / (r.vt + tokens);
  const net = gross * (1 - FEE);
  r.vq -= gross; r.vt += tokens; r.rq = Math.max(0, r.rq - gross);
  const costPart = pos.cost * (tokens / pos.tokens);
  pos.tokens -= tokens; pos.cost -= costPart;
  cash += net - TX;
  perMintPnl.set(mint, (perMintPnl.get(mint) ?? 0) + (net - TX - costPart) / SOL);
  if (pos.tokens <= 1) { positions.delete(mint); roundTrips++; soldMints.add(mint); }
  fills++;
  fillsOut.push({ client_id: id, mint, side: 'sell', status: 'filled', reason: null, decided_slot: decided, slot, quote_lamports: String(Math.floor(net)), token_amount: String(Math.floor(tokens)), fee_lamports: String(Math.floor(gross - net)), tx_fee_lamports: String(TX), fee_fallback: false });
}

function execOrder(order: any, slot: number, decided: number, fillsOut: any[]) {
  const mint = order.mint;
  if (rnd() < 0.02) {
    cash -= TX; fills++;
    fillsOut.push({ client_id: order.client_id, mint, side: order.side, status: 'failed', reason: null, decided_slot: decided, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: String(TX), fee_fallback: false });
    return;
  }
  if (order.side === 'buy') {
    const q = Number(order.quote_lamports);
    const r = reserves.get(mint);
    if (!r || q > r.rq * 0.015 || q > cash) {
      fillsOut.push({ client_id: order.client_id, mint, side: 'buy', status: 'rejected', reason: 'max_order_size', decided_slot: decided, slot, quote_lamports: '0', token_amount: '0', fee_lamports: '0', tx_fee_lamports: '0', fee_fallback: false });
      return;
    }
    const net = q * (1 - FEE);
    const tokens = (r.vt * net) / (r.vq + net);
    r.vq += net; r.vt -= tokens; r.rq += net;
    cash -= q + TX;
    const pos = positions.get(mint) ?? { tokens: 0, cost: 0 };
    pos.tokens += tokens; pos.cost += q + TX;
    positions.set(mint, pos);
    boughtMints.add(mint); fills++; mintBuys.set(mint,(mintBuys.get(mint)??0)+1); mintSpent.set(mint,(mintSpent.get(mint)??0)+q/SOL);
    fillsOut.push({ client_id: order.client_id, mint, side: 'buy', status: 'filled', reason: null, decided_slot: decided, slot, quote_lamports: String(q), token_amount: String(Math.floor(tokens)), fee_lamports: String(Math.floor(q - net)), tx_fee_lamports: String(TX), fee_fallback: false });
  } else {
    doSell(mint, Number(order.token_amount), fillsOut, order.client_id, slot, decided);
  }
}

let seq = 0, i = 0;
const fillsQueue: any[] = [];
while (i < tape.length) {
  const slot = tape[i].slot;
  const batchEvents: any[] = [];
  while (i < tape.length && tape[i].slot === slot) { batchEvents.push(tape[i]); i++; }
  for (const e of batchEvents) {
    if (e.event === 'CreateEvent') reserves.set(e.mint, { vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: 0 });
    if (e.event === 'TradeEvent') reserves.set(e.mint, { vq: Number(e.virtual_quote_reserves), vt: Number(e.virtual_token_reserves), rq: Number(e.real_quote_reserves) });
  }
  // execute orders whose latency elapsed, against post-event reserves
  for (let k = pending.length - 1; k >= 0; k--) {
    if (pending[k].execSlot <= slot) { const p = pending.splice(k, 1)[0]; execOrder(p.order, slot, p.execSlot - 2, fillsQueue); }
  }
  for (const e of batchEvents) {
    if (e.event === 'CompleteEvent' && positions.has(e.mint)) doSell(e.mint, positions.get(e.mint)!.tokens, fillsQueue, `_complete_${seq}`, slot, slot);
  }
  const batch: any = { type: 'batch', seq, slot, events: batchEvents, marks: [], fills: fillsQueue.splice(0), account: account() };
  state.applyBatch(batch);
  const orders = strat.onBatch(state, batch) ?? [];
  const wire = state.toOrders(orders);
  state.recordOrders(wire);
  for (const o of wire) pending.push({ execSlot: slot + 2, order: o });
  seq++;
  let eq = cash / SOL;
  for (const [mint, p] of positions) { const r = reserves.get(mint); if (r && r.vt > 0) eq += (p.tokens * (r.vq / r.vt) * (1 - FEE)) / SOL; }
  if (eq > peakEq) peakEq = eq;
  maxDD = Math.max(maxDD, 1 - eq / peakEq);
}
// drain + flatten
const lastSlot = tape.length ? tape[tape.length - 1].slot : 0;
const drain: any[] = [];
for (const p of pending.splice(0)) execOrder(p.order, lastSlot + 2, p.execSlot - 2, drain);
for (const [mint, p] of [...positions]) doSell(mint, p.tokens, drain, `_flatten_${seq}`, lastSlot + 3, lastSlot);

const top = [...perMintPnl.values()].sort((a, b) => b - a);
if (process.argv[8]==='debug') { const rows=[...perMintPnl].sort((a,b)=>b[1]-a[1]); console.log('TOP',rows.slice(0,8).map(([m,v])=>[m.slice(0,6),+v.toFixed(3),mintBuys.get(m),+(mintSpent.get(m)??0).toFixed(2)])); console.log('BOT',rows.slice(-8).map(([m,v])=>[m.slice(0,6),+v.toFixed(3),mintBuys.get(m),+(mintSpent.get(m)??0).toFixed(2)])); const probes=rows.filter(([m])=>(mintSpent.get(m)??0)<=0.021); console.log('probeMints',probes.length,'probePnl',+probes.reduce((a,[,v])=>a+v,0).toFixed(3),'scoutMints',rows.length-probes.length,'scoutPnl',+(rows.reduce((a,[,v])=>a+v,0)-probes.reduce((a,[,v])=>a+v,0)).toFixed(3)); const wins=rows.filter(([,v])=>v>0); console.log('wins',wins.length,'avgWin',+(wins.reduce((a,[,v])=>a+v,0)/Math.max(1,wins.length)).toFixed(4),'avgLoss',+(rows.filter(([,v])=>v<=0).reduce((a,[,v])=>a+v,0)/Math.max(1,rows.length-wins.length)).toFixed(4)); }
console.log('DEBUG',DEBUG);
console.log(JSON.stringify({
  feeMult, seed, slice: `${sliceStartH}h+${sliceHours}h`, events: tape.length,
  netSol: +(cash / SOL - 10).toFixed(4), fills, roundTrips,
  distinctBought: boughtMints.size, distinctRoundTrip: soldMints.size,
  maxDD: +maxDD.toFixed(4), top3: top.slice(0, 3).map((x) => +x.toFixed(3)),
  restNet: +(cash / SOL - 10 - top.slice(0, 3).reduce((a, b) => a + b, 0)).toFixed(4),
}));
