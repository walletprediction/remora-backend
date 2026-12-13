// Durable JSON state so restarts keep counters, trades and the open position.
import fs from "node:fs";
import path from "node:path";
import { config } from "./config.js";

const file = path.resolve(config.dataDir, "state.json");
const fresh = () => ({
  vaultSol: 0, feesClaimedSol: 0, realizedPnlSol: 0, buybackSol: 0, remoraBurned: "0",
  latchesRun: 0, wins: 0, losses: 0, lastClaimAt: 0, cooldowns: {},
  claimedCount: 0, lastFeeAt: 0, feeClaims: [], walletSol: 0, pendingSol: null, walletAt: 0,
  currentLeader: null, lastScan: null, radar: [], rotations: 0, lastRotation: null, activePosition: null, trades: [], logs: [],
});

export const state = (() => {
  try { return { ...fresh(), ...JSON.parse(fs.readFileSync(file, "utf8")) }; } catch { return fresh(); }
})();

let timer = null;
export function save() {
  clearTimeout(timer);
  timer = setTimeout(() => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file + ".tmp", JSON.stringify(state));
      fs.renameSync(file + ".tmp", file);
    } catch (e) { console.error("state save failed", e.message); }
  }, 250);
}

export function log(msg, level = "info") {
  const entry = { t: new Date().toISOString(), level, msg };
  state.logs.unshift(entry);
  state.logs.length = Math.min(state.logs.length, 200);
  console.log("[" + entry.t + "] " + level.toUpperCase() + " " + msg);
  save();
}

export function addTrade(t) {
  state.trades.unshift(t);
  state.trades.length = Math.min(state.trades.length, 1000);
  save();
}
