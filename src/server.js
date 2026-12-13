import express from "express";
import cors from "cors";
import { config } from "./config.js";
import { state } from "./state.js";
import * as engine from "./engine.js";
import { priceUsd } from "./scanner.js";
import { SOL_MINT } from "./config.js";
import { solscan } from "./chain.js";

const app = express();
const origins = config.corsOrigins === "*" ? "*" : config.corsOrigins.split(",").map((s) => s.trim());
app.use(cors({ origin: origins, methods: ["GET"] }));
app.disable("x-powered-by");

const started = Date.now();
app.get("/", (_q, res) => res.json({ name: "remora-engine", endpoints: ["/health", "/api/status", "/api/trades"] }));
app.get("/health", (_q, res) => res.json({ ok: true, mode: engine.mode(), uptime: Math.round((Date.now() - started) / 1000) }));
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

const pick = (c) => ({ symbol: c.sym, name: c.name || c.sym, mint: c.mint, imageUrl: c.img || null, change1h: c.h1, volume1h: c.vol, liquidityUsd: c.liq, marketCap: c.mc, pairUrl: c.url, ageH: c.ageH ?? null });
function nextTargetBlock() {
  const L = state.currentLeader, P = state.activePosition;
  const funded = !DRY && state.walletSol - config.solReserve >= config.minTradeSol;
  const up = L ? pick(L) : null;
  if (P) {
    const hit = (state.lastScan?.top || []).find((c) => c.mint === P.mint) || (L && L.mint === P.mint ? L : null);
    const held = pick({ sym: P.sym, name: P.name, mint: P.mint, img: P.img || hit?.img, h1: hit?.h1 ?? P.entryH1, vol: hit?.vol ?? P.vol, liq: hit?.liq ?? P.liq, mc: hit?.mc ?? P.mc, url: P.url });
    return { ...held, state: "holding", paper: DRY, statusText: DRY ? "Holding (paper)" : "Holding", pnlPct: P.pnlPct, entrySol: P.entrySol, openedAt: P.openedAt,
      upNext: up && up.mint !== P.mint ? up : null };
  }
  if (!up) return { state: "none", statusText: "No coin is up this hour. Holding.", symbol: null };
  return { ...up, state: "locked", paper: DRY, upNext: null,
    statusText: DRY ? "Locked (paper) — live buys start at launch" : funded ? "Locked — buying next cycle" : "Locked — buys when fees land" };
}

app.get("/api/status", async (_q, res) => { const usd = await getSolUsd(); res.json({
  fees: feesBlock(usd), nextTarget: nextTargetBlock(), solUsd: usd,
  mode: engine.mode(), paused: config.paused, remoraCa: config.remoraCa || null, walletPubkey: engine.walletPubkey(),
  vaultSol: state.vaultSol, feesClaimedSol: state.feesClaimedSol, realizedPnlSol: state.realizedPnlSol, buybackSol: state.buybackSol,
  remoraBurned: state.remoraBurned, latchesRun: state.latchesRun, wins: state.wins, losses: state.losses,
  rules: { takeProfitPct: config.takeProfitPct, stopLossPct: config.stopLossPct, maxHoldMs: config.maxHoldMs, minVol1hUsd: config.minVol1hUsd, minLiqUsd: config.minLiqUsd, maxPairAgeH: config.maxPairAgeH },
  currentLeader: state.currentLeader, lastScan: state.lastScan, activePosition: state.activePosition,
  recentTrades: state.trades.slice(0, 10), logs: state.logs.slice(0, 30), updatedAt: new Date().toISOString(),
}); });
app.get("/api/trades", (_q, res) => res.json({ count: state.trades.length, trades: state.trades }));

const server = app.listen(config.port, () => { console.log("remora-engine on :" + config.port + " mode=" + engine.mode()); engine.start(); });
const shutdown = () => { engine.stop(); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); };
process.on("SIGTERM", shutdown); process.on("SIGINT", shutdown);
process.on("unhandledRejection", (e) => console.error("unhandled", e));
