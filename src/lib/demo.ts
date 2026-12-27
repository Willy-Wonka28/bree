/**
 * Constants shared by the demo auth provider (browser) and the demo side of the
 * server. In demo mode there is no Dynamic session: the browser keeps a random
 * sandbox id and sends it as `x-bree-demo-user`, and the server namespaces all
 * state by it. Nobody else can read that sandbox without the id.
 */

export const DEMO_AUTH_STORAGE_KEY = "bree.demo.auth.v1";
export const DEMO_UID_STORAGE_KEY = "bree.demo.uid.v1";
export const DEMO_USER_HEADER = "x-bree-demo-user";

/** Obvious placeholder address (0x + 64 hex chars), not a funded or usable Sui account. */
export const DEMO_WALLET_ADDRESS = `0x${"0b2e".repeat(16)}`;

export const DEMO_USER = {
  displayName: "Willy Winka",
  email: "willywinka11@gmail.com",
  initial: "W",
} as const;

const DEMO_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;

export function isValidDemoUserId(value: string | null | undefined): value is string {
  return typeof value === "string" && DEMO_ID_RE.test(value);
}
