/**
 * Non-semantic literal lexer. It lists complete amount, percentage and account
 * expressions in a raw message. It never decides what the user wants to do.
 */

export interface LexedAmount {
  sourceText: string;
  start: number;
  end: number;
  currency: "NGN" | "USD" | null;
  minorUnits: number;
}

export interface LexedPercent {
  sourceText: string;
  start: number;
  end: number;
  value: number;
}

export interface LexedAccount {
  sourceText: string;
  start: number;
  end: number;
  digits: string;
}

const MULTIPLIERS: Record<string, number> = {
  k: 1_000,
  thousand: 1_000,
  m: 1_000_000,
  million: 1_000_000,
  bn: 1_000_000_000,
  billion: 1_000_000_000,
};

const WORD_DIGITS: Record<string, number> = {
  zero: 0,
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
  thirty: 30,
  forty: 40,
  fifty: 50,
  sixty: 60,
  seventy: 70,
  eighty: 80,
  ninety: 90,
};
const WORD_SCALES: Record<string, number> = { hundred: 100, thousand: 1_000, million: 1_000_000 };
const WORD_LIST = [...Object.keys(WORD_DIGITS), ...Object.keys(WORD_SCALES)];
const WORD_CORE = `(?:${WORD_LIST.join("|")})(?:[\\s-]+(?:and[\\s-]+)?(?:${WORD_LIST.join("|")}))*`;

function parseNumberWords(phrase: string): number | null {
  const tokens = phrase
    .toLowerCase()
    .replace(/-/g, " ")
    .split(/\s+/)
    .filter((token) => token && token !== "and");
  if (tokens.length === 0) return null;
  let total = 0;
  let current = 0;
  for (const token of tokens) {
    if (token in WORD_DIGITS) {
      current += WORD_DIGITS[token];
    } else if (token === "hundred") {
      current = (current || 1) * 100;
    } else if (token === "thousand" || token === "million") {
      total += (current || 1) * WORD_SCALES[token];
      current = 0;
    } else {
      return null;
    }
  }
  return total + current;
}

function toMinorUnits(amount: number): number | null {
  if (!Number.isFinite(amount) || amount <= 0) return null;
  const minor = Math.round(amount * 100);
  return Number.isSafeInteger(minor) && minor > 0 ? minor : null;
}

function parseNumericCore(core: string, multiplier?: string | null): number | null {
  const baseText = core.replace(/[,\s]/g, "");
  const base = Number(baseText);
  if (!Number.isFinite(base)) return null;
  const suffix = multiplier?.toLowerCase() ?? "";
  const factor = suffix ? MULTIPLIERS[suffix] ?? 1 : 1;
  return base * factor;
}

function currencyFromPrefix(prefix: string | undefined): "NGN" | "USD" | null {
  if (!prefix) return null;
  const value = prefix.toLowerCase();
  if (value.includes("$") || value.includes("usd")) return "USD";
  return "NGN";
}

function currencyFromSuffix(suffix: string | undefined): "NGN" | "USD" | null {
  if (!suffix) return null;
  const value = suffix.toLowerCase();
  if (value.includes("usd")) return "USD";
  return "NGN";
}

function combineCurrency(
  prefix: "NGN" | "USD" | null,
  suffix: "NGN" | "USD" | null,
): "NGN" | "USD" | null | "conflict" {
  if (prefix && suffix && prefix !== suffix) return "conflict";
  return prefix ?? suffix ?? null;
}

const NUMERIC_CORE = String.raw`(?:\d{1,3}(?:,\s*\d{3})+|\d+)(?:\.\d+)?(?:\s*(?:k|thousand|m|million|bn|billion))?`;
const CORE = `(?:${NUMERIC_CORE}|${WORD_CORE})`;
const PREFIX = String.raw`(?:₦\s*|ngn\.?\s*|n(?=\s*\d)\s*|\$\s*|usd\s*|usdc\s*|dollars?\s*)`;
const SUFFIX = String.raw`(?:\s*(?:naira|ngn|usd|usdc|dollars?))`;
const AMOUNT_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?<prefix>${PREFIX})?(?<core>${CORE})(?<suffix>${SUFFIX})?(?![\p{L}\p{N}])`,
  "giu",
);

function parseAmountCore(core: string): number | null {
  if (/^\d/.test(core)) {
    const match = /^(.*?)(?:\s*(k|thousand|m|million|bn|billion))?$/i.exec(core.trim());
    if (!match) return null;
    return parseNumericCore(match[1], match[2]);
  }
  // Avoid treating a long spoken digit run (an account number) as an amount.
  const words = core.toLowerCase().split(/[\s-]+/).filter((word) => word && word !== "and");
  if (words.length > 6 && words.every((word) => word in WORD_DIGITS && WORD_DIGITS[word] < 10)) {
    return null;
  }
  return parseNumberWords(core);
}

/** Lists every complete literal amount expression in the message. */
export function lexAmounts(raw: string): LexedAmount[] {
  const results: LexedAmount[] = [];
  AMOUNT_RE.lastIndex = 0;
  for (let match = AMOUNT_RE.exec(raw); match; match = AMOUNT_RE.exec(raw)) {
    const sourceText = match[0];
    const core = match.groups?.core ?? "";
    const amount = parseAmountCore(core);
    if (amount === null) continue;
    const minorUnits = toMinorUnits(amount);
    if (minorUnits === null) continue;
    const currency = combineCurrency(
      currencyFromPrefix(match.groups?.prefix),
      currencyFromSuffix(match.groups?.suffix),
    );
    if (currency === "conflict") continue;
    results.push({
      sourceText,
      start: match.index,
      end: match.index + sourceText.length,
      currency,
      minorUnits,
    });
  }
  return results;
}

const PERCENT_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:(?<number>\d{1,3}(?:\.\d+)?)\s*(?:%|percent|per\s+cent)|(?<half>half)|(?<all>all(?:\s+of)?(?:\s+(?:it|my funds|my usdc))?))(?![\p{L}\p{N}])`,
  "giu",
);

export function lexPercentages(raw: string): LexedPercent[] {
  const results: LexedPercent[] = [];
  PERCENT_RE.lastIndex = 0;
  for (let match = PERCENT_RE.exec(raw); match; match = PERCENT_RE.exec(raw)) {
    const sourceText = match[0];
    const value = match.groups?.number
      ? Number(match.groups.number)
      : match.groups?.half
        ? 50
        : 100;
    if (!Number.isFinite(value)) continue;
    results.push({
      sourceText,
      start: match.index,
      end: match.index + sourceText.length,
      value,
    });
  }
  return results;
}

const SPOKEN_DIGITS: Record<string, string> = {
  zero: "0",
  oh: "0",
  o: "0",
  one: "1",
  two: "2",
  three: "3",
  four: "4",
  five: "5",
  six: "6",
  seven: "7",
  eight: "8",
  nine: "9",
};

const SPOKEN_DIGIT_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine)(?:[\s-]+(?:zero|oh|o|one|two|three|four|five|six|seven|eight|nine)){9,}(?![\p{L}\p{N}])`,
  "giu",
);
const PLAIN_DIGITS_RE = /(?<![\d.,])\d{10}(?![\d.,])/g;

export function lexAccountNumbers(raw: string): LexedAccount[] {
  const results: LexedAccount[] = [];
  PLAIN_DIGITS_RE.lastIndex = 0;
  for (let match = PLAIN_DIGITS_RE.exec(raw); match; match = PLAIN_DIGITS_RE.exec(raw)) {
    results.push({
      sourceText: match[0],
      start: match.index,
      end: match.index + match[0].length,
      digits: match[0],
    });
  }
  SPOKEN_DIGIT_RE.lastIndex = 0;
  for (let match = SPOKEN_DIGIT_RE.exec(raw); match; match = SPOKEN_DIGIT_RE.exec(raw)) {
    const sourceText = match[0];
    const digits = sourceText
      .toLowerCase()
      .split(/[\s-]+/)
      .map((word) => SPOKEN_DIGITS[word] ?? "")
      .join("");
    if (digits.length === 10) {
      results.push({
        sourceText,
        start: match.index,
        end: match.index + sourceText.length,
        digits,
      });
    }
  }
  return results;
}

export function hasExactSourceSpan(raw: string, sourceText: string): boolean {
  if (!sourceText || !raw.includes(sourceText)) return false;
  const index = raw.indexOf(sourceText);
  if (index === -1) return false;
  const before = index > 0 ? raw[index - 1] : "";
  const afterIndex = index + sourceText.length;
  const after = afterIndex < raw.length ? raw[afterIndex] : "";
  // A partial amount like "20" inside "20, 000" is not a complete literal.
  if (/[\p{L}\p{N}]/u.test(before) || /[\p{L}\p{N}]/u.test(after)) return false;
  return true;
}
