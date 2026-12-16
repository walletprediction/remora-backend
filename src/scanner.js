// Past-5-minute leader scanner.
// Only graduated pump.fun coins with at least MIN_GLOBAL_FEES_SOL of global fees paid can be bought.
// Source: Jupiter datapi (launchpad, graduatedPool/graduatedAt, fees in SOL, 5m stats), with GeckoTerminal 5m trending
// mints enriched through Jupiter. Graduation is double-checked on-chain: the pump.fun bonding curve must be complete.
import { PublicKey } from "@solana/web3.js";
import { config } from "./config.js";
import { getJSON } from "./http.js";
import { conn } from "./chain.js";

const HOUR = 3_600_000;
const SKIP = new Set(["SOL","WSOL","USDC","USDT","WETH","WBTC","CBBTC","JITOSOL","MSOL","BSOL","JUPSOL","USD1","PYUSD","EURC","JLP","INF"]);
const n = (v) => (v == null ? 0 : Number(v) || 0);
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";
const JUP = "https://datapi.jup.ag/v1/pools";
const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");

function fromJup(p) {
  const a = p.baseAsset || {};
  const s5 = a.stats5m || {}, s1 = a.stats1h || {};
  const pool = a.graduatedPool || p.id;
  const born = a.graduatedAt || p.createdAt || a.createdAt;
  return {
    mint: a.id, sym: a.symbol, name: a.name || a.symbol, pool, dex: p.dex || null,
    url: "https://dexscreener.com/solana/" + pool, img: a.icon || null,
    h1: n(s5.priceChange), m5: n(s5.priceChange), // h1 is the ranking field the engine uses; it now holds the 5m move
    vol: n(s5.buyVolume) + n(s5.sellVolume), vol1h: n(s1.buyVolume) + n(s1.sellVolume),
    liq: n(a.liquidity ?? p.liquidity), mc: n(a.mcap) || n(a.fdv), priceUsd: n(a.usdPrice),
    buys: n(s5.numBuys), sells: n(s5.numSells), buyers: null, sellers: null, traders5m: n(s5.numTraders),
    ageH: born ? (Date.now() - Date.parse(born)) / HOUR : 9999,
    launchpad: a.launchpad || null, graduatedPool: a.graduatedPool || null, graduatedAt: a.graduatedAt || null,
    globalFeesSol: a.fees == null ? null : Math.round(n(a.fees) * 100) / 100,
    organic: a.organicScoreLabel || null, src: "jupiter",
  };
}

async function jupLists() {
  const res = await Promise.allSettled(["toptrending", "toptraded", "toporganicscore"].map((k) => getJSON(JUP + "/" + k + "/5m")));
  return res.flatMap((r) => (r.status === "fulfilled" ? r.value.pools || [] : []));
}

async function geckoMints() {
  const res = await Promise.allSettled([
    getJSON(GT + "/trending_pools?duration=5m&page=1"),
    getJSON(GT + "/trending_pools?duration=5m&page=2"),
    getJSON(GT + "/new_pools?page=1"),
  ]);
  return res.flatMap((r) => (r.status === "fulfilled" ? r.value.data || [] : []))
    .map((p) => String(p.relationships?.base_token?.data?.id || "").replace(/^solana_/, "")).filter(Boolean);
}

async function jupByMints(mints) {
  const out = [];
  for (let i = 0; i < mints.length; i += 30) {
    const j = await getJSON(JUP + "?assetIds=" + mints.slice(i, i + 30).join(",")).catch(() => ({ pools: [] }));
    out.push(...(j.pools || []));
  }
  return out;
}

// On-chain check: pump.fun bonding curve "complete" flag (byte 48). true / false / null (unreadable).
async function curveComplete(mints) {
  const out = new Map();
  if (!mints.length) return out;
  try {
    const pdas = mints.map((m) => PublicKey.findProgramAddressSync([Buffer.from("bonding-curve"), new PublicKey(m).toBuffer()], PUMP_PROGRAM)[0]);
    for (let i = 0; i < pdas.length; i += 100) {
      const infos = await conn.getMultipleAccountsInfo(pdas.slice(i, i + 100), "confirmed");
      infos.forEach((info, k) => out.set(mints[i + k], info && info.data.length > 48 ? info.data[48] === 1 : null));
    }
  } catch { /* RPC down: fall back to Jupiter graduation data only */ }
  return out;
}

export const isGraduated = (x) => x.launchpad === "pump.fun" && !!x.graduatedPool && !!x.graduatedAt && x.onchainComplete !== false;

// Returns a reason string, or null when the coin can be bought.
function reject(x) {
  if (!x.mint || !x.sym) return "no mint";
  if (config.remoraCa && x.mint === config.remoraCa) return "own token";
  if (SKIP.has(String(x.sym).toUpperCase())) return "major";
  if (!isGraduated(x)) return "not graduated";
  if (x.globalFeesSol == null || x.globalFeesSol < config.minGlobalFeesSol) return "global fees < " + config.minGlobalFeesSol + " SOL";
  if (x.ageH > config.maxPairAgeH) return "old";
  if (x.vol1h < config.minVol1hUsd) return "low vol";
  if (x.liq < config.minLiqUsd) return "low liq";
  if (x.h1 > config.maxH1Pct) return "spike";
  if (x.sells < 5) return "no sells (honeypot risk)";
  if (x.buys > 0 && x.sells / x.buys < 0.15) return "one-way flow";
  if (x.mc > 0 && x.liq / x.mc < 0.02) return "thin liq vs mc";
  if (x.vol > x.liq * 40) return "wash volume";
  return null;
}

export async function scan() {
  const t0 = Date.now();
  const listed = await jupLists();
  const have = new Set(listed.map((p) => p.baseAsset?.id));
  const extra = [...new Set(await geckoMints().catch(() => []))].filter((m) => !have.has(m)).slice(0, 60);
  const raw = listed.concat(await jupByMints(extra)).filter((p) => p?.baseAsset?.id).map(fromJup);
  const best = new Map();
  for (const x of raw) if (!best.has(x.mint)) best.set(x.mint, x);
  const pumpGrad = [...best.values()].filter((x) => x.launchpad === "pump.fun" && x.graduatedPool).map((x) => x.mint);
  const cc = await curveComplete(pumpGrad);
  for (const x of best.values()) x.onchainComplete = cc.has(x.mint) ? cc.get(x.mint) : null;
  const rejected = {};
  const clean = [];
  for (const x of best.values()) { const why = reject(x); if (why) rejected[why] = (rejected[why] || 0) + 1; else clean.push(x); }
  const bySym = new Map();
  for (const x of clean) { const k = String(x.sym).toUpperCase(); const o = bySym.get(k); if (!o || x.globalFeesSol > o.globalFeesSol) bySym.set(k, x); }
  const dupes = clean.length - bySym.size; if (dupes) rejected["copycat ticker"] = dupes;
  clean.length = 0; clean.push(...bySym.values());
  clean.sort((a, b) => b.h1 - a.h1 || b.vol - a.vol);
  // Eligible = graduated + global fees >= minimum (shown on the site), before the trade-safety filters.
  const cleanSet = new Set(clean.map((c) => c.mint));
  const eligible = [...best.values()].filter((x) => isGraduated(x) && x.globalFeesSol >= config.minGlobalFeesSol && !SKIP.has(String(x.sym).toUpperCase()) && x.mint !== config.remoraCa)
    .map((x) => { x.buyable = cleanSet.has(x.mint); x.skip = x.buyable ? null : reject(x) || "copycat ticker"; return x; })
    .sort((a, b) => b.m5 - a.m5);
  const leader = clean[0] && clean[0].h1 > 0 ? clean[0] : null;
  return { leader, candidates: clean.slice(0, 10), eligible, ranked: clean.map((c) => ({ mint: c.mint, sym: c.sym, h1: c.h1 })),
    source: "jupiter datapi 5m + geckoterminal 5m trending, on-chain pump.fun curve check", pairsSeen: raw.length, unique: best.size, clean: clean.length,
    rejected, ms: Date.now() - t0, scannedAt: new Date().toISOString() };
}

// Spot USD price for a mint (Jupiter, then DexScreener, then GeckoTerminal).
export async function priceUsd(mint) {
  try {
    const j = await getJSON(JUP + "?assetIds=" + mint);
    const v = j?.pools?.[0]?.baseAsset?.usdPrice;
    if (v) return Number(v);
  } catch {}
  try {
    const ps = await getJSON("https://api.dexscreener.com/tokens/v1/solana/" + mint);
    const p = (ps || []).filter((x) => x.priceUsd).sort((a, b) => n(b.liquidity?.usd) - n(a.liquidity?.usd))[0];
    if (p) return Number(p.priceUsd);
  } catch {}
  const j = await getJSON(GT.replace("/networks/solana", "") + "/simple/networks/solana/token_price/" + mint);
  const v = j?.data?.attributes?.token_prices?.[mint];
  if (!v) throw new Error("no price for " + mint);
  return Number(v);
}

if (import.meta.url === "file://" + process.argv[1]) {
  const r = await scan();
  const f = (c) => ({ sym: c.sym, mint: c.mint, m5: +c.m5.toFixed(1), fees: c.globalFeesSol, grad: isGraduated(c), onchain: c.onchainComplete, liq: Math.round(c.liq), ageH: +c.ageH.toFixed(1) });
  console.log(JSON.stringify({ leader: r.leader && f(r.leader), clean: r.clean, unique: r.unique, rejected: r.rejected, ms: r.ms, candidates: r.candidates.map(f), eligible: r.eligible.slice(0, 40).map(f) }, null, 1));
}
