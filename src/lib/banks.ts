/**
 * Bank directory and account helpers shared by the planner, the server
 * resolver and the UI. Codes follow Paystack's Nigerian bank codes; live mode
 * refreshes the full list from Paystack, while demo mode uses this static set
 * so the happy path works without external keys.
 */

export interface BankInfo {
  name: string;
  code: string;
  /** Short brand mark used by the inline BankLogo badge. */
  logoKey: string;
  color: string;
  aliases: string[];
}

export const BANKS: readonly BankInfo[] = [
  { name: "GTBank", code: "058", logoKey: "GTB", color: "#f97316", aliases: ["gtbank", "gt bank", "gtb", "guaranty trust"] },
  { name: "Access Bank", code: "044", logoKey: "ACC", color: "#f97316", aliases: ["access bank", "access"] },
  { name: "Kuda", code: "50211", logoKey: "KUD", color: "#7c3aed", aliases: ["kuda", "kuda bank"] },
  { name: "Opay", code: "999992", logoKey: "OPY", color: "#16a34a", aliases: ["opay", "opay digital"] },
  { name: "PalmPay", code: "999991", logoKey: "PLM", color: "#16a34a", aliases: ["palmpay", "palm pay"] },
  { name: "Moniepoint MFB", code: "50515", logoKey: "MPT", color: "#2563eb", aliases: ["moniepoint", "moniepoint mfb", "monie point"] },
  { name: "Zenith Bank", code: "057", logoKey: "ZEN", color: "#dc2626", aliases: ["zenith", "zenith bank"] },
  { name: "UBA", code: "033", logoKey: "UBA", color: "#dc2626", aliases: ["uba", "united bank for africa"] },
  { name: "First Bank", code: "011", logoKey: "FBN", color: "#1d4ed8", aliases: ["first bank", "firstbank"] },
  { name: "Fidelity Bank", code: "070", logoKey: "FID", color: "#16a34a", aliases: ["fidelity", "fidelity bank"] },
  { name: "Stanbic IBTC", code: "221", logoKey: "SIB", color: "#1d4ed8", aliases: ["stanbic", "stanbic ibtc", "ibtc"] },
  { name: "Union Bank", code: "032", logoKey: "UNI", color: "#0ea5e9", aliases: ["union bank"] },
  { name: "Wema Bank", code: "035", logoKey: "WEM", color: "#7c3aed", aliases: ["wema", "wema bank", "alat"] },
  { name: "Sterling Bank", code: "232", logoKey: "STE", color: "#dc2626", aliases: ["sterling", "sterling bank"] },
  { name: "FCMB", code: "214", logoKey: "FCM", color: "#7c3aed", aliases: ["fcmb", "first city monument"] },
  { name: "Ecobank", code: "050", logoKey: "ECO", color: "#0ea5e9", aliases: ["ecobank", "eco bank"] },
  { name: "Polaris Bank", code: "076", logoKey: "POL", color: "#7c3aed", aliases: ["polaris", "polaris bank"] },
  { name: "Providus Bank", code: "101", logoKey: "PRO", color: "#0f766e", aliases: ["providus", "providus bank"] },
  { name: "Jaiz Bank", code: "301", logoKey: "JAI", color: "#16a34a", aliases: ["jaiz", "jaiz bank"] },
  { name: "Keystone Bank", code: "082", logoKey: "KEY", color: "#2563eb", aliases: ["keystone", "keystone bank"] },
  { name: "Unity Bank", code: "215", logoKey: "UTY", color: "#16a34a", aliases: ["unity bank"] },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function aliasMatches(text: string, alias: string): boolean {
  const pattern = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(alias)}(?:$|[^a-z0-9])`, "i");
  return pattern.test(text);
}

export function findBankInText(text: string): BankInfo | null {
  for (const bank of BANKS) {
    if (bank.aliases.some((alias) => aliasMatches(text, alias))) return bank;
  }
  return null;
}

export function findBankByName(name: string): BankInfo | null {
  const cleaned = name.trim().toLowerCase();
  if (!cleaned) return null;
  for (const bank of BANKS) {
    if (bank.name.toLowerCase() === cleaned || bank.logoKey.toLowerCase() === cleaned) return bank;
    if (bank.aliases.some((alias) => alias === cleaned || aliasMatches(cleaned, alias))) return bank;
  }
  for (const bank of BANKS) {
    if (cleaned.includes(bank.name.toLowerCase()) || bank.name.toLowerCase().includes(cleaned)) return bank;
  }
  return null;
}

/** Returns the bank display label from free text, or null. */
export function detectBankName(text: string): string | null {
  return findBankInText(text)?.name ?? null;
}

/** Returns the first standalone 10-digit Nigerian account number in the text. */
export function detectAccountNumber(text: string): string | null {
  const match = /(?:^|[^\d.,])(\d{10})(?![\d.,])/.exec(text);
  return match ? match[1] : null;
}

const TRANSFER_INTENT_RE = /\b(send|transfer|pay|wire|remit)\b/i;

export interface TransferRequest {
  accountNumber: string;
  bank: BankInfo;
  /** True when the message also asks to resolve before sending. */
  explicit: boolean;
}

/**
 * Recognizes a send/transfer instruction that names both a 10-digit account
 * number and a bank. Generic cashouts ("send to my bank account") have no
 * account number and stay on the off-ramp path.
 */
export function extractTransferRequest(text: string): TransferRequest | null {
  if (!TRANSFER_INTENT_RE.test(text)) return null;
  const accountNumber = detectAccountNumber(text);
  const bank = findBankInText(text);
  if (!accountNumber || !bank) return null;
  return {
    accountNumber,
    bank,
    explicit: true,
  };
}

const DEMO_NAMES = [
  "CHINEDU OKAFOR",
  "AMAKA NWOSU",
  "TUNDE ADEBAYO",
  "FATIMA BELLO",
  "EMEKA OBI",
  "ZAINAB MUSA",
  "SEYI ADEYEMI",
  "NGOZI EZE",
];

const KNOWN_DEMO_ACCOUNTS: Record<string, string> = {
  "0123456789": "CHINEDU OKAFOR",
  "2233445566": "AMAKA NWOSU",
  "0987654321": "TUNDE ADEBAYO",
};

/**
 * Deterministic demo account-name resolver. Only ever used in demo mode (or
 * when no live Paystack key is configured), and clearly reported as simulated.
 */
export function demoResolveAccountName(accountNumber: string, bankCode = ""): string {
  if (KNOWN_DEMO_ACCOUNTS[accountNumber]) return KNOWN_DEMO_ACCOUNTS[accountNumber];
  let seed = Number.parseInt(bankCode || "7", 10) || 7;
  for (const char of accountNumber) seed = (seed * 31 + char.charCodeAt(0)) % 100_000;
  return DEMO_NAMES[seed % DEMO_NAMES.length];
}
