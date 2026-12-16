// Past-5-minute leader scanner: GeckoTerminal trending + new pools, DexScreener fallback.
import { config } from "./config.js";
import { getJSON } from "./http.js";

const HOUR = 3_600_000;
const SKIP = new Set(["SOL","WSOL","USDC","USDT","WETH","WBTC","CBBTC","JITOSOL","MSOL","BSOL","JUPSOL","USD1","PYUSD","EURC","JLP","INF"]);
const n = (v) => (v == null ? 0 : Number(v) || 0);
const GT = "https://api.geckoterminal.com/api/v2/networks/solana";

async function geckoPage(path) {
  const j = await getJSON(GT + path);
  const imgs = new Map();
  for (const t of j.included || []) if (t?.attributes) imgs.set(t.id, t.attributes.image_url && !/missing/.test(t.attributes.image_url) ? t.attributes.image_url : null);
  return (j.data || []).map((p) => {
    const a = p.attributes || {};
    const bt = p.relationships?.base_token?.data?.id || "";
    const tx = a.transactions?.m5 || {};
    const sym = String(a.name || "").split(" / ")[0];
    return {
      mint: bt.replace(/^solana_/, ""), sym, name: sym, pool: a.address, dex: p.relationships?.dex?.data?.id || null,
      url: "https://dexscreener.com/solana/" + a.address, img: imgs.get(bt) || null,
      h1: n(a.price_change_percentage?.m5), vol: n(a.volume_usd?.m5), vol1h: n(a.volume_usd?.h1), liq: n(a.reserve_in_usd),
      mc: n(a.market_cap_usd) || n(a.fdv_usd), priceUsd: n(a.base_token_price_usd),
      buys: n(tx.buys), sells: n(tx.sells), buyers: n(tx.buyers), sellers: n(tx.sellers),
      ageH: a.pool_created_at ? (Date.now() - Date.parse(a.pool_created_at)) / HOUR : 9999, src: "gecko",
    };
  });
}

async function fromGecko() {
  const res = await Promise.allSettled([
    geckoPage("/trending_pools?duration=5m&page=1&include=base_token"),
    geckoPage("/trending_pools?duration=5m&page=2&include=base_token"),
    geckoPage("/new_pools?page=1&include=base_token"),
    geckoPage("/new_pools?page=2&include=base_token"),
  ]);
  return res.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
}

const dexMap = (p) => ({
  mint: p.baseToken.address, sym: p.baseToken.symbol, name: p.baseToken.name, pool: p.pairAddress, dex: p.dexId, url: p.url,
  img: p.info?.imageUrl || null, h1: n(p.priceChange?.m5), vol: n(p.volume?.m5), vol1h: n(p.volume?.h1), liq: n(p.liquidity?.usd), mc: n(p.marketCap || p.fdv),
  priceUsd: n(p.priceUsd), buys: n(p.txns?.m5?.buys), sells: n(p.txns?.m5?.sells), buyers: null, sellers: null,
  ageH: p.pairCreatedAt ? (Date.now() - p.pairCreatedAt) / HOUR : 9999, src: "dexscreener",
});

async function fromDex() {
  const lists = await Promise.all([
    getJSON("https://api.dexscreener.com/token-boosts/top/v1").catch(() => []),
    getJSON("https://api.dexscreener.com/token-boosts/latest/v1").catch(() => []),
    getJSON("https://api.dexscreener.com/token-profiles/latest/v1").catch(() => []),
  ]);
  const addrs = [...new Set(lists.flat().filter((x) => x?.chainId === "solana" && x.tokenAddress).map((x) => x.tokenAddress))].slice(0, 90);
  const chunks = []; for (let i = 0; i < addrs.length; i += 30) chunks.push(addrs.slice(i, i + 30));
  const res = await Promise.all(chunks.map((c) => getJSON("https://api.dexscreener.com/tokens/v1/solana/" + c.join(",")).catch(() => [])));
  return res.flat().filter((p) => p?.baseToken && p.chainId === "solana").map(dexMap);
}

// Scam / honeypot / junk filter. Returns a reason string, or null when the pair is clean.
function reject(x) {
  if (!x.mint || !x.sym) return "no mint";
  if (SKIP.has(String(x.sym).toUpperCase())) return "major";
  if (x.ageH > config.maxPairAgeH) return "old";
  if ((x.vol1h ?? x.vol) < config.minVol1hUsd) return "low vol";
  if (x.liq < config.minLiqUsd) return "low liq";
  if (x.h1 > config.maxH1Pct) return "spike";
  if (x.sells < 5) return "no sells (honeypot risk)";
  if (x.buys > 0 && x.sells / x.buys < 0.15) return "one-way flow";
  if (x.sellers != null && x.sellers < 3) return "few sellers";
  if (x.mc > 0 && x.liq / x.mc < 0.02) return "thin liq vs mc";
  if (x.vol > x.liq * 40) return "wash volume";
  return null;
}

export async function scan() {
  const t0 = Date.now();
  let raw = await fromGecko();
  let source = "geckoterminal";
  if (raw.length < 10) { raw = raw.concat(await fromDex()); source = raw.some((r) => r.src === "gecko") ? "geckoterminal+dexscreener" : "dexscreener"; }
  // Dedupe by mint, keep the deepest pool.
  const best = new Map();
  for (const x of raw) if (x.mint && (!best.has(x.mint) || x.liq > best.get(x.mint).liq)) best.set(x.mint, x);
  const rejected = {};
  const clean = [];
  for (const x of best.values()) { const why = reject(x); if (why) rejected[why] = (rejected[why] || 0) + 1; else clean.push(x); }
  // Copycat filter: same ticker on several mints, keep only the deepest (by liquidity, then volume).
  const bySym = new Map();
  for (const x of clean) { const k = String(x.sym).toUpperCase(); const o = bySym.get(k); if (!o || x.liq > o.liq || (x.liq === o.liq && x.vol > o.vol)) bySym.set(k, x); }
  const dupes = clean.length - bySym.size; if (dupes) rejected["copycat ticker"] = dupes;
  clean.length = 0; clean.push(...bySym.values());
  clean.sort((a, b) => b.h1 - a.h1 || b.vol - a.vol);
  const leader = clean[0] && clean[0].h1 > 0 ? clean[0] : null;
  return { leader, candidates: clean.slice(0, 10), ranked: clean.map((c) => ({ mint: c.mint, sym: c.sym, h1: c.h1 })), source, pairsSeen: raw.length, unique: best.size, clean: clean.length, rejected, ms: Date.now() - t0, scannedAt: new Date().toISOString() };
}

// Spot USD price for a mint (DexScreener, then GeckoTerminal).
export async function priceUsd(mint) {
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
  console.log(JSON.stringify({ ...r, candidates: r.candidates.map((c) => ({ sym: c.sym, mint: c.mint, h1: c.h1, vol: Math.round(c.vol), liq: Math.round(c.liq), ageH: +c.ageH.toFixed(1) })) }, null, 2));
}
