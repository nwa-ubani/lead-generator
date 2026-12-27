// Hard eligibility, separate scoring dimensions and queue assignment. Pure functions.
import { type Classification, type Geo, type Employment, type Pay, type Identity, type Availability, OPPORTUNITY_CLASSES, compatibleRegions, CLASS_LABEL, isThirdPartyHost } from './classify.ts';

export type Queue = 'rejected' | 'research' | 'qualified' | 'contactable' | 'outreach_ready';
/** The older status column still drives drafting and filters, so it follows the queue. */
export const statusFor = (queue: Queue, stage: string) => queue === 'rejected' ? 'rejected' : queue === 'research' ? (stage === 'contact' ? 'needs_contact' : 'discovered') : queue === 'qualified' ? 'needs_contact' : 'qualified';
export const QUEUE_LABEL: Record<Queue, string> = { rejected: 'Rejected', research: 'Research queue', qualified: 'Qualified', contactable: 'Contactable', outreach_ready: 'Outreach ready' };

export type ContactRoute = 'published_email' | 'application_form' | 'contact_page' | 'professional_profile' | 'apply_via_source' | 'guessed_email' | 'none';
export const ROUTE_LABEL: Record<ContactRoute, string> = { published_email: 'Published business email', application_form: 'Application form', contact_page: 'Contact page', professional_profile: 'Professional profile', apply_via_source: 'Apply through the listing', guessed_email: 'Guessed email (not verified)', none: 'No contact route yet' };
/** Only these routes justify an email draft. A form or listing is a different action and never becomes an email. */
export const EMAIL_ROUTES = new Set<ContactRoute>(['published_email']);

export interface Seller {
  country: string;            // ISO code of the seller, e.g. NG
  minDealValueUsd: number;    // 0 = no minimum
  excludeTerms: string[];
  excludeDomains: string[];
  skills: string[];           // offer service words, used only for a sanity check
  allowFullTime: boolean;
}
export interface Facts {
  cls: Classification; geo: Geo; employment: Employment; pay: Pay; identity: Identity; availability: Availability;
  host: string; text: string; relevance: number; offerName: string; requestQuote: string; hasEmail: boolean; contactRoute: ContactRoute; researched: boolean;
  track: string; sourceVerification?: 'open'|'closed'|'unverified';
}
export interface Decision {
  queue: Queue; eligible: 'yes' | 'no' | 'check'; stage: 'classification' | 'eligibility' | 'identity' | 'qualification' | 'research' | 'contact';
  reasons: string[]; next: string;
  dims: { relevance: number; intent: number; commercial: number; confidence: number };
}

const USD_RATE: Record<string, number> = { USD: 1, GBP: 1.27, EUR: 1.08, NGN: 0.00065, CAD: 0.73, AUD: 0.65 };
export const toUsd = (n: number, cur: string) => n * (USD_RATE[cur] ?? 1);

export function evaluate(f: Facts, s: Seller): Decision {
  const reasons: string[] = []; const rej = (stage: Decision['stage'], why: string): Decision => ({ queue: 'rejected', eligible: 'no', stage, reasons: [why, ...reasons], next: 'Nothing to do. The original source is kept as evidence.', dims: dims(f, 0) });
  // 1. classification: only buyer-side classes can become prospects
  if (!OPPORTUNITY_CLASSES.has(f.cls.cls)) return rej('classification', `${CLASS_LABEL[f.cls.cls]}: ${f.cls.reasons[0] ?? 'not a buyer'}`);
  // 2. hard eligibility. These run before any score is considered.
  const mine = compatibleRegions(s.country);
  const job = f.track !== 'inferred'; // geography, employment and availability describe a job or request, not an inferred company need
  if (job && f.geo.regions.length && (f.geo.status === 'strict' || f.geo.status === 'stated')) {
    const ok = f.geo.regions.some((r) => mine.has(r));
    if (!ok) return rej('eligibility', `Location restriction (${f.geo.evidence || f.geo.regions.join(', ')}). The supplier must be in ${f.geo.regions.join('/')}, and you are in ${s.country}.`);
  }
  if (job && f.geo.status === 'onsite') return rej('eligibility', `On-site or hybrid work (${f.geo.evidence}). You cannot deliver this from ${s.country}.`);
  if (job && f.employment.type === 'full_time' && !s.allowFullTime) return rej('eligibility', `Full-time employment (${f.employment.evidence}), not a freelance or commercial purchase.`);
  if (job && f.employment.type === 'part_time' && /employee|salary/i.test(f.text) && !/freelanc|contract/i.test(f.text)) return rej('eligibility', 'Part-time employment, not a freelance or commercial purchase.');
  if (job && f.availability.status === 'closed') return rej('eligibility', f.availability.basis);
  if (job && f.availability.status === 'stale') return rej('eligibility', f.availability.basis);
  if (s.minDealValueUsd > 0 && f.pay.totalMax > 0) { const usd = toUsd(f.pay.totalMax, f.pay.currency); if (usd < s.minDealValueUsd) return rej('eligibility', `The stated budget (about $${Math.round(usd)}) is below your minimum deal value of $${s.minDealValueUsd}.`); }
  const lower = f.text.toLowerCase();
  const bad = s.excludeTerms.find((t) => t && lower.includes(t.toLowerCase())); if (bad) return rej('eligibility', `Contains your exclusion term "${bad}".`);
  if (s.excludeDomains.includes(f.host)) return rej('eligibility', `${f.host} is on your excluded sources.`);
  // 3. identity: an unknown buyer cannot be contacted. It goes to research, it is not rejected.
  const needsIdentity = f.identity.confidence === 'none' || f.identity.confidence === 'low' || (isThirdPartyHost(f.host) && !f.researched);
  if (job && f.relevance < 20 && f.cls.cls !== 'existing_relationship') return rej('qualification', `Weak match with your offers (${f.relevance}/100). Similar keywords alone do not make a prospect.`);
  const d = dims(f, f.relevance);
  const geoUnsure = f.geo.status === 'unspecified_remote' || f.geo.status === 'unspecified';
  const unsure: string[] = [];
  if (job && geoUnsure) unsure.push('Location rules are not stated. "Remote" does not mean worldwide, so confirm that suppliers from Nigeria are accepted.');
  if (job && f.employment.type === 'unclear' && isThirdPartyHost(f.host)) unsure.push('It is not clear whether this is freelance work or an employee job.');
  if (job && (f.availability.status === 'unknown' || f.availability.status === 'listing_live')) unsure.push(f.availability.basis);
  if (needsIdentity) unsure.push(f.identity.name ? `The business behind the listing ("${f.identity.name}") is not confirmed.` : 'The business behind the listing is not named.');
  // 4. queues
  // The stricter gate applies to web-discovered explicit buyer requests only.
  // Researching a business does not prove its original request is active or internationally eligible.
  if(job && f.sourceVerification!==undefined && (f.sourceVerification!=='open'||geoUnsure)) {
    return {queue:'research',eligible:'check',stage:'research',reasons:unsure.length?unsure:['Original buyer request needs current verification.'],next:'Verify the original request and supplier eligibility before drafting outreach.',dims:d};
  }
  const route = f.contactRoute;
  const sure = !unsure.length && f.researched;
  // Identity must be confirmed. Other open points block only until research has looked at them, after which they stay as caveats.
  if (!f.researched || needsIdentity) {
    return { queue: 'research', eligible: unsure.length ? 'check' : 'yes', stage: 'research', reasons: unsure.length ? unsure : ['Promising, but its details have not been researched yet.'], next: needsIdentity ? 'Research: identify the buying business and its official website.' : 'Research: confirm the open points above.', dims: d };
  }
  if (unsure.length) reasons.push(...unsure.map((x) => 'Caveat: ' + x));
  if (!EMAIL_ROUTES.has(route)) {
    const next = route === 'apply_via_source' ? 'Apply through the listing. Do not email.' : route === 'application_form' ? 'Use the application form on their site. Do not email.' : route === 'contact_page' ? 'Use the contact page form, or find a named person first.' : route === 'professional_profile' ? 'Reply on the professional profile or post. Do not email.' : route === 'guessed_email' ? 'A guessed address is not enough. Find a published address first.' : 'Research queue: no suitable contact route is known yet.';
    return { queue: route === 'none' || route === 'guessed_email' ? 'research' : 'qualified', eligible: 'yes', stage: 'contact', reasons: ['Qualified, but there is no verified email route.', ...reasons], next, dims: d };
  }
  void sure;
  return { queue: d.confidence >= 55 && d.intent >= 40 && f.track !== 'inferred' ? 'outreach_ready' : 'contactable', eligible: 'yes', stage: 'contact', reasons: ['Eligible, researched and has a published business email.', ...reasons], next: f.track === 'inferred' ? 'Review the draft carefully. This is an inferred need, not a request.' : 'Review the draft and approve it.', dims: d };
}

/** Four separate measures. None can rescue an ineligible result. */
export function dims(f: Facts, relevance: number): Decision['dims'] {
  let intent = 0;
  switch (f.cls.cls) { case 'procurement': intent = 85; break; case 'explicit_request': intent = 80; break; case 'paid_freelance': intent = 70; break; case 'agency_partnership': intent = 60; break; case 'problem_signal': intent = 40; break; case 'business_trigger': intent = 35; break; case 'observable_opportunity': intent = 30; break; case 'existing_relationship': intent = 55; break; default: intent = 0; }
  if (f.requestQuote) intent = Math.min(100, intent + 5);
  let commercial = 25;
  if (f.pay.amounts.length) commercial += 25; if (f.employment.type === 'freelance' || f.employment.type === 'contract') commercial += 15;
  if (f.availability.status === 'open') commercial += 25; else if (f.availability.status === 'listing_live') commercial += 5;
  if (f.geo.status === 'worldwide') commercial += 10;
  if (f.cls.cls === 'procurement') commercial += 10;
  let confidence = 20;
  if (f.identity.confidence === 'high') confidence += 25; else if (f.identity.confidence === 'medium') confidence += 15; else if (f.identity.confidence === 'low') confidence += 5;
  if (f.researched) confidence += 20; if (f.hasEmail) confidence += 15; else if (f.contactRoute !== 'none') confidence += 8;
  if (f.cls.confidence === 'high') confidence += 15; else if (f.cls.confidence === 'medium') confidence += 8;
  if (f.availability.status === 'open') confidence += 10;
  return { relevance: Math.max(0, Math.min(100, Math.round(relevance))), intent: Math.min(100, intent), commercial: Math.min(100, commercial), confidence: Math.min(100, confidence) };
}

/** Public route to the buyer, never guessed. */
export function contactRouteFor(a: { emails: { email: string; published: boolean }[]; formUrl?: string; contactPage?: string; profileUrl?: string; applyUrl?: string; guessed?: string }): { route: ContactRoute; detail: string } {
  const pub = a.emails.find((e) => e.published);
  if (pub) return { route: 'published_email', detail: pub.email };
  if (a.formUrl) return { route: 'application_form', detail: a.formUrl };
  if (a.applyUrl) return { route: 'apply_via_source', detail: a.applyUrl };
  if (a.contactPage) return { route: 'contact_page', detail: a.contactPage };
  if (a.profileUrl) return { route: 'professional_profile', detail: a.profileUrl };
  if (a.guessed) return { route: 'guessed_email', detail: a.guessed };
  return { route: 'none', detail: '' };
}

export function sellerFrom(profile: { location: string; excludeTerms: string[]; excludeDomains: string[]; services: string[] }, min = 0): Seller {
  const loc = (profile.location || 'Nigeria').toLowerCase();
  const country = /nigeria|lagos|abuja/.test(loc) || !profile.location ? 'NG' : /ghana/.test(loc) ? 'GH' : /kenya/.test(loc) ? 'KE' : /south africa/.test(loc) ? 'ZA' : /united kingdom|uk|london/.test(loc) ? 'GB' : /united states|usa|america/.test(loc) ? 'US' : 'NG';
  return { country, minDealValueUsd: min, excludeTerms: profile.excludeTerms, excludeDomains: profile.excludeDomains, skills: profile.services, allowFullTime: false };
}
