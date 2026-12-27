import "server-only";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { getBreeMode, type BreeMode } from "@/lib/mode";

export interface AuthenticatedUser {
  userId: string;
  email: string;
  walletAddress: string;
  mode: BreeMode;
}

export class AuthError extends Error {
  status: number;
  constructor(message: string, status = 401) {
    super(message);
    this.status = status;
  }
}

let cachedJwks: { envId: string; set: ReturnType<typeof createRemoteJWKSet> } | null = null;

function getJwks(envId: string) {
  if (!cachedJwks || cachedJwks.envId !== envId) {
    const url = new URL(`https://app.dynamicauth.com/api/v0/sdk/${envId}/.well-known/jwks`);
    cachedJwks = { envId, set: createRemoteJWKSet(url) };
  }
  return cachedJwks.set;
}

export async function authenticateRequest(request: Request): Promise<AuthenticatedUser> {
  const mode = getBreeMode();

  if (mode === "demo") {
    const demoUser = request.headers.get("x-bree-demo-user")?.trim();
    if (!demoUser) {
      throw new AuthError("Sign in to continue.", 401);
    }
    const walletAddress = request.headers.get("x-bree-wallet")?.trim() || `0x${"0b2e".repeat(16)}`;
    return {
      userId: `demo:${demoUser}`,
      email: demoUser,
      walletAddress,
      mode: "demo",
    };
  }

  const envId = process.env.NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID?.trim();
  if (!envId) {
    throw new AuthError("Dynamic environment ID is not configured.", 500);
  }

  const authHeader = request.headers.get("authorization") ?? "";
  const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
  if (!token) {
    throw new AuthError("Missing bearer token.", 401);
  }

  try {
    const { payload } = await jwtVerify(token, getJwks(envId));
    const sub = typeof payload.sub === "string" ? payload.sub : "";
    if (!sub) {
      throw new AuthError("Invalid session token.", 401);
    }
    // Dynamic's server guide requires the full sign-in scope (user:basic).
    const scope = typeof payload.scope === "string" ? payload.scope.split(/\s+/) : [];
    if (!scope.includes("user:basic")) {
      throw new AuthError("Session token does not include full sign-in scope.", 401);
    }
    const tokenEnv = typeof payload.environment_id === "string" ? payload.environment_id : "";
    if (tokenEnv && tokenEnv !== envId) {
      throw new AuthError("Session token belongs to a different Dynamic environment.", 401);
    }
    const email = typeof payload.email === "string" ? payload.email : "user@bree.money";
    const credentials = Array.isArray(payload.verified_credentials)
      ? (payload.verified_credentials as Array<{ address?: string; chain?: string }>)
      : [];
    const suiCred = credentials.find((c) => typeof c.chain === "string" && c.chain.toLowerCase().includes("sui"));
    const headerWallet = request.headers.get("x-bree-wallet")?.trim() ?? "";
    const walletAddress = suiCred?.address || headerWallet;
    if (!walletAddress) {
      throw new AuthError("No Sui wallet associated with this session.", 401);
    }
    return {
      userId: `dyn:${sub}`,
      email,
      walletAddress,
      mode: "live",
    };
  } catch (error) {
    if (error instanceof AuthError) throw error;
    throw new AuthError("Session token could not be verified.", 401);
  }
}
