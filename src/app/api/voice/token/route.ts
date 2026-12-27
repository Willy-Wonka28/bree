import { randomUUID } from "node:crypto";
import { AccessToken } from "livekit-server-sdk";
import { NextResponse } from "next/server";
import { authenticateRequest, AuthError } from "@/server/auth";

export async function POST(request: Request) {
  try {
    const user = await authenticateRequest(request);

    const url = process.env.LIVEKIT_URL?.trim();
    const apiKey = process.env.LIVEKIT_API_KEY?.trim();
    const apiSecret = process.env.LIVEKIT_API_SECRET?.trim();
    if (!url || !apiKey || !apiSecret) {
      return NextResponse.json(
        { error: "Voice notes are not configured. Add LIVEKIT_URL, LIVEKIT_API_KEY and LIVEKIT_API_SECRET." },
        { status: 503 },
      );
    }

    const room = `bree-voice-${randomUUID()}`;
    const identity = `user-${randomUUID()}`;
    const token = new AccessToken(apiKey, apiSecret, {
      identity,
      name: user.email,
      ttl: "15m",
    });
    token.addGrant({
      roomJoin: true,
      room,
      canPublish: true,
      canSubscribe: false,
      canPublishData: true,
    });

    return NextResponse.json({ url, token: await token.toJwt(), room });
  } catch (error) {
    if (error instanceof AuthError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    const message = error instanceof Error ? error.message : "Could not start a voice session.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
