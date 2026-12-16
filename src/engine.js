// Remora engine: claim creator fees -> latch the past-5-minute leader -> TP/SL/time exit -> profit buys + burns $REMORA.
import { config, SOL_MINT, LAMPORTS } from "./config.js";
import { state, save, log, addTrade } from "./state.js";
import { scan, priceUsd } from "./scanner.js";
import * as chain from "./chain.js";
import * as feepot from "./feepot.js";

const DRY = config.dryRun;
let busy = false, monitorBusy = false, tradeBusy = false, scanTimer, monTimer, walletTimer;
const short = (m) => m.slice(0, 4) + ".." + m.slice(-4);
const r4 = (x) => Math.round(x * 1e4) / 1e4;

export const mode = () => (DRY ? "dry_run" : "live");
export const walletPubkey = () => (chain.wallet() ? chain.wallet().publicKey.toBase58() : null);
// $REMORA by CA (when REMORA_CA is set) or by symbol, so the dev wallet never buys or sells it even before the CA is set.
const isRemora = (mint, sym) => (!!config.remoraCa && mint === config.remoraCa) || String(sym || "").replace(/^\$/, "").toUpperCase() === "REMORA";

// Live buy size: only the claimed-fee pot, capped by max trade, and never dipping into non-fee wallet SOL.
async function planLiveBuy() {
  const walletLamports = feepot.toLamports(await chain.solBalance());
  return feepot.planLiveStake({
    potLamports: feepot.feePotLamports(), walletLamports,
    reserveLamports: feepot.toLamports(config.solReserve), devReserveLamports: feepot.toLamports(config.devReserveSol),
    maxTradeLamports: feepot.toLamports(config.maxTradeSol), minTradeLamports: feepot.toLamports(config.minTradeSol),
  });
}

// Mark-to-market value of a position in SOL. Uses an executable Jupiter sell quote when we know
// the raw token amount; falls back to USD price ratio from DexScreener/GeckoTerminal.
async function markSol(p) {
  if (p.tokensRaw) {
    try { const q = await chain.jupQuote(p.mint, SOL_MINT, BigInt(p.tokensRaw)); return { sol: Number(q.outAmount) / LAMPORTS, via: "jupiter" }; } catch {}
  }
  const px = await priceUsd(p.mint);
  return { sol: p.entrySol * (px / p.entryPriceUsd), via: "price", px };
}

let claimBusy = false;
async function claimFees() {
  if (DRY || claimBusy || tradeBusy || Date.now() - state.lastClaimAt < config.claimIntervalMs) return;
  claimBusy = true; tradeBusy = true;
  state.lastClaimAt = Date.now();
  try {
    const beforeL = await chain.solBalanceLamports();
    const sig = await chain.collectCreatorFee();
    const afterL = await chain.solBalanceLamports();
    const gotL = Math.max(0, afterL - beforeL);
    const got = gotL / LAMPORTS;
    log("claim tx " + chain.solscan(sig) + " netted " + got.toFixed(4) + " SOL");
    if (gotL > 0) {
      feepot.addClaim(gotL); // fee-pot rule: only claimed creator fees fund live buys
      state.feesClaimedSol = r4(state.feesClaimedSol + got);
      state.claimedCount++; state.lastFeeAt = Date.now();
      state.feeClaims.unshift({ time: new Date().toISOString(), amountSol: r4(got), txSig: sig });
      state.feeClaims.length = Math.min(state.feeClaims.length, 50);
      log("claimed " + got.toFixed(4) + " SOL creator fees");
      addTrade({ kind: "claim", at: new Date().toISOString(), sol: r4(got), sig, url: chain.solscan(sig) });
    }
    state.walletSol = r4(afterL / LAMPORTS); state.walletAt = Date.now();
  } catch (e) {
    log("fee claim skipped: " + e.message.slice(0, 160), "warn");
  } finally { claimBusy = false; tradeBusy = false; }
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
  if (!DRY && isRemora(leader.mint, leader.sym)) { log("leader is $REMORA, dev wallet never buys $REMORA, skipping", "warn"); return; }
  let stake, plan = null;
  if (DRY) stake = Math.min(config.paperStakeSol, config.maxTradeSol);
  else {
    plan = await planLiveBuy();
    if (!plan.ok) { log(plan.reason); return; }
    stake = plan.stakeLamports / LAMPORTS;
  }
  if (stake < config.minTradeSol) { log("vault " + state.vaultSol.toFixed(3) + " SOL below min stake, waiting for fees"); return; }
  const entryPriceUsd = leader.priceUsd || (await priceUsd(leader.mint));
  const p = { id: Date.now().toString(36), mint: leader.mint, sym: leader.sym, pool: leader.pool, url: leader.url, entrySol: r4(stake), entryPriceUsd,
    entryH1: leader.h1, name: leader.name, img: leader.img, vol: Math.round(leader.vol), liq: Math.round(leader.liq), mc: Math.round(leader.mc), openedAt: new Date().toISOString(), tokensRaw: null, route: null, entrySig: null, markSol: stake, pnlPct: 0, mode: mode() };
  if (DRY) {
    try { const q = await chain.jupQuote(SOL_MINT, leader.mint, BigInt(Math.floor(stake * LAMPORTS))); p.tokensRaw = q.outAmount; p.route = "jupiter quote"; }
    catch { p.route = "price feed"; }
  } else {
    const solBefore = await chain.solBalanceLamports();
    const before = (await chain.tokenHoldings(leader.mint)).total;
    const r = await chain.buyWithSol(leader.mint, stake);
    const after = (await chain.tokenHoldings(leader.mint)).total;
    const solAfter = await chain.solBalanceLamports();
    const bought = after > before ? after - before : 0n;
    p.tokensRaw = String(bought); p.route = r.route; p.entrySig = r.sig; p.feeFunded = true;
    const spent = Math.max(0, solBefore - solAfter);
    const debited = feepot.recordBuy({ id: p.id, mint: p.mint, spentLamports: spent, stakeLamports: plan.stakeLamports, tokensRaw: p.tokensRaw });
    p.spentSol = r4(spent / LAMPORTS);
    if (spent > 0) p.entrySol = r4(spent / LAMPORTS);
    log("fee pot: bought $" + p.sym + ", spent " + (spent / LAMPORTS).toFixed(6) + " SOL, pot debited " + (debited / LAMPORTS).toFixed(6) + " SOL, pot now " + feepot.feePotSol().toFixed(6) + " SOL");
    if (bought === 0n) log("buy of $" + p.sym + " shows 0 tokens received; position will not be sold automatically", "warn");
  }
  state.activePosition = p; state.latchesRun++;
  log((DRY ? "[paper] " : "") + "latched $" + p.sym + " " + stake.toFixed(3) + " SOL via " + p.route + " (+" + leader.h1.toFixed(1) + "% 5m, " + leader.globalFeesSol + " SOL global fees) " + (p.entrySig ? chain.solscan(p.entrySig) : ""));
  save();
}

async function exit(p, reason, markSolNow) {
  let exitSol = markSolNow, sig = null, route = "paper";
  if (!DRY) {
    if (isRemora(p.mint, p.sym)) throw new Error("refusing to sell $REMORA on the dev wallet");
    const held = (await chain.tokenHoldings(p.mint)).total;
    const sellRaw = feepot.sellableRaw({ mint: p.mint, positionTokensRaw: p.tokensRaw, walletTokensRaw: held, remoraCa: config.remoraCa });
    if (sellRaw <= 0n) {
      // Nothing the bot bought is left (or amount unknown). Close the books without selling anything.
      log("no bot-bought $" + p.sym + " tokens to sell (held " + held + ", position " + p.tokensRaw + "), closing position without a sell", "warn");
      exitSol = 0; route = "none";
    } else {
      if (held > sellRaw) log("wallet holds " + held + " $" + p.sym + " raw but bot bought " + sellRaw + ", selling only the bot's tokens");
      const before = await chain.solBalanceLamports();
      const r = await chain.sellAmount(p.mint, sellRaw);
      sig = r.sig; route = r.route;
      const received = (await chain.solBalanceLamports()) - before;
      exitSol = received / LAMPORTS;
      feepot.recordSell({ id: p.id, receivedLamports: received });
      log("fee pot: sold $" + p.sym + ", received " + exitSol.toFixed(6) + " SOL back to pot, pot now " + feepot.feePotSol().toFixed(6) + " SOL");
    }
    if (route === "none") feepot.recordSell({ id: p.id, receivedLamports: 0 });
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
  // Dev wallet must not buy or sell $REMORA. Profit stays as SOL in this wallet.
  if (true || DRY || !config.remoraCa) {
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
  if (!p || monitorBusy || tradeBusy) return;
  monitorBusy = true; tradeBusy = true;
  try {
    const m = await markSol(p);
    p.markSol = r4(m.sol); p.pnlPct = r4((m.sol / p.entrySol - 1) * 100); p.markedAt = new Date().toISOString(); p.markVia = m.via;
    const held = Date.now() - Date.parse(p.openedAt);
    const reason = p.pnlPct >= config.takeProfitPct ? "take profit" : p.pnlPct <= config.stopLossPct ? "stop loss" : held >= config.maxHoldMs ? "max hold" : null;
    if (reason) await exit(p, reason, m.sol); else save();
  } catch (e) {
    log("monitor $" + p.sym + ": " + e.message.slice(0, 140), "warn");
    if (Date.now() - Date.parse(p.openedAt) >= config.maxHoldMs + 10 * 60_000 && DRY) await exit(p, "max hold (stale price)", p.markSol);
  } finally { monitorBusy = false; tradeBusy = false; }
}

// ---- Leader rotation ----
// While holding P, if a different coin L is #1 on the 5m radar, rotate when:
//  - the position has been held at least ROTATE_MIN_HOLD_SEC, and
//  - L's 5m move beats P's live 5m move by at least ROTATE_LEAD_DELTA_PCT points (and L is up in the last 5m),
//    OR P has dropped out of the radar top 3 while L is up at least ROTATE_DROPPED_MIN_H1% on the hour.
const sgn = (x) => (x == null ? "n/a" : (x >= 0 ? "+" : "") + Number(x).toFixed(1) + "%");
export function rotationEval(P = state.activePosition, L = state.currentLeader, ranked = state.radar || [], now = Date.now()) {
  const out = { enabled: config.rotateEnabled, heldMint: P?.mint ?? null, leaderMint: L?.mint ?? null, different: false, heldSec: null, minHoldMet: false, heldH1: null, heldRank: null, leaderH1: L?.h1 ?? null, leadGap: null, outperforms: false, shouldRotate: false };
  if (!P || !L) return out;
  out.heldSec = Math.round((now - Date.parse(P.openedAt)) / 1000);
  out.minHoldMet = out.heldSec >= config.rotateMinHoldSec;
  const idx = ranked.findIndex((c) => c.mint === P.mint);
  out.heldRank = idx >= 0 ? idx + 1 : null;
  out.heldH1 = idx >= 0 ? ranked[idx].h1 : null;
  if (L.mint === P.mint) return out;
  out.different = true;
  const dropped = idx < 0 || idx >= 3;
  if (out.heldH1 != null) out.leadGap = Math.round((L.h1 - out.heldH1) * 100) / 100;
  const byGap = L.h1 > 0 && out.heldH1 != null && out.leadGap >= config.rotateLeadDeltaPct;
  const byDrop = dropped && L.h1 >= config.rotateDroppedMinH1;
  out.outperforms = byGap || byDrop;
  out.why = byGap ? "lead gap" : byDrop ? "held coin out of top 3" : null;
  const cd = state.cooldowns[L.mint];
  out.leaderOnCooldown = !!(cd && now - cd < config.reentryCooldownMs);
  out.shouldRotate = config.rotateEnabled && !config.paused && out.minHoldMet && out.outperforms && !out.leaderOnCooldown;
  return out;
}

async function rotate(P, L, ev) {
  const m = await markSol(P);
  P.markSol = r4(m.sol); P.pnlPct = r4((m.sol / P.entrySol - 1) * 100);
  const oldH1 = ev.heldH1, oldPnl = P.pnlPct;
  await exit(P, "rotated", m.sol);
  const rec = { at: new Date().toISOString(), from: { sym: P.sym, mint: P.mint, h1: oldH1, pnlPct: oldPnl }, to: { sym: L.sym, mint: L.mint, h1: L.h1 }, reason: ev.why, mode: mode() };
  state.rotations = (state.rotations || 0) + 1;
  state.lastRotation = rec;
  log((DRY ? "[paper] " : "") + "rotated $" + P.sym + " (" + sgn(oldH1) + " 5m) -> $" + L.sym + " (" + sgn(L.h1) + " 5m), " + ev.why);
  if (state.activePosition) return;
  await enter(L);
  save();
}

export async function tick() {
  if (busy) return; busy = true;
  try {
    await claimFees();
    await refreshVault();
    const s = await scan();
    state.lastScan = { source: s.source, pairsSeen: s.pairsSeen, unique: s.unique, clean: s.clean, rejected: s.rejected, ms: s.ms, at: s.scannedAt,
      window: "5m", minGlobalFeesSol: config.minGlobalFeesSol,
      top: s.candidates.slice(0, 8).map((c) => ({ sym: c.sym, name: c.name, mint: c.mint, h1: c.h1, m5: c.m5, vol: Math.round(c.vol), liq: Math.round(c.liq), mc: Math.round(c.mc), ageH: r4(c.ageH), url: c.url, img: c.img, globalFeesSol: c.globalFeesSol, graduated: true })),
      eligible: (s.eligible || []).filter((c) => c.buyable).concat((s.eligible || []).filter((c) => !c.buyable).slice(0, 20)).sort((a, b) => b.m5 - a.m5).map((c) => ({ sym: c.sym, name: c.name, mint: c.mint, m5: r4(c.m5), globalFeesSol: c.globalFeesSol, graduated: true, onchainCurveComplete: c.onchainComplete, launchpad: c.launchpad, graduatedAt: c.graduatedAt, liq: Math.round(c.liq), mc: Math.round(c.mc), ageH: r4(c.ageH), url: c.url, img: c.img, buyable: !!c.buyable, skip: c.skip || null })) };
    const L = s.leader;
    state.radar = s.ranked || [];
    state.currentLeader = L ? { sym: L.sym, name: L.name, pool: L.pool, mint: L.mint, h1: L.h1, vol: Math.round(L.vol), liq: Math.round(L.liq), mc: Math.round(L.mc), ageH: r4(L.ageH), url: L.url, img: L.img, priceUsd: L.priceUsd, m5: L.m5, globalFeesSol: L.globalFeesSol, graduated: true } : null;
    log(L ? "leader $" + L.sym + " +" + L.h1.toFixed(1) + "% 5m, $" + Math.round(L.vol / 1000) + "K vol (" + s.clean + "/" + s.unique + " clean)" : "no clean recent coin is up in the last 5 minutes, holding");
    if (config.paused) return;
    if (!state.activePosition && L) {
      const cd = state.cooldowns[L.mint];
      if (cd && Date.now() - cd < config.reentryCooldownMs) log("$" + L.sym + " on cooldown, skipping");
      else {
        for (let i = 0; i < 100 && tradeBusy; i++) await new Promise((r) => setTimeout(r, 200));
        if (!tradeBusy && !state.activePosition) {
          tradeBusy = true;
          try { await enter(L); } finally { tradeBusy = false; }
        }
      }
    } else if (state.activePosition && L && config.rotateEnabled) {
      const ev = rotationEval(state.activePosition, L, state.radar);
      if (ev.different && ev.outperforms && !ev.minHoldMet) log("$" + L.sym + " (" + sgn(L.h1) + " 5m) outperforms held $" + state.activePosition.sym + " (" + sgn(ev.heldH1) + " 5m), rotating after " + config.rotateMinHoldSec + "s min hold");
      else if (ev.shouldRotate) {
        // Let an in-flight monitor pass (TP/SL/time exit) finish first.
        for (let i = 0; i < 100 && tradeBusy; i++) await new Promise((r) => setTimeout(r, 200));
        if (!tradeBusy && state.activePosition && state.activePosition.mint === ev.heldMint) {
          tradeBusy = true;
          try { await rotate(state.activePosition, L, ev); }
          catch (e) { log("rotation failed: " + e.message.slice(0, 160), "error"); }
          finally { tradeBusy = false; }
        }
      }
    }
    save();
  } catch (e) {
    log("cycle error: " + e.message.slice(0, 200), "error");
  } finally { busy = false; }
}

export function start() {
  log("engine online, 5m leader, graduated pump.fun only, min " + config.minGlobalFeesSol + " SOL global fees, claim every " + Math.round(config.claimIntervalMs / 1000) + "s live, in " + mode().toUpperCase() + (DRY ? " (paper " + config.paperStakeSol + " SOL stake)" : " wallet " + short(walletPubkey())) +
    ", TP +" + config.takeProfitPct + "% SL " + config.stopLossPct + "% max hold " + Math.round(config.maxHoldMs / 60000) + "m" +
    (config.rotateEnabled ? ", rotate after " + config.rotateMinHoldSec + "s when #1 leads by " + config.rotateLeadDeltaPct + " pts" : ", rotation off"));
  tick(); refreshWallet();
  walletTimer = setInterval(refreshWallet, 15_000);
  scanTimer = setInterval(tick, config.scanIntervalMs);
  setInterval(() => { claimFees().catch((err) => log("fee claim skipped: " + err.message.slice(0, 160), "warn")); }, config.claimIntervalMs);
  monTimer = setInterval(monitor, config.monitorMs);
}
export function stop() { clearInterval(scanTimer); clearInterval(monTimer); clearInterval(walletTimer); }
