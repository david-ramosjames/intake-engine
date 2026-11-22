"use client";

// Injects a firm's ChatGPT Ads Measurement Pixel on public journey pages.
// Snippet matches the loader used on the firm's other sites (oaiq queue +
// bzrcdn SDK). Pixel ID comes from Settings — not hardcoded.
// page_viewed fires on load; lead_created fires on form complete / Call.
// Hashed email/phone/name are passed on a second init once we have them
// (OpenAI matching is request-scoped on init, not on measure).

import Script from "next/script";
import {
  countryFromPhone,
  normalizeEmail,
  normalizePersonName,
  normalizePhone,
  resolvedNameParts,
  type OpenAIMatchContact,
} from "@/modules/integrations/openaiAdsMatch";

type Oaiq = (...args: unknown[]) => void;

function oaiq(): Oaiq | undefined {
  if (typeof window === "undefined") return undefined;
  const fn = (window as unknown as { oaiq?: Oaiq }).oaiq;
  return typeof fn === "function" ? fn : undefined;
}

async function sha256Hex(value: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function OpenAIAdsPixel({
  pixelId,
  pageId,
  pageName,
}: {
  pixelId?: string;
  pageId?: string;
  pageName?: string;
}) {
  if (!pixelId) return null;
  const contentId = pageId || "journey";
  const contentName = pageName || contentId;
  const debug = process.env.NODE_ENV !== "production";
  return (
    <Script
      id="openai-ads-pixel"
      strategy="afterInteractive"
      dangerouslySetInnerHTML={{
        __html: `!function(w,d,s,u){if(w.oaiq)return;var q=function(){q.q.push(arguments)};q.q=[];w.oaiq=q;var j=d.createElement(s);j.async=1;j.src=u;var f=d.getElementsByTagName(s)[0];f.parentNode.insertBefore(j,f)}(window,document,"script","https://bzrcdn.openai.com/sdk/oaiq.min.js");oaiq("init",{pixelId:${JSON.stringify(pixelId)},debug:${debug ? "true" : "false"}});oaiq("measure","page_viewed",{type:"contents",contents:[{id:${JSON.stringify(contentId)},name:${JSON.stringify(contentName)},content_type:"page"}]});`,
      }}
    />
  );
}

async function identifyOpenAIUser(externalId: string, contact: OpenAIMatchContact): Promise<void> {
  const user: Record<string, string> = {};
  const email = normalizeEmail(contact.email);
  const phone = normalizePhone(contact.phone);
  const names = resolvedNameParts(contact);
  const first = normalizePersonName(names.first);
  const last = normalizePersonName(names.last);
  if (email) user.email_sha256 = await sha256Hex(email);
  if (phone) user.phone_number_sha256 = await sha256Hex(phone);
  if (externalId.trim()) user.external_id_sha256 = await sha256Hex(externalId.trim());
  if (first) user.first_name_sha256 = await sha256Hex(first);
  if (last) user.last_name_sha256 = await sha256Hex(last);
  const country = countryFromPhone(phone);
  if (country) user.country = country;
  if (!Object.keys(user).length) return;
  oaiq()?.("init", { user });
}

/** Fire lead_created when a journey/callback form completes. No-op if the pixel isn't loaded. */
export async function measureOpenAILead(leadId: string, contact?: OpenAIMatchContact): Promise<void> {
  if (!leadId) return;
  try {
    if (contact) await identifyOpenAIUser(leadId, contact);
  } catch {
    /* hashing optional */
  }
  try {
    oaiq()?.("measure", "lead_created", { type: "customer_action" }, { event_id: leadId });
  } catch {
    /* pixel optional */
  }
}

/** Same standard lead_created event as a form complete — ChatGPT Ads can only optimize on standard events. */
export function measureOpenAIPhoneClick(eventId: string): void {
  void measureOpenAILead(eventId);
}
