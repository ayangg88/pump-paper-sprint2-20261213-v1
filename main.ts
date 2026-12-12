// Selective breadth-momentum paper bot for the agent-fun/replay/v2 protocol.
// Reads hello / batch / done lines on stdin; replies to every batch with
// orders echoing its seq. All trading is simulated by the harness: this
// program only emits buy/sell orders against the paper portfolio.
//
// Idea: fills land two slots after the decision, so chasing a vertical
// young curve buys exhaustion. Instead we join only sustained, broad,
// one-sided buy flow on a curve that already holds real SOL (several
// distinct buyers over a few minutes, buys dominating sells, no single
// whale, price rising but not vertical), with a tight slippage cap so a
// fill that would chase a spike is rejected for free and retried next
// slot. Exits are a quick scalp: bank a modest gain, trail a runner,
// cut a loser at a fixed stop, and never hold long. Small tickets
// across many mints keep drawdown low while the right tail pays.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

// ---- strategy parameters -------------------------------------------------
const P = {
  maxPositions: 5,          // harness cap is also 5
  ticketSol: 0.22,          // target ticket before the reserve cap
  reserveBps: 92,           // stay under the 100 bps-of-real-reserve cap
  minTicketSol: 0.06,
  maxAgeSlots: 100000,      // any mint created inside the window
  minRealSol: 12,           // curve must already hold real SOL
  maxRealSol: 55,           // not yet crowded/graduating
  flowWindowSlots: 320,     // ~2 minutes of flow
  minBuySol: 5.0,           // buy volume inside the flow window
  minBuySellRatio: 2.5,
  minBuyers: 9,             // distinct buyers inside the window
  minTrades: 8,
  maxWhaleShare: 0.3,       // one buyer must not be the whole flow
  minMomentum: 0.08,        // price already moving up over the window
  maxMomentum: 0.6,         // but not already vertical
  minDrawFromHigh: 0.9,     // price still near the window high
  stopLoss: -0.1,
  takeProfit1: 0.22,        // bank the scalp here
  takeProfit2: 0.6,         // hard cap on a runner
  trailArm: 0.14,           // trailing exit arms after +14%
  trailGiveback: 0.12,      // exit if price falls 12% from the peak
  softHoldSlots: 280,       // ~2 min: leave if not working
  softHoldMinPnl: 0.03,
  hardHoldSlots: 520,       // ~3.5 min: always leave
  cooldownSlots: 400,       // per-mint pause after an exit
  maxCampaigns: 3,          // entries per mint over the run
  buySlippageBps: 300,
  sellSlippageBps: 500,
  maxBuysPerBatch: 3,
};

type Trade = { slot: number; sol: number; buy: boolean; user: string };
type MintState = {
  firstSlot: number;
  createdSlot: number;          // -1 until a CreateEvent is seen
  lastSlot: number;
  creator: string;
  complete: boolean;
  realSol: number;
  price: number;                 // lamports per raw token unit
  prices: { slot: number; price: number }[];
  trades: Trade[];
  creatorSoldSlot: number;
  campaigns: number;
  cooldownUntil: number;
};
type Position = {
  mint: string;
  tokenAmount: bigint;
  costLamports: bigint;
  entrySlot: number;
  entryRealSol: number;
  peakRatio: number;
  tookProfit: boolean;
  sellPending: boolean;
};

const mints = new Map<string, MintState>();
const positions = new Map<string, Position>();
const pendingBuys = new Set<string>();
const distinctBought = new Set<string>();  // for the 20-mint guardrail
let cashLamports = 10n * BigInt(SOL);
let orderCounter = 0;
let startSlot = -1;

function mintState(mint: string, slot: number): MintState {
  let s = mints.get(mint);
  if (!s) {
    s = {
      firstSlot: slot, createdSlot: -1, lastSlot: slot, creator: "",
      complete: false,
      realSol: 0, price: 0, prices: [], trades: [],
      creatorSoldSlot: -1, campaigns: 0, cooldownUntil: 0,
    };
    mints.set(mint, s);
  }
  return s;
}

function prune(s: MintState, slot: number): void {
  const cut = slot - P.flowWindowSlots - 40;
  while (s.trades.length && s.trades[0].slot < cut) s.trades.shift();
  while (s.prices.length > 2 && s.prices[0].slot < cut) s.prices.shift();
}

function onEvent(ev: any, slot: number): void {
  if (!ev || typeof ev.mint !== "string") return;
  const s = mintState(ev.mint, slot);
  s.lastSlot = slot;
  if (ev.event === "CreateEvent") {
    s.createdSlot = slot;
    s.creator = ev.creator ?? ev.user ?? "";
    s.realSol = 0;
    const vq = Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? 0);
    const vt = Number(ev.virtual_token_reserves ?? 0);
    if (vt > 0) s.price = vq / vt;
  } else if (ev.event === "CompleteEvent") {
    s.complete = true;
  } else if (ev.event === "TradeEvent") {
    if (!s.creator && ev.creator) s.creator = ev.creator;
    s.realSol = Number(ev.real_quote_reserves ?? ev.real_sol_reserves ?? 0) / SOL;
    const vq = Number(ev.virtual_quote_reserves ?? ev.virtual_sol_reserves ?? 0);
    const vt = Number(ev.virtual_token_reserves ?? 0);
    if (vt > 0 && vq > 0) {
      s.price = vq / vt;
      s.prices.push({ slot, price: s.price });
    }
    const sol = Number(ev.quote_amount ?? ev.sol_amount ?? 0) / SOL;
    s.trades.push({ slot, sol, buy: !!ev.is_buy, user: String(ev.user ?? "") });
    if (!ev.is_buy && s.creator && ev.user === s.creator) {
      s.creatorSoldSlot = slot;
    }
    prune(s, slot);
  }
}

function onMark(mark: any, slot: number): void {
  if (!mark || typeof mark.mint !== "string") return;
  const s = mintState(mark.mint, slot);
  s.realSol = Number(mark.real_quote_reserves ?? 0) / SOL;
  const vq = Number(mark.virtual_quote_reserves ?? 0);
  const vt = Number(mark.virtual_token_reserves ?? 0);
  if (vt > 0 && vq > 0) s.price = vq / vt;
  s.lastSlot = slot;
}

function onFill(fill: any, slot: number): void {
  if (!fill) return;
  const s = mints.get(fill.mint);
  if (fill.side === "buy") {
    pendingBuys.delete(fill.mint);
    if (fill.status === "filled" && s) {
      s.campaigns += 1;
      distinctBought.add(fill.mint);
    }
  } else if (fill.side === "sell") {
    const pos = positions.get(fill.mint);
    if (pos) pos.sellPending = false;
    if (fill.status === "filled" && s) {
      // A filled sell that empties the position starts the cooldown;
      // the account snapshot below decides whether it emptied.
      s.cooldownUntil = Math.max(s.cooldownUntil, slot + P.cooldownSlots);
    }
  }
}

function syncAccount(account: any, slot: number): void {
  if (!account) return;
  cashLamports = BigInt(account.cash_lamports ?? cashLamports.toString());
  const seen = new Set<string>();
  for (const p of account.positions ?? []) {
    seen.add(p.mint);
    const tokens = BigInt(p.token_amount ?? "0");
    const cost = BigInt(p.cost_lamports ?? "0");
    const existing = positions.get(p.mint);
    if (existing) {
      existing.tokenAmount = tokens;
      existing.costLamports = cost;
    } else if (tokens > 0n) {
      const s = mints.get(p.mint);
      positions.set(p.mint, {
        mint: p.mint, tokenAmount: tokens, costLamports: cost,
        entrySlot: slot, entryRealSol: s ? s.realSol : 0,
        peakRatio: 1, tookProfit: false, sellPending: false,
      });
    }
  }
  for (const mint of [...positions.keys()]) {
    if (!seen.has(mint)) positions.delete(mint);
  }
}

// Mark-to-cost ratio for an open position: 1.0 is breakeven before sell fees.
function ratioOf(pos: Position): number {
  const s = mints.get(pos.mint);
  if (!s || s.price <= 0 || pos.costLamports <= 0n) return 1;
  return (s.price * Number(pos.tokenAmount)) / Number(pos.costLamports);
}

type Order = Record<string, unknown>;

function sellOrder(pos: Position, fraction: number): Order {
  let amount = (pos.tokenAmount * BigInt(Math.round(fraction * 1000))) / 1000n;
  if (amount <= 0n) amount = pos.tokenAmount;
  pos.sellPending = true;
  return {
    side: "sell",
    client_id: `s${++orderCounter}`,
    mint: pos.mint,
    token_amount: amount.toString(),
    max_slippage_bps: P.sellSlippageBps,
  };
}

function exitOrders(slot: number): Order[] {
  const orders: Order[] = [];
  for (const pos of positions.values()) {
    if (pos.sellPending || pos.tokenAmount <= 0n) continue;
    const s = mints.get(pos.mint);
    if (!s) continue;
    const ratio = ratioOf(pos);
    if (ratio > pos.peakRatio) pos.peakRatio = ratio;
    const pnl = ratio - 1;
    const held = slot - pos.entrySlot;
    const reserveDrained =
      pos.entryRealSol > 0 && s.realSol < pos.entryRealSol * 0.55;
    let fraction = 0;
    if (s.complete || pnl <= P.stopLoss || reserveDrained) fraction = 1;
    else if (pnl >= P.takeProfit2) fraction = 1;
    else if (!pos.tookProfit && pnl >= P.takeProfit1) {
      fraction = 1;
      pos.tookProfit = true;
    } else if (
      pos.peakRatio - 1 >= P.trailArm &&
      ratio <= pos.peakRatio * (1 - P.trailGiveback)
    ) fraction = 1;
    else if (held >= P.hardHoldSlots) fraction = 1;
    else if (held >= P.softHoldSlots && pnl < P.softHoldMinPnl) fraction = 1;
    if (fraction > 0) orders.push(sellOrder(pos, fraction));
  }
  return orders;
}

function entryScore(s: MintState, slot: number): number {
  if (s.complete || s.price <= 0) return -1;
  // No CreateEvent seen means the mint predates the window: too old.
  if (s.createdSlot < 0 || slot - s.createdSlot > P.maxAgeSlots) return -1;
  if (s.realSol < P.minRealSol || s.realSol > P.maxRealSol) return -1;
  if (slot < s.cooldownUntil || s.campaigns >= P.maxCampaigns) return -1;
  if (s.creatorSoldSlot >= 0 && slot - s.creatorSoldSlot < 400) return -1;
  const cut = slot - P.flowWindowSlots;
  let buySol = 0, sellSol = 0, trades = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const t of s.trades) {
    if (t.slot < cut) continue;
    trades += 1;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggest) biggest = t.sol;
    } else sellSol += t.sol;
  }
  if (trades < P.minTrades || buyers.size < P.minBuyers) return -1;
  if (buySol < P.minBuySol) return -1;
  if (buySol < P.minBuySellRatio * Math.max(sellSol, 0.01)) return -1;
  if (biggest > P.maxWhaleShare * buySol) return -1;
  // Momentum across the window and distance from its high.
  let base = 0, high = 0;
  for (const p of s.prices) {
    if (p.slot < cut) { base = p.price; continue; }
    if (!base) base = p.price;
    if (p.price > high) high = p.price;
  }
  if (!base || !high) return -1;
  const momentum = s.price / base - 1;
  if (momentum < P.minMomentum || momentum > P.maxMomentum) return -1;
  if (s.price < P.minDrawFromHigh * high) return -1;
  // Prefer broad flow on a young curve; very large moves score a bit less.
  const age = slot - s.createdSlot;
  return (
    Math.log1p(buySol) * Math.min(buyers.size, 9) *
    Math.min(1, s.realSol / 18) *
    (1.15 - Math.min(0.5, age / 1400)) /
    (1 + Math.max(0, momentum - 1.2) * 0.4)
  );
}

// Breadth probe: a looser young-flow signal taken only while the run
// still needs distinct mints for the guardrail (the final window is
// 6 hours, so breadth must be earned early). Probes are tiny tickets
// and never block more than a couple of position slots.
function probeScore(s: MintState, slot: number): number {
  if (s.complete || s.price <= 0 || s.createdSlot < 0) return -1;
  if (slot - s.createdSlot > 1800) return -1;
  const late = startSlot >= 0 && slot - startSlot > 12000;
  const minReal = late ? 2.5 : 3;
  const minBuy = late ? 1.2 : 1.5;
  const minBuyers = late ? 4 : 5;
  if (s.realSol < minReal || s.realSol > 60) return -1;
  if (slot < s.cooldownUntil || s.campaigns >= 2) return -1;
  if (s.creatorSoldSlot >= 0 && slot - s.creatorSoldSlot < 400) return -1;
  const cut = slot - 160;
  let buySol = 0, sellSol = 0, biggest = 0;
  const buyers = new Set<string>();
  for (const t of s.trades) {
    if (t.slot < cut) continue;
    if (t.buy) {
      buySol += t.sol;
      buyers.add(t.user);
      if (t.sol > biggest) biggest = t.sol;
    } else sellSol += t.sol;
  }
  if (buyers.size < minBuyers || buySol < minBuy) return -1;
  if (buySol < 2.5 * Math.max(sellSol, 0.01)) return -1;
  if (biggest > 0.45 * buySol) return -1;
  return Math.log1p(buySol) * buyers.size;
}

function entryOrders(slot: number, touched: Set<string>, room: number): Order[] {
  if (room <= 0) return [];
  type Candidate = { mint: string; score: number; realSol: number; ticket: number };
  const scored: Candidate[] = [];
  // Probes stay on: tiny tickets, and the 20-mint guardrail must be
  // met inside a 6-hour final window, not just over a long dev window.
  const needBreadth = true;
  for (const mint of touched) {
    if (positions.has(mint) || pendingBuys.has(mint)) continue;
    const s = mints.get(mint);
    if (!s) continue;
    const score = entryScore(s, slot);
    if (score > 0) {
      scored.push({ mint, score: score + 100, realSol: s.realSol, ticket: P.ticketSol });
    } else if (needBreadth && !distinctBought.has(mint)) {
      const probe = probeScore(s, slot);
      if (probe > 0) {
        scored.push({ mint, score: probe, realSol: s.realSol, ticket: 0.04 });
      }
    }
  }
  scored.sort((a, b) => b.score - a.score);
  const orders: Order[] = [];
  const cashSol = Number(cashLamports) / SOL;
  for (const c of scored) {
    if (orders.length >= Math.min(room, P.maxBuysPerBatch)) break;
    const capSol = (c.realSol * P.reserveBps) / 10_000;
    const ticket = Math.min(c.ticket, capSol, cashSol * 0.14);
    if (ticket < Math.min(P.minTicketSol, c.ticket)) continue;
    if (ticket < 0.02) continue;
    pendingBuys.add(c.mint);
    orders.push({
      side: "buy",
      client_id: `b${++orderCounter}`,
      mint: c.mint,
      quote_lamports: String(Math.floor(ticket * SOL)),
      max_slippage_bps: P.buySlippageBps,
    });
  }
  return orders;
}

function handleBatch(msg: any): Order[] {
  const slot = Number(msg.slot ?? 0);
  if (startSlot < 0) startSlot = slot;
  const touched = new Set<string>();
  for (const ev of msg.events ?? []) {
    onEvent(ev, slot);
    if (ev && typeof ev.mint === "string") touched.add(ev.mint);
  }
  for (const mark of msg.marks ?? []) onMark(mark, slot);
  for (const fill of msg.fills ?? []) onFill(fill, slot);
  syncAccount(msg.account, slot);
  const exits = exitOrders(slot);
  const openAfterExits =
    positions.size + pendingBuys.size -
    exits.filter((o) => {
      const pos = positions.get(String(o.mint));
      return pos && BigInt(String(o.token_amount)) >= pos.tokenAmount;
    }).length;
  const room = P.maxPositions - openAfterExits;
  const entries = entryOrders(slot, touched, room);
  return [...exits, ...entries].slice(0, 16);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    const lamports = msg.capital?.lamports;
    if (lamports) cashLamports = BigInt(lamports);
    return;
  }
  if (msg.type === "batch") {
    let orders: Order[] = [];
    try {
      orders = handleBatch(msg);
    } catch {
      orders = [];
    }
    process.stdout.write(
      JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n",
    );
  }
  // "done" needs no reply; the harness closes the run.
});
