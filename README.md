# Bree

The best yield on Sui, in one tap.

Pick a risk level (low, mid or high). Bree shows the best route across Sui lending and yield protocols with its APY, liquidation risk and the token you start with (any token with a market on Sui), asks how much you want to put in, splits it across the route's positions in proportion to each one's return, and lets you change any amount. Then you sign once: the whole route is one atomic Sui transaction.

## How it works

- **Scan**: an external cron (cron-job.org, every 15 minutes) calls `/api/cron/scan` with `Authorization: Bearer $CRON_SECRET`. It reads 12 Sui protocols in parallel (each protocol's own numbers first, DefiLlama as the fallback), price history from Pyth, CoinGecko or DefiLlama, builds candidate loops, ranks them and writes one snapshot to Vercel Blob.
- **Optimizer**: builds every plain deposit, loop and loop of a loop from every starting token at several loan sizes, keeps only routes no other route beats on both risk and APY, and names the cards by liquidation risk (low under 0.5% and always from a dollar token, mid under 3%, high up to 15%). APY always rises with risk; a band with no route has no card. review.md explains it with worked numbers; every knob is in `src/server/optimizer/config.ts`.
- **Page**: reads the cached snapshot. Cards, flow and review are plain code; the review is built from the snapshot, never by the model.
- **Chat**: OpenRouter (Nemotron). The model reads the cached routes, talks you through picking a route and an amount, and when both are clear calls a `show_plan` tool. The server checks it, code does the split, and the review opens. A reply with a figure that isn't in the data is replaced by a plain answer from code.
- **Activity and Cash out**: the Activity tab lists every route the connected wallet opened with Bree. Routes sit in the wallet's main accounts; Cash out takes back only Bree's share (what it put in, grown by the protocol's own rate since, so principal plus its interest), capped at what's there, and unwinds the route in reverse (withdraw, repay, withdraw) as one transaction, test-run before you sign. NAVI, Suilend and Scallop for now. Volo, Bucket, Typus and AlphaFi have no Cash out, so Bree uses them only alone, when they pay the most; Activity shows an info icon with how to close those.
- **Signing**: `/api/ptb` rebuilds the plan from the server's snapshot and builds one PTB with each protocol's own builder, then simulates it against your wallet. Sign unlocks only after the simulation passes; your wallet (connected through Dynamic) signs, and `/api/execute` submits over Sui gRPC.

## Run it

```bash
cp .env.example .env.local   # all optional for local dev (set NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID to connect a wallet)
npm install
npm run dev                  # live mode: no cards until the first scan (BREE_MODE=demo for sample routes)
npm run typecheck && npm run lint && npm test
```

Trigger a scan locally: `curl -H "Authorization: Bearer $CRON_SECRET" localhost:3000/api/cron/scan`

## Next

- A plugin so other AI apps and personal AI agents can use Bree's routes and build the transaction.
- A Telegram bot.
