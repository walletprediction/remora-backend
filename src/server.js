import express from "express";
import cors from "cors";
import { config } from "./config.js";
import { state } from "./state.js";
import * as engine from "./engine.js";
import { priceUsd } from "./scanner.js";
import { SOL_MINT } from "./config.js";
import { solscan } from "./chain.js";
import * as feepot from "./feepot.js";

const app = express();
const origins = config.corsOrigins === "*" ? "*" : config.corsOrigins.split(",").map((s) => s.trim());
app.use(cors({ origin: origins, methods: ["GET"] }));
app.disable("x-powered-by");

const started = Date.now();
app.get("/", (_q, res) => res.json({ name: "remora-engine", endpoints: ["/health", "/api/status", "/api/trades"] }));
app.get("/health", (_q, res) => res.json({ ok: true, mode: engine.mode(), uptime: Math.round((Date.now() - started) / 1000), feeRule: "claimed-fees-only", feePotSol: feepot.feePotSol(), commit: process.env.RENDER_GIT_COMMIT || null }));
let solUsd = null, solUsdAt = 0;
async function getSolUsd() {
  if (Date.now() - solUsdAt > 60_000) { solUsdAt = Date.now(); try { solUsd = await priceUsd(SOL_MINT); } catch {} }
  return solUsd;
}

const DRY = config.dryRun;
function feesBlock(usd) {
  const total = state.feesClaimedSol;
  return {
    totalSol: total, totalUsd: usd != null ? Math.round(total * usd * 100) / 100 : null,
    claimedCount: state.claimedCount || 0,
    walletSol: DRY ? 0 : state.walletSol, walletUsd: usd != null ? Math.round((DRY ? 0 : state.walletSol) * usd * 100) / 100 : null,
    pendingSol: DRY ? null : state.pendingSol,
    lastClaimAt: state.lastFeeAt ? new Date(state.lastFeeAt).toISOString() : null,
    recentClaims: (state.feeClaims || []).slice(0, 10).map((c) => ({ ...c, url: solscan(c.txSig) })),
    live: !DRY, walletPubkey: engine.walletPubkey(), updatedAt: !DRY && state.walletAt ? new Date(state.walletAt).toISOString() : null,
  };
}

const pick = (c) => ({ symbol: c.sym, name: c.name || c.sym, mint: c.mint, imageUrl: c.img || null, change1h: c.h1, change5m: c.m5 ?? c.h1, window: "5m", globalFeesSol: c.globalFeesSol ?? null, graduated: c.graduated ?? null, volume1h: c.vol, volume5m: c.vol, liquidityUsd: c.liq, marketCap: c.mc, pairUrl: c.url, ageH: c.ageH ?? null });
function rotationBlock() {
  const ev = engine.rotationEval();
  return { enabled: config.rotateEnabled, minHoldSec: config.rotateMinHoldSec, leadDeltaPct: config.rotateLeadDeltaPct, droppedMinH1: config.rotateDroppedMinH1,
    count: state.rotations || 0, lastRotation: state.lastRotation || null, current: ev.heldMint ? ev : null };
}

function nextTargetBlock() {
  // nextTarget is always the coin Remora buys next: the #1 coin on the 1h radar. A held position is reported alongside it.
  const L = state.currentLeader, P = state.activePosition;
  const funded = !DRY && feepot.feePotSol() >= config.minTradeSol;
  const ev = P ? engine.rotationEval(P, L) : null;
  const holding = P ? { symbol: P.sym, mint: P.mint, pnlPct: P.pnlPct, entrySol: P.entrySol, openedAt: P.openedAt, paper: DRY, pairUrl: P.url } : null;
  if (!L) return { state: "none", symbol: null, statusText: "No eligible coin is up in the last 5 minutes. Holding.", holding };
  const sameAsHeld = P && P.mint === L.mint;
  let statusText;
  if (P) {
    if (sameAsHeld) statusText = DRY ? "Holding (paper)" : "Holding";
    else if (!config.rotateEnabled) statusText = DRY ? "Locked (paper). Holding $" + P.sym + " first" : "Locked. Holding $" + P.sym + " first, buys next after exit";
    else if (ev?.shouldRotate) statusText = "Outperforming $" + P.sym + " — rotates automatically";
    else if (ev?.outperforms && !ev?.minHoldMet) statusText = "Outperforming $" + P.sym + " — rotates after " + Math.max(0, config.rotateMinHoldSec - (ev.heldSec || 0)) + "s min hold";
    else statusText = "Next up — rotates if it keeps the lead";
  } else statusText = DRY ? "Locked (paper). Live buys start at launch" : funded ? "Locked. Buying next cycle" : "Locked. Buys when fees land";
  return { ...pick(L), state: P ? "holding" : "locked", paper: DRY, statusText, holding };
}

app.get("/api/status", async (_q, res) => { const usd = await getSolUsd(); res.json({
  fees: feesBlock(usd), nextTarget: nextTargetBlock(), rotation: rotationBlock(), solUsd: usd,
  mode: engine.mode(), paused: config.paused, remoraCa: config.remoraCa || null, walletPubkey: engine.walletPubkey(),
  feePotSol: feepot.feePotSol(), feeRule: "claimed-fees-only", feePotRestoredFromDisk: feepot.feePotLoaded(), commit: process.env.RENDER_GIT_COMMIT || null,
  vaultSol: state.vaultSol, feesClaimedSol: state.feesClaimedSol, realizedPnlSol: state.realizedPnlSol, buybackSol: state.buybackSol,
  remoraBurned: state.remoraBurned, latchesRun: state.latchesRun, wins: state.wins, losses: state.losses,
  rules: { window: "5m", minGlobalFeesSol: config.minGlobalFeesSol, graduatedOnly: true, claimIntervalMs: config.claimIntervalMs, takeProfitPct: config.takeProfitPct, stopLossPct: config.stopLossPct, maxHoldMs: config.maxHoldMs, minVol1hUsd: config.minVol1hUsd, minLiqUsd: config.minLiqUsd, maxPairAgeH: config.maxPairAgeH },
  currentLeader: state.currentLeader, lastScan: state.lastScan, activePosition: state.activePosition,
  recentTrades: state.trades.slice(0, 10), logs: state.logs.slice(0, 30), updatedAt: new Date().toISOString(),
}); });
app.get("/api/trades", (_q, res) => res.json({ count: state.trades.length, trades: state.trades }));

const server = app.listen(config.port, () => { console.log("remora-engine on :" + config.port + " mode=" + engine.mode()); engine.start(); });
const shutdown = () => { engine.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
process.on("unhandledRejection", (e) => console.error("unhandled", e));
