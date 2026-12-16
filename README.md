# remora-engine

Remora ($REMORA) autonomous engine: claim pump.fun creator fees -> buy the best graduated pump.fun coin of the last 5 minutes with at least 3 SOL global fees (Jupiter fees) -> exit at TP/SL/max hold -> profit buys and burns $REMORA.

- `npm install && npm start` (DRY_RUN by default; paper-trades live Jupiter quotes)
- `npm run scan` prints the current 5m leader and eligible list
- Endpoints: `/health`, `/api/status`, `/api/trades`
- Live mode needs ALL of: `DRY_RUN=false`, `REMORA_CA`, `BOT_PRIVATE_KEY` (base58, dedicated wallet that receives the creator fees). Keys only sign locally; PumpPortal/Jupiter only get the public key.
- Deploy: Render Blueprint (`render.yaml`), starter plan + 1GB disk at /var/data for state.
- Kill switch: `ENGINE_PAUSED=true` (keeps scanning, stops new latches).
