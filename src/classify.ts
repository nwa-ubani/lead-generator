// Result classification, business identity and opportunity fingerprints. Pure functions: no network, no database.
import { domainOf } from './util.ts';
import { extractPartnership, extractProblem, extractTrigger, isMediaHost, seasonalTerms, type Mode } from './modes-core.ts';

export type ResultClass =
  | 'explicit_request' | 'paid_freelance' | 'procurement' | 'problem_signal' | 'observable_opportunity' | 'agency_partnership' | 'business_trigger' | 'existing_relationship'
  | 'educational_article' | 'provider_ad' | 'competitor' | 'aggregator' | 'irrelevant';

export const CLASS_LABEL: Record<ResultClass, string> = {
  explicit_request: 'Explicit purchase request', paid_freelance: 'Paid freelance or contract opportunity', procurement: 'Procurement opportunity', problem_signal: 'Problem-based buying signal',
  observable_opportunity: 'Observable business opportunity', agency_partnership: 'Potential agency partnership', business_trigger: 'Business trigger', existing_relationship: 'Existing customer or prospect opportunity',
  educational_article: 'Educational article', provider_ad: 'Service provider advertisement', competitor: 'Competitor', aggregator: 'Job aggregator or directory', irrelevant: 'Irrelevant result',
};
/** Classes that may become prospects. Everything else is kept only as a raw result or a research source. */
export const OPPORTUNITY_CLASSES = new Set<ResultClass>(['explicit_request', 'paid_freelance', 'procurement', 'problem_signal', 'observable_opportunity', 'agency_partnership', 'business_trigger', 'existing_relationship']);
export const RESEARCH_SOURCE_CLASSES = new Set<ResultClass>(['educational_article', 'aggregator', 'provider_ad', 'competitor']);

export interface Page { url: string; title: string; text: string; published?: string; mode?: Mode }
export interface Classification { cls: ResultClass; confidence: 'high' | 'medium' | 'low'; reasons: string[]; signals: { request: string; listing: boolean; hub: boolean; article: boolean; provider: boolean } }

// ---------- hosts ----------
const LISTING_HOSTS = ['remotive.com', 'shine.com', 'jooble.org', 'career.io', 'startup.jobs', 'wethefreelancers.com', 'dynamitejobs.com', 'remoterocketship.com', 'jobgether.com', 'jobleads.com', 'talents.vaia.com', 'up2staff.com', 'freelancermap.de', 'freelancermap.com', 'ziprecruiter.com', 'indeed.com', 'glassdoor.com', 'linkedin.com', 'weworkremotely.com', 'remoteok.com', 'wellfound.com', 'jobberman.com', 'myjobmag.com', 'workable.com', 'lever.co', 'greenhouse.io', 'ashbyhq.com', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com', 'reddit.com', 'workingnomads.com', 'flexjobs.com', 'builtin.com', 'otta.com', 'hubstaff.com', 'upwork.com'];
const HUB_HOSTS = ['freelancewriting.app', 'writerremote.com', 'thefreelancewritingnetwork.com', 'twine.net', 'truelancer.com', 'freelancer.com', 'peopleperhour.com', 'fiverr.com', 'toptal.com', 'guru.com', 'storetasker.com', 'ndash.com', 'contra.com', 'clutch.co', 'goodfirms.co', 'sortlist.com', 'designrush.com', 'upcity.com', 'agencyspotter.com', 'g2.com', 'capterra.com', 'klaviyodirectory.com'];
const hostIn = (h: string, list: string[]) => list.some((d) => h === d || h.endsWith('.' + d));
export const isListingHost = (h: string) => hostIn(h, LISTING_HOSTS);
export const isHubHost = (h: string) => hostIn(h, HUB_HOSTS);
export const isThirdPartyHost = (h: string) => isListingHost(h) || isHubHost(h) || isMediaHost(h);

// ---------- page type ----------
const COUNT_TITLE = /^\W*(?:\$[\d.,k]+(?:\s?-\s?\$?[\d.,k]+)?\s?(?:\/\s?hr|per hour)?\s+)?[\d,]+\+?\s+(?:[a-z&'-]+\s+){0,6}(?:jobs?|opportunit\w+|pitch calls|writers|freelancers|agenc\w+|experts|specialists|consultants|companies|tools|ways|tips)\b/i;
const COUNT_TITLE_2 = /\b(?:\d{1,3}\+?\s+(?:best|top)|(?:best|top)\s+\d{1,3})\b/i;
const HUB_TITLE = /\b(?:jobs? (?:hiring now|near you|in [A-Z][a-z]+)|now hiring\)|jobs? (?:and|&) opportunities|daily (?:freelance )?(?:writing )?jobs|job board|find (?:the )?(?:best )?(?:freelance|agenc)|browse (?:freelance|jobs)|directory)\b/i;
const HUB_URL = /(\/q-[^/]*jobs|\/jobs\/[a-z-]+(?:\/--in-[a-z-]+)?$|\/find\/|\/hire\/|\/browse|\/category\/|\/search\?|-jobs\.html|\/freelancers?(?:\/|$)|\/for-(?:hire|clients)|\/directory)/i;
const ARTICLE_TITLE = /\b(?:how to (?:hire|choose|find|pick|select|work)|guide|best \w+|top \d+|\d+ best|\bvs\.?\b|versus|what (?:to|is|are|you need)|checklist|tips|explained|red flags|comparison|compared|ultimate|complete guide|cost(?:s)?\b|pricing(?:\b| guide)|rates? (?:guide|in)|for beginners|who to hire|why (?:you|your)|should you|mistakes|trends|roundup|review(?:s)?\b|alternatives|examples|template)\b/i;
const ARTICLE_URL = /\/(?:blog|blogs|guides?|articles?|resources?|insights?|learn|library|news|pr-insights|academy|glossary|knowledge|stories|how-to|case-stud\w+|wiki)\//i;
const PROVIDER_TITLE = /\b(?:for hire\b|hire (?:a|an|the|our|top|expert|vetted|freelance)\b|hire (?:us|me)\b|find (?:a|an|the best|top|vetted)\b|(?:ai|best) [\w -]{0,30}(?:writer|copywriter) for\b|agency pricing|our services|services? \| |\| (?:agency|studio|consultancy)\b|book a (?:free )?call|get (?:a )?(?:free )?quote)\b/i;
const PROVIDER_TEXT = /\b(?:our (?:team|writers|experts|freelancers|services|clients|vetted)|get (?:a )?(?:free )?quote|book (?:a )?(?:free )?(?:call|demo|consultation)|talk to (?:us|our)|hire (?:us|me|our)|start (?:your )?free trial|pricing plans?|from \$\d+\s?\/\s?(?:mo|month|word|article)|contact our team|we(?:'| a)re (?:a|an) (?:\w+ )?(?:agency|studio|platform|marketplace)|trusted by|match(?:ed)? (?:you )?with)\b/i;
const PORTFOLIO_TEXT = /\b(?:my (?:work|portfolio|writing|clients|services|experience)|i(?:'m| am) a (?:freelance )?(?:writer|copywriter|editor|consultant)|hire me|writing samples?|clients? (?:include|i(?:'ve| have) worked with)|about me)\b/i;
const REQUEST_RE = /\b(?:i(?:'m| am) (?:looking|hiring|seeking|searching)|i need|we(?:'| a)re (?:looking|hiring|seeking|searching|recruiting)|we need|we want to hire|(?:is|are) (?:looking|hiring|seeking|searching)|looking for (?:a|an|someone|experienced|freelance)|seeking (?:a|an|freelance|experienced|quotes?|proposals?)|wants an? |wanted:|apply (?:now|today|here|below|via|by)|to apply|how to apply|send (?:your )?(?:cv|resume|portfolio|samples|application)|submit (?:your )?(?:proposal|application|bid|quote)|(?:expressions? of interest|request for (?:proposals?|quotations?|quotes?))|hiring (?:a|an|for)|join our (?:team|roster|freelance))\b/i;
// Buyer-side language must not be inferred from a platform name or the word "freelance".
const BUYER_POST_RE=/\b(?:i(?:'m| am) (?:looking|hiring|seeking|searching)|i need (?:help|a|an|someone)|we(?:'re| are) (?:looking|hiring|seeking|searching|recruiting)|we need (?:help|a|an|someone)|we want to hire|our (?:company|team|agency|brand) (?:is looking|needs|is hiring)|can anyone recommend|who can help (?:us|me)|(?:is|are) (?:looking for|seeking|hiring) (?:an?|someone|freelanc\w*|experienced|contractors?)|looking for (?:an?|someone|freelanc\w*|experienced))\b/i;
export function isBuyerPost(url:string):boolean {
  try { const u=new URL(url),h=domainOf(url); return (/(^|\.)linkedin\.com$/.test(h) && /\/(posts|feed\/update)\//i.test(u.pathname)) || (/(^|\.)reddit\.com$/.test(h) && /\/comments\//i.test(u.pathname)) || (h==='indiehackers.com' && /\/(post|product)\//i.test(u.pathname)) || (h==='news.ycombinator.com' && /^\/item$/.test(u.pathname)); } catch {return false;}
}
export const buyerPostRequest=(text:string)=>BUYER_POST_RE.test(text);
const PROCUREMENT_RE = /\b(?:request for (?:proposals?|quotations?|quotes?|information)|RFP\b|RFQ\b|RFI\b|invitation to (?:tender|bid)|tender notice|expressions? of interest|\bEOI\b|call for (?:proposals|vendors|agencies|tenders)|procurement|vendor (?:registration|selection))/i;
const FREELANCE_RE = /\b(?:freelanc\w*|contractor|contract basis|contract role|(?:short|long)[- ]term contract|consultant|consultancy engagement|project[- ]based|per (?:article|post|word|project|hour)|retainer|ongoing contract)\b/i;
const PAY_RE = /(?:[$€£₦]|US\$|USD|NGN|GBP|EUR)\s?\d|\b(?:rate|rates|pay(?:s|ment)?|budget|compensation|per (?:hour|article|post|word|month|project)|\/\s?(?:hr|hour|post|article|word|month))\b/i;
const FIRST_PERSON_AGENCY = /\b(?:looking for an? (?:agency|partner|vendor|provider|consultant)|need an? (?:agency|partner|vendor|provider|consultant)|seeking (?:an? )?(?:agency|vendor|provider)|hire an? (?:agency|consultant)|recommend an? (?:agency|freelancer|consultant)|can anyone recommend|who can help (?:us|me) with)\b/i;

/** Page-type signals that are independent of the seller's offers. */
export function pageType(p: Page): { hub: boolean; article: boolean; provider: boolean; portfolio: boolean; listing: boolean; request: string; reasons: string[] } {
  const host = domainOf(p.url); const path = (() => { try { return new URL(p.url).pathname + new URL(p.url).search; } catch { return ''; } })();
  const title = p.title, text = p.text; const reasons: string[] = [];
  const reqM = (title + '. ' + text).match(REQUEST_RE); const request = reqM ? reqM[0] : '';
  let hub = false;
  if (COUNT_TITLE.test(title) || (HUB_TITLE.test(title) && isListingHost(host))) { hub = true; reasons.push('The title describes a list or search page of many jobs, not one opportunity'); }
  if (isHubHost(host)) { hub = true; reasons.push(`${host} is a directory or marketplace, not a buyer`); }
  if (HUB_URL.test(path) && (isListingHost(host) || isHubHost(host)) && !/\/(job|jobs|opportunit\w+|remote-jobs?|posts?)\/[^/]*\d{4,}/i.test(path) && !/\/(?:opportunities|remote\/jobs|company|companies)\//i.test(path)) { hub = true; reasons.push('The address is a search or category page'); }
  const article = (ARTICLE_TITLE.test(title) || COUNT_TITLE_2.test(title) || ARTICLE_URL.test(path)) && !(isListingHost(host) && /\/(job|jobs|opportunit|posts?|remote)/i.test(path) && /apply/i.test(text) && !ARTICLE_TITLE.test(title));
  if (article) reasons.push('The page is an article or guide');
  const provider = PROVIDER_TITLE.test(title) || (PROVIDER_TEXT.test(text) && !REQUEST_RE.test(title) && !isListingHost(host));
  if (provider) reasons.push('The page advertises a service');
  const portfolio = PORTFOLIO_TEXT.test(title + ' ' + text.slice(0, 600)) && !isListingHost(host);
  const listing = isListingHost(host) || /\b(?:job description|apply (?:now|today|here)|about the role|responsibilities|requirements|what you'll do|position type|employment type|how to apply)\b/i.test(text);
  return { hub, article, provider, portfolio, listing, request, reasons };
}

export function classifyResult(p: Page, ctx: { competitors: string[]; hasOfferMatch: boolean; mode?: Mode }): Classification {
  const host = domainOf(p.url); const t = pageType(p); const mode = p.mode ?? ctx.mode ?? 'explicit';
  const text = p.title + '. ' + p.text;
  const base = { signals: { request: t.request, listing: t.listing, hub: t.hub, article: t.article, provider: t.provider } };
  const done = (cls: ResultClass, confidence: Classification['confidence'], reasons: string[]): Classification => ({ cls, confidence, reasons, ...base });
  if (ctx.competitors.some((c) => c && (host === c || host.endsWith('.' + c)))) return done('competitor', 'high', [`${host} is on your competitor list`]);
  if (mode === 'recovery') return done('existing_relationship', 'high', ['From your own mailbox history']);
  // Structural rejections apply to every web mode: a result that is a page about the topic is not a buyer.
  if (t.hub) return done('aggregator', 'high', t.reasons.filter((r) => /list|search|directory|marketplace|address/i.test(r)));
  // A problem described in a public discussion is a question, so article wording such as "what are we doing wrong" must not disqualify it.
  if (mode === 'problem' && !t.hub) { const ph = extractProblem(text); return ph ? done('problem_signal', 'medium', ['A business problem is described in a public discussion']) : done('irrelevant', 'high', ['No business problem is described']); }
  const path=(()=>{try{return new URL(p.url).pathname;}catch{return '';}})();
  if (['explicit','partnership'].includes(mode) && ((/(^|\.)linkedin\.com$/.test(host)&&/^\/(?:in|company|school)\//i.test(path)) || (/(^|\.)reddit\.com$/.test(host)&&!isBuyerPost(p.url)))) return done('aggregator','high',['Profile or community index; open the original buyer request instead']);
  if (isBuyerPost(p.url)&&/\b(?:i(?:'m| am) (?:open to|looking for|seeking) (?:new )?(?:clients?|work|roles?|jobs?|opportunities)|looking for my next (?:role|job)|available for freelance (?:work|projects))\b/i.test(p.text)&&! /\b(?:we are hiring|we're hiring|we need to hire)\b/i.test(p.text)) return done('provider_ad','high',['The author is offering services or looking for work, not buying']);
  const strongRequest = !!t.request && /\b(?:i(?:'m| am| need)|we(?:'| a)re|we need|is (?:looking|hiring|seeking)|apply|to apply|send (?:your )?|submit|expressions? of interest|request for)\b/i.test(t.request);
  if (isBuyerPost(p.url) && !buyerPostRequest(p.text) && !PROCUREMENT_RE.test(p.text)) return done('irrelevant','high',['Public post does not show a buyer asking for help; a headline or freelance keyword is not enough']);
  if (t.portfolio) return done('competitor', 'medium', ['A freelancer or agency selling the same kind of service on their own site']);
  if (t.article && !(strongRequest && isListingHost(host))) return done('educational_article', 'high', t.reasons.filter((r) => /article|guide/i.test(r)));
  if (t.provider && !(strongRequest && isListingHost(host))) return done('provider_ad', 'medium', t.reasons.filter((r) => /advertis/i.test(r)));
  if (mode === 'problem') { const ph = extractProblem(text); return ph ? done('problem_signal', 'medium', ['A business problem is described in a public discussion']) : done('irrelevant', 'high', ['No business problem is described']); }
  if (mode === 'trigger') { const tg = extractTrigger(p.title, p.text, seasonalTerms(new Date())); return tg ? done('business_trigger', 'medium', [`Company event: ${tg.type}`]) : done('irrelevant', 'high', ['No company event identified in the headline']); }
  if (mode === 'opportunity') return isThirdPartyHost(host) ? done('aggregator', 'medium', ['A directory or media page, not the business itself']) : done('observable_opportunity', 'low', ['A company website to check for visible gaps']);
  if (mode === 'partnership' || extractPartnership(text)) { const ph = extractPartnership(text); if (ph) return done('agency_partnership', 'medium', ['An agency asks for contractors or extra capacity']); }
  if (!ctx.hasOfferMatch) return done('irrelevant', 'high', ['Nothing in the text matches any of your active offers']);
  if (PROCUREMENT_RE.test(text)) return done('procurement', 'high', ['The text describes a formal procurement process']);
  if (FIRST_PERSON_AGENCY.test(text) && !t.listing) return done('explicit_request', 'medium', ['A business asks for an agency, vendor or consultant']);
  const freelance = FREELANCE_RE.test(text); const looksJob = t.listing || !!t.request;
  if (freelance && looksJob && (!!t.request || (t.listing && !isBuyerPost(p.url)))) return done('paid_freelance', PAY_RE.test(text) ? 'high' : 'medium', [PAY_RE.test(text) ? 'A freelance or contract opportunity with pay information' : 'A freelance or contract opportunity (pay not stated)']);
  if (strongRequest) return done('explicit_request', 'medium', ['The text is an explicit request for help']);
  return done('irrelevant', 'medium', ['No buying language: the page is about the topic, not a request to buy']);
}

// ---------- employment, pay, geography ----------
export interface Employment { type: 'freelance' | 'contract' | 'part_time' | 'full_time' | 'unclear'; evidence: string }
export function employmentType(title: string, text: string): Employment {
  const t = (title + ' ' + text).replace(/\s+/g, ' ');
  const fl = t.match(/\b(freelanc\w*|contractor|contract (?:basis|role)|ongoing contract|project[- ]based|consultant|retainer)\b/i);
  const ft = t.match(/\b(full[- ]time(?! \w+ (?:or|\/) freelance)|permanent (?:role|position)|salar(?:y|ied)|per (?:year|annum)|annual (?:salary|pay)|benefits package|401\(?k\)?|paid time off|\bPTO\b|health insurance|equity package|employee)\b/i);
  const pt = /\bpart[- ]time\b/i.test(t);
  if (ft && !fl) return { type: 'full_time', evidence: ft[0] };
  if (ft && fl) {
    // "Marketing Copywriter (Remote, Full-time)" is employment; "Freelance | Manager | Full time 4 days ago" on a feed is ambiguous.
    const inTitle = /\bfull[- ]time\b/i.test(title) && !/\bfreelanc|contract/i.test(title);
    return inTitle ? { type: 'full_time', evidence: ft[0] } : { type: 'unclear', evidence: `${fl[0]} and ${ft[0]} both appear` };
  }
  if (fl) return { type: /contract/i.test(fl[0]) ? 'contract' : 'freelance', evidence: fl[0] };
  if (pt) return { type: 'part_time', evidence: 'part-time' };
  if (/\b(?:we(?:'| a)re hiring|job description|responsibilities|benefits|join our team|apply now)\b/i.test(t) && /\b(?:manager|director|specialist|executive|coordinator|lead|head of|officer|associate|analyst)\b/i.test(title)) return { type: 'full_time', evidence: 'a staff job title with job-posting language and no freelance wording' };
  return { type: 'unclear', evidence: '' };
}

export interface Pay { amounts: { amount: number; currency: string; raw: string }[]; unit: 'hour' | 'post' | 'word' | 'month' | 'project' | 'total' | 'salary' | 'unknown'; totalMin: number; totalMax: number; currency: string; perUnit: boolean }
const CUR: Record<string, string> = { '$': 'USD', 'US$': 'USD', '£': 'GBP', '€': 'EUR', '₦': 'NGN' };
export function parsePay(text: string): Pay {
  const re = /(US\$|[$€£₦]|USD|NGN|GBP|EUR)\s?(\d[\d,]*(?:\.\d+)?)\s?(k|m)?\b/gi; const amounts: Pay['amounts'] = []; let unit: Pay['unit'] = 'unknown'; let perUnit = false;
  for (const m of text.matchAll(re)) {
    let n = Number(m[2].replace(/,/g, '')); if (!Number.isFinite(n)) continue; if (/^k$/i.test(m[3] ?? '')) n *= 1000; if (/^m$/i.test(m[3] ?? '')) n *= 1e6;
    const after = text.slice((m.index ?? 0) + m[0].length, (m.index ?? 0) + m[0].length + 40).toLowerCase();
    const cur = CUR[m[1]] ?? m[1].toUpperCase();
    let u: Pay['unit'] = 'unknown';
    if (/^\s*(?:\/|per |an? |each )?\s*(?:hr|hour)/.test(after)) u = 'hour'; else if (/^\s*(?:\/|per |each )\s*(?:post|article|piece|blog)/.test(after)) u = 'post'; else if (/^\s*(?:\/|per )\s*word/.test(after)) u = 'word';
    else if (/^\s*(?:\/|per )\s*(?:month|mo)\b/.test(after) || /^k?\s*(?:a|per) month/.test(after)) u = 'month'; else if (/^\s*(?:\/|per )\s*(?:year|yr|annum)|^\s*(?:a|per) year/.test(after)) u = 'salary'; else if (/^\s*(?:for|per project|fixed|total|flat)/.test(after)) u = 'total';
    amounts.push({ amount: n, currency: cur, raw: m[0].trim() }); if (u !== 'unknown' && unit === 'unknown') unit = u;
  }
  // Lines such as "up to $100/post" are per-unit rates, not a deal value.
  perUnit = ['hour', 'post', 'word', 'salary'].includes(unit);
  const totals = amounts.map((a) => a.amount); const cur0 = amounts[0]?.currency ?? '';
  return { amounts: amounts.slice(0, 6), unit: unit === 'unknown' && amounts.length ? (amounts.length ? 'total' : 'unknown') : unit, totalMin: perUnit ? 0 : totals.length ? Math.min(...totals) : 0, totalMax: perUnit ? 0 : totals.length ? Math.max(...totals) : 0, currency: cur0, perUnit };
}

export interface Geo { status: 'worldwide' | 'strict' | 'stated' | 'unspecified_remote' | 'unspecified' | 'onsite'; regions: string[]; evidence: string }
const REGION_NAMES: Record<string, string[]> = {
  US: ['united states of america', 'united states', 'u.s.a.', 'u.s.', 'usa', 'america', 'american', 'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut', 'delaware', 'florida', 'georgia usa', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa', 'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan', 'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada', 'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina', 'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island', 'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont', 'virginia', 'washington dc', 'west virginia', 'wisconsin', 'wyoming', 'chicago', 'tempe', 'san francisco', 'los angeles', 'austin', 'seattle', 'boston', 'denver', 'atlanta', 'miami', 'dallas', 'houston', 'portland', 'phoenix', 'brooklyn', 'philadelphia', 'san diego', 'nashville'],
  CA: ['canada', 'canadian', 'toronto', 'vancouver', 'montreal', 'ontario', 'alberta', 'british columbia', 'quebec', 'calgary', 'ottawa'],
  GB: ['united kingdom', 'u.k.', 'uk', 'britain', 'great britain', 'england', 'scotland', 'wales', 'london', 'manchester', 'birmingham', 'edinburgh', 'bristol', 'leeds'],
  AU: ['australia', 'australian', 'sydney', 'melbourne', 'brisbane', 'perth', 'adelaide'], NZ: ['new zealand', 'auckland', 'wellington'],
  IN: ['india', 'indian', 'bangalore', 'bengaluru', 'mumbai', 'delhi', 'hyderabad', 'pune', 'chennai', 'gurgaon', 'noida'], AE: ['united arab emirates', 'uae', 'dubai', 'abu dhabi', 'sharjah'],
  DE: ['germany', 'deutschland', 'berlin', 'munich', 'hamburg'], FR: ['france', 'paris'], NL: ['netherlands', 'amsterdam'], ES: ['spain', 'madrid', 'barcelona'], IT: ['italy', 'milan', 'rome'], IE: ['ireland', 'dublin'], SE: ['sweden', 'stockholm'], PL: ['poland', 'warsaw'], PT: ['portugal', 'lisbon'], CH: ['switzerland', 'zurich'],
  SG: ['singapore'], PH: ['philippines', 'manila'], MY: ['malaysia', 'kuala lumpur'], PK: ['pakistan', 'karachi', 'lahore'], BD: ['bangladesh', 'dhaka'], ID: ['indonesia', 'jakarta'], BR: ['brazil', 'sao paulo'], MX: ['mexico'], JP: ['japan', 'tokyo'], CN: ['china'], IL: ['israel'],
  ZA: ['south africa', 'cape town', 'johannesburg'], KE: ['kenya', 'nairobi'], GH: ['ghana', 'accra'], NG: ['nigeria', 'nigerian', 'lagos', 'abuja', 'port harcourt'], EG: ['egypt', 'cairo'],
  EU: ['europe', 'european union', 'eu', 'eea', 'european'], AFRICA: ['africa', 'african'], EMEA: ['emea'],
};
const WORK_AUTH_COUNTRIES = new Set(['US', 'CA', 'GB', 'AU', 'NZ', 'DE', 'FR', 'NL', 'ES', 'IT', 'IE', 'SE', 'PL', 'PT', 'CH', 'EU', 'JP', 'IL']);
export const FLAGS: Record<string, string> = { '🇺🇸': 'US', '🇬🇧': 'GB', '🇨🇦': 'CA', '🇦🇺': 'AU', '🇮🇳': 'IN', '🇩🇪': 'DE', '🇦🇪': 'AE', '🇳🇬': 'NG', '🇿🇦': 'ZA' };
const COMPAT: Record<string, string[]> = { NG: ['NG', 'AFRICA', 'EMEA'], GH: ['GH', 'AFRICA', 'EMEA'], KE: ['KE', 'AFRICA', 'EMEA'], ZA: ['ZA', 'AFRICA', 'EMEA'], GB: ['GB', 'EU', 'EMEA'], US: ['US'] };
export const compatibleRegions = (seller: string) => new Set(COMPAT[seller] ?? [seller].filter(Boolean));

function regionsIn(s: string): string[] {
  const t = ' ' + s.toLowerCase().replace(/[^a-z0-9.\s]/g, ' ') + ' '; const out = new Set<string>();
  for (const [code, names] of Object.entries(REGION_NAMES)) for (const n of names) { if (n === 'uk' || n === 'eu' || n === 'usa' || n === 'uae') { if (new RegExp(`\\b${n}\\b`).test(t)) out.add(code); } else if (t.includes(' ' + n + ' ') || t.includes(' ' + n + '.')) out.add(code); }
  for (const [f, c] of Object.entries(FLAGS)) if (s.includes(f)) out.add(c);
  return [...out];
}
const WORLDWIDE = /\b(?:worldwide|world[- ]wide|anywhere in the world|work from anywhere|global(?:ly)?(?: remote)?|remote[^.\n]{0,15}\bglobal\b|open to (?:applicants|candidates|freelancers) (?:from )?(?:any|all|around)|international applicants|applicants? from (?:any|all) (?:countr\w+|location\w*)|any (?:country|location)|location[- ]independent|all countries|fully distributed)\b/i;
const STRICT = /\b(?:only\b|must (?:be )?(?:located|based|resid\w+|living|live|reside)|(?:based|located|resident) in [^.\n]{2,40} (?:is )?required|authori[sz]ed to work|work authori[sz]ation|right to work|eligible to work|citizens?\b|residents? of|(?:us|u\.s\.|uk|eu|canada|canadian|australia|german)[- ]based)\b/i;
const ONSITE = /\b(?:on[- ]?site|in[- ]office|in[- ]person|hybrid|must (?:relocate|commute))\b/i;

/** Where may the applicant or supplier be? Remote never means worldwide on its own. */
export function detectGeo(title: string, text: string, url: string): Geo {
  const body = (title + '. ' + text).replace(/\s+/g, ' ');
  const w = body.match(WORLDWIDE); if (w) return { status: 'worldwide', regions: [], evidence: w[0] };
  const regions = new Set<string>(); let evidence = ''; let strict = false;
  const ctxRe = /(?:location|job location|work location|based in|located in|remote (?:in|within|from)|remote\s*[-–·•|,(]\s*|\(\s*remote\s*[·•,-]?\s*|[a-z.]+ remote\b|only (?:in|for|from)|authori[sz]ed to work in(?: the)?)\s*([A-Za-z .,&/🇺🇸🇬🇧🇨🇦🇦🇺🇮🇳🇩🇪🇦🇪🇳🇬🇿🇦-]{2,60})/gi;
  for (const m of body.matchAll(ctxRe)) { const r = regionsIn(m[0]); if (r.length) { r.forEach((x) => regions.add(x)); evidence ||= m[0].trim().slice(0, 80); } }
  for (const m of body.matchAll(/([A-Za-z.\s]{2,30})\s+only\b/gi)) { const r = regionsIn(m[1]); if (r.length) { r.forEach((x) => regions.add(x)); strict = true; evidence ||= m[0].trim(); } }
  for (const m of body.matchAll(/\b(?:us|u\.s\.|uk|eu|canada|canadian|australia|german)[- ]based\b/gi)) { regionsIn(m[0]).forEach((x) => regions.add(x)); strict = true; evidence ||= m[0]; }
  if (STRICT.test(body)) for (const m of body.matchAll(/(?:must (?:be )?(?:located|based|resid\w+|living|live|reside)|authori[sz]ed to work|work authori[sz]ation|right to work|eligible to work|citizens?|residents? of)[^.]{0,60}/gi)) { const r = regionsIn(m[0]); if (r.length) { r.forEach((x) => regions.add(x)); strict = true; evidence ||= m[0].trim(); } }
  // A place named in the title of a remote job ("Remote at Fusion92 – Chicago", "(Remote · United States)") is a stated location.
  if (/\bremote\b/i.test(title)) for (const r of regionsIn(title)) { regions.add(r); evidence ||= `title mentions ${r}`; }
  const pathRegion = (() => { try { const m = new URL(url).pathname.match(/^\/(us|uk|ae|ca|au|de|in)(?:\/|$)/i); return m ? ({ us: 'US', uk: 'GB', ae: 'AE', ca: 'CA', au: 'AU', de: 'DE', in: 'IN' } as Record<string, string>)[m[1].toLowerCase()] : ''; } catch { return ''; } })();
  if (pathRegion) regions.add(pathRegion);
  const list = [...regions];
  if (list.length) return { status: strict ? 'strict' : 'stated', regions: list, evidence };
  if (ONSITE.test(body)) return { status: 'onsite', regions: [], evidence: (body.match(ONSITE) ?? [''])[0] };
  if (/\bremote|work from home|wfh|virtual\b/i.test(body)) return { status: 'unspecified_remote', regions: [], evidence: 'remote, no location rule stated' };
  return { status: 'unspecified', regions: [], evidence: '' };
}
export { WORK_AUTH_COUNTRIES };

// ---------- availability ----------
export interface Availability { status: 'open' | 'listing_live' | 'unknown' | 'stale' | 'closed'; basis: string; deadline: string }
const CLOSED_RE = /(\b(?:opportunity|role|job|vacancy|position|listing|applications?|submissions?)\s*[:–—-]?\s*(?:now\s+)?closed\b|\b(?:hiring|applications?) (?:has |have )?ended\b|no longer accepting|applications? (?:are |is )?(?:now )?closed|position (?:has been )?filled|(?:deadline|closing date) (?:has )?passed|this (?:job|listing|opportunity|tender|rfp|role) (?:is|has) (?:closed|expired|been filled)|submissions? closed|expired|no longer (?:available|open))/i;
const OPEN_RE = /\b(?:applications? (?:are )?(?:now )?(?:open|being accepted)|accepting (?:applications|proposals|submissions|pitches)|(?:apply|submit)(?: your \w+)? (?:now|today|by)|open until|rolling (?:basis|applications)|applications? always open)\b/i;
/** "Likely open" is never inferred from a recent publication date. Only stated deadlines, explicit acceptance wording or a closed notice count. */
export function judgeAvailability(text: string, publishedAt: string, today: Date, pageLive?: boolean): Availability {
  if (CLOSED_RE.test(text)) return { status: 'closed', basis: 'The text says the opportunity is closed or filled.', deadline: '' };
  const dl = text.match(/(?:deadline|closing date|apply by|submit(?:ted)? by|due(?: date)?|open until|closes?(?: on)?)[:\s]+(\d{4}-\d{2}-\d{2}|[A-Za-z]{3,9}\.? \d{1,2},? \d{4}|\d{1,2} [A-Za-z]{3,9}\.? \d{4})/i);
  if (dl) { const d = new Date(dl[1]); if (!isNaN(+d) && d.getFullYear() >= 2000) { const iso = d.toISOString().slice(0, 10); return +d < +today - 86400000 ? { status: 'closed', basis: `Stated deadline ${iso} has passed.`, deadline: iso } : { status: 'open', basis: `Stated deadline ${iso} is still ahead.`, deadline: iso }; } }
  const age = publishedAt ? (+today - +new Date(publishedAt)) / 86400000 : -1;
  if (age > 30 && !pageLive) return { status: 'stale', basis: `Published ${Math.round(age)} days ago; search snippet does not confirm a current request.`, deadline: '' };
  if (OPEN_RE.test(text)) return { status: 'open', basis: 'The text states that applications are open.', deadline: '' };
  if (age > 60) return { status: 'stale', basis: `Published ${Math.round(age)} days ago with no deadline or open notice.`, deadline: '' };
  if (pageLive) return { status: 'listing_live', basis: 'The source page still loads. That does not prove the role is open.', deadline: '' };
  return { status: 'unknown', basis: age >= 0 ? `Published ${Math.round(age)} days ago. A recent date does not show the opportunity is still open.` : 'No deadline or open notice found.', deadline: '' };
}

// ---------- identity ----------
const LEGAL = /\b(?:llc|ltd|limited|inc|incorporated|corp|corporation|co|company|gmbh|pte|pty|plc|sa|bv|ag|llp|lp|nv|oy|ab)\b\.?/gi;
export const normName = (s: string) => s.toLowerCase().replace(/&/g, ' and ').replace(LEGAL, ' ').replace(/[^a-z0-9 ]/g, ' ').replace(/\b(?:the|and)\b/g, ' ').replace(/\s+/g, ' ').trim();
const SITE_WORDS = /\b(?:shine|indeed|linkedin|jooble|remotive|ziprecruiter|glassdoor|facebook|instagram|jobleads|jobgether|startup jobs|we the freelancers|career|vaia|talents|up2staff|dynamite jobs|remote rocketship|freelancermap|all india|job24posting|jobs)\b/gi;
const GENERIC_COMPANY = /^(?:unknown|news|jobs?|career|careers|remote|freelance|hiring|us|usa|united states|united arab emirates|all india|current|magic|digital|content|marketing|apply|view|more|team|company|confidential|client|a client|our client)$/i;
const slugName = (s: string) => s.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()).trim();
const clean = (s: string) => s.replace(/[|–—:·•]+$/g, '').replace(/\s+/g, ' ').replace(/^["'“”(]+|["'“”)]+$/g, '').trim();

export interface Identity { name: string; key: string; confidence: 'high' | 'medium' | 'low' | 'none'; basis: string; kind: 'direct' | 'listing' | 'social' | 'news' | 'unknown' }
const extend = (name: string, text: string) => { const m = text.match(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s+(?:Emails?|Email Agency|Agency|Media|Studio|Labs|Digital|Marketing|Co)\\b`)); return m ? m[0] : name; };

/** The business that actually wants the work, not the job board, publisher or social network showing it. */
export function extractIdentity(url: string, title: string, text: string): Identity {
  const host = domainOf(url); let path = ''; try { path = new URL(url).pathname; } catch { /* ignore */ }
  const mk = (name: string, confidence: Identity['confidence'], basis: string, kind: Identity['kind']): Identity => { const n = extend(clean(name), title + ' ' + text); return { name: n, key: normName(n), confidence, basis, kind }; };
  const ok = (n: string) => !!n && n.length >= 2 && n.length <= 60 && !GENERIC_COMPANY.test(n.trim()) && !SITE_WORDS.test(n) && normName(n).length >= 2;
  SITE_WORDS.lastIndex = 0;
  const tryList = (cands: [string, Identity['confidence'], string][], kind: Identity['kind']): Identity | null => { for (const [n, c, b] of cands) { SITE_WORDS.lastIndex = 0; if (ok(n)) return mk(n, c, b, kind); } return null; };
  const social = /(?:linkedin|facebook|instagram|x|twitter)\.com$/.test(host) || /(?:linkedin|facebook|instagram|x|twitter)\.com$/.test(host.replace(/^www\./, ''));
  // 1. company slugs in listing URLs
  const slugs: [string, Identity['confidence'], string][] = [];
  let m: RegExpMatchArray | null;
  if ((m = path.match(/\/jobs\/[^/]+\/([a-z0-9-]+)\/\d+/i)) && /shine\.com/.test(host)) slugs.push([slugName(m[1]), 'high', 'company slug in the job URL']);
  if ((m = path.match(/-at-([a-z0-9-]+)$/i))) slugs.push([slugName(m[1]), 'high', 'company slug in the listing URL']);
  if ((m = path.match(/\/(?:company|companies)\/([a-z0-9-]+)/i))) slugs.push([slugName(m[1]), 'high', 'company segment in the URL']);
  if ((m = path.match(/\/opportunities\/([a-z0-9]+)-/i)) && /wethefreelancers|opportunit/.test(host + path)) slugs.push([slugName(m[1]), 'medium', 'first word of the listing URL']);
  if ((m = path.match(/-([a-z0-9]+(?:-[a-z0-9]+)*?)-(\d{5,})$/i)) && /startup\.jobs/.test(host)) { const guess = m[1].split('-'); slugs.push([slugName(guess.slice(-Math.min(guess.length, 4)).join('-')), 'low', 'tail of the listing URL']); }
  // 2. title patterns
  const tp: [string, Identity['confidence'], string][] = [];
  if ((m = title.match(/@\s*([A-Z][\w&.' -]{1,40})/))) tp.push([m[1], 'high', 'name after @ in the title']);
  if ((m = title.match(/\bJob in ([A-Z][\w&.' -]{1,40}?) at /i))) tp.push([m[1], 'high', 'job title pattern']);
  if ((m = title.match(/\bat ([A-Z][\w&.' ]{1,40}?)(?:\s*[–—|·\-(]|\s+(?:Remote|Apply|United|All)\b|$)/))) tp.push([m[1], 'medium', 'name after "at" in the title']);
  if ((m = title.match(/^(?:\[[^\]]*\]\s*)?([A-Z][\w&.' -]{1,40}?)\s+(?:is|are)\s+(?:hiring|looking|seeking|recruiting)/))) tp.push([m[1], 'high', 'name before "is hiring" in the title']);
  if ((m = title.match(/[–—-]\s*([A-Z][\w&.']{1,25}(?: [A-Z][\w&.']{1,25}){0,3})\s*$/))) tp.push([m[1], 'medium', 'trailing name in the title']);
  if ((m = title.match(/,\s*([A-Z][\w&.']{2,25})\s*[·|]\s*(?:We The Freelancers|Remotive|Jobs)/))) tp.push([m[1], 'high', 'name before the site name in the title']);
  // 3. body patterns
  const bp: [string, Identity['confidence'], string][] = [];
  if ((m = text.match(/\bCompany:\s*([A-Z][\w&.' -]{1,40}?)(?:\s+(?:Job|Location|Employment|Experience)\b|[.,\n]|$)/))) bp.push([m[1], 'high', 'a "Company:" line']);
  if ((m = text.match(/\b([A-Z][A-Za-z0-9&.']{2,25}(?: [A-Z][A-Za-z0-9&.']{2,25}){0,2}),\s+an? (?:\w+ ){0,3}(?:consultancy|agency|company|startup|studio|platform|brand|business|firm|team)\b/))) bp.push([m[1], 'high', 'a "Name, a ... company" introduction']);
  if ((m = text.match(/\b([A-Z][A-Za-z0-9&.']{2,25}(?: [A-Z][A-Za-z0-9&.']{2,25}){0,2}) (?:is|are) (?:hiring|looking for|seeking|recruiting)\b/))) bp.push([m[1], 'high', 'name before "is looking for"']);
  if ((m = text.match(/\btaken ([A-Z][\w&.']{2,25}(?: [A-Z][\w&.']{2,25})?) to\b/))) bp.push([m[1], 'medium', 'a founder post naming the company']);
  if ((m = text.match(/\b(?:about|join|work(?:ing)? (?:with|at|for)) ([A-Z][\w&.']{2,25}(?: [A-Z][\w&.']{2,25}){0,2})\b/))) bp.push([m[1], 'low', 'name near "about" or "join"']);
  if (social) { const r = tryList([...bp.filter((x) => x[1] !== 'low'), ...tp.filter((x) => x[1] === 'high'), ...slugs], 'social'); if (r) return r; return { name: '', key: '', confidence: 'none', basis: 'The post does not name the hiring business', kind: 'social' }; }
  if (isThirdPartyHost(host)) {
    const r = tryList([...slugs.filter((x) => x[1] === 'high'), ...tp.filter((x) => x[1] === 'high'), ...bp.filter((x) => x[1] === 'high'), ...slugs.filter((x) => x[1] === 'medium'), ...tp.filter((x) => x[1] === 'medium'), ...bp.filter((x) => x[1] === 'medium'), ...slugs.filter((x) => x[1] === 'low'), ...bp.filter((x) => x[1] === 'low')], isMediaHost(host) ? 'news' : 'listing');
    if (r) { // a slug-derived name must also appear in the page to count as confirmed
      if (r.confidence === 'medium' && !new RegExp(r.name.split(' ')[0], 'i').test(title + ' ' + text)) return { ...r, confidence: 'low' };
      return r;
    }
    return { name: '', key: '', confidence: 'none', basis: `The business behind this ${isMediaHost(host) ? 'article' : 'listing'} is not named`, kind: isMediaHost(host) ? 'news' : 'listing' };
  }
  const label = host.replace(/^www\./, '').split('.')[0];
  return { name: slugName(label), key: normName(label), confidence: 'medium', basis: 'The business\'s own website', kind: 'direct' };
}

// ---------- opportunity fingerprint (merge duplicates across sites) ----------
const ROLE_STOP = new Set(['job', 'jobs', 'hiring', 'hire', 'remote', 'freelance', 'freelancer', 'contract', 'apply', 'now', 'at', 'in', 'the', 'for', 'and', 'a', 'an', 'to', 'of', 'with', 'work', 'from', 'home', 'we', 'are', 'looking', 'wanted', 'opening', 'position', 'role', 'opportunity', 'opportunities', 'part', 'time', 'full', 'based', 'new', 'jooble', 'indeed', 'linkedin', 'shine', 'com', 'job', 'india', 'all', 'usa', 'united', 'states', 'apply', 'today']);
export function roleTokens(title: string, company: string): Set<string> {
  const comp = new Set(normName(company).split(' ').filter(Boolean));
  return new Set(title.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 1 && !ROLE_STOP.has(w) && !comp.has(w)));
}
export function sameOpportunity(a: { key: string; title: string }, b: { key: string; title: string }): boolean {
  if (!a.key || a.key !== b.key) return false;
  const x = roleTokens(a.title, a.key), y = roleTokens(b.title, b.key); if (!x.size || !y.size) return true;
  const inter = [...x].filter((w) => y.has(w)).length; return inter / Math.min(x.size, y.size) >= 0.6;
}
