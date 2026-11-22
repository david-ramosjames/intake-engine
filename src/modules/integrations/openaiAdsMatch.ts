// Shared ChatGPT Ads matching helpers (browser pixel + Conversions API).
// Normalize before hashing; never send raw email / phone / name to OpenAI.

export interface OpenAIMatchContact {
  email?: string;
  phone?: string;
  displayName?: string;
  firstName?: string;
  lastName?: string;
}

export function normalizeEmail(raw: string | undefined): string | undefined {
  const v = raw?.trim().toLowerCase();
  return v && v.includes("@") ? v : undefined;
}

/** Digits-only international form (US 10-digit numbers get a leading 1). */
export function normalizePhone(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  let d = raw.replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.length === 10) d = `1${d}`;
  if (d.length < 8 || d.length > 15) return undefined;
  return d;
}

/** Lowercase, strip whitespace + ASCII punctuation; keep non-ASCII (José → josé). */
export function normalizePersonName(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const v = raw
    .trim()
    .toLowerCase()
    .replace(/[\s!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]+/g, "");
  return v || undefined;
}

export function splitDisplayName(raw: string | undefined): { first?: string; last?: string } {
  const parts = (raw ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return {};
  if (parts.length === 1) return { first: parts[0] };
  return { first: parts[0], last: parts.slice(1).join(" ") };
}

export function resolvedNameParts(input: OpenAIMatchContact): { first?: string; last?: string } {
  const first = input.firstName?.trim();
  const last = input.lastName?.trim();
  if (first || last) return { first: first || undefined, last: last || undefined };
  return splitDisplayName(input.displayName);
}

export function countryFromPhone(normalizedDigits: string | undefined): string | undefined {
  if (normalizedDigits?.length === 11 && normalizedDigits.startsWith("1")) return "US";
  return undefined;
}

export function stringAnswer(
  answers: Record<string, unknown> | undefined,
  ...keys: string[]
): string | undefined {
  if (!answers) return undefined;
  for (const k of keys) {
    const v = answers[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return undefined;
}
