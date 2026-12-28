# Bree (v0)

Bree is a DeFi agent for Nigerians on Sui. She turns idle naira into yield-earning dollars on Sui, routes them to NAVI or Suilend, and cashes out to a Nigerian bank account when you ask. Every money move needs an explicit confirmation first, and Bree tells you when a transaction completes.

We are currently in v0. Demo mode uses sample balances so every screen works without keys. Live mode uses a real Sui wallet, PajCash, Paystack, Dynamic and LiveKit voice notes when their environment variables are set. Live PajCash on-ramp and payouts require KYC to be switched on for the Paj business; Bree gives each user their own verification link and stores their verified customer ID. Live state is kept in a private Vercel Blob store; local demo and dev fall back to JSON files under `.data/users`.

Bree is being built for the CLAY hackathon.

## Future Plans
- Plugin for personal AI agents
- Integration of more protocols e.g cetus and [even cross chain protocols] in a plug and play kinda style
- agentic virtual cards to manage user subscriptions and cross-border payments
- STT hardening