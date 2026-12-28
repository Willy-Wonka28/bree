import crypto from "node:crypto";

/** Stable PajCash externalUserId for a Bree user. Uses the same 32-hex hash as state storage. */
export function pajExternalUserIdFor(userId: string): string {
  const hash = crypto.createHash("sha256").update(userId).digest("hex").slice(0, 32);
  return `bree_${hash}`;
}

/** Recovers the state-file hash from a Paj external id, or null if it is not ours. */
export function userHashFromPajExternalUserId(externalUserId: string): string | null {
  const match = /^bree_([a-f0-9]{32})$/.exec(externalUserId.trim());
  return match ? match[1] : null;
}
