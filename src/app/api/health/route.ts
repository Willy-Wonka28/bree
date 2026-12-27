import { NextResponse } from "next/server";
import { getBreeMode } from "@/lib/mode";

export async function GET() {
  const mode = getBreeMode();
  return NextResponse.json({ ok: true, mode });
}
