// ChatGPT / OpenAI Ads measurement. Pixel ID is public (injected on journey
// pages). The optional Conversions API key stays server-side and is used to
// send the same lead_created event from the backend for more reliable
// attribution (deduped with the browser pixel via the lead id).

import { createHash } from "node:crypto";
import type { StoredLead } from "@/server/store";
import {
  countryFromPhone,
  normalizeEmail,
  normalizePersonName,
  normalizePhone,
  resolvedNameParts,
  stringAnswer,
} from "@/modules/integrations/openaiAdsMatch";

export interface OpenAIAdsConfig {
  pixelId?: string;
  apiKey?: string;
}

const PIXEL_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function openaiAdsConfig(settings: Record<string, unknown> | undefined): OpenAIAdsConfig | null {
  const c = settings?.openaiAds;
  if (!c || typeof c !== "object") return null;
  return c as OpenAIAdsConfig;
}

export function sanitizePixelId(raw: string | undefined): string | undefined {
  const id = raw?.trim();
  if (!id || !PIXEL_ID_RE.test(id)) return undefined;
  return id;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hashedList(value: string | undefined): string[] | undefined {
  return value ? [sha256(value)] : undefined;
}

function publicIp(raw: string | undefined): string | undefined {
  const v = raw?.trim();
  if (!v || v === "127.0.0.1" || v === "::1" || v === "localhost") return undefined;
  if (v.includes(":") || /^\d{1,3}(\.\d{1,3}){3}$/.test(v)) return v;
  return undefined;
}

function compact<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v === undefined || v === null || v === "" || (Array.isArray(v) && v.length === 0)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Best-effort Conversions API post. Requires pixel id + API key. Throws on a
 * non-2xx so the caller can log; never called in a way that blocks lead capture.
 */
export async function forwardLeadToOpenAIAds(
  config: OpenAIAdsConfig,
  lead: StoredLead,
  context: Record<string, string>,
): Promise<void> {
  const pixelId = sanitizePixelId(config.pixelId);
  const apiKey = config.apiKey?.trim();
  if (!pixelId || !apiKey) return;

  const email = normalizeEmail(lead.email || stringAnswer(lead.answers, "email"));
  const phone = normalizePhone(lead.phone || stringAnswer(lead.answers, "phone"));
  const names = resolvedNameParts({
    displayName: lead.displayName,
    firstName: stringAnswer(lead.answers, "first_name", "firstName"),
    lastName: stringAnswer(lead.answers, "last_name", "lastName"),
  });
  const first = normalizePersonName(names.first);
  const last = normalizePersonName(names.last);
  const country = countryFromPhone(phone);
  const sourceUrl = context.pageUrl || context.landingPage || "";

  const user = compact({
    obref: context.openaiObref,
    emails_sha256: hashedList(email),
    phone_numbers_sha256: hashedList(phone),
    external_ids_sha256: hashedList(lead.id),
    first_names_sha256: hashedList(first),
    last_names_sha256: hashedList(last),
    countries: country ? [country] : undefined,
    ip_address: publicIp(context.clientIp),
    user_agent: context.userAgent,
  });

  const event = compact({
    id: lead.id,
    type: "lead_created",
    timestamp_ms: Date.now(),
    oppref: context.oppref,
    source_url: sourceUrl || undefined,
    action_source: "web",
    user: Object.keys(user).length ? user : undefined,
    data: { type: "customer_action" },
  });

  const res = await fetch(`https://bzr.openai.com/v1/events?pid=${encodeURIComponent(pixelId)}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      validate_only: false,
      integration_source: "intake_engine",
      events: [event],
    }),
  });
  if (!res.ok) {
    const respBody = (await res.text().catch(() => "")).slice(0, 300);
    console.error(
      "[openai-ads] request rejected",
      JSON.stringify({ status: res.status, pixelId, eventId: lead.id, response: respBody }),
    );
    throw new Error(`OpenAI Ads returned ${res.status}. ${respBody}`.trim());
  }
}
