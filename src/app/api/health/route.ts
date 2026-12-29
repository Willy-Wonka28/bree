import { readSnapshot } from "@/server/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const snapshot = await readSnapshot();
  const ageMinutes = Math.round((Date.now() - new Date(snapshot.generatedAt).getTime()) / 60_000);
  return Response.json({
    ok: true,
    sample: snapshot.sample,
    snapshotAgeMinutes: snapshot.sample ? null : ageMinutes,
    chat: Boolean(process.env.OPENROUTER_API_KEY?.trim()),
    cron: Boolean(process.env.CRON_SECRET?.trim()),
  });
}
