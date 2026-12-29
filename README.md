# Bree

The best yield on Sui, in one tap.

Pick a risk level (low, mid or high). Bree shows the best route across Sui lending and yield protocols with its APY, liquidation risk and the token you start with (USDC, USDT or SUI), asks how much you want to put in, splits it across the route's positions in proportion to each one's return, and lets you change any amount. Then you sign once: the whole route is one atomic Sui transaction.

## How it works

- **Scan**: an external cron (cron-job.org, every 15 minutes) calls `/api/cron/scan` with `Authorization: Bearer $CRON_SECRET`. It reads 12 Sui protocols in parallel, each with its own timeout, builds candidate loops, ranks them and writes one snapshot to Vercel Blob.
- **Optimizer**: filter markets, prune to the top few per protocol, combine. Net APY = supply yield x leverage minus borrow cost minus fees. Liquidation risk = chance of hitting the liquidation threshold within 30 days, from distance to liquidation over the asset's volatility. Every knob is in `src/server/optimizer/config.ts`.
- **Page**: reads the cached snapshot. Cards, flow and review are plain code; the review is built from the snapshot, never by the model.
- **Chat**: OpenRouter (Nemotron). The model reads the cached routes, talks you through picking a route and an amount, and when both are clear calls a `show_plan` tool. The server checks it, code does the split, and the review opens. A reply with a figure that isn't in the data is replaced by a plain answer from code.
- **Signing**: `/api/ptb` rebuilds the plan from the server's snapshot and builds one PTB with each protocol's own builder, then simulates it against your wallet. Sign unlocks only after the simulation passes; your wallet (connected through Dynamic) signs, and `/api/execute` submits over Sui gRPC.

## Run it

```bash
cp .env.example .env.local   # all optional for local dev (set NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID to connect a wallet)
npm install
npm run dev                  # sample routes until the first scan
npm run typecheck && npm run lint && npm test
```

Trigger a scan locally: `curl -H "Authorization: Bearer $CRON_SECRET" localhost:3000/api/cron/scan`

## Next

- A plugin so other AI apps and personal AI agents can use Bree's routes and build the transaction.
- A Telegram bot.
