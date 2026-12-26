// Pure logic for multi-offer discovery: validation, matching, query planning, credit allocation, budget fit, recommendations.
import { validEmail } from './util.ts';

export type DealType = 'one_off' | 'retainer' | 'either';
export type Strategy = 'balanced' | 'immediate_cash' | 'long_term';
export const CURRENCIES = ['USD', 'NGN', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD'];
export const CHANNELS = ['Email', 'LinkedIn', 'WhatsApp', 'Public thread', 'Marketplace', 'Other'];
export const DEAL_LABEL: Record<DealType, string> = { one_off: 'One-off project', retainer: 'Retainer / long-term contract', either: 'Either' };

export interface Offer {
  id: number; name: string; status: 'active' | 'paused'; description: string; problem: string; outcome: string; icp: string;
  industries: string[]; decisionMakers: string[]; buyingSignals: string[]; searchPhrases: string[]; problemPhrases: string[]; negativeKeywords: string[];
  priceFrom: number; minDeal: number; currency: string; depositPct: number; deliveryTime: string; weeklyCapacity: string;
  proof: string; proofUrls: string[]; channel: string; exclusions: string[]; dealType: DealType; sortOrder: number;
}

const list = (v: unknown, max = 30, len = 140): string[] => {
  const raw = Array.isArray(v) ? v : String(v ?? '').split(/[\n,;]+/);
  return [...new Set(raw.map((x) => String(x).trim().replace(/\s+/g, ' ')).filter(Boolean).map((x) => x.slice(0, len)))].slice(0, max);
};
const parseJsonList = (s: string): string[] => { try { const v = JSON.parse(s); return Array.isArray(v) ? v.map(String) : []; } catch { return []; } };

export function offerFromRow(r: any): Offer {
  return {
    id: r.id, name: r.name, status: r.status === 'paused' ? 'paused' : 'active', description: r.description, problem: r.problem, outcome: r.outcome, icp: r.icp,
    industries: parseJsonList(r.industries), decisionMakers: parseJsonList(r.decision_makers), buyingSignals: parseJsonList(r.buying_signals),
    searchPhrases: parseJsonList(r.search_phrases), problemPhrases: parseJsonList(r.problem_phrases ?? '[]'), negativeKeywords: parseJsonList(r.negative_keywords), priceFrom: r.price_from, minDeal: r.min_deal,
    currency: r.currency, depositPct: r.deposit_pct, deliveryTime: r.delivery_time, weeklyCapacity: r.weekly_capacity, proof: r.proof,
    proofUrls: parseJsonList(r.proof_urls), channel: r.channel, exclusions: parseJsonList(r.exclusions), dealType: (['one_off', 'retainer'].includes(r.deal_type) ? r.deal_type : 'either') as DealType, sortOrder: r.sort_order,
  };
}

export class OfferError extends Error {}

/** Validates user input from the Offers form. Throws OfferError with a message the user can act on. */
export function validateOffer(d: Record<string, any>, existingStatus: 'active' | 'paused' = 'active'): Omit<Offer, 'id' | 'sortOrder'> {
  const name = String(d.name ?? '').trim().slice(0, 120);
  if (!name) throw new OfferError('Give the product or service a name.');
  const money = (v: unknown, label: string) => {
    const n = v === '' || v === undefined || v === null ? 0 : Number(v);
    if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new OfferError(`${label} must be a number of zero or more.`);
    return Math.round(n * 100) / 100;
  };
  const currency = String(d.currency ?? 'USD').toUpperCase();
  if (!CURRENCIES.includes(currency)) throw new OfferError('Choose a supported currency.');
  const dep = d.depositPct === '' || d.depositPct === undefined ? 50 : Number(d.depositPct);
  if (!Number.isFinite(dep) || dep < 0 || dep > 100) throw new OfferError('Deposit percentage must be between 0 and 100.');
  const dealType = String(d.dealType ?? 'either');
  if (!['one_off', 'retainer', 'either'].includes(dealType)) throw new OfferError('Choose a preferred deal type.');
  const channel = CHANNELS.includes(String(d.channel)) ? String(d.channel) : 'Email';
  const proofUrls = list(d.proofUrls, 12, 300);
  for (const u of proofUrls) { try { const x = new URL(u); if (!['http:', 'https:'].includes(x.protocol)) throw 0; } catch { throw new OfferError(`"${u}" is not a valid portfolio link. Use full https:// addresses.`); } }
  const status = d.status === 'paused' ? 'paused' : d.status === 'active' ? 'active' : existingStatus;
  const searchPhrases = list(d.searchPhrases, 20, 100);
  if (status === 'active' && !searchPhrases.length) throw new OfferError('An active offer needs at least one search phrase, otherwise discovery has nothing to look for. Add a phrase or pause the offer.');
  const priceFrom = money(d.priceFrom, 'Starting price'), minDeal = money(d.minDeal, 'Minimum viable deal');
  return {
    name, status, description: String(d.description ?? '').trim().slice(0, 2000), problem: String(d.problem ?? '').trim().slice(0, 1500), outcome: String(d.outcome ?? '').trim().slice(0, 1500),
    icp: String(d.icp ?? '').trim().slice(0, 1500), industries: list(d.industries), decisionMakers: list(d.decisionMakers), buyingSignals: list(d.buyingSignals), searchPhrases, problemPhrases: list(d.problemPhrases, 20, 160),
    negativeKeywords: list(d.negativeKeywords), priceFrom, minDeal, currency, depositPct: Math.round(dep), deliveryTime: String(d.deliveryTime ?? '').trim().slice(0, 120),
    weeklyCapacity: String(d.weeklyCapacity ?? '').trim().slice(0, 120), proof: String(d.proof ?? '').trim().slice(0, 4000), proofUrls, channel, exclusions: list(d.exclusions), dealType: dealType as DealType,
  };
}

const STOP = new Set(['the', 'and', 'for', 'with', 'you', 'your', 'our', 'are', 'that', 'this', 'from', 'have', 'who', 'will', 'can', 'any', 'all', 'need', 'looking', 'seeking']);
export const tokens = (s: string) => (s.toLowerCase().match(/[a-z0-9][a-z0-9+-]{2,}/g) ?? []).filter((w) => !STOP.has(w));
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, ' ');

export interface OfferMatch { offerId: number; name: string; score: number; reasons: string[]; excluded: string }

/** How well a piece of source text matches one offer, 0 to 100. Negative keywords and offer exclusions disqualify it. */
export function matchOffer(text: string, offer: Offer, segment = ''): OfferMatch {
  const t = norm(text);
  const words = new Set<string>(); for (const w of tokens(t)) { words.add(w); words.add(w.replace(/ies$/, 'y').replace(/s$/, '')); }
  const hasWord = (w: string) => words.has(w) || words.has(w.replace(/ies$/, 'y').replace(/s$/, ''));
  const reasons: string[] = [];
  for (const n of offer.negativeKeywords) if (n && t.includes(norm(n))) return { offerId: offer.id, name: offer.name, score: 0, reasons: [], excluded: `negative keyword "${n}"` };
  for (const x of offer.exclusions) if (x && t.includes(norm(x))) return { offerId: offer.id, name: offer.name, score: 0, reasons: [], excluded: `offer exclusion "${x}"` };
  let score = 0;
  let phraseScore = 0;
  for (const p of offer.searchPhrases) {
    const pn = norm(p); if (!pn) continue;
    if (t.includes(pn)) { phraseScore = Math.max(phraseScore, 45); reasons.push(`phrase "${p}"`); continue; }
    const pt = tokens(pn);
    if (pt.length) { const hit = pt.filter(hasWord).length; if (hit / pt.length >= 0.99 && pt.length >= 2) { phraseScore = Math.max(phraseScore, 32); reasons.push(`all words of "${p}"`); } else if (hit && hit / pt.length >= 0.5) phraseScore = Math.max(phraseScore, 14); }
  }
  score += phraseScore;
  // Plain-language problems: people often describe the pain without naming the service.
  let probScore = 0;
  for (const pp of offer.problemPhrases) {
    const pn = norm(pp); if (!pn) continue;
    if (t.includes(pn)) { probScore = Math.max(probScore, 40); reasons.push(`problem "${pp}"`); continue; }
    const pt = tokens(pn).filter((w) => w.length > 3);
    const hit = pt.filter(hasWord).length;
    if (pt.length >= 3 && hit / pt.length >= 0.75) { probScore = Math.max(probScore, 30); reasons.push(`problem like "${pp}"`); }
    else if (pt.length >= 3 && hit / pt.length >= 0.55) probScore = Math.max(probScore, 18);
  }
  score += probScore;
  let sig = 0;
  for (const s of offer.buyingSignals) if (s && t.includes(norm(s))) { sig += 12; reasons.push(`buying signal "${s}"`); }
  score += Math.min(25, sig);
  const nameTokens = tokens(offer.name).filter((w) => w.length > 3);
  const nameHits = nameTokens.filter(hasWord).length;
  if (nameTokens.length && nameHits >= Math.min(2, nameTokens.length)) { score += 12; reasons.push('offer name terms'); }
  const descTokens = [...new Set(tokens(offer.description + ' ' + offer.problem).filter((w) => w.length > 5))];
  const descHits = descTokens.filter(hasWord).length;
  score += Math.min(8, descHits * 2);
  const ind = offer.industries.find((i) => i && (t.includes(norm(i)) || (segment && norm(segment) === norm(i)) || (segment && norm(i).includes(norm(segment)))));
  if (ind) { score += 10; reasons.push(`industry ${ind}`); }
  return { offerId: offer.id, name: offer.name, score: Math.min(100, score), reasons, excluded: '' };
}

/** Best offers first. Offers with score below 20 are not a match. */
export function matchOffers(text: string, offers: Offer[], segment = ''): OfferMatch[] {
  return offers.filter((o) => o.status === 'active').map((o) => matchOffer(text, o, segment)).filter((m) => !m.excluded && m.score >= 20).sort((a, b) => b.score - a.score);
}

export function deliveryDays(s: string): number {
  const m = s.toLowerCase().match(/(\d+(?:\.\d+)?)\s*(day|week|month)/);
  if (!m) return 0;
  return Math.round(Number(m[1]) * (m[2] === 'day' ? 1 : m[2] === 'week' ? 7 : 30));
}

/** How strongly an offer should be favoured for the chosen goal. 1 is neutral. */
export function strategyFactor(o: Offer, strategy: Strategy): number {
  if (strategy === 'balanced') return 1;
  const d = deliveryDays(o.deliveryTime);
  if (strategy === 'immediate_cash') {
    let f = o.dealType === 'one_off' ? 1.6 : o.dealType === 'either' ? 1.2 : 0.6;
    if (d > 0) f *= d <= 7 ? 1.3 : d <= 14 ? 1.1 : d > 45 ? 0.8 : 1;
    return f;
  }
  return o.dealType === 'retainer' ? 1.7 : o.dealType === 'either' ? 1.2 : 0.6;
}

/** Splits a credit budget across offers by weight (largest remainder). Every chosen offer gets at least 1 if the budget allows. */
export function allocateCredits(offers: Offer[], budget: number, strategy: Strategy, prioritized: Set<number>, seed = ''): Map<number, number> {
  const out = new Map<number, number>();
  if (budget <= 0 || !offers.length) return out;
  const w = offers.map((o) => ({ o, w: strategyFactor(o, strategy) * (prioritized.has(o.id) ? 2 : 1) }));
  w.sort((a, b) => b.w - a.w || (seed ? hash(seed + a.o.id) - hash(seed + b.o.id) : a.o.sortOrder - b.o.sortOrder) || a.o.id - b.o.id);
  if (budget < w.length) { for (const x of w.slice(0, budget)) out.set(x.o.id, 1); return out; }
  for (const x of w) out.set(x.o.id, 1);
  let left = budget - w.length; const total = w.reduce((a, x) => a + x.w, 0);
  const rem = w.map((x) => { const share = (x.w / total) * left; const whole = Math.floor(share); out.set(x.o.id, out.get(x.o.id)! + whole); return { id: x.o.id, frac: share - whole, w: x.w }; });
  left -= [...out.values()].reduce((a, b) => a + b, 0) - w.length;
  rem.sort((a, b) => b.frac - a.frac || b.w - a.w);
  for (let i = 0; left > 0; i = (i + 1) % rem.length, left--) out.set(rem[i].id, out.get(rem[i].id)! + 1);
  return out;
}

function hash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }

const TEMPLATES: ((p: string, ind: string, mk: string) => string)[] = [
  (p) => `"looking for" ${p}`,
  (p, ind) => `${ind} seeking ${p}`,
  (p, _i, mk) => `hiring freelance ${p} ${mk}`,
  (p) => `${p} "request for proposal"`,
  (p, ind) => `need ${p} contract ${ind}`,
  (p, ind) => `${ind} ${p} project budget`,
  (p, ind) => `${ind} "looking for an agency" ${p}`,
  (p) => `${p} "request for quotation"`,
  (p) => `"seeking quotes" ${p}`,
];
const RETAINER_TEMPLATES: ((p: string, ind: string, mk: string) => string)[] = [
  (p, ind) => `${ind} hiring ${p} retainer`,
  (p) => `${p} "long-term" agency needed`,
];
const CASH_TEMPLATES: ((p: string, ind: string, mk: string) => string)[] = [
  (p) => `urgent ${p} freelance needed this week`,
  (p) => `${p} one-off project "deadline"`,
];

/** Customer language: how a buyer describes the problem, not how a seller names the service. */
const CUSTOMER_TEMPLATES: ((p: string, ind: string, mk: string) => string)[] = [
  (p) => `"we need help" ${p} freelancer OR agency`,
  (p, ind) => `${ind} "looking for someone to" ${p}`,
  (p) => `"can anyone recommend" ${p} agency OR freelancer`,
  (p) => `"our team needs" ${p} contractor`,
  (p, _i, mk) => `${p} "looking for a consultant" ${mk}`,
];

/** Queries for one offer, built from its own search phrases, industries and the business's markets. */
export function offerQueries(offer: Offer, markets: string[], count: number, seed: string, recent: Set<string>, strategy: Strategy = 'balanced'): string[] {
  if (count <= 0) return [];
  const phrases = offer.searchPhrases.length ? offer.searchPhrases : [offer.name];
  const inds = offer.industries.length ? offer.industries : [''];
  const mks = markets.length ? markets : [''];
  const tpl = [...TEMPLATES, ...(strategy === 'immediate_cash' || offer.dealType === 'one_off' ? CASH_TEMPLATES : []), ...(strategy === 'long_term' || offer.dealType === 'retainer' ? RETAINER_TEMPLATES : [])];
  const all: { q: string; key: string }[] = [];
  const broadMarket = mks.some(m => /^(international|global|worldwide|anywhere|remote)$/i.test(m));
  // A tiny budget gets an actual procurement/contract request, not an educational pain-point query.
  // Only use a geographic qualifier when the seller doesn't also serve international buyers.
  const localMarket = broadMarket ? '' : mks.filter(Boolean)[0] || '';
  const highIntent = phrases.flatMap(p => [
    { q: `"looking for" "${p}" ${strategy === 'immediate_cash' ? 'freelance project' : offer.dealType === 'retainer' || strategy === 'long_term' ? 'consultant retainer' : 'freelance contractor'} ${localMarket}`.trim(), key: p },
    { q: `"request for proposal" "${p}" ${localMarket}`.trim(), key: p },
    { q: `"we need" "${p}" ${strategy === 'immediate_cash' ? 'urgent freelance' : 'consultant project'} ${localMarket}`.trim(), key: p },
  ].map(x => ({...x, q:x.q.replace(/\s+/g,' ')})));
  for (const p of offer.problemPhrases ?? []) for (const [ti, f] of CUSTOMER_TEMPLATES.entries()) for (const ind of inds.slice(0, 2)) all.push({ q: f(p, ind, mks[(hash(p + ind) + ti) % mks.length]).replace(/\s+/g, ' ').trim(), key: 'cust:' + p });
  for (const p of phrases) for (const [ti, f] of tpl.entries()) for (const ind of inds) {
    const mk = mks[(hash(p + ind) + ti) % mks.length];
    const q = f(p, ind, mk).replace(/\s+/g, ' ').trim();
    all.push({ q, key: p });
  }
  const seen = new Set<string>(); const uniq = all.filter((x) => { const k = x.q.toLowerCase(); if (seen.has(k) || recent.has(k) || x.q.length > 380) return false; seen.add(k); return true; });
  uniq.sort((a, b) => hash(seed + offer.id + a.q) - hash(seed + offer.id + b.q));
  // Phrase variety first, then fill. At least a third of the searches carry a market so the markets you serve shape the results.
  const pick = (pool: { q: string; key: string }[], n: number, chosen: string[]) => {
    const used = new Set(chosen.map((q) => pool.find((x) => x.q === q)?.key).filter(Boolean) as string[]);
    for (const x of pool) { if (chosen.length >= n) break; if (chosen.includes(x.q) || used.has(x.key)) continue; used.add(x.key); chosen.push(x.q); }
    for (const x of pool) { if (chosen.length >= n) break; if (!chosen.includes(x.q)) chosen.push(x.q); }
    return chosen;
  };
  const real = mks.filter(Boolean);
  const withMarket = real.length ? uniq.filter((x) => real.some((m) => x.q.includes(m))) : [];
  const out: string[] = [];
  const strong = highIntent.filter(x => x.q.length <= 380 && !recent.has(x.q.toLowerCase()));
  // Prefer the seller's first-ranked professional terms. Diversify across phrases before rotating templates.
  const strongTarget = Math.min(count, Math.max(1, Math.ceil(count / 2)));
  pick(strong, strongTarget, out);
  if (withMarket.length && !broadMarket && out.filter(q=>real.some(m=>q.includes(m))).length < Math.ceil(count/3)) {
    pick(withMarket, Math.min(count, out.length+Math.ceil(count/3)), out);
  }
  // Wider runs deliberately reserve a slot for first-person pain language and industry context.
  if (count>=4) {
    pick(uniq.filter(x=>x.key.startsWith('cust:')), Math.min(count,out.length+1), out);
    pick(uniq.filter(x=>inds.some(i=>i && x.q.includes(i))), Math.min(count,out.length+1), out);
  }
  pick(uniq, count, out);
  return out.slice(0, count);
}

// ---------- money ----------
export interface Money { amount: number; currency: string; raw: string }
const SYM: Record<string, string> = { '$': 'USD', '£': 'GBP', '€': 'EUR', '₦': 'NGN' };
export function parseMoney(raw: string): Money | null {
  const m = raw.match(/([$€£₦]|USD|NGN|GBP|EUR|GHS|KES|ZAR|CAD|AUD)\s?(\d[\d,.]*)\s?(k|m|million|thousand)?/i);
  if (!m) return null;
  let n = Number(m[2].replace(/,/g, '')); if (!Number.isFinite(n)) return null;
  const mult = (m[3] ?? '').toLowerCase();
  if (mult === 'k' || mult === 'thousand') n *= 1000; if (mult === 'm' || mult === 'million') n *= 1_000_000;
  const cur = SYM[m[1]] ?? m[1].toUpperCase();
  return { amount: n, currency: cur, raw: m[0].trim() };
}

export type BudgetFit = 'within' | 'below_min' | 'below_start' | 'unknown' | 'currency_differs' | 'no_budget';
/** Compares a budget stated in the source with the offer's own minimum viable deal and starting price. Never converts currencies. */
export function budgetFit(offer: Offer | null, budget: Money | null): { fit: BudgetFit; note: string } {
  if (!budget) return { fit: 'no_budget', note: 'The source states no budget amount.' };
  if (!offer) return { fit: 'unknown', note: 'Budget stated: ' + budget.raw };
  if (budget.currency !== offer.currency) return { fit: 'currency_differs', note: `Budget ${budget.raw} is in ${budget.currency}; this offer is priced in ${offer.currency}. Not compared.` };
  if (offer.minDeal > 0 && budget.amount < offer.minDeal) return { fit: 'below_min', note: `Stated budget ${budget.raw} is below your minimum viable deal of ${offer.minDeal.toLocaleString('en')} ${offer.currency}.` };
  if (offer.priceFrom > 0 && budget.amount < offer.priceFrom) return { fit: 'below_start', note: `Stated budget ${budget.raw} is below your starting price of ${offer.priceFrom.toLocaleString('en')} ${offer.currency} but above your minimum.` };
  if (offer.minDeal <= 0 && offer.priceFrom <= 0) return { fit: 'unknown', note: 'No minimum deal or starting price is set for this offer, so the budget cannot be judged.' };
  return { fit: 'within', note: `Stated budget ${budget.raw} meets your pricing.` };
}

// ---------- readiness and recommendations ----------
export function offerReadiness(o: Offer): string[] {
  const w: string[] = [];
  if (!o.searchPhrases.length) w.push('No search phrases: discovery cannot look for this offer.');
  if (o.priceFrom <= 0) w.push('No starting price: recommendations cannot suggest a price.');
  if (o.minDeal <= 0) w.push('No minimum viable deal: low budgets cannot be flagged.');
  if (!o.proof.trim() && !o.proofUrls.length) w.push('No portfolio or proof: outreach will not cite any results.');
  if (!o.deliveryTime) w.push('No delivery time set.');
  if (!o.weeklyCapacity) w.push('No weekly capacity set.');
  if (!o.decisionMakers.length) w.push('No target decision-maker: authority scoring is generic.');
  return w;
}

export function approachFor(signals: string[], offer: Offer, hasEmail: boolean) {
  const lead = signals.includes('procurement') ? 'They run a formal process. Answer in the format they ask for, confirm the deadline and submission route, and keep the first message short.'
    : signals.includes('explicit_request') ? 'They asked for help in public. Reference their post, offer a short outline of how you would approach it, and ask one qualifying question.'
    : signals.includes('freelance') ? 'They want contract help. Offer a small, clearly scoped first project so the decision is easy.'
    : signals.includes('hiring') ? 'They are hiring, which is not the same as buying a service. Position a flexible contract alternative with low pressure and no assumption that they will outsource.'
    : 'No explicit buying language was found. Start with research and a useful observation, not a pitch.';
  const channel = offer.channel === 'Email' ? (hasEmail ? 'Email from your official address (the only channel this app automates).' : 'Email, but no verified contact yet: research the business site first.') : `${offer.channel}: this app does not send there. Use the draft as your script and send it yourself.`;
  return { channel, angle: lead, deal: DEAL_LABEL[offer.dealType] };
}

/** Ordering score: the qualification score nudged by the chosen goal. Never shown as the qualification itself. */
export function priorityScore(score: number, signalTypes: string[], hasBudget: boolean, offer: Offer | null, strategy: Strategy, text: string, availability: string): number {
  if (!offer) return score;
  let p = score + Math.round((strategyFactor(offer, strategy) - 1) * 10);
  const explicit = signalTypes.some((s) => s === 'procurement' || s === 'explicit_request' || s === 'freelance');
  if (strategy === 'immediate_cash' && explicit && hasBudget && ['open', 'likely_open'].includes(availability)) p += 8;
  if (strategy === 'long_term' && /\b(retainer|ongoing|long[- ]term|monthly|per month|6[- ]month|12[- ]month)\b/i.test(text)) p += 8;
  if (signalTypes.includes('procurement') || signalTypes.includes('explicit_request')) p += 3; // explicit purchasing intent first
  return Math.max(0, Math.min(130, p));
}
