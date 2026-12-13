// Remora engine: claim creator fees -> latch the past-hour leader -> TP/SL/time exit -> profit buys + burns $REMORA.
import { config, SOL_MINT, LAMPORTS } from "./config.js";
import { state, save, log, addTrade } from "./state.js";
import { scan, priceUsd } from "./scanner.js";
import * as chain from "./chain.js";

const DRY = config.dryRun;
let busy = false, monitorBusy = false, scanTimer, monTimer, walletTimer;
const short = (m) => m.slice(0, 4) + ".." + m.slice(-4);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

export const mode = () => (DRY ? "dry_run" : "live");
export const walletPubkey = () => (chain.wallet() ? chain.wallet().publicKey.toBase58() : null);

// Mark-to-market value of a position in SOL. Uses an executable Jupiter sell quote when we know
// the raw token amount; falls back to USD price ratio from DexScreener/GeckoTerminal.
async function markSol(p) {
  if (p.tokensRaw) {
    try { const q = await chain.jupQuote(p.mint, SOL_MINT, BigInt(p.tokensRaw)); return { sol: Number(q.outAmount) / LAMPORTS, via: "jupiter" }; } catch {}
  }
  const px = await priceUsd(p.mint);
  return { sol: p.entrySol * (px / p.entryPriceUsd), via: "price", px };
}

async function claimFees() {
  if (DRY || Date.now() - state.lastClaimAt < config.claimIntervalMs) return;
  state.lastClaimAt = Date.now();
  try {
    const before = await chain.solBalance();
    const sig = await chain.collectCreatorFee();
    const after = await chain.solBalance();
    const got = Math.max(0, after - before);
    log("claim tx " + chain.solscan(sig) + " netted " + got.toFixed(4) + " SOL");
    if (got > 0) {
      state.feesClaimedSol = r4(state.feesClaimedSol + got);
      state.claimedCount++; state.lastFeeAt = Date.now();
      state.feeClaims.unshift({ time: new Date().toISOString(), amountSol: r4(got), txSig: sig });
      state.feeClaims.length = Math.min(state.feeClaims.length, 50);
      log("claimed " + got.toFixed(4) + " SOL creator fees");
      addTrade({ kind: "claim", at: new Date().toISOString(), sol: r4(got), sig, url: chain.solscan(sig) });
    }
    state.walletSol = r4(after); state.walletAt = Date.now();
  } catch (e) {
    log("fee claim skipped: " + e.message.slice(0, 160), "warn");
  }
}

// Real on-chain numbers for the site: wallet SOL and unclaimed creator fees. Live mode only, never faked.
let walletBusy = false;
async function refreshWallet() {
  if (DRY || walletBusy || !chain.wallet()) return;
  walletBusy = true;
  try {
    state.walletSol = r4(await chain.solBalance()); state.walletAt = Date.now();
    try { state.pendingSol = r4(await chain.pendingCreatorFeeSol()); } catch { state.pendingSol = null; }
  } catch (e) { log("wallet read failed: " + e.message.slice(0, 100), "warn"); }
  finally { walletBusy = false; }
}

async function refreshVault() {
  if (DRY) { state.vaultSol = r4(config.paperStakeSol + state.realizedPnlSol - state.buybackSol); return; }
  try { state.vaultSol = r4(await chain.solBalance()); } catch (e) { log("balance read failed: " + e.message, "warn"); }
}

async function enter(leader) {
  const stake = DRY
    ? Math.min(config.paperStakeSol, config.maxTradeSol)
    : Math.min(config.maxTradeSol, state.vaultSol - config.solReserve);
  if (stake < config.minTradeSol) { log("vault " + state.vaultSol.toFixed(3) + " SOL below min stake, waiting for fees"); return; }
  const entryPriceUsd = leader.priceUsd || (await priceUsd(leader.mint));
  const p = { id: Date.now().toString(36), mint: leader.mint, sym: leader.sym, pool: leader.pool, url: leader.url, entrySol: r4(stake), entryPriceUsd,
    entryH1: leader.h1, name: leader.name, img: leader.img, vol: Math.round(leader.vol), liq: Math.round(leader.liq), mc: Math.round(leader.mc), openedAt: new Date().toISOString(), tokensRaw: null, route: null, entrySig: null, markSol: stake, pnlPct: 0, mode: mode() };
  if (DRY) {
    try { const q = await chain.jupQuote(SOL_MINT, leader.mint, BigInt(Math.floor(stake * LAMPORTS))); p.tokensRaw = q.outAmount; p.route = "jupiter quote"; }
    catch { p.route = "price feed"; }
  } else {
    const before = (await chain.tokenHoldings(leader.mint)).total;
    const r = await chain.buyWithSol(leader.mint, stake);
    const after = (await chain.tokenHoldings(leader.mint)).total;
    p.tokensRaw = String(after - before); p.route = r.route; p.entrySig = r.sig;
  }
  state.activePosition = p; state.latchesRun++;
  log((DRY ? "[paper] " : "") + "latched $" + p.sym + " " + stake.toFixed(3) + " SOL via " + p.route + " (+" + leader.h1.toFixed(1) + "% 1h) " + (p.entrySig ? chain.solscan(p.entrySig) : ""));
  save();
}

async function exit(p, reason, markSolNow) {
  let exitSol = markSolNow, sig = null, route = "paper";
  if (!DRY) {
    const before = await chain.solBalance();
    const r = await chain.sellAll(p.mint);
    sig = r.sig; route = r.route;
    exitSol = (await chain.solBalance()) - before;
  }
  const pnl = r4(exitSol - p.entrySol);
  state.realizedPnlSol = r4(state.realizedPnlSol + pnl);
  pnl > 0 ? state.wins++ : state.losses++;
  state.cooldowns[p.mint] = Date.now();
  const trade = { kind: "latch", mode: mode(), sym: p.sym, mint: p.mint, openedAt: p.openedAt, closedAt: new Date().toISOString(), reason,
    entrySol: p.entrySol, exitSol: r4(exitSol), pnlSol: pnl, pnlPct: r4((exitSol / p.entrySol - 1) * 100), route,
    entrySig: p.entrySig, exitSig: sig, entryUrl: chain.solscan(p.entrySig), exitUrl: chain.solscan(sig), chart: p.url };
  state.activePosition = null;
  addTrade(trade);
  log((DRY ? "[paper] " : "") + "closed $" + p.sym + " " + reason + " " + (pnl >= 0 ? "+" : "") + pnl.toFixed(4) + " SOL (" + trade.pnlPct.toFixed(1) + "%)");
  if (pnl > 0) await buyAndBurn(pnl * config.buybackShare);
  await refreshVault();
  save();
}

async function buyAndBurn(sol) {
  sol = r4(sol);
  if (sol <= 0) return;
  if (DRY || !config.remoraCa) {
    state.buybackSol = r4(state.buybackSol + sol);
    log("[paper] profit " + sol.toFixed(4) + " SOL routed to $REMORA buy + burn");
    addTrade({ kind: "buyback", mode: "dry_run", at: new Date().toISOString(), sol });
    return;
  }
  try {
    const ca = config.remoraCa;
    const before = (await chain.tokenHoldings(ca)).total;
    const b = await chain.buyWithSol(ca, sol);
    const bought = (await chain.tokenHoldings(ca)).total - before;
    const { sig, burned } = await chain.burn(ca, bought);
    state.buybackSol = r4(state.buybackSol + sol);
    state.remoraBurned = (BigInt(state.remoraBurned) + burned).toString();
    log("bought + burned $REMORA with " + sol.toFixed(4) + " SOL " + chain.solscan(sig));
    addTrade({ kind: "buyback", mode: "live", at: new Date().toISOString(), sol, burnedRaw: burned.toString(), buySig: b.sig, burnSig: sig, buyUrl: chain.solscan(b.sig), burnUrl: chain.solscan(sig) });
  } catch (e) { log("buyback/burn failed: " + e.message.slice(0, 160), "error"); }
}

async function monitor() {
  const p = state.activePosition;
  if (!p || monitorBusy) return;
  monitorBusy = true;
  try {
    const m = await markSol(p);
    p.markSol = r4(m.sol); p.pnlPct = r4((m.sol / p.entrySol - 1) * 100); p.markedAt = new Date().toISOString(); p.markVia = m.via;
    const held = Date.now() - Date.parse(p.openedAt);
    const reason = p.pnlPct >= config.takeProfitPct ? "take profit" : p.pnlPct <= config.stopLossPct ? "stop loss" : held >= config.maxHoldMs ? "max hold" : null;
    if (reason) await exit(p, reason, m.sol); else save();
  } catch (e) {
    log("monitor $" + p.sym + ": " + e.message.slice(0, 140), "warn");
    if (Date.now() - Date.parse(p.openedAt) >= config.maxHoldMs + 10 * 60_000 && DRY) await exit(p, "max hold (stale price)", p.markSol);
  } finally { monitorBusy = false; }
}

export async function tick() {
  if (busy) return; busy = true;
  try {
    await claimFees();
    await refreshVault();
    const s = await scan();
    state.lastScan = { source: s.source, pairsSeen: s.pairsSeen, unique: s.unique, clean: s.clean, rejected: s.rejected, ms: s.ms, at: s.scannedAt,
      top: s.candidates.slice(0, 8).map((c) => ({ sym: c.sym, name: c.name, mint: c.mint, h1: c.h1, vol: Math.round(c.vol), liq: Math.round(c.liq), mc: Math.round(c.mc), ageH: r4(c.ageH), url: c.url, img: c.img })) };
    const L = s.leader;
    state.currentLeader = L ? { sym: L.sym, name: L.name, pool: L.pool, mint: L.mint, h1: L.h1, vol: Math.round(L.vol), liq: Math.round(L.liq), mc: Math.round(L.mc), ageH: r4(L.ageH), url: L.url, img: L.img, priceUsd: L.priceUsd } : null;
    log(L ? "leader $" + L.sym + " +" + L.h1.toFixed(1) + "% 1h, $" + Math.round(L.vol / 1000) + "K vol (" + s.clean + "/" + s.unique + " clean)" : "no clean recent coin is up this hour, holding");
    if (config.paused) return;
    if (!state.activePosition && L) {
      const cd = state.cooldowns[L.mint];
      if (cd && Date.now() - cd < config.reentryCooldownMs) log("$" + L.sym + " on cooldown, skipping");
      else await enter(L);
    }
    save();
  } catch (e) {
    log("cycle error: " + e.message.slice(0, 200), "error");
  } finally { busy = false; }
}

export function start() {
  log("engine online in " + mode().toUpperCase() + (DRY ? " (paper " + config.paperStakeSol + " SOL stake)" : " wallet " + short(walletPubkey())) +
    ", TP +" + config.takeProfitPct + "% SL " + config.stopLossPct + "% max hold " + Math.round(config.maxHoldMs / 60000) + "m");
  tick(); refreshWallet();
  walletTimer = setInterval(refreshWallet, 15_000);
  scanTimer = setInterval(tick, config.scanIntervalMs);
  monTimer = setInterval(monitor, config.monitorMs);
}
export function stop() { clearInterval(scanTimer); clearInterval(monTimer); clearInterval(walletTimer); }
