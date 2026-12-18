// Starts a contract signing for a "sign" step. Picks the DocuSeal template for
// the current language, then asks Sign Flow to create a pre-filled submission
// (no immediate SMS/email — the visitor signs inline; Sign Flow's reminder
// schedule follows up if they don't). Returns the signing URL to embed.
//
// Connection is configured server-side via env:
//   SIGNFLOW_BASE_URL     e.g. https://ramos-james-law-document.up.railway.app  (Sign Flow, not DocuSeal)
//   SIGNFLOW_INTAKE_TOKEN shared bearer token (must match Sign Flow's SIGNFLOW_INTAKE_TOKEN)

import { NextResponse, type NextRequest } from "next/server";
import { z } from "zod";
import { postSlackContractSent } from "@/modules/automations/run";
import { extractContact } from "@/modules/journeys/runtime/engine";
import { readBlockedLeads, submissionIsBlocked } from "@/modules/settings/blockedLeads";
import { readSigningDefaults } from "@/modules/settings/signingDefaults";
import { getPublishedJourneyCached } from "@/server/journeyCache";
import { store, type StoredJourney } from "@/server/store";
import { resolvePublicOrg } from "@/server/tenant";

export const dynamic = "force-dynamic";

const bodySchema = z.object({
  slug: z.string(),
  pageId: z.string(),
  locale: z.string().optional(),
  answers: z.record(z.unknown()).default({}),
  org: z.string().optional(),
  leadId: z.string().optional(),
});

async function respondWithSigningUrl(
  signingUrl: string,
  opts: { orgId: string; leadId?: string; journey: StoredJourney },
) {
  const { orgId, leadId, journey } = opts;
  if (leadId) {
    try {
      const lead = await store.getLead(orgId, leadId);
      if (lead && lead.context?.contractSent !== "1") {
        await postSlackContractSent(journey, lead);
        await store.updateLead(orgId, lead.id, {
          answers: lead.answers,
          context: { ...lead.context, contractSent: "1" },
        });
      }
    } catch (e) {
      console.error("[sign] Slack contract-sent notify failed", e);
    }
  }
  return NextResponse.json({ ok: true, signingUrl });
}

export async function POST(req: NextRequest) {
  let json: unknown;
  try {
    json = await req.json();
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON." }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(json);
  if (!parsed.success) return NextResponse.json({ ok: false, error: "Invalid request." }, { status: 400 });
  const { slug, pageId, locale = "en", answers, org: orgParam, leadId } = parsed.data;

  const org = await resolvePublicOrg(orgParam);
  if (!org) return NextResponse.json({ ok: false, error: "Unknown tenant." }, { status: 404 });
  const orgId = org.id;
  const journey = await getPublishedJourneyCached(orgId, slug);
  if (!journey) return NextResponse.json({ ok: false, error: "Journey not found." }, { status: 404 });

  const page = journey.definition.pages.find((p) => p.id === pageId && p.type === "sign");
  const signing = page?.signing;
  if (!signing) return NextResponse.json({ ok: false, error: "Not a sign step." }, { status: 400 });

  // Pick the template for the language (contracts differ EN vs ES). The sign
  // step's own IDs win; when blank, fall back to the business-level default
  // contracts set in Settings — so contracts can be managed in one place.
  const isEs = locale.toLowerCase().startsWith("es");
  const settings = await store.getOrgSettings(orgId);
  const defaults = readSigningDefaults(settings);
  const templateIdEn = signing.templateIdEn || defaults.templateIdEn;
  const templateIdEs = signing.templateIdEs || defaults.templateIdEs;
  const templateId = (isEs ? templateIdEs : templateIdEn) || templateIdEn;

  const contactEarly = extractContact(journey.definition, answers);
  if (submissionIsBlocked(readBlockedLeads(settings), contactEarly, answers)) {
    console.warn("[sign] blocked contact — skip contract", {
      slug,
      pageId,
      name: contactEarly.displayName ?? "",
      email: contactEarly.email ?? "",
      phone: contactEarly.phone ?? "",
    });
    // Same Sign screen, no Sign Flow, Slack, or signing URL.
    return NextResponse.json({ ok: true });
  }

  // No template configured → fall back to the static link, if any.
  const base = process.env.SIGNFLOW_BASE_URL?.trim().replace(/\/+$/, "");
  const token = process.env.SIGNFLOW_INTAKE_TOKEN?.trim();
  const slackOpts = { orgId, leadId, journey };

  if (!templateId || !base || !token) {
    if (signing.url) return respondWithSigningUrl(signing.url, slackOpts);
    console.error("[sign] not configured", {
      slug,
      pageId,
      locale,
      hasTemplateId: Boolean(templateId),
      hasBaseUrl: Boolean(base),
      hasToken: Boolean(token),
      hasStaticUrl: Boolean(signing.url),
    });
    return NextResponse.json({ ok: false, error: "Signing isn’t configured." }, { status: 400 });
  }

  const contact = contactEarly;

  // Date of loss for the contract — a Date field answer (yyyy-MM-dd). Use the
  // configured key, else auto-detect the first Date question in the journey.
  const dateKey =
    signing.dateOfLossKey ||
    journey.definition.pages.flatMap((p) => p.components).find((c) => c.type === "date" && c.key)?.key;
  const dolValue = dateKey ? answers[dateKey] : undefined;
  const dateOfLoss = typeof dolValue === "string" && dolValue.trim() ? dolValue.trim() : null;

  try {
    const res = await fetch(`${base}/api/intake`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({
        clientName: contact.displayName ?? "",
        phone: contact.phone ?? null,
        email: contact.email ?? null,
        language: isEs ? "es" : "en",
        templateId,
        dateOfLoss,
        source: `intake:${slug}`,
        sendSms: false,
        sendEmail: false,
        reminderEnabled: true,
      }),
    });
    const data = (await res.json().catch(() => ({}))) as { signingUrl?: string; error?: unknown };
    if (!res.ok || !data.signingUrl) {
      const msg = typeof data.error === "string" ? data.error : `Sign Flow returned ${res.status}.`;
      console.error("[sign] Sign Flow rejected", {
        slug,
        pageId,
        templateId,
        status: res.status,
        error: data.error ?? null,
      });
      // Fall back to a static link if provided.
      if (signing.url) return respondWithSigningUrl(signing.url, slackOpts);
      return NextResponse.json({ ok: false, error: msg }, { status: 502 });
    }
    return respondWithSigningUrl(data.signingUrl, slackOpts);
  } catch (e) {
    console.error("[sign] could not reach Sign Flow", {
      slug,
      pageId,
      templateId,
      base,
      error: e instanceof Error ? e.message : String(e),
    });
    if (signing.url) return respondWithSigningUrl(signing.url, slackOpts);
    return NextResponse.json(
      { ok: false, error: e instanceof Error ? e.message : "Could not reach Sign Flow." },
      { status: 502 },
    );
  }
}
