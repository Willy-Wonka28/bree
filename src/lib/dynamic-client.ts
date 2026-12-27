import type { DynamicClient } from "@dynamic-labs-sdk/client";
import { createDynamicClient, initializeClient } from "@dynamic-labs-sdk/client";
import { addSuiExtension } from "@dynamic-labs-sdk/sui";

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
 * Creates one Dynamic client, attaches the Sui extension (Wallet Standard plus
 * the Dynamic WaaS embedded wallet), then initializes it. A failed attempt is
 * cleared so the retry button can start fresh.
 */
export function getDynamicClient(): Promise<DynamicClient> {
  const environmentId = getDynamicEnvironmentId();
  if (!environmentId) {
    return Promise.reject(new Error("NEXT_PUBLIC_DYNAMIC_ENVIRONMENT_ID is not set."));
  }
  if (!clientPromise) {
    clientPromise = (async () => {
      const client = createDynamicClient({ environmentId, autoInitialize: false });
      addSuiExtension(client);
      await initializeClient(client);
      return client;
    })().catch((error: unknown) => {
      clientPromise = null;
      throw error;
    });
  }
  return clientPromise;
}
