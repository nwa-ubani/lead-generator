// Pure discovery logic: query generation, signal extraction, scoring. No network, easy to test.
import { domainOf } from './util.ts';

export interface Profile {
  business: string; website: string;
  services: string[]; audiences: string[]; locations: string[];
  excludeDomains: string[]; excludeTerms: string[];
  // Business-level information shared by every offer
  location: string; markets: string[]; portfolioUrls: string[]; competitors: string[]; brandVoice: string; credentials: string;
}

export const DEFAULT_PROFILE: Profile = {
  business: 'GrowNowNow',
  website: 'https://grownownow.com/retention',
  services: ['product-led SEO writing', 'copywriting', 'email marketing', 'lifecycle marketing', 'customer activation', 'customer retention'],
  audiences: ['fintech', 'SaaS', 'marketing agency', 'e-commerce'],
  locations: ['Nigeria', 'international'],
  excludeDomains: ['upwork.com'],
  excludeTerms: ['unpaid', 'volunteer', 'for exposure', 'equity only', 'internship', 'no budget', 'work for free'],
  location: '', markets: ['Nigeria', 'International'], portfolioUrls: [], competitors: [], brandVoice: '', credentials: '',
};

export function parseProfile(raw: string): Profile {
  try {
    const p = JSON.parse(raw);
    const arr = (v: any, dflt: string[], max = 30) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).slice(0, max) : typeof v === 'string' && v.trim() ? v.split(/[\n,]+/).map((x) => x.trim()).filter(Boolean).slice(0, max) : dflt);
    const urls = (v: any) => arr(v, []).filter((u) => { try { return ['http:', 'https:'].includes(new URL(u).protocol); } catch { return false; } });
    return {
      business: String(p.business ?? DEFAULT_PROFILE.business).slice(0, 160), website: String(p.website ?? DEFAULT_PROFILE.website).slice(0, 300),
      services: arr(p.services, DEFAULT_PROFILE.services), audiences: arr(p.audiences, DEFAULT_PROFILE.audiences),
      locations: arr(p.locations, DEFAULT_PROFILE.locations),
      excludeDomains: arr(p.excludeDomains, DEFAULT_PROFILE.excludeDomains), excludeTerms: arr(p.excludeTerms, DEFAULT_PROFILE.excludeTerms),
      location: String(p.location ?? '').slice(0, 200), markets: arr(p.markets, DEFAULT_PROFILE.markets), portfolioUrls: urls(p.portfolioUrls),
      competitors: arr(p.competitors, []), brandVoice: String(p.brandVoice ?? '').slice(0, 1500), credentials: String(p.credentials ?? '').slice(0, 4000),
    };
  } catch { return DEFAULT_PROFILE; }
}

/** Stable small hash for rotating query choices day to day. */
function hash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

const PHRASES: ((s: string, a: string, l: string) => string)[] = [
  (s, a) => `"looking for" ${s} freelancer ${a}`,
  (s, a) => `"request for proposal" ${s} ${a}`,
  (s, a, l) => `hiring contract ${s} ${a} ${l}`,
  (s, a) => `${a} seeking agency ${s}`,
  (s, a, l) => `"need" ${s} consultant ${a} ${l}`,
  (s, a) => `${a} "expression of interest" ${s}`,
  (s, a) => `${a} "freelance" ${s} project budget`,
];

/** Builds candidate queries from the seller's offer; skips queries used recently. */
export function generateQueries(p: Profile, count: number, seed: string, recent: Set<string>): string[] {
  const all: string[] = [];
  for (const s of p.services) for (const a of p.audiences) for (const [i, f] of PHRASES.entries()) {
    const l = p.locations[(hash(s + a) + i) % p.locations.length];
    all.push(f(s, a, l).replace(/\s+/g, ' ').trim());
  }
  const unique = [...new Set(all)].filter((q) => !recent.has(q.toLowerCase()));
  unique.sort((x, y) => hash(seed + x) - hash(seed + y));
  // Spread across services and audiences: pick greedily avoiding repeats of the same service/audience.
  const out: string[] = []; const usedKey = new Set<string>();
  for (const q of unique) {
    const key = p.services.find((s) => q.includes(s)) + '|' + p.audiences.find((a) => q.includes(a));
    if (usedKey.has(key)) continue;
    usedKey.add(key); out.push(q);
    if (out.length >= count) return out;
  }
  for (const q of unique) { if (!out.includes(q)) out.push(q); if (out.length >= count) break; }
  return out;
}

export const AGGREGATORS = [
  'linkedin.com', 'indeed.com', 'glassdoor.com', 'jobberman.com', 'myjobmag.com', 'remoteok.com', 'weworkremotely.com',
  'facebook.com', 'x.com', 'twitter.com', 'reddit.com', 'medium.com', 'quora.com', 'ziprecruiter.com', 'simplyhired.com',
  'wellfound.com', 'angel.co', 'freelancer.com', 'peopleperhour.com', 'fiverr.com', 'guru.com', 'toptal.com', 'remotive.com',
  'ng.indeed.com', 'hotnigerianjobs.com', 'ngcareers.com', 'jobwebnigeria.com', 'nairaland.com', 'news.ycombinator.com',
  'github.com', 'youtube.com', 'instagram.com', 'tenders.gov.uk', 'ted.europa.eu', 'devex.com', 'reliefweb.int',
];
export const isAggregator = (host: string) => AGGREGATORS.some((a) => host === a || host.endsWith('.' + a));

export type SignalType = 'procurement' | 'explicit_request' | 'freelance' | 'hiring' | 'partnership';
export interface Signal { type: SignalType; quote: string }

const SIGNAL_PATTERNS: [SignalType, RegExp][] = [
  ['procurement', /\b(request for (?:proposals?|quotations?|quotes?|information)|RFP|RFQ|RFI|invitation to (?:tender|bid)|expressions? of interest|EOI|call for (?:proposals|vendors|agencies)|tender)\b/i],
  ['explicit_request', /\b(looking for|seeking|searching for|in need of|we need|we are looking|we're looking|need(?:s)? (?:a|an|help)|want to hire|wanted:|require[sd]?\b)/i],
  ['freelance', /\b(freelanc\w*|contractor|contract basis|consultant|project[- ]based|retainer|part[- ]time|short[- ]term)\b/i],
  ['hiring', /\b(we(?:'| a)re hiring|now hiring|job (?:opening|description)|apply (?:now|today|by)|open position|vacancy)\b/i],
];

function sentences(text: string): string[] { return text.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean); }

export function extractSignals(text: string): Signal[] {
  const out: Signal[] = []; const ss = sentences(text);
  for (const [type, re] of SIGNAL_PATTERNS) {
    const hit = ss.find((s) => re.test(s));
    if (hit) out.push({ type, quote: hit.slice(0, 280) });
  }
  return out;
}

const SERVICE_TERMS = [
  'seo', 'copywrit', 'email marketing', 'lifecycle', 'retention', 'activation', 'onboarding', 'content marketing', 'content writer',
  'newsletter', 'crm', 'churn', 'product-led', 'email campaign', 'drip', 'content strategy', 'blog',
];
export function serviceHits(text: string, services: string[]): number {
  const t = text.toLowerCase();
  const terms = new Set([...SERVICE_TERMS, ...services.flatMap((s) => s.toLowerCase().split(/[\s,/]+/).filter((w) => w.length > 4))]);
  let n = 0; for (const x of terms) if (t.includes(x)) n++;
  return n;
}

const MONEY = /(?:[$€£₦]|USD|NGN|GBP|EUR)\s?\d[\d,.]*\s?(?:k|m|million|thousand)?/i;
export function findBudget(text: string): { amount: string; stated: boolean } {
  const m = text.match(MONEY);
  if (m) return { amount: m[0].trim(), stated: true };
  return { amount: '', stated: /\bbudget\b/i.test(text) };
}

export function exclusionReason(text: string, url: string, p: Profile): string {
  const host = domainOf(url);
  for (const d of p.excludeDomains) if (host === d || host.endsWith('.' + d)) return 'Excluded source: ' + d;
  const t = text.toLowerCase();
  for (const term of p.excludeTerms) if (t.includes(term.toLowerCase())) return 'Excluded term: ' + term;
  return '';
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
function mkDate(y: number, m: number, d: number) {
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return '';
  return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

export interface DateInfo { date: string; basis: 'tavily' | 'text' | 'url' | 'relative' | '' }
/** Publication date with its basis, so unverified dates can be labelled as such. */
export function extractDate(text: string, url: string, published: string | undefined, today: Date): DateInfo {
  if (published) {
    const d = new Date(published);
    if (!isNaN(+d)) return { date: d.toISOString().slice(0, 10), basis: 'tavily' };
  }
  const rel = text.match(/(?:posted|published|updated)?\s*(\d{1,3})\s*(day|week|month)s?\s*ago/i);
  if (rel) {
    const n = Number(rel[1]) * (rel[2].toLowerCase() === 'day' ? 1 : rel[2].toLowerCase() === 'week' ? 7 : 30);
    return { date: new Date(+today - n * 86400000).toISOString().slice(0, 10), basis: 'relative' };
  }
  let m = text.match(/\b(20\d{2})-(\d{2})-(\d{2})\b/);
  if (m) { const d = mkDate(+m[1], +m[2], +m[3]); if (d) return { date: d, basis: 'text' }; }
  m = text.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTHS.join('|')})[a-z]*\\.?,?\\s+(20\\d{2})\\b`, 'i'));
  if (m) { const d = mkDate(+m[3], MONTHS.indexOf(m[2].toLowerCase().slice(0, 3)) + 1, +m[1]); if (d) return { date: d, basis: 'text' }; }
  m = text.match(new RegExp(`\\b(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})\\b`, 'i'));
  if (m) { const d = mkDate(+m[3], MONTHS.indexOf(m[1].toLowerCase().slice(0, 3)) + 1, +m[2]); if (d) return { date: d, basis: 'text' }; }
  m = url.match(/\/(20\d{2})\/(\d{2})(?:\/(\d{2}))?\//);
  if (m) { const d = mkDate(+m[1], +m[2], m[3] ? +m[3] : 1); if (d) return { date: d, basis: 'url' }; }
  return { date: '', basis: '' };
}

export type Availability = 'open' | 'likely_open' | 'closed' | 'unknown';
const CLOSED = /(no longer accepting|applications? (?:are |is )?(?:now )?closed|position (?:has been )?filled|(?:deadline|closing date) (?:has )?passed|this (?:job|listing|opportunity|tender|rfp) (?:is|has) (?:closed|expired)|expired|submissions? closed)/i;

export function availability(text: string, date: DateInfo, today: Date): { value: Availability; basis: string } {
  if (CLOSED.test(text)) return { value: 'closed', basis: 'Source text says the opportunity is closed.' };
  const dl = text.match(/(?:deadline|closing date|apply by|submit(?:ted)? by|due(?: date)?)[:\s]+([A-Za-z0-9 ,\-/]{6,30})/i);
  if (dl) {
    const d = new Date(dl[1].trim());
    if (!isNaN(+d) && d.getFullYear() >= 2000) {
      return +d < +today - 86400000 ? { value: 'closed', basis: 'Stated deadline ' + d.toISOString().slice(0, 10) + ' has passed.' } : { value: 'open', basis: 'Stated deadline ' + d.toISOString().slice(0, 10) + ' is still ahead.' };
    }
  }
  if (date.date) {
    const age = (+today - +new Date(date.date)) / 86400000;
    if (age > 120) return { value: 'unknown', basis: 'Source is ' + Math.round(age) + ' days old; availability unconfirmed.' };
    if (age <= 45) return { value: 'likely_open', basis: 'Published ' + Math.round(age) + ' days ago and no closing signal found (assumption, not confirmed).' };
  }
  return { value: 'unknown', basis: 'No date or deadline found.' };
}

export function inferSegment(text: string): string {
  const t = text.toLowerCase();
  if (/\b(fintech|payments?|lending|neobank|bank|wallet|remittance|insurtech|crypto)\b/.test(t)) return 'fintech';
  if (/\b(saas|software|platform|b2b software|api)\b/.test(t)) return 'SaaS';
  if (/\b(marketing agency|digital agency|creative agency|agency)\b/.test(t)) return 'marketing agency';
  if (/\b(e-?commerce|online store|shopify|retail|marketplace)\b/.test(t)) return 'e-commerce';
  return '';
}

const TZ: Record<string, string> = {
  NG: 'Africa/Lagos', GH: 'Africa/Accra', KE: 'Africa/Nairobi', ZA: 'Africa/Johannesburg', GB: 'Europe/London', IE: 'Europe/Dublin',
  DE: 'Europe/Berlin', FR: 'Europe/Paris', NL: 'Europe/Amsterdam', US: 'America/New_York', CA: 'America/Toronto',
  AU: 'Australia/Sydney', AE: 'Asia/Dubai', IN: 'Asia/Kolkata', SG: 'Asia/Singapore',
};
export function inferCountry(text: string, host: string): string {
  const tld: Record<string, string> = { ng: 'NG', gh: 'GH', ke: 'KE', za: 'ZA', uk: 'GB', ie: 'IE', de: 'DE', ca: 'CA', au: 'AU', in: 'IN', sg: 'SG' };
  const last = host.split('.').pop() ?? '';
  if (tld[last]) return tld[last];
  const t = text.toLowerCase();
  if (/\b(nigeria|lagos|abuja|port harcourt)\b/.test(t)) return 'NG';
  if (/\b(united kingdom|london|\buk\b)\b/.test(t)) return 'GB';
  if (/\b(united states|usa|new york|san francisco)\b/.test(t)) return 'US';
  if (/\b(ghana|accra)\b/.test(t)) return 'GH';
  if (/\b(kenya|nairobi)\b/.test(t)) return 'KE';
  if (/\b(south africa|cape town|johannesburg)\b/.test(t)) return 'ZA';
  return '';
}
export const timezoneFor = (country: string, fallback: string) => TZ[country] ?? fallback;

export function companyFromTitle(title: string, host: string, aggregator: boolean): string {
  const t = title.replace(/\s+/g, ' ').trim();
  let m = t.match(/^(.{2,60}?)\s+(?:is|are)\s+(?:hiring|looking|seeking)/i);
  if (m) return m[1];
  m = t.match(/\bat\s+([A-Z][\w&.' -]{1,50})(?:\s*[|\-–]|$)/);
  if (m) return m[1].trim();
  m = t.match(/[|\-–]\s*([A-Z][\w&.' ]{1,40})\s*$/);
  if (m && !aggregator) return m[1].trim();
  if (!aggregator) { const base = host.split('.')[0]; return base.charAt(0).toUpperCase() + base.slice(1); }
  return '';
}

export interface ScoreInput {
  text: string; signals: Signal[]; date: DateInfo; avail: Availability; today: Date;
  contactEmail: string; contactIsOfficial: boolean; contactRole: string; contactChannels: number;
  services: string[]; audiences: string[]; segment: string;
  /** When a prospect is matched to an offer, that offer drives relevance, budget fit and authority. */
  offer?: { name: string; relevance: number; decisionMakers: string[]; budgetFitNote: string; budgetFit: string } | null;
}
export interface ScoreResult { total: number; breakdown: Record<string, { points: number; max: number; why: string }> }

export function scoreLead(i: ScoreInput): ScoreResult {
  const b: ScoreResult['breakdown'] = {};
  const hits = serviceHits(i.text, i.services);
  const audienceHit = i.audiences.some((a) => i.text.toLowerCase().includes(a.toLowerCase().split(' ')[0])) || !!i.segment;
  b.relevance = i.offer
    ? { max: 25, points: Math.round(Math.min(100, i.offer.relevance) * 0.25), why: `Matches offer "${i.offer.name}" (${i.offer.relevance}/100)` }
    : { max: 25, points: Math.min(25, hits * 5 + (audienceHit ? 5 : 0)), why: `${hits} service term(s) matched${audienceHit ? ', target segment match' : ''}` };
  const w: Record<SignalType, number> = { procurement: 25, explicit_request: 18, freelance: 10, hiring: 6, partnership: 20 };
  const sig = i.signals.map((s) => w[s.type]);
  const intent = sig.length ? Math.min(25, Math.max(...sig) + (sig.length - 1) * 2) : 0;
  b.intent = { max: 25, points: intent, why: i.signals.length ? i.signals.map((s) => s.type).join(', ') : 'No buying language found' };
  const bud = findBudget(i.text);
  b.budget = { max: 15, points: bud.amount ? 15 : bud.stated ? 8 : 0, why: bud.amount ? 'Amount stated: ' + bud.amount : bud.stated ? 'Budget mentioned, no amount' : 'No budget evidence' };
  if (i.offer && bud.amount) {
    const f = i.offer.budgetFit;
    if (f === 'below_min') b.budget = { max: 15, points: 3, why: i.offer.budgetFitNote };
    else if (f === 'below_start') b.budget = { max: 15, points: 9, why: i.offer.budgetFitNote };
    else if (f === 'within') b.budget = { max: 15, points: 15, why: i.offer.budgetFitNote };
  }
  let timing = 0, why = 'No date';
  if (i.date.date) {
    const age = (+i.today - +new Date(i.date.date)) / 86400000;
    timing = age <= 7 ? 15 : age <= 30 ? 11 : age <= 60 ? 6 : age <= 120 ? 2 : 0;
    why = `${Math.max(0, Math.round(age))} days old (${i.date.basis})`;
  } else { timing = 3; why = 'Date not found (unverified)'; }
  if (i.avail === 'open') timing = Math.min(15, timing + 3);
  b.timing = { max: 15, points: timing, why };
  const dmHit = i.offer && i.offer.decisionMakers.length && i.contactRole && i.offer.decisionMakers.some((d) => d && i.contactRole.toLowerCase().includes(d.toLowerCase().replace(/^(head of|director of|vp of|vp)\s+/, '')));
  const auth = dmHit ? 10 : /(founder|ceo|owner|head of|director|vp|chief|cmo|growth|marketing manager|partnerships)/i.test(i.contactRole) ? (i.offer && i.offer.decisionMakers.length ? 7 : 10) : i.contactEmail ? (/^(marketing|growth|partnerships|sales)@/i.test(i.contactEmail) ? 6 : 3) : 0;
  b.authority = { max: 10, points: auth, why: dmHit ? `Role "${i.contactRole}" is a target decision-maker for this offer` : i.contactRole ? 'Role: ' + i.contactRole : i.contactEmail ? 'Role mailbox only; decision maker unknown' : 'No contact' };
  const route = i.contactEmail && i.contactIsOfficial ? 10 : i.contactChannels > 0 ? 4 : 0;
  b.contact = { max: 10, points: route, why: i.contactEmail && i.contactIsOfficial ? 'Public email on official site' : i.contactChannels ? 'Other public channel only' : 'No verified public contact' };
  let total = Object.values(b).reduce((a, x) => a + x.points, 0);
  if (i.avail === 'closed') total = Math.min(total, 15);
  return { total: Math.round(total), breakdown: b };
}

// ---- Public contact extraction from a business website (untrusted HTML) ----
const EMAIL_FIND = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g;
const BAD_LOCAL = /^(noreply|no-reply|donotreply|do-not-reply|mailer-daemon|postmaster|abuse|privacy|legal|dpo|webmaster|security|unsubscribe)$/i;
const BAD_DOMAIN = /(example\.com|sentry\.io|wixpress\.com|domain\.com|email\.com|yourcompany\.com|schema\.org)$/i;
const ASSET = /\.(png|jpe?g|gif|svg|webp|css|js)$/i;
const PREF = ['marketing', 'growth', 'partnerships', 'partner', 'sales', 'hello', 'hi', 'contact', 'info', 'team', 'support'];

export function extractEmails(html: string, siteHost: string): { email: string; official: boolean }[] {
  // Do not mistake analytics/configuration, comments or hidden template examples for published contacts.
  const visible = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  const mailtos = [...visible.matchAll(/href\s*=\s*["']mailto:([^"'?]+)[^"']*["']/gi)].map(m => m[1]).join(' ');
  const decoded = (visible.replace(/<[^>]+>/g, ' ') + ' ' + mailtos).replace(/&#64;|&commat;|\[at\]|\(at\)/gi, '@').replace(/%40/g, '@');
  const found = new Set<string>();
  for (const m of decoded.matchAll(EMAIL_FIND)) found.add(m[0].toLowerCase().replace(/\.+$/, ''));
  const out = [...found].filter((e) => {
    const [l, d] = e.split('@');
    return !BAD_LOCAL.test(l) && !BAD_DOMAIN.test(d) && !ASSET.test(e) && l.length <= 40;
  }).map((email) => ({ email, official: sameSite(email.split('@')[1], siteHost) }));
  const rank = (e: { email: string; official: boolean }) => (e.official ? 0 : 100) + (PREF.indexOf(e.email.split('@')[0]) === -1 ? 50 : PREF.indexOf(e.email.split('@')[0]));
  return out.sort((a, b) => rank(a) - rank(b)).slice(0, 6);
}
export function sameSite(a: string, b: string) {
  a = a.replace(/^www\./, ''); b = b.replace(/^www\./, '');
  return a === b || a.endsWith('.' + b) || b.endsWith('.' + a);
}

export function extractSocial(html: string): string[] {
  const out = new Set<string>();
  for (const m of html.matchAll(/https?:\/\/(?:www\.)?(?:linkedin\.com\/company\/[\w-]+|x\.com\/[\w]+|twitter\.com\/[\w]+)/gi)) out.add(m[0]);
  return [...out].slice(0, 4);
}

/** Minimal robots.txt check for User-agent: * Disallow rules. */
export function robotsAllows(robots: string, path: string): boolean {
  let applies = false; const dis: string[] = []; const allow: string[] = [];
  for (const raw of robots.split('\n')) {
    const line = raw.split('#')[0].trim(); const i = line.indexOf(':'); if (i < 0) continue;
    const k = line.slice(0, i).trim().toLowerCase(), v = line.slice(i + 1).trim();
    if (k === 'user-agent') applies = v === '*';
    else if (applies && k === 'disallow' && v) dis.push(v);
    else if (applies && k === 'allow' && v) allow.push(v);
  }
  const best = (rules: string[]) => Math.max(0, ...rules.filter((r) => path.startsWith(r)).map((r) => r.length));
  return best(allow) >= best(dis);
}

export function safePublicHost(host: string): boolean {
  if (!host || host.length > 120) return false;
  if (!host.includes('.')) return false;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) return false;
  if (/(^|\.)(localhost|local|internal|lan|home|corp)$/i.test(host)) return false;
  return /^[a-z0-9.-]+$/i.test(host);
}

/** Follow only explicitly linked, same-site contact pages, never arbitrary third-party links. */
export function contactLinks(html: string, pageUrl: string): string[] {
  const page = new URL(pageUrl);
  const links = new Set<string>();
  const content = html.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ');
  for (const m of content.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const u = new URL(m[1],page);
      if (u.protocol !== 'https:' || u.hostname.replace(/^www\./,'') !== page.hostname.replace(/^www\./,'') || u.username || u.password || u.pathname === '/') continue;
      if (!/(?:contact|about|careers|career|team|partner|work-with-us|hire-us|enquir|request-a-quote)/i.test(u.pathname + ' ' + m[2].replace(/<[^>]+>/g,' '))) continue;
      u.hash = ''; u.search = '';
      links.add(u.pathname);
    } catch { /* malformed URL */ }
    if (links.size >= 5) break;
  }
  return [...links];
}
