// Local signing only. The private key never leaves this process; external APIs only
// receive the public key and return unsigned transactions that we sign here.
import { Connection, Keypair, PublicKey, VersionedTransaction, Transaction, ComputeBudgetProgram, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { createBurnInstruction, TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import bs58 from "bs58";
import { config, SOL_MINT } from "./config.js";
import { getJSON, postJSON, sleep } from "./http.js";

export const conn = new Connection(config.rpcUrl, "confirmed");
let kp = null;
export function wallet() {
  if (!kp && config.botPrivateKey) kp = Keypair.fromSecretKey(bs58.decode(config.botPrivateKey));
  return kp;
}
export const solscan = (sig) => (sig ? "https://solscan.io/tx/" + sig : null);

export async function solBalance() {
  return (await conn.getBalance(wallet().publicKey, "confirmed")) / LAMPORTS_PER_SOL;
}
// Exact wallet balance in lamports (integer), for fee-pot accounting.
export async function solBalanceLamports() {
  return await conn.getBalance(wallet().publicKey, "confirmed");
}

// Unclaimed pump.fun creator fees sitting in this wallet's creator vault PDA (SOL). null if not readable.
const PUMP_PROGRAM = new PublicKey("6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P");
export async function pendingCreatorFeeSol() {
  const [vault] = PublicKey.findProgramAddressSync([Buffer.from("creator-vault"), wallet().publicKey.toBuffer()], PUMP_PROGRAM);
  const info = await conn.getAccountInfo(vault, "confirmed");
  if (!info) return 0;
  const rent = await conn.getMinimumBalanceForRentExemption(info.data.length);
  return Math.max(0, info.lamports - rent) / LAMPORTS_PER_SOL;
}

// Raw token balance (bigint) across all accounts for a mint, plus accounts for burning.
export async function tokenHoldings(mint) {
  const owner = wallet().publicKey;
  const accts = [];
  for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
    const r = await conn.getParsedTokenAccountsByOwner(owner, { mint: new PublicKey(mint), programId }).catch(() => ({ value: [] }));
    for (const a of r.value) accts.push({ pubkey: a.pubkey, programId, amount: BigInt(a.account.data.parsed.info.tokenAmount.amount), decimals: a.account.data.parsed.info.tokenAmount.decimals });
  }
  return { total: accts.reduce((s, a) => s + a.amount, 0n), accts };
}

async function confirm(sig, timeoutMs = 75_000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const { value } = await conn.getSignatureStatuses([sig]);
    const s = value[0];
    if (s?.err) throw new Error("tx failed " + sig + " " + JSON.stringify(s.err));
    if (s && (s.confirmationStatus === "confirmed" || s.confirmationStatus === "finalized")) return sig;
    await sleep(1500);
  }
  throw new Error("tx not confirmed in time " + sig);
}

async function signSendVersioned(bytes) {
  const tx = VersionedTransaction.deserialize(bytes);
  tx.sign([wallet()]);
  const sig = await conn.sendRawTransaction(tx.serialize(), { skipPreflight: false, maxRetries: 3 });
  return confirm(sig);
}

// ---- PumpPortal local tx API (unsigned tx in, we sign) ----
async function pumpLocal(body) {
  const bytes = await postJSON(config.pumpPortal, { publicKey: wallet().publicKey.toBase58(), priorityFee: config.priorityFeeSol, ...body }, { raw: true });
  return signSendVersioned(bytes);
}
export const collectCreatorFee = () => pumpLocal({ action: "collectCreatorFee", pool: "pump" });

// ---- Jupiter v6 quote + swap ----
export async function jupQuote(inputMint, outputMint, amountRaw) {
  const u = config.jupApi + "/quote?inputMint=" + inputMint + "&outputMint=" + outputMint + "&amount=" + amountRaw + "&slippageBps=" + config.slippageBps;
  const q = await getJSON(u, { retries: 1 });
  if (!q?.outAmount) throw new Error("no jupiter route " + inputMint.slice(0, 4) + "->" + outputMint.slice(0, 4));
  return q;
}
async function jupSwap(quoteResponse) {
  const r = await postJSON(config.jupApi + "/swap", {
    quoteResponse, userPublicKey: wallet().publicKey.toBase58(), wrapAndUnwrapSol: true,
    dynamicComputeUnitLimit: true, prioritizationFeeLamports: Math.round(config.priorityFeeSol * LAMPORTS_PER_SOL),
  });
  if (!r?.swapTransaction) throw new Error("jupiter swap build failed");
  return signSendVersioned(Buffer.from(r.swapTransaction, "base64"));
}

// Buy a mint with SOL. Jupiter first, PumpPortal (bonding curve / pumpswap) fallback.
export async function buyWithSol(mint, sol) {
  const lamports = BigInt(Math.floor(sol * LAMPORTS_PER_SOL));
  try {
    const q = await jupQuote(SOL_MINT, mint, lamports);
    return { sig: await jupSwap(q), route: "jupiter" };
  } catch (e) {
    const sig = await pumpLocal({ action: "buy", mint, amount: sol, denominatedInSol: "true", slippage: Math.round(config.slippageBps / 100), pool: "auto" });
    return { sig, route: "pumpportal", jupErr: e.message };
  }
}

// Sell the full balance of a mint back to SOL. Kept for reference; the engine uses sellAmount so it
// never sells tokens the bot did not buy.
export async function sellAll(mint) {
  const { total } = await tokenHoldings(mint);
  return sellAmount(mint, total);
}

// Sell exactly `amountRaw` raw tokens of a mint back to SOL. Never sells more than the wallet holds.
export async function sellAmount(mint, amountRaw) {
  const held = await tokenHoldings(mint);
  const total = held.total;
  let amount = BigInt(amountRaw);
  if (amount > total) amount = total;
  if (amount <= 0n) throw new Error("nothing to sell");
  try {
    const q = await jupQuote(mint, SOL_MINT, amount);
    return { sig: await jupSwap(q), route: "jupiter", soldRaw: amount.toString() };
  } catch (e) {
    // PumpPortal takes UI tokens (not raw) when denominatedInSol is false; "100%" only if selling everything held.
    const dec = held.accts[0]?.decimals ?? 6;
    const ui = amount === total ? "100%" : uiAmount(amount, dec);
    const sig = await pumpLocal({ action: "sell", mint, amount: ui, denominatedInSol: "false", slippage: Math.round(config.slippageBps / 100), pool: "auto" });
    return { sig, route: "pumpportal", soldRaw: amount.toString(), jupErr: e.message };
  }
}
function uiAmount(raw, dec) {
  const s = raw.toString().padStart(dec + 1, "0");
  return dec ? s.slice(0, -dec) + "." + s.slice(-dec) : s;
}

// Burn exactly 'amount' raw tokens of mint from the bot wallet (SPL or Token-2022).
export async function burn(mint, amount) {
  const { accts } = await tokenHoldings(mint);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 50_000 }));
  let left = amount;
  for (const a of accts) {
    if (left <= 0n) break;
    const take = a.amount < left ? a.amount : left;
    if (take > 0n) { tx.add(createBurnInstruction(a.pubkey, new PublicKey(mint), wallet().publicKey, take, [], a.programId)); left -= take; }
  }
  if (left === amount) throw new Error("no tokens to burn");
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash; tx.feePayer = wallet().publicKey; tx.sign(wallet());
  const sig = await conn.sendRawTransaction(tx.serialize(), { maxRetries: 3 });
  await confirm(sig);
  return { sig, burned: amount - left };
}
