import "server-only";
import {
  demoResolveAccountName,
  type BankInfo,
} from "@/lib/banks";
import { getBreeMode } from "@/lib/mode";

const PAYSTACK_BASE_URL = (process.env.PAYSTACK_BASE_URL?.trim() || "https://api.paystack.co").replace(/\/$/, "");
const PAYSTACK_SECRET_KEY = process.env.PAYSTACK_SECRET_KEY?.trim() || "";

export interface AccountResolution {
  bankName: string;
  bankCode: string;
  accountName: string;
  /** True only for deterministic demo names, never for live Paystack data. */
  simulated: boolean;
}

export type AccountResolutionResult = AccountResolution | { error: string };

interface PaystackBank {
  name?: string;
  code?: string;
  currency?: string;
}

function normaliseBankName(value: string): string {
  return value
    .toLowerCase()
    .replace(/\b(mfb|microfinance bank|microfinance|bank|plc|limited|nigeria)\b/g, " ")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

let bankListCache: { at: number; banks: PaystackBank[] } | null = null;

async function fetchPaystackBanks(): Promise<PaystackBank[]> {
  if (bankListCache && Date.now() - bankListCache.at < 24 * 60 * 60 * 1000) {
    return bankListCache.banks;
  }
  const res = await fetch(`${PAYSTACK_BASE_URL}/bank?currency=NGN&country=nigeria`, {
    headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`Paystack bank list failed (${res.status}).`);
  const payload = (await res.json()) as { status?: boolean; data?: PaystackBank[] };
  if (!payload.status || !Array.isArray(payload.data)) {
    throw new Error("Paystack bank list returned an unexpected response.");
  }
  const banks = payload.data.filter((bank) => bank.code && bank.name);
  bankListCache = { at: Date.now(), banks };
  return banks;
}

function matchPaystackBank(staticBank: BankInfo, banks: PaystackBank[]): PaystackBank | null {
  const wanted = normaliseBankName(staticBank.name);
  const aliasWanted = staticBank.aliases.map(normaliseBankName).filter(Boolean);
  for (const bank of banks) {
    const candidate = normaliseBankName(bank.name ?? "");
    if (!candidate) continue;
    if (candidate === wanted || aliasWanted.includes(candidate)) return bank;
    if (candidate.includes(wanted) || wanted.includes(candidate)) return bank;
  }
  for (const bank of banks) {
    const candidate = normaliseBankName(bank.name ?? "");
    if (aliasWanted.some((alias) => alias.length > 2 && candidate.includes(alias))) return bank;
  }
  return null;
}

async function resolveLiveAccount(
  accountNumber: string,
  bank: BankInfo,
): Promise<AccountResolutionResult> {
  let matched: PaystackBank | null = null;
  try {
    const banks = await fetchPaystackBanks();
    matched = matchPaystackBank(bank, banks);
  } catch {
    // If the bank list is unavailable we can still try the known bank code.
    matched = { name: bank.name, code: bank.code };
  }
  if (!matched?.code) {
    return { error: `I could not find ${bank.name} in the Paystack bank list. Check the bank name and try again.` };
  }

  try {
    const url = new URL(`${PAYSTACK_BASE_URL}/bank/resolve`);
    url.searchParams.set("account_number", accountNumber);
    url.searchParams.set("bank_code", matched.code);
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${PAYSTACK_SECRET_KEY}` },
      cache: "no-store",
    });
    const payload = (await res.json().catch(() => ({}))) as {
      status?: boolean;
      message?: string;
      data?: { account_name?: string; account_number?: string; bank_id?: number };
    };
          if (!res.ok || !payload.status || !payload.data?.account_name) {
        console.error(
          JSON.stringify({
            level: "warn",
            provider: "paystack",
            event: "account_resolve_failed",
            status: res.status,
            accountNumber,
            bankCode: matched.code,
          }),
        );
        return {
          error: `I couldn't resolve account ${accountNumber} at ${matched.name ?? bank.name}. Double-check the number and bank, then try again.`,
        };
      }
    return {
      bankName: matched.name ?? bank.name,
      bankCode: matched.code,
      accountName: payload.data.account_name,
      simulated: false,
    };
  } catch {
    return {
      error: "I couldn't reach the bank-account lookup service right now. Nothing was sent. Please try again in a moment.",
    };
  }
}

/**
 * Resolves a 10-digit account number to a holder name. Live mode calls
 * Paystack and never invents a name on failure; demo mode uses a labelled
 * deterministic name so the flow can be reviewed offline.
 */
export async function resolveBankAccount(
  accountNumber: string,
  bank: BankInfo,
): Promise<AccountResolutionResult> {
  if (!/^\d{10}$/.test(accountNumber)) {
    return { error: "A Nigerian account number should be 10 digits. Please check it and try again." };
  }
  if (getBreeMode() === "demo") {
    return {
      bankName: bank.name,
      bankCode: bank.code,
      accountName: demoResolveAccountName(accountNumber, bank.code),
      simulated: true,
    };
  }
  if (!PAYSTACK_SECRET_KEY) {
    return {
      error:
        "Bank-account lookup is not configured yet. Add PAYSTACK_SECRET_KEY on the server, then try again. Nothing was sent.",
    };
  }
  return resolveLiveAccount(accountNumber, bank);
}
