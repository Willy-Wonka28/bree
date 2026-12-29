import { readSnapshot } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The cached route snapshot the cards and chat read. */
export async function GET() {
  const snapshot = await readSnapshot();
  return Response.json(snapshot, {
    headers: { "Cache-Control": "public, s-maxage=60, stale-while-revalidate=300" },
  });
}
