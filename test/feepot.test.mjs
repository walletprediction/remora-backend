// Local simulation of the fee-pot rule. No network, no keys, no transactions.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const L = 1e9;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "feepot-test-"));
process.env.DATA_DIR = dir;
const fp = await import("../src/feepot.js");
const cfg = { reserve: 0.03 * L, dev: 0, max: 2 * L, min: 0.05 * L };
const plan = (walletSol, extra = {}) => fp.planLiveStake({ potLamports: fp.feePotLamports(), walletLamports: Math.round(walletSol * L),
  reserveLamports: cfg.reserve, devReserveLamports: cfg.dev, maxTradeLamports: cfg.max, minTradeLamports: cfg.min, ...extra });
let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log("PASS " + name); };

let wallet = 2.49; // ~0.49 SOL already there + ~2 SOL dev buy
ok("fresh pot starts at 0", () => { assert.equal(fp.feePotSol(), 0); assert.equal(fp.feePotLoaded(), false); });
ok("wallet with 2+ SOL and 0 claimed fees does not buy", () => { const p = plan(wallet); assert.equal(p.ok, false); assert.equal(p.stakeLamports, 0); assert.match(p.reason, /waiting for fees/); });

// claim X = 0.3 SOL net
fp.addClaim(0.3 * L); wallet += 0.3;
ok("after claim of 0.3, stake is at most 0.3", () => { const p = plan(wallet); assert.equal(p.ok, true); assert.ok(p.stakeLamports <= 0.3 * L); assert.equal(p.stakeLamports, 0.3 * L); });

// buy: stake 0.3, actual spend 0.30204 (tx fee + new token account rent)
fp.recordBuy({ id: "p1", mint: "MINTa", spentLamports: 0.30204 * L, stakeLamports: 0.3 * L, tokensRaw: "1000000" }); wallet -= 0.30204;
ok("buy debits actual spend from pot, pot never negative", () => { assert.equal(fp.feePotLamports(), 0); });
ok("while in position, no fee SOL idle, no buy", () => assert.equal(plan(wallet).ok, false));

// sell with profit: received 0.36
fp.recordSell({ id: "p1", receivedLamports: 0.36 * L }); wallet += 0.36;
ok("after sell, returned SOL (with profit) is reusable from the pot", () => { assert.equal(fp.feePotLamports(), 0.36 * L); const p = plan(wallet); assert.equal(p.ok, true); assert.equal(p.stakeLamports, 0.36 * L); });

// loss case
fp.recordBuy({ id: "p2", mint: "MINTb", spentLamports: 0.36 * L, stakeLamports: 0.36 * L, tokensRaw: "5" }); wallet -= 0.36;
fp.recordSell({ id: "p2", receivedLamports: 0.31 * L }); wallet += 0.31;
ok("loss returns only what came back", () => assert.equal(fp.feePotLamports(), 0.31 * L));

// rotation: sell then buy; next buy sees returned SOL
fp.addClaim(2.5 * L); wallet += 2.5; // pot 2.81, capped by max trade 2
ok("pot above max trade is capped at max trade size", () => assert.equal(plan(wallet).stakeLamports, 2 * L));

// non-fee check: wallet drained some other way, cannot dip into non-fee
ok("buy limited by spendable wallet SOL above reserve", () => { const p = plan(1.0); assert.ok(p.stakeLamports <= 0.97 * L + 1); });
ok("dev reserve keeps non-fee SOL untouched", () => { const p = plan(3.0, { devReserveLamports: 2.5 * L }); assert.equal(p.ok, true); assert.ok(p.stakeLamports <= 0.47 * L + 1); });

// sell sizing
ok("sell only tokens bot bought, never more", () => assert.equal(fp.sellableRaw({ mint: "MINTa", positionTokensRaw: "100", walletTokensRaw: "900", remoraCa: "REM" }), 100n));
ok("sell no more than wallet holds", () => assert.equal(fp.sellableRaw({ mint: "MINTa", positionTokensRaw: "100", walletTokensRaw: "40", remoraCa: "REM" }), 40n));
ok("never sell $REMORA", () => assert.equal(fp.sellableRaw({ mint: "REM", positionTokensRaw: "100", walletTokensRaw: "100", remoraCa: "REM" }), 0n));
ok("unknown bought amount sells nothing", () => assert.equal(fp.sellableRaw({ mint: "MINTa", positionTokensRaw: null, walletTokensRaw: "900", remoraCa: null }), 0n));

// restart with persisted file keeps pot
const readPot = (d) => execFileSync(process.execPath, ["-e", "import('./src/feepot.js').then(m => console.log(JSON.stringify({ pot: m.feePotSol(), loaded: m.feePotLoaded() })))"], { cwd: path.resolve("."), env: { ...process.env, DATA_DIR: d } }).toString().trim();
ok("restart with pot file keeps the tracked pot", () => { const r = JSON.parse(readPot(dir)); assert.equal(r.loaded, true); assert.equal(r.pot, fp.feePotSol()); });

// restart with missing state (Render /tmp wiped): state.json may be gone too
const wiped = fs.mkdtempSync(path.join(os.tmpdir(), "feepot-wiped-"));
ok("restart with missing state resets pot to 0, not wallet balance", () => { const r = JSON.parse(readPot(wiped)); assert.equal(r.loaded, false); assert.equal(r.pot, 0); });
fs.writeFileSync(path.join(wiped, "feepot.json"), "{corrupt");
ok("corrupt pot file resets pot to 0", () => { const r = JSON.parse(readPot(wiped)); assert.equal(r.pot, 0); });
fs.writeFileSync(path.join(wiped, "feepot.json"), JSON.stringify({ potLamports: -5 }));
ok("negative pot on disk resets to 0", () => { const r = JSON.parse(readPot(wiped)); assert.equal(r.pot, 0); });

console.log(pass + " checks passed");
