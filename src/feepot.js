// Fee-pot rule (Sam, Dec 15 2026): the live bot may only trade SOL that came from claimed creator fees
// (plus SOL returned by selling those fee-funded positions), never other SOL in the dev wallet
// (e.g. the ~2 SOL dev buy).
//
// All amounts are integer lamports so rounding can never inflate the pot.
// The pot is persisted in a file of its own. If that file is missing or unreadable (Render free tier
// wipes /tmp on restart), the pot is 0. It is never derived from the wallet balance.
import fs from "node:fs";
import path from "node:path";
import { config, LAMPORTS } from "./config.js";

const file = path.resolve(config.dataDir, "feepot.json");

function load() {
  try {
    const j = JSON.parse(fs.readFileSync(file, "utf8"));
    const pot = Number.isSafeInteger(j.potLamports) && j.potLamports >= 0 ? j.potLamports : 0;
    const positions = j.positions && typeof j.positions === "object" ? j.positions : {};
    return { potLamports: pot, positions, loaded: true };
  } catch {
    return { potLamports: 0, positions: {}, loaded: false };
  }
}
const pot = load();

function persist() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file + ".tmp", JSON.stringify({ potLamports: pot.potLamports, positions: pot.positions, updatedAt: new Date().toISOString() }));
  fs.renameSync(file + ".tmp", file);
}

export const toLamports = (sol) => Math.max(0, Math.floor((Number(sol) || 0) * LAMPORTS + 1e-6));
export const toSol = (l) => Math.round(l) / LAMPORTS;
export const feePotLamports = () => pot.potLamports;
export const feePotSol = () => toSol(pot.potLamports);
export const feePotLoaded = () => pot.loaded;
export const feePosition = (id) => pot.positions[id] || null;
export const openFeePositions = () => Object.values(pot.positions);

// Only a successful creator-fee claim adds newly claimed SOL. `netLamports` = wallet balance after - before,
// which already excludes the claim tx fee.
export function addClaim(netLamports) {
  const n = Math.max(0, Math.floor(Number(netLamports) || 0));
  if (n <= 0) return 0;
  pot.potLamports += n;
  persist();
  return n;
}

// Size a live buy.
//  - pot: claimed-fee SOL not currently in a position
//  - spendable: wallet SOL above the reserve, minus any non-fee SOL the dev must keep in the wallet
//    (DEV_RESERVE_SOL, default 0). This stops a buy from dipping into non-fee SOL.
//  - maxTrade: per-trade cap
export function planLiveStake({ potLamports, walletLamports, reserveLamports, devReserveLamports = 0, maxTradeLamports, minTradeLamports }) {
  const p = Math.max(0, Math.floor(potLamports || 0));
  const spendable = Math.max(0, Math.floor(walletLamports || 0) - Math.floor(reserveLamports || 0) - Math.floor(devReserveLamports || 0));
  const stake = Math.max(0, Math.min(Math.floor(maxTradeLamports || 0), p, spendable));
  if (p < minTradeLamports) return { stakeLamports: 0, ok: false, reason: "fee pot " + toSol(p).toFixed(4) + " SOL below min trade " + toSol(minTradeLamports) + " SOL, waiting for fees" };
  if (stake < minTradeLamports) return { stakeLamports: 0, ok: false, reason: "fee pot " + toSol(p).toFixed(4) + " SOL but only " + toSol(spendable).toFixed(4) + " SOL spendable without touching non-fee wallet SOL, waiting" };
  return { stakeLamports: stake, ok: true, reason: null };
}

// A fee-funded buy: remove what the wallet actually paid (stake + tx fee + any new token-account rent)
// from the pot, and record the tokens the bot received for this position.
export function recordBuy({ id, mint, spentLamports, stakeLamports, tokensRaw }) {
  const spent = Math.max(0, Math.floor(spentLamports || 0));
  const debited = Math.min(pot.potLamports, Math.max(spent, Math.floor(stakeLamports || 0)));
  pot.potLamports -= debited;
  pot.positions[id] = { id, mint, tokensRaw: String(tokensRaw ?? "0"), spentLamports: spent, openedAt: new Date().toISOString() };
  persist();
  return debited;
}

// A fee-funded position sold: the SOL actually received (net of the sell tx fee) goes back to the pot.
export function recordSell({ id, receivedLamports }) {
  const got = Math.floor(Number(receivedLamports) || 0);
  pot.potLamports = Math.max(0, pot.potLamports + got);
  delete pot.positions[id];
  persist();
  return got;
}

// How many raw tokens of `mint` the bot may sell for position `p`:
// never more than the bot bought, never more than the wallet holds, and never the $REMORA mint.
export function sellableRaw({ mint, positionTokensRaw, walletTokensRaw, remoraCa }) {
  if (remoraCa && mint === remoraCa) return 0n;
  const bought = BigInt(positionTokensRaw || "0");
  const held = BigInt(walletTokensRaw || "0");
  if (bought <= 0n) return 0n;
  return bought < held ? bought : held;
}
