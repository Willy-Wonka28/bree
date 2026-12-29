import { loadActivity, parseAddress } from "@/server/activity/view";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * The routes Bree opened for a wallet, newest first, each checked against
 * the chain: GET /api/activity?address=0x...
 * Anyone can read a wallet's positions on chain; this adds which of them
 * Bree opened and when.
 */
export async function GET(request: Request) {
  const address = parseAddress(new URL(request.url).searchParams.get("address"));
  if (!address) return Response.json({ error: "Bad address." }, { status: 400 });
  try {
    const { routes } = await loadActivity(address);
    return Response.json({ routes }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error(JSON.stringify({ level: "error", event: "activity_failed", error: String(error).slice(0, 300) }));
    return Response.json({ error: "Bree couldn't load your activity just now." }, { status: 502 });
  }
}
