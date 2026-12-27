// Pure logic for the six discovery modes. No network, no database.
import { type Offer, type Strategy, allocateCredits, offerQueries, tokens } from './offers-core.ts';
import { extractDate } from './discovery-core.ts';

export type Mode = 'explicit' | 'problem' | 'opportunity' | 'partnership' | 'trigger' | 'recovery';
export type Track = 'explicit' | 'inferred' | 'recovery';

export const MODE_LIST: Mode[] = ['explicit', 'problem', 'opportunity', 'partnership', 'trigger', 'recovery'];
export const MODES: Record<Mode, { label: string; track: Track; tavily: boolean; weight: number; blurb: string; caution: string }> = {
  explicit: { label: 'Explicit buying intent', track: 'explicit', tavily: true, weight: 4, blurb: 'Active requests for products, services, freelancers, agencies and quotations.', caution: '' },
  problem: { label: 'Problem-based intent', track: 'inferred', tavily: true, weight: 2, blurb: 'Public discussions where people describe a problem your offers solve, without naming the service.', caution: 'Inferred need. The person has not asked to buy.' },
  opportunity: { label: 'Business opportunity', track: 'inferred', tavily: true, weight: 1, blurb: 'Businesses with a visible gap on their own public website that you can legitimately address.', caution: 'Inferred need from observed gaps. They have not asked to buy.' },
  partnership: { label: 'Partnerships', track: 'explicit', tavily: true, weight: 2, blurb: 'Agencies and providers looking for contractors, subcontractors or extra delivery capacity.', caution: '' },
  trigger: { label: 'Business triggers', track: 'inferred', tavily: true, weight: 2, blurb: 'Launches, funding, expansion and seasonal campaigns that often create a need.', caution: 'Inferred need from a commercial event. They have not asked to buy.' },
  recovery: { label: 'Opportunity recovery', track: 'recovery', tavily: false, weight: 0, blurb: 'Your own Zoho conversations: interested prospects, unanswered enquiries and unfinished negotiations.', caution: 'Uses your mailbox history. No Tavily credits.' },
};
export const isMode = (m: unknown): m is Mode => typeof m === 'string' && (MODE_LIST as string[]).includes(m);

// ---------- sources to include or avoid ----------
export const DISCUSSION_DOMAINS = ['reddit.com', 'news.ycombinator.com', 'indiehackers.com', 'quora.com', 'stackexchange.com', 'community.hubspot.com', 'growthhackers.com', 'productboard.com'];
export const BUYER_POST_DOMAINS = ['linkedin.com', 'reddit.com', 'indiehackers.com', 'news.ycombinator.com'];
export const MEDIA_DOMAINS = ['techcabal.com', 'techpoint.africa', 'techcrunch.com', 'forbes.com', 'businessinsider.com', 'bloomberg.com', 'reuters.com', 'medium.com', 'substack.com', 'wikipedia.org', 'crunchbase.com', 'disrupt-africa.com', 'ventureburn.com', 'benjamindada.com', 'businessday.ng', 'nairametrics.com', 'techeconomy.ng', 'prnewswire.com', 'businesswire.com', 'globenewswire.com', 'linkedin.com', 'facebook.com', 'x.com', 'twitter.com', 'youtube.com', 'instagram.com', 'github.com'];
export const isMediaHost = (h: string) => MEDIA_DOMAINS.some((d) => h === d || h.endsWith('.' + d));

function hash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

export interface SearchJob { q: string; offerId: number; mode: Mode; topic: 'general' | 'news'; timeRange: 'week' | 'month' | 'year'; includeDomains?: string[]; excludeDomains?: string[] }

export function seasonalTerms(d: Date): string[] {
  const m = d.getUTCMonth() + 1;
  if (m === 11) return ['Black Friday', 'Cyber Monday', 'holiday season'];
  if (m === 12) return ['holiday season', 'end of year', 'New Year'];
  if (m === 1) return ['New Year', 'Q1 planning'];
  if (m === 2) return ['Valentine'];
  if (m === 3 || m === 4) return ['Ramadan', 'Easter'];
  if (m === 8 || m === 9) return ['back to school', 'Q4 planning'];
  if (m === 10) return ['Black Friday', 'Q4 campaign'];
  return ['summer campaign', 'mid-year'];
}

type Tpl = (p: string, ind: string, mk: string) => string;
const PROBLEM_TPL: Tpl[] = [(p) => p, (p, ind) => `${ind} ${p}`, (p) => `how do we fix this: ${p}`, (p) => `${p} any advice`];
const OPP_TPL: Tpl[] = [(_p, ind, mk) => `${ind} startup ${mk}`, (_p, ind, mk) => `${ind} company ${mk} blog`, (_p, ind, mk) => `${ind} business ${mk} newsletter`];
const PARTNER_TPL: Tpl[] = [(p) => `agency "looking for" "${p}" freelance contractor`, (p) => `agency "join our network" "${p}" freelancers`, (p) => `agency "contractors wanted" "${p}" subcontractor`, (p) => `agency "we need" "${p}" freelance overflow`, (p) => `agency "vendor application" "${p}" freelance`];
const TRIGGER_TPL: Tpl[] = [(_p, ind, mk) => `${ind} startup raises funding ${mk}`, (_p, ind, mk) => `${ind} company launches new product ${mk}`, (_p, ind, mk) => `${ind} expands ${mk} new market`];

function pickDistinct(qs: { q: string; key: string }[], n: number, seed: string, recent: Set<string>): string[] {
  const seen = new Set<string>();
  const uniq = qs.filter((x) => { const k = x.q.toLowerCase(); if (seen.has(k) || recent.has(k) || x.q.length > 380) return false; seen.add(k); return true; });
  uniq.sort((a, b) => hash(seed + a.q) - hash(seed + b.q));
  const out: string[] = []; const used = new Set<string>();
  for (const x of uniq) { if (out.length >= n) break; if (used.has(x.key)) continue; used.add(x.key); out.push(x.q); }
  for (const x of uniq) { if (out.length >= n) break; if (!out.includes(x.q)) out.push(x.q); }
  return out;
}

/** Searches for one offer in one mode. Uses professional terms (search phrases) and plain-language problems. */
export function modeQueries(mode: Mode, offer: Offer, markets: string[], count: number, seed: string, recent: Set<string>, strategy: Strategy, today: Date, excludeDomains: string[] = []): SearchJob[] {
  if (count <= 0 || mode === 'recovery') return [];
  const mks = markets.length ? markets : [''];
  const inds = offer.industries.length ? offer.industries : [''];
  const job = (q: string, extra: Partial<SearchJob> = {}): SearchJob => ({ q, offerId: offer.id, mode, topic: 'general', timeRange: 'month', excludeDomains, ...extra });
  const demandExcludes = [...new Set([...excludeDomains,'remoterocketship.com','wowremoteteams.com','jobleads.com'])].slice(0,25);
  // First spend goes to the original buyer's own posts, not broadly indexed advice and agencies selling the service.
  // The last (when the run has >1 credit) can cover formal procurement/direct company sites.
  const allowedBuyerDomains = BUYER_POST_DOMAINS.filter(d => !demandExcludes.some(x => d === x || d.endsWith('.' + x)));
  const focused = (partner: boolean): SearchJob[] => {
    if (!allowedBuyerDomains.length) return [];
    const phrases = offer.searchPhrases.slice(0, 6).filter(Boolean);
    const market = mks.some(m => /international|worldwide|global/i.test(m)) ? '' : mks[0] || '';
    const candidates = phrases.flatMap(p => [
      {q: partner ? `agency "looking for" "${p}" freelance ${market}` : `"looking for" "${p}" freelancer ${market}`, key:p},
      {q: partner ? `agency "need" "${p}" contractor ${market}` : `"need help with" "${p}" ${market}`, key:p},
      {q: partner ? `agency "join our" "${p}" freelance ${market}` : `"recommend" "${p}" consultant ${market}`, key:p},
    ]).map(x=>({...x,q:x.q.trim().replace(/\s+/g,' ')}));
    // Start with the main service phrase, then rotate instead of repeating a broad search.
    const first = candidates.find(x => x.q.length<=380 && !recent.has(x.q.toLowerCase()));
    const n = Math.max(1,count-1);
    if (!first) return [];
    const qs = [first.q, ...pickDistinct(candidates,n-1,seed+offer.id,new Set([...recent,first.q.toLowerCase()]))];
    return qs.map(q=>job(q,{timeRange:'week',includeDomains:allowedBuyerDomains,excludeDomains:[]}));
  };
  if (mode === 'explicit') {
    const direct=focused(false);
    const broad=offerQueries(offer, markets, count-direct.length, seed, new Set([...recent,...direct.map(j=>j.q.toLowerCase())]), strategy);
    return [...direct,...broad.map(q=>job(q,{excludeDomains:demandExcludes}))];
  }
  const all: { q: string; key: string }[] = [];
  if (mode === 'problem') {
    const phrases = offer.problemPhrases.length ? offer.problemPhrases : [offer.problem.replace(/\.$/, '').toLowerCase()].filter(Boolean);
    for (const p of phrases) for (const f of PROBLEM_TPL) for (const ind of inds.slice(0, 3)) all.push({ q: f(p, ind, '').replace(/\s+/g, ' ').trim(), key: p });
    return pickDistinct(all, count, seed + offer.id, recent).map((q) => job(q, { includeDomains: DISCUSSION_DOMAINS, excludeDomains: [] }));
  }
  if (mode === 'opportunity') {
    for (const ind of inds) for (const mk of mks) for (const f of OPP_TPL) all.push({ q: f('', ind, mk).replace(/\s+/g, ' ').trim(), key: ind + mk });
    return pickDistinct(all, count, seed + offer.id, recent).map((q) => job(q, { excludeDomains: [...MEDIA_DOMAINS.slice(0, 18), ...excludeDomains].slice(0, 25) }));
  }
  if (mode === 'partnership') {
    // Use buyer-authored requests rather than provider advertising terms such as generic white-label services.
    for (const p of offer.searchPhrases) for (const f of PARTNER_TPL) all.push({ q: f(p, '', '').replace(/\s+/g, ' ').trim(), key: p });
    const direct=focused(true);
    const picked=pickDistinct(all,count-direct.length,seed+offer.id,new Set([...recent,...direct.map(j=>j.q.toLowerCase())]));
    return [...direct,...picked.map(q=>job(q,{excludeDomains:demandExcludes}))];
  }
  // trigger
  const seasonal = seasonalTerms(today);
  for (const ind of inds) for (const mk of mks) for (const f of TRIGGER_TPL) all.push({ q: f('', ind, mk).replace(/\s+/g, ' ').trim(), key: ind + mk });
  for (const s of seasonal) for (const ind of inds.slice(0, 2)) all.push({ q: `${ind} brand ${s} campaign launch ${mks[0]}`.replace(/\s+/g, ' ').trim(), key: 'season' + s });
  return pickDistinct(all, count, seed + offer.id, recent).map((q) => job(q, { topic: 'news', timeRange: 'month' }));
}

export interface ModePlan { mode: Mode; credits: number; offers: { id: number; name: string; credits: number; prioritized: boolean; queries: SearchJob[] }[] }

/** Splits a credit budget across the chosen Tavily modes, then across offers inside each mode. Recovery never uses credits. */
export function allocateModes(modes: Mode[], budget: number, strategy: Strategy): Map<Mode, number> {
  const out = new Map<Mode, number>(); const m = modes.filter((x) => MODES[x].tavily);
  if (!m.length || budget <= 0) return out;
  const f = (mode: Mode) => {
    let w = MODES[mode].weight;
    if (strategy === 'immediate_cash') w *= mode === 'explicit' || mode === 'partnership' ? 1.6 : mode === 'opportunity' ? 0.5 : 0.8;
    if (strategy === 'long_term') w *= mode === 'trigger' || mode === 'opportunity' ? 1.6 : mode === 'explicit' ? 0.8 : 1;
    return w;
  };
  const ws = m.map((x) => ({ x, w: f(x) })).sort((a, b) => b.w - a.w);
  if (budget < ws.length) { for (const y of ws.slice(0, budget)) out.set(y.x, 1); return out; }
  for (const y of ws) out.set(y.x, 1);
  const left = budget - ws.length; const total = ws.reduce((a, y) => a + y.w, 0);
  const rem = ws.map((y) => { const share = (y.w / total) * left; const whole = Math.floor(share); out.set(y.x, out.get(y.x)! + whole); return { x: y.x, frac: share - whole }; });
  let spare = budget - [...out.values()].reduce((a, b) => a + b, 0);
  rem.sort((a, b) => b.frac - a.frac);
  for (let i = 0; spare > 0; i = (i + 1) % rem.length, spare--) out.set(rem[i].x, out.get(rem[i].x)! + 1);
  return out;
}

export function planModes(modes: Mode[], offers: Offer[], markets: string[], budget: number, strategy: Strategy, prioritized: Set<number>, seed: string, recent: Set<string>, today: Date, excludeDomains: string[]): ModePlan[] {
  const byMode = allocateModes(modes, budget, strategy);
  const taken = new Set(recent); const plans: ModePlan[] = [];
  for (const mode of MODE_LIST) {
    const c = byMode.get(mode); if (!c) continue;
    const alloc = allocateCredits(offers, c, strategy, prioritized, seed + mode);
    const plan: ModePlan = { mode, credits: 0, offers: [] };
    for (const o of offers) {
      const n = alloc.get(o.id) ?? 0; if (!n) continue;
      const jobs = modeQueries(mode, o, markets, n, seed, taken, strategy, today, excludeDomains);
      jobs.forEach((j) => taken.add(j.q.toLowerCase()));
      plan.offers.push({ id: o.id, name: o.name, credits: jobs.length, prioritized: prioritized.has(o.id), queries: jobs }); plan.credits += jobs.length;
    }
    if (plan.credits) plans.push(plan);
  }
  return plans;
}

// ---------- extraction ----------
const sentences = (t: string) => t.split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
const PROBLEM_RE = /\b(struggl(?:e|es|ed|ing)|can'?t (?:seem to|figure|get)|(?:is|are) not (?:getting|converting|working|ranking|opening|performing)|not (?:getting|converting|ranking|opening)|(?:low|poor|dropping|declining|falling|terrible|bad) (?:open rates?|conversion|engagement|retention|traffic|rankings?|activation|click)|open rates? (?:is|are) (?:low|dropping)|high churn|churn(?:ing)?|losing (?:customers|users|subscribers)|nobody (?:reads|clicks|opens|signs up|understands)|no one (?:reads|clicks|opens)|never (?:activate|convert|open|click)|don'?t know (?:how|where|what|why)|any advice|need advice|what (?:am i|are we) doing wrong|how (?:do|can|should) (?:we|i) (?:fix|improve|get|reduce|increase))\b/i;
const BUSINESS_CTX_RE = /\b(our|we|my|us)\b[^.!?]{0,80}\b(customers?|users?|subscribers?|product|startup|company|business|store|shop|site|website|blog|team|app|brand|list|signups?|revenue|saas|clients?|newsletter|emails?|content|landing page|onboarding)\b/i;

export interface ProblemHit { quote: string; context: boolean; strength: number }
export function extractProblem(text: string): ProblemHit | null {
  const ss = sentences(text);
  const hit = ss.find((s) => PROBLEM_RE.test(s));
  if (!hit) return null;
  const context = BUSINESS_CTX_RE.test(text);
  if (!context) return null; // a personal complaint is not a business problem
  const advice = /\b(any advice|need advice|how (?:do|can|should)|what (?:am i|are we) doing wrong)\b/i.test(text);
  return { quote: hit.slice(0, 280), context, strength: (advice ? 30 : 40) };
}

const PARTNER_RE = /\b(subcontract\w*|white[- ]label|overflow|freelance network|join our (?:team|network|roster|pool)|contractors? (?:wanted|needed)|vendor (?:list|onboarding|application)|extra capacity|delivery partner|associate (?:writers?|freelancers?)|freelancers? to (?:handle|support)|looking for (?:freelance|contract) \w+ to)\b/i;
export function extractPartnership(text: string): { quote: string } | null {
  if (!/\b(agency|studio|consultancy|consultants|network|firm|collective)\b/i.test(text)) return null;
  const hit = sentences(text).find((s) => PARTNER_RE.test(s));
  return hit ? { quote: hit.slice(0, 280) } : null;
}

export type TriggerType = 'funding' | 'launch' | 'expansion' | 'seasonal';
export interface TriggerHit { type: TriggerType; company: string; quote: string }
const GENERIC_START = /^(how|why|what|the|top|best|new|this|these|here|inside|report|opinion|a|an|\d)/i;
export function extractTrigger(title: string, text: string, seasonal: string[]): TriggerHit | null {
  const t = title.replace(/\s+/g, ' ').trim();
  const cap = (re: RegExp) => { const m = t.match(re); return m ? m[1].trim() : ''; };
  const ok = (c: string) => !!c && c.split(' ').length <= 6 && /^[A-Z0-9]/.test(c) && !GENERIC_START.test(c) && c.length >= 2;
  let c = cap(/^(.{2,60}?)\s+(?:raises|secures|closes|bags|lands|gets|has raised|has secured)\b/i);
  if (ok(c)) return { type: 'funding', company: c, quote: t };
  c = cap(/^(.{2,60}?)\s+(?:launches|unveils|introduces|rolls out|debuts|releases)\b/i);
  if (ok(c)) {
    const season = seasonal.find((s) => new RegExp(s.replace(/\s+/g, '\\s+'), 'i').test(t + ' ' + text));
    return { type: season ? 'seasonal' : 'launch', company: c, quote: t };
  }
  c = cap(/^(.{2,60}?)\s+(?:expands|enters|opens|extends)\b/i);
  if (ok(c)) return { type: 'expansion', company: c, quote: t };
  return null;
}

// ---------- offer categories and site gaps ----------
export type Cat = 'email' | 'lifecycle' | 'seo' | 'website' | 'automation' | 'writing';
export function offerCategories(o: Offer): Set<Cat> {
  const t = (o.name + ' ' + o.searchPhrases.join(' ')).toLowerCase(); const c = new Set<Cat>();
  if (/email|newsletter|drip/.test(t)) c.add('email');
  if (/lifecycle|retention|churn|activation|onboarding/.test(t)) c.add('lifecycle');
  if (/seo|blog|content marketing/.test(t)) c.add('seo');
  if (/website|landing|positioning|homepage|messaging/.test(t)) c.add('website');
  if (/automation|hubspot|klaviyo|crm|journey|engagement/.test(t)) c.add('automation');
  if (/writer|writing|proofread|editor|copy editor/.test(t)) c.add('writing');
  return c;
}

export interface Gap { id: string; label: string; observation: string; source: string; cats: Cat[]; weight: number }
export interface SiteSummary { title: string; description: string; h1: string; words: number; hasBlogLink: boolean; hasEmailCapture: boolean }

const strip = (h: string) => h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
const attr = (re: RegExp, h: string) => (h.match(re)?.[1] ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);

export function allDates(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) out.push(`${m[1]}-${m[2]}-${m[3]}`);
  const months = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec';
  for (const m of text.matchAll(new RegExp(`\\b(${months})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})\\b`, 'gi'))) { const d = extractDate(m[0], '', undefined, new Date()); if (d.date) out.push(d.date); }
  for (const m of text.matchAll(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${months})[a-z]*\\.?,?\\s+(20\\d{2})\\b`, 'gi'))) { const d = extractDate(m[0], '', undefined, new Date()); if (d.date) out.push(d.date); }
  return out;
}

/** Observed gaps on a business's own public site. Every gap is something that was actually seen, with the page it was seen on. */
export function analyzeSite(home: { html: string; url: string }, blog: { html: string; url: string } | null, today: Date): { summary: SiteSummary; gaps: Gap[] } {
  const text = strip(home.html);
  const title = attr(/<title[^>]*>([\s\S]*?)<\/title>/i, home.html);
  const description = attr(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i, home.html) || attr(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i, home.html);
  const h1 = strip(attr(/<h1[^>]*>([\s\S]*?)<\/h1>/i, home.html));
  const words = text ? text.split(/\s+/).length : 0;
  const links = [...home.html.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => m[1].toLowerCase());
  const hasBlogLink = links.some((l) => /\/(blog|insights|resources|articles|news|learn|journal|stories)(\/|$)/.test(l));
  const emailRe = /<input[^>]+type=["']?email|<input[^>]+name=["']?email|newsletter|subscribe/i;
  const hasEmailCapture = emailRe.test(home.html) || (blog ? emailRe.test(blog.html) : false);
  const gaps: Gap[] = []; const src = home.url;
  const today0 = +today;
  if (!hasBlogLink && !blog) gaps.push({ id: 'no_blog', label: 'No blog or resources section', observation: 'No link to a blog, resources or articles section was found on the homepage.', source: src, cats: ['seo', 'writing'], weight: 3 });
  if (blog) {
    const ds = allDates(strip(blog.html) + ' ' + [...blog.html.matchAll(/datetime=["']([^"']+)["']/gi)].map((m) => m[1]).join(' ')).sort();
    const newest = ds.at(-1);
    if (newest) { const age = Math.round((today0 - +new Date(newest)) / 86400000); if (age > 180) gaps.push({ id: 'stale_blog', label: 'Blog not updated recently', observation: `The newest post dated on the blog page is ${newest} (${age} days ago).`, source: blog.url, cats: ['seo', 'writing'], weight: 3 }); }
  }
  if (!hasEmailCapture) gaps.push({ id: 'no_email_capture', label: 'No email sign-up found', observation: 'No email sign-up form or newsletter prompt was found on the homepage.', source: src, cats: ['email', 'lifecycle', 'automation'], weight: 3 });
  if (words < 120 || !h1) gaps.push({ id: 'thin_homepage', label: 'Thin or unclear homepage copy', observation: words < 120 ? `The homepage has only about ${words} words of visible text.` : 'The homepage has no main heading (h1).', source: src, cats: ['website', 'writing'], weight: 2 });
  if (!description) gaps.push({ id: 'no_meta_description', label: 'No meta description', observation: 'The homepage has no meta description, which search results use as the preview text.', source: src, cats: ['seo', 'website'], weight: 1 });
  return { summary: { title, description, h1, words, hasBlogLink, hasEmailCapture }, gaps };
}

/** Which of the seller's offers best fits a set of observed gaps. */
export function offerForGaps(gaps: Gap[], offers: Offer[]): { offer: Offer; weight: number; gaps: Gap[] } | null {
  let best: { offer: Offer; weight: number; gaps: Gap[] } | null = null;
  for (const o of offers.filter((x) => x.status === 'active')) {
    const cats = offerCategories(o); const g = gaps.filter((x) => x.cats.some((c) => cats.has(c)));
    const w = g.reduce((a, x) => a + x.weight, 0);
    if (w > (best?.weight ?? 0)) best = { offer: o, weight: w, gaps: g };
  }
  return best;
}

export function offersForTrigger(type: TriggerType, offers: Offer[]): Offer | null {
  const want: Record<TriggerType, Cat[]> = { funding: ['website', 'seo', 'lifecycle'], launch: ['email', 'website', 'lifecycle'], expansion: ['lifecycle', 'website', 'email'], seasonal: ['email', 'automation', 'website'] };
  let best: Offer | null = null; let bw = 0;
  for (const o of offers.filter((x) => x.status === 'active')) { const cats = offerCategories(o); const w = want[type].reduce((a, c, i) => a + (cats.has(c) ? 3 - i : 0), 0); if (w > bw) { bw = w; best = o; } }
  return best;
}

// ---------- separate scoring for inferred needs ----------
export interface InferredScore { total: number; breakdown: Record<string, { points: number; max: number; why: string }> }
const clamp = (n: number, max: number) => Math.max(0, Math.min(max, Math.round(n)));
const ageDays = (date: string, today: Date) => (date ? Math.round((+today - +new Date(date)) / 86400000) : -1);
const fresh = (date: string, today: Date, max: number) => { const a = ageDays(date, today); return a < 0 ? Math.round(max * 0.2) : a <= 7 ? max : a <= 14 ? Math.round(max * 0.7) : a <= 30 ? Math.round(max * 0.4) : 0; };

export function scoreInferred(i: { mode: 'problem' | 'opportunity' | 'trigger'; offerRelevance: number; date: string; today: Date; hasContact: boolean; problem?: ProblemHit | null; gaps?: Gap[]; trigger?: TriggerType; segmentMatch: boolean }): InferredScore {
  const b: InferredScore['breakdown'] = {};
  if (i.mode === 'problem') b.evidence = { max: 40, points: clamp(i.problem?.strength ?? 0, 40), why: i.problem ? 'A business problem is described in the thread' : 'No problem statement' };
  if (i.mode === 'opportunity') { const w = (i.gaps ?? []).reduce((a, g) => a + g.weight, 0); b.evidence = { max: 40, points: clamp(w * 5, 40), why: `${(i.gaps ?? []).length} observed gap(s) on their own site` }; }
  if (i.mode === 'trigger') b.evidence = { max: 40, points: ({ funding: 30, launch: 28, expansion: 26, seasonal: 18 } as Record<string, number>)[i.trigger ?? 'seasonal'] ?? 18, why: `Commercial event: ${i.trigger}` };
  b.offer_fit = { max: 25, points: clamp(i.offerRelevance * 0.25, 25), why: `Matches your offer at ${i.offerRelevance}/100` };
  b.freshness = { max: 15, points: fresh(i.date, i.today, 15), why: i.date ? `Source dated ${i.date}` : 'No date (observed today)' };
  b.segment = { max: 10, points: i.segmentMatch ? 10 : 0, why: i.segmentMatch ? 'In one of the offer target industries' : 'Industry not confirmed' };
  b.contact = { max: 10, points: i.hasContact ? 10 : 0, why: i.hasContact ? 'Public business email on their own site' : 'No verified public contact yet' };
  return { total: Object.values(b).reduce((a, x) => a + x.points, 0), breakdown: b };
}
export const INFERRED_CAP = 75; // an inferred need can never outrank a strong explicit request

// ---------- next action and approach ----------
export function nextAction(p: { status: string; track: string; discovery_mode: string; contact_email: string; availability: string; offerName: string; mode_data?: any; sentCount: number; inboundCount: number }): string[] {
  const out: string[] = [];
  const md = p.mode_data ?? {};
  if (['won', 'lost', 'rejected', 'duplicate'].includes(p.status)) return ['No action: this prospect is ' + p.status + '.'];
  if (['declined', 'bounced', 'unsubscribed'].includes(p.status)) return ['Do not contact. This prospect ' + p.status.replace('ed', 'ed') + ' and is suppressed.'];
  if (p.track === 'recovery') {
    const c = md.recovery?.category;
    if (c === 'unanswered_enquiry') out.push('Reply today: they wrote to you and the last message is theirs. Draft a reply in Conversations.');
    else if (c === 'unfinished_negotiation') out.push('Send a short check-in about the open proposal; offer to adjust scope or timing.');
    else if (c === 'interested_gone_quiet') out.push('Send one gentle follow-up; they showed interest and went quiet.');
    else out.push('Send one follow-up in the same thread; after that, stop unless they reply.');
    out.push('Record any quote and cleared payment under Sales.');
    return out;
  }
  if (p.status === 'replied' || p.status === 'in_conversation') return ['Answer their message in Conversations and move towards a scoped quote.', 'Ask for budget, timeline and decision-maker if not yet known.'];
  if (p.status === 'quote_sent') return ['Follow up on the quote: confirm scope, price and start date.', 'Record acceptance and the deposit once cleared.'];
  if (p.sentCount > 0) return ['Wait for the follow-up gap, then send the next follow-up (maximum two).', 'Check Conversations for replies.'];
  if (p.availability === 'closed') return ['The opportunity looks closed. Reject it or confirm the source is still live.'];
  if (!p.contact_email) {
    if (p.discovery_mode === 'problem') return ['Reply helpfully in the public thread. Do not pitch or message the person privately.', 'Only if they ask, share your relevant example or link.'];
    return ['Research the business site for a public contact (Research contact).', 'If none is published, use the public channels listed or skip it.'];
  }
  if (p.track === 'inferred') return [`Review the observed facts, then draft a low-pressure ${md.mode_label ?? 'observation'}-based note about ${p.offerName || 'your offer'}.`, 'Approve it yourself. Inferred needs are never auto-approved.'];
  out.push(`Draft the first email for "${p.offerName || 'the matched offer'}", referencing their request.`, 'Approve it (one at a time in manual mode); it is scheduled in their business hours.');
  out.push('After a reply, send a scoped quote and record it under Sales.');
  return out;
}

export function modeApproach(mode: Mode, signals: string[]): string {
  switch (mode) {
    case 'problem': return 'They described a problem in a public discussion. Contribute a genuinely useful answer first. Do not pitch in the thread or contact the person privately unless they invite it.';
    case 'opportunity': return 'They have not asked for help. Open with one specific, verified observation about their site and a short, useful suggestion. Make it easy to say no.';
    case 'partnership': return 'This is an agency seeking delivery capacity. Pitch as a reliable subcontractor: your speciality, turnaround, capacity and samples. Ask about their contractor onboarding and rate card.';
    case 'trigger': return 'A recent commercial event may have created a need. Congratulate on the specific event, link it to a relevant problem, and offer something small and concrete. Do not assume they need you.';
    case 'recovery': return 'This is an existing conversation. Refer to it directly, keep it short, and ask one clear question to move it forward.';
    default: return signals.includes('procurement') ? 'They run a formal process. Answer in the format they ask for and confirm the deadline.' : 'They asked for help. Reference their request and offer a short outline.';
  }
}
export { tokens };
