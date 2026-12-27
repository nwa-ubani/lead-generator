// One pure function that turns a search result (or a stored prospect) into a decision. No network, no database.
import { type Offer, matchOffers } from './offers-core.ts';
import { classifyResult, detectGeo, employmentType, extractIdentity, judgeAvailability, normName, parsePay, roleTokens, isThirdPartyHost, type Classification } from './classify.ts';
import { evaluate, contactRouteFor, type Decision, type Seller, type ContactRoute } from './qualify-core.ts';
import { inferSegment } from './discovery-core.ts';
import { type Mode } from './modes-core.ts';
import { domainOf } from './util.ts';

export interface AssessInput {
  url: string; title: string; text: string; published?: string; mode: Mode; track?: string;
  contactEmail?: string; emailPublished?: boolean; channels?: string[]; researched?: boolean; pageLive?: boolean;
  officialDomain?: string; companyOverride?: string; sourceVerification?: 'open'|'closed'|'unverified';
}
export interface AssessCtx { offers: Offer[]; seller: Seller; competitors: string[]; today: Date }
export interface Assessment {
  cls: Classification; decision: Decision; offerId: number; offerName: string; relevance: number; matches: ReturnType<typeof matchOffers>;
  identity: ReturnType<typeof extractIdentity>; fingerprint: string; employment: ReturnType<typeof employmentType>; geo: ReturnType<typeof detectGeo>; pay: ReturnType<typeof parsePay>;
  availability: ReturnType<typeof judgeAvailability>; route: { route: ContactRoute; detail: string }; segment: string;
}

export function assess(i: AssessInput, c: AssessCtx): Assessment {
  const host = domainOf(i.url); const text = i.title + '. ' + i.text;
  const segment = inferSegment(text);
  const matches = c.offers.length ? matchOffers(text, c.offers, segment) : [];
  const best = matches[0]; const relevance = c.offers.length ? (best?.score ?? 0) : 50; // with no offers, the profile's service words already screened the result
  const cls = classifyResult({ url: i.url, title: i.title, text: i.text, published: i.published, mode: i.mode }, { competitors: c.competitors, hasOfferMatch: !c.offers.length || matches.length > 0, mode: i.mode });
  const geo = detectGeo(i.title, i.text, i.url); const employment = employmentType(i.title, i.text); const pay = parsePay(text);
  let identity = extractIdentity(i.url, i.title, i.text);
  if (i.companyOverride && identity.confidence !== 'high') identity = { name: i.companyOverride, key: normName(i.companyOverride), confidence: 'medium', basis: 'Confirmed during research', kind: identity.kind };
  if (i.officialDomain && !isThirdPartyHost(i.officialDomain)) identity = { ...identity, confidence: identity.name ? 'high' : 'medium', basis: identity.basis + '; official website ' + i.officialDomain + ' found', name: identity.name || i.officialDomain.split('.')[0] };
  let availability = judgeAvailability(text, i.published ?? '', c.today, i.pageLive);
  if(i.sourceVerification==='closed') availability={status:'closed',basis:'Original source no longer accepts requests.',deadline:''};
  else if(i.sourceVerification==='unverified' && availability.status!=='closed' && availability.status!=='stale') availability={status:'unknown',basis:'Original buyer request is not verified open.',deadline:''};
  const role = [...roleTokens(i.title, identity.name)].sort().join(' ');
  const fingerprint = identity.key ? `${identity.key}|${role}`.slice(0, 160) : '';
  const emails = i.contactEmail ? [{ email: i.contactEmail, published: i.emailPublished !== false }] : [];
  const chans = i.channels ?? [];
  const formUrl = chans.find((u) => /apply|form|careers|jobs|submit/i.test(u) && !/linkedin|facebook|instagram|twitter|x\.com/.test(u));
  const contactPage = chans.find((u) => /contact|about/i.test(u) && !/linkedin|facebook|instagram|twitter|x\.com/.test(u));
  const profileUrl = chans.find((u) => /linkedin\.com|x\.com|twitter\.com/i.test(u)) ?? (/linkedin\.com/.test(host) ? i.url : undefined);
  const wantsApply = /\b(apply|send (?:your )?(?:cv|resume|portfolio)|submit (?:your )?(?:proposal|application))\b/i.test(i.text);
  const route = contactRouteFor({ emails, formUrl, contactPage, profileUrl, applyUrl: wantsApply && isThirdPartyHost(host) && !/linkedin/.test(host) ? i.url : undefined, guessed: i.contactEmail && i.emailPublished === false ? i.contactEmail : undefined });
  const decision = evaluate({
    cls, geo, employment, pay, identity, availability, host, text, relevance, offerName: best?.name ?? '', requestQuote: cls.signals.request,
    sourceVerification: i.sourceVerification, hasEmail: !!i.contactEmail, contactRoute: route.route, researched: !!i.researched, track: i.track ?? 'explicit',
  }, c.seller);
  return { cls, decision, offerId: best?.offerId ?? 0, offerName: best?.name ?? '', relevance, matches, identity, fingerprint, employment, geo, pay, availability, route, segment };
}
