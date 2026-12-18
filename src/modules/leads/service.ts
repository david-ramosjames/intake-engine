// Lead intake service. Server-authoritative: it re-scores and re-qualifies the
// submitted answers (never trusting the client) and persists the lead via the
// store. Automations (LEAD_COMPLETED) would be triggered here — wired as a TODO
// to the Automation Engine.

import { extractContact, scoreLead, type Answers } from "@/modules/journeys/runtime/engine";
import { deriveAttribution } from "@/modules/leads/attribution";
import { answersIndicateReferral, MORE_DETAIL_KEY } from "@/modules/leads/answers";
import { outcomeForPageType, type PageType } from "@/modules/journeys/domain/schema";
import { runLeadAutomations, postSlackMoreDetail } from "@/modules/automations/run";
import { callRailConfig, forwardLeadToCallRail } from "@/modules/integrations/callrail";
import { openaiAdsConfig, forwardLeadToOpenAIAds } from "@/modules/integrations/openaiAds";
import { readBlockedLeads, submissionIsBlocked } from "@/modules/settings/blockedLeads";
import { store, type LeadOutcome, type StoredJourney, type StoredLead } from "@/server/store";

export interface SubmitResult {
  leadId: string;
  score: number;
  qualified: boolean;
  outcome: LeadOutcome;
  /** Spam on the block list: thank-you only. No lead, analytics conversion, or CallRail. */
  blocked?: boolean;
}

export interface Attribution {
  source?: string;
  campaign?: string;
  medium?: string;
}

export async function submitLead(
  journey: StoredJourney,
  answers: Answers,
  attribution: Attribution = {},
  endingType?: string,
  context: Record<string, string> = {},
): Promise<SubmitResult> {
  const def = journey.definition;
  const { score, qualified } = scoreLead(def, answers);
  const contact = extractContact(def, answers);
  const settings = await store.getOrgSettings(journey.orgId);

  // Spam on the block list still sees thank-you, but is not a lead: no row,
  // no analytics conversion, no Slack, no CallRail, no ads.
  if (submissionIsBlocked(readBlockedLeads(settings), contact, answers)) {
    console.warn("[leads] blocked contact — skip create and CallRail", {
      orgId: journey.orgId,
      slug: journey.slug,
      name: contact.displayName ?? "",
      email: contact.email ?? "",
      phone: contact.phone ?? "",
    });
    return { leadId: "", score, qualified: false, outcome: "lead", blocked: true };
  }

  // A referral is a *successful* referral only: the visitor chose the affirmative
  // answer on a "Want a referral?" question (an option flagged markReferral), or
  // the flow reached a referral-type ending. A "No" answer is never a referral.
  const byEnding = endingType ? outcomeForPageType(endingType as PageType) : null;
  const referral = byEnding === "referral" || answersIndicateReferral(def, answers);
  // Outcome precedence: a successful referral wins; then the ending the flow
  // reached; otherwise fall back to score/qualification (lead vs declined).
  const outcome: LeadOutcome = referral ? "referral" : (byEnding ?? (qualified ? "lead" : "declined"));

  // Resolve source/medium/campaign: explicit UTMs win, else infer from click
  // ids (gclid/gbraid → Google Ads) and referrer so paid/organic traffic isn't
  // logged as "direct".
  const derived = deriveAttribution(attribution, context);

  // Finishing on (or heading into) a Sign step — SMS follow-up should wait for
  // "Contract sent" rather than firing on this first Slack post alone.
  const contractPath = endingType === "sign" || context.contractPath === "1";
  const { clientIp, ...contextWithoutIp } = context;
  const leadContext = {
    ...contextWithoutIp,
    ...(contractPath ? { contractPath: "1" } : {}),
  };

  const lead = await store.createLead({
    orgId: journey.orgId,
    journeyId: journey.id,
    journeySlug: journey.slug,
    outcome,
    qualified: outcome === "lead",
    referral: outcome === "referral",
    score,
    answers,
    context: leadContext,
    displayName: contact.displayName,
    email: contact.email,
    phone: contact.phone,
    source: derived.source,
    campaign: derived.campaign,
    medium: derived.medium,
  });

  // Fire the org's automations for this completed lead (email / Slack). Awaited
  // so it runs before the serverless function returns, but wrapped so a failure
  // never affects the lead submission.
  try {
    const slackMeta = await runLeadAutomations(journey, lead);
    if (slackMeta.slackTs) {
      await store.updateLead(journey.orgId, lead.id, {
        answers: lead.answers,
        context: {
          ...lead.context,
          slackTs: slackMeta.slackTs,
          ...(slackMeta.slackChannel ? { slackChannel: slackMeta.slackChannel } : {}),
        },
      });
    }
  } catch (e) {
    console.error("[automation] runLeadAutomations threw", e);
  }

  // Forward to CallRail as a form submission (attribution for Google Ads), when
  // the org has configured the integration. Best-effort.
  try {
    const cfg = callRailConfig(settings);
    if (cfg) await forwardLeadToCallRail(cfg, lead, context);
  } catch (e) {
    console.error("[callrail] forward failed", e);
  }

  // ChatGPT Ads Conversions API (same lead_created event the browser pixel
  // sends, keyed by lead id so OpenAI can dedupe). Best-effort.
  try {
    const cfg = openaiAdsConfig(settings);
    if (cfg) await forwardLeadToOpenAIAds(cfg, lead, { ...context, ...(clientIp ? { clientIp } : {}) });
  } catch (e) {
    console.error("[openai-ads] forward failed", e);
  }

  return { leadId: lead.id, score, qualified: outcome === "lead", outcome };
}

// Enrich an already-submitted lead with the answers gathered after it was first
// recorded (e.g. the lead fired at a mid-flow conversion point, then the visitor
// answered more qualifying questions). Re-scores and fills in any contact info
// captured later. Also promotes the lead to a referral if it later passed
// through a referral screen — re-running automations (Slack/email) so the team
// sees the corrected classification. Never re-forwards CallRail.
export async function enrichLead(
  journey: StoredJourney,
  leadId: string,
  answers: Answers,
  context: Record<string, string> = {},
  endingType?: string,
): Promise<boolean> {
  const def = journey.definition;
  const { score } = scoreLead(def, answers);
  const contact = extractContact(def, answers);
  const settings = await store.getOrgSettings(journey.orgId);
  if (submissionIsBlocked(readBlockedLeads(settings), contact, answers)) {
    console.warn("[leads] blocked contact on enrich — delete lead, skip CallRail", {
      orgId: journey.orgId,
      leadId,
    });
    await store.deleteLead(journey.orgId, leadId);
    return true;
  }
  const current = await store.getLead(journey.orgId, leadId);
  // Promote to a referral if the fuller answers now include the affirmative
  // referral choice — but never downgrade one already recorded as a referral.
  const byEnding = endingType ? outcomeForPageType(endingType as PageType) : null;
  const becomesReferral =
    current?.outcome !== "referral" && (byEnding === "referral" || answersIndicateReferral(def, answers));
  const updated = await store.updateLead(journey.orgId, leadId, {
    answers,
    score,
    displayName: contact.displayName,
    email: contact.email,
    phone: contact.phone,
    context: Object.keys(context).length ? context : undefined,
    outcome: becomesReferral ? "referral" : undefined,
  });
  if (updated && becomesReferral) {
    try {
      await runLeadAutomations(journey, updated);
    } catch (e) {
      console.error("[automation] enrich re-notify threw", e);
    }
  }
  return Boolean(updated);
}

/** Save optional extra details written on the success screen. Slack-threads when possible. */
export async function addLeadMoreDetail(
  journey: StoredJourney,
  leadId: string,
  extraDetail: string,
): Promise<boolean> {
  const text = extraDetail.trim();
  if (!text) return false;
  const current = await store.getLead(journey.orgId, leadId);
  if (!current) return false;
  const prev =
    typeof current.answers?.[MORE_DETAIL_KEY] === "string" ? String(current.answers[MORE_DETAIL_KEY]).trim() : "";
  const merged = prev ? `${prev}\n\n${text}` : text;
  const updated = await store.updateLead(journey.orgId, leadId, {
    answers: { ...current.answers, [MORE_DETAIL_KEY]: merged },
    context: current.context,
  });
  if (!updated) return false;
  try {
    await postSlackMoreDetail(journey, updated, text);
  } catch (e) {
    console.error("[automation] more-detail Slack threw", e);
  }
  return true;
}

/** Promote a stored lead to referral when its answers say they wanted one. No Slack re-fire. */
export async function retagLeadIfReferral(
  orgId: string,
  lead: StoredLead,
  def: StoredJourney["definition"] | undefined,
): Promise<StoredLead> {
  if (lead.outcome === "referral") return lead;
  if (!answersIndicateReferral(def, lead.answers)) return lead;
  return (
    (await store.updateLead(orgId, lead.id, { answers: lead.answers, outcome: "referral" })) ?? lead
  );
}

/** Fix leads that took the referral path but were stored as a regular lead. */
export async function retagReferralLeads(orgId: string, leads: StoredLead[]): Promise<StoredLead[]> {
  const journeys = await store.listJourneys(orgId);
  const defBySlug = new Map(journeys.map((j) => [j.slug, j.definition]));
  return Promise.all(leads.map((lead) => retagLeadIfReferral(orgId, lead, defBySlug.get(lead.journeySlug))));
}
