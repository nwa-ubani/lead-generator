import { hasPublishedContact } from './contact-integrity.ts';
import { type Env, HttpError } from './types.ts';
import { recommend } from './recommend.ts';
import { listOffers } from './offers.ts';
import { MODES, type Mode, nextAction, modeApproach } from './modes-core.ts';
import { findBudget } from './discovery-core.ts';
import { now } from './util.ts';
import { CATEGORY_LABEL } from './recovery-core.ts';

const FRESH = (days: number) => (days < 0 ? 'Date unknown' : days <= 7 ? 'Fresh (within a week)' : days <= 30 ? 'Recent (within a month)' : days <= 90 ? 'Ageing (1 to 3 months)' : 'Old (over 3 months)');

/**
 * Everything the owner needs to decide what to do with one prospect, with verified facts and inferred opportunities kept apart.
 * Built from stored data only; nothing here is generated or guessed.
 */
export async function dossier(env: Env, id: number) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const md = JSON.parse(p.mode_data || '{}');
  const mode = (p.discovery_mode || 'explicit') as Mode;
  const [rec, offers] = await Promise.all([recommend(env, p), listOffers(env)]);
  const offer = rec.offer ? offers.find((o) => o.id === rec.offer.id) : undefined;
  const msgs = (await env.DB.prepare('SELECT kind, sequence_no, status, subject, sent_at, scheduled_at, created_at FROM messages WHERE prospect_id=? ORDER BY id').bind(id).all<any>()).results;
  const inbound = (await env.DB.prepare("SELECT occurred_at, classification, snippet FROM mail_events WHERE prospect_id=? AND folder='inbox' ORDER BY occurred_at DESC LIMIT 5").bind(id).all<any>()).results;
  const sentCount = msgs.filter((m) => m.status === 'sent').length;
  const sup = p.contact_email ? await env.DB.prepare('SELECT reason FROM suppressions WHERE value IN (?,?)').bind(p.contact_email.toLowerCase(), '@' + p.contact_email.split('@')[1]?.toLowerCase()).first<any>() : null;
  const facts: { claim: string; source: string }[] = JSON.parse(p.facts), inferences: { claim: string; basis: string }[] = JSON.parse(p.assumptions);
  const signals: { type: string; quote: string }[] = JSON.parse(p.intent_signals);
  const bud = findBudget(p.evidence);
  const age = p.published_at ? Math.round((now() - new Date(p.published_at).getTime() / 1000) / 86400) : -1;
  const sourceKind = /^zoho-mail:/.test(p.source_url) ? 'Your Zoho mailbox' : mode === 'problem' ? 'Public discussion' : mode === 'trigger' ? 'News article' : mode === 'opportunity' ? 'Their own website' : /linkedin|indeed|jobberman|myjobmag|remote/.test(p.source_url) ? 'Job or listing site' : 'Web page';
  const track = p.track as string;
  const label = track === 'explicit' ? `Explicit buying intent ${p.intent_score}/100` : track === 'inferred' ? `Inferred need ${p.inferred_score}/100 (not a request)` : `Recovered conversation ${p.score}/100`;
  const verifiedContact = hasPublishedContact(p);
  const outreachStatus = ['declined', 'unsubscribed', 'bounced'].includes(p.status) ? p.status : sentCount ? (inbound.length ? 'replied after outreach' : 'contacted') : msgs.some((m) => m.status === 'scheduled') ? 'scheduled' : msgs.some((m) => m.status === 'pending_approval') ? 'drafted, awaiting approval' : p.track === 'recovery' ? 'previous conversation in your mailbox' : 'not contacted';
  return {
    prospect: { id: p.id, company: p.company, status: p.status, mode: { id: mode, label: MODES[mode]?.label ?? mode }, track, scoreLabel: label },
    scores: { explicitIntent: track === 'explicit' ? p.intent_score : null, inferredNeed: track === 'inferred' ? p.inferred_score : null, recovery: track === 'recovery' ? p.score : null, priority: p.priority_score, note: track === 'inferred' ? 'This is an inferred need. It is scored separately and never counted as buying intent.' : track === 'recovery' ? 'This is an existing conversation from your mailbox.' : 'Explicit buying intent: the source contains an actual request or tender.' },
    source: { url: /^https?:/.test(p.source_url) ? p.source_url : '', ref: p.source_url, kind: sourceKind, title: p.source_title, published: p.published_at, ageDays: age },
    evidence: { summary: p.evidence.slice(0, 500), signals, quotes: facts.filter((f) => /^(Source text|A public post|Received|You sent|News article|Observed)/.test(f.claim)).map((f) => f.claim) },
    business: { name: p.company, domain: p.domain, segment: p.segment || 'unknown', country: p.country || 'unknown', website: p.domain ? 'https://' + p.domain : '', summary: md.site?.description || md.site?.title || '', headline: md.site?.h1 || '' },
    targetCustomer: offer?.icp || (p.segment ? `Businesses in ${p.segment}` : 'Not determined'),
    decisionMaker: { verified: p.contact_name || p.contact_role ? { name: p.contact_name, role: p.contact_role } : null, likelyRoles: offer?.decisionMakers ?? [], note: p.contact_name || p.contact_role ? 'Entered by you.' : 'Likely roles come from your offer profile. No named decision-maker has been verified.' },
    contact: { email: p.contact_email, foundAt: p.contact_source_url, verified: verifiedContact, mailDomain: (()=>{try{return JSON.parse(p.research_json||'{}').contact?.mailDomain??null;}catch{return null;}})(), channels: JSON.parse(p.other_channels), note: verifiedContact ? 'Public evidence or your own mailbox. This does not prove deliverability.' : p.discovery_mode === 'problem' ? 'No private contact. The only channel is the public thread.' : 'No verified public contact yet.' },
    offer: rec, budget: { stated: bud.amount, fit: rec.pricing?.budgetFit ?? 'no_budget', note: rec.pricing?.note ?? 'The source states no budget amount.' },
    freshness: { published: p.published_at, ageDays: age, label: FRESH(age), availability: p.availability, note: inferences.find((i) => i.claim.startsWith('Availability'))?.basis ?? '' },
    relevance: [...((JSON.parse(p.offer_match || '[]')[0]?.reasons ?? []) as string[]), ...(md.recovery ? [md.recovery.reason] : []), ...(md.opportunity?.gaps ?? []).map((g: any) => g.label), ...(md.trigger ? [`Event: ${md.trigger.type}`] : [])].slice(0, 8),
    approach: { text: modeApproach(mode, signals.map((s) => s.type)), channel: rec.approach?.channel ?? '', deal: rec.approach?.deal ?? '' },
    nextActions: nextAction({ status: p.status, track, discovery_mode: mode, contact_email: p.contact_email, availability: p.availability, offerName: rec.offer?.name ?? '', mode_data: md, sentCount, inboundCount: inbound.length }),
    previousOutreach: { status: outreachStatus, messages: msgs.map((m) => ({ kind: m.kind, step: m.sequence_no, status: m.status, subject: m.subject, at: m.sent_at || m.scheduled_at || m.created_at })), inboundCount: inbound.length, lastInboundAt: inbound[0]?.occurred_at ?? 0, suppressed: sup?.reason ?? '' },
    recovery: md.recovery ? { ...md.recovery, categoryLabel: CATEGORY_LABEL[md.recovery.category as keyof typeof CATEGORY_LABEL] ?? md.recovery.category } : null,
    verifiedFacts: facts, inferredOpportunities: inferences,
    separation: 'Verified facts were read from the cited source or your mailbox. Inferred opportunities are conclusions the app drew from them; check them before acting.',
  };
}
