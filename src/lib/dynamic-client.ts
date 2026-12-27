import type { DynamicClient } from "@dynamic-labs-sdk/client";
import { createDynamicClient, initializeClient } from "@dynamic-labs-sdk/client";

/**
 * Browser-only Dynamic bootstrap. Imported lazily from the client providers so
 * the SDK never evaluates during server rendering.
 */

export function getDynamicEnvironmentId(): string | null {
  const value = process.env.NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID;
  return value && value.trim() ? value.trim() : null;
}

export function isDynamicConfigured(): boolean {
  return getDynamicEnvironmentId() !== null;
}

let clientPromise: Promise<DynamicClient> | null = null;

/**
 * Creates one Dynamic client for Google sign-in and session management, then
 * initializes it. No wallet extension is attached: Bree's Sui wallets live on
 * the server. A failed attempt is cleared so the retry button can start fresh.
 */
export function getDynamicClient(): Promise<DynamicClient> {
  const environmentId = getDynamicEnvironmentId();
  if (!environmentId) {
    return Promise.reject(new Error("NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID is not set."));
  }
  if (!clientPromise) {
    clientPromise = (async () => {
      const client = createDynamicClient({ environmentId, autoInitialize: false });
      await initializeClient(client);
      return client;
    })().catch((error: unknown) => {
      clientPromise = null;
      throw error;
    });
  }
  return clientPromise;
}
