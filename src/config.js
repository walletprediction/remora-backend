// All settings come from env vars. Secrets are never hardcoded.
const num = (k, d) => { const v = process.env[k]; return v == null || v === "" ? d : Number(v); };
const str = (k, d = "") => (process.env[k] ?? d).trim();

const BOT_PRIVATE_KEY = str("BOT_PRIVATE_KEY");
const REMORA_CA = str("REMORA_CA");
const wantLive = str("DRY_RUN", "true").toLowerCase() === "false";

export const config = {
  port: num("PORT", 10000),
  dataDir: str("DATA_DIR", "./data"),
  rpcUrl: str("RPC_URL", "https://api.mainnet-beta.solana.com"),
  remoraCa: REMORA_CA,
  botPrivateKey: BOT_PRIVATE_KEY,
  // Live only when DRY_RUN=false AND both the key and CA are set. Anything else is dry run.
  dryRun: !(wantLive && BOT_PRIVATE_KEY && REMORA_CA),
  paused: str("ENGINE_PAUSED", "false").toLowerCase() === "true",

  // Scanner
  scanIntervalMs: num("SCAN_INTERVAL_MS", 60_000),
  maxPairAgeH: num("MAX_PAIR_AGE_H", 72),
  minVol1hUsd: num("MIN_VOL_1H_USD", 5_000),
  minLiqUsd: num("MIN_LIQ_USD", 8_000),
  maxH1Pct: num("MAX_H1_PCT", 5_000),
  minGlobalFeesSol: num("MIN_GLOBAL_FEES_SOL", 3), // fake-chart filter: total global fees paid (Jupiter fees, SOL)
  reentryCooldownMs: num("REENTRY_COOLDOWN_MS", 3_600_000),

  // Position rules
  takeProfitPct: num("TAKE_PROFIT_PCT", 25),
  stopLossPct: num("STOP_LOSS_PCT", -12),
  maxHoldMs: num("MAX_HOLD_MS", 55 * 60_000),
  monitorMs: num("MONITOR_MS", 15_000),

  // Leader rotation: switch the held coin to a stronger #1 leader mid-trade
  rotateEnabled: str("ROTATE_ENABLED", "true").toLowerCase() !== "false",
  rotateMinHoldSec: num("ROTATE_MIN_HOLD_SEC", 180),
  rotateLeadDeltaPct: num("ROTATE_LEAD_DELTA_PCT", 15),
  rotateDroppedMinH1: num("ROTATE_DROPPED_MIN_H1", 20), // leader 1h needed when the held coin fell out of the top 3

  // Sizing
  maxTradeSol: num("MAX_TRADE_SOL", 2),
  minTradeSol: num("MIN_TRADE_SOL", 0.05),
  solReserve: num("SOL_RESERVE", 0.03),
  // Non-fee SOL the dev keeps in the wallet (e.g. dev-buy proceeds). Live buys never dip into it. 0 = rely on the fee pot alone.
  devReserveSol: num("DEV_RESERVE_SOL", 0),
  paperStakeSol: num("PAPER_STAKE_SOL", 1),
  buybackShare: num("BUYBACK_SHARE", 1), // share of net profit that buys + burns $REMORA
  slippageBps: num("SLIPPAGE_BPS", 1_500),
  priorityFeeSol: num("PRIORITY_FEE_SOL", 0.0005),

  // Fees
  claimIntervalMs: num("CLAIM_INTERVAL_MS", 5_000),

  // APIs (Jupiter v6 schema; lite-api is the current free host of the same /quote + /swap endpoints)
  jupApi: str("JUP_API_BASE", "https://lite-api.jup.ag/swap/v1").replace(/\/$/, ""),
  pumpPortal: str("PUMPPORTAL_URL", "https://pumpportal.fun/api/trade-local"),
  corsOrigins: str("CORS_ORIGINS", "*"),
};

export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const LAMPORTS = 1_000_000_000;
