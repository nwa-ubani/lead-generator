import test from 'node:test';
import assert from 'node:assert/strict';
import { GROWNOWNOW_OFFERS } from '../../src/offers-seed.ts';
import * as oc from '../../src/offers-core.ts';
import { scoreLead, parseProfile, DEFAULT_PROFILE, extractSignals } from '../../src/discovery-core.ts';
import { ruleBasedDraft, safeProofLines } from '../../src/ai.ts';

const mk = (o: Record<string, any>, id: number): oc.Offer => ({ id, sortOrder: id, ...oc.validateOffer(o) });
const SEED = GROWNOWNOW_OFFERS.map((o, i) => mk(o, i + 1));
const byName = (s: string) => SEED.find((o) => o.name.startsWith(s))!;

test('validation: required name, phrases for active offers, currency, deposit, links, list parsing', () => {
  assert.throws(() => oc.validateOffer({ name: '' }), /name/i);
  assert.throws(() => oc.validateOffer({ name: 'X', status: 'active', searchPhrases: '' }), /search phrase/i);
  assert.doesNotThrow(() => oc.validateOffer({ name: 'X', status: 'paused' }));
  assert.throws(() => oc.validateOffer({ name: 'X', searchPhrases: 'a', currency: 'XYZ' }), /currency/i);
  assert.throws(() => oc.validateOffer({ name: 'X', searchPhrases: 'a', depositPct: 150 }), /Deposit/);
  assert.throws(() => oc.validateOffer({ name: 'X', searchPhrases: 'a', priceFrom: -5 }), /Starting price/);
  assert.throws(() => oc.validateOffer({ name: 'X', searchPhrases: 'a', proofUrls: 'not a url' }), /portfolio link/);
  const v = oc.validateOffer({ name: 'X', searchPhrases: 'a\nb, c\n\n a ', industries: ['fintech', 'fintech'], dealType: 'retainer', priceFrom: '1500.555' });
  assert.deepEqual(v.searchPhrases, ['a', 'b', 'c']); assert.deepEqual(v.industries, ['fintech']); assert.equal(v.dealType, 'retainer'); assert.equal(v.priceFrom, 1500.56);
});

test('the six GrowNowNow starter offers are valid, independent, and carry no invented prices or proof', () => {
  assert.equal(SEED.length, 6); assert.equal(new Set(SEED.map((o) => o.name)).size, 6);
  for (const o of SEED) { assert.ok(o.searchPhrases.length >= 3, o.name); assert.equal(o.priceFrom, 0); assert.equal(o.minDeal, 0); assert.equal(o.proof, ''); assert.equal(o.proofUrls.length, 0); assert.ok(oc.offerReadiness(o).some((w) => /starting price/.test(w))); }
});

test('matching routes a prospect to the most relevant of the six offers', () => {
  const top = (t: string) => oc.matchOffers(t, SEED)[0]?.name ?? '';
  assert.match(top('We are looking for a freelance proofreader and copy editor for our blog'), /^Freelance writing and proofreading/);
  assert.match(top('Seeking an SEO content writer for B2B blog content to grow organic traffic'), /^Product-led SEO/);
  assert.match(top('We need a website copywriter for landing page copywriting and product positioning'), /^Website copy/);
  assert.match(top('We are looking for an email copywriter to improve our email open rates and newsletter'), /^Email marketing/);
  assert.match(top('Request for proposal: lifecycle marketing, onboarding emails and churn reduction'), /^Lifecycle/);
  assert.match(top('Hiring a marketing automation consultant, a Klaviyo consultant for customer engagement journeys'), /^Marketing automation/);
  assert.deepEqual(oc.matchOffers('We need a plumber for a leaking pipe', SEED), []);
});
test('negative keywords and offer exclusions disqualify an offer; paused offers never match', () => {
  const p = byName('Freelance writing');
  assert.match(oc.matchOffer('looking for a freelance writer for an academic essay thesis', p).excluded, /negative keyword/);
  assert.match(oc.matchOffer('freelance proofreader for adult content', p).excluded, /exclusion/);
  assert.ok(oc.matchOffer('freelance proofreader wanted', p).score >= 20);
  const paused = { ...p, status: 'paused' as const };
  assert.deepEqual(oc.matchOffers('freelance proofreader wanted', [paused]), []);
});

test('credit allocation follows the goal and explicit prioritisation, and always sums to the budget', () => {
  const sum = (m: Map<number, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const proof = { ...byName('Freelance writing'), dealType: 'one_off' as const, deliveryTime: '3 days' }, life = { ...byName('Lifecycle'), dealType: 'retainer' as const };
  for (const budget of [2, 6, 12, 20]) for (const s of ['balanced', 'immediate_cash', 'long_term'] as const) assert.equal(sum(oc.allocateCredits(SEED, budget, s, new Set())), Math.min(budget, budget));
  const cash = oc.allocateCredits([proof, life], 10, 'immediate_cash', new Set()), long = oc.allocateCredits([proof, life], 10, 'long_term', new Set());
  assert.ok(cash.get(proof.id)! > cash.get(life.id)!, 'cash favours the quick one-off project'); assert.ok(long.get(life.id)! > long.get(proof.id)!, 'long-term favours the retainer');
  const bal = oc.allocateCredits([proof, life], 10, 'balanced', new Set([life.id])); assert.ok(bal.get(life.id)! > bal.get(proof.id)!, 'prioritised offer gets more');
  const few = oc.allocateCredits(SEED, 3, 'balanced', new Set([5])); assert.equal(sum(few), 3); assert.ok(few.has(5), 'prioritised offer is kept when credits are short');
  assert.equal(oc.allocateCredits([], 10, 'balanced', new Set()).size, 0); assert.equal(oc.allocateCredits(SEED, 0, 'balanced', new Set()).size, 0);
});

test('queries come from the offer own phrases, industries and markets, avoid recent ones, and differ by goal', () => {
  const o = byName('Email marketing');
  const qs = oc.offerQueries(o, ['Kenya'], 12, 'seed', new Set());
  assert.equal(new Set(qs).size, qs.length); assert.ok(qs.length >= 8);
  assert.ok(qs.every((q) => [...o.searchPhrases, ...o.problemPhrases].some((p) => q.includes(p))), 'every query contains one of this offer phrases');
  assert.ok(qs.some((q) => /we need help|looking for someone|recommend|our team needs|consultant/.test(q)), 'some queries use customer language');
  assert.ok(qs.some((q) => o.industries.some((i) => q.includes(i))), 'industries are used'); assert.ok(qs.some((q) => q.includes('Kenya')), 'markets are used');
  assert.ok(!qs.some((q) => /proofread|lifecycle|churn/.test(q)), 'no phrases from other offers');
  const again = oc.offerQueries(o, ['Kenya'], 12, 'seed', new Set(qs.map((q) => q.toLowerCase()))); assert.equal(again.filter((q) => qs.includes(q)).length, 0);
  assert.ok(oc.offerQueries({ ...o, dealType: 'one_off' }, [], 40, 's', new Set(), 'immediate_cash').some((q) => /urgent|deadline/.test(q)), 'cash goal adds urgent project searches');
  assert.ok(oc.offerQueries({ ...o, dealType: 'retainer' }, [], 40, 's', new Set(), 'long_term').some((q) => /retainer|long-term/.test(q)), 'long-term goal adds retainer searches');
  assert.deepEqual(oc.offerQueries(o, [], 0, 's', new Set()), []);
});

test('money parsing and budget fit against the offer own minimum and starting price, with no currency conversion', () => {
  assert.deepEqual(oc.parseMoney('Budget: $3,000 per month'), { amount: 3000, currency: 'USD', raw: '$3,000' });
  assert.equal(oc.parseMoney('₦500,000')!.currency, 'NGN'); assert.equal(oc.parseMoney('£2k')!.amount, 2000); assert.equal(oc.parseMoney('EUR 1.5m')!.amount, 1_500_000); assert.equal(oc.parseMoney('no money here'), null);
  const o = { ...byName('Email marketing'), priceFrom: 1000, minDeal: 800, currency: 'USD' };
  assert.equal(oc.budgetFit(o, oc.parseMoney('$500')).fit, 'below_min'); assert.equal(oc.budgetFit(o, oc.parseMoney('$900')).fit, 'below_start');
  assert.equal(oc.budgetFit(o, oc.parseMoney('$5,000')).fit, 'within'); assert.equal(oc.budgetFit(o, oc.parseMoney('₦900,000')).fit, 'currency_differs');
  assert.equal(oc.budgetFit(o, null).fit, 'no_budget'); assert.equal(oc.budgetFit({ ...o, priceFrom: 0, minDeal: 0 }, oc.parseMoney('$5')).fit, 'unknown');
});

test('priority: immediate cash lifts quick one-off work with stated budgets; long-term lifts retainers; explicit intent always helps', () => {
  const one = { ...byName('Freelance writing'), dealType: 'one_off' as const, deliveryTime: '5 days' }, ret = { ...byName('Lifecycle'), dealType: 'retainer' as const };
  const t = 'looking for a freelancer, budget $500';
  assert.ok(oc.priorityScore(60, ['explicit_request'], true, one, 'immediate_cash', t, 'open') > oc.priorityScore(60, ['explicit_request'], true, ret, 'immediate_cash', t, 'open'));
  assert.ok(oc.priorityScore(60, ['explicit_request'], true, ret, 'long_term', 'ongoing monthly retainer', 'open') > oc.priorityScore(60, ['explicit_request'], true, one, 'long_term', 'ongoing monthly retainer', 'open'));
  assert.ok(oc.priorityScore(60, ['explicit_request'], false, one, 'balanced', t, 'open') > oc.priorityScore(60, ['hiring'], false, one, 'balanced', t, 'open'));
  assert.equal(oc.priorityScore(60, [], false, null, 'balanced', '', 'open'), 60);
});

test('scoring uses the offer: relevance, budget against minimum deal, and target decision-makers', () => {
  const o = { ...byName('Email marketing'), priceFrom: 1000, minDeal: 800 };
  const base = { text: 'x', signals: extractSignals('We are looking for an email copywriter.'), date: { date: '2026-12-04', basis: 'tavily' as const }, avail: 'open' as const, today: new Date('2026-12-06'), contactEmail: 'a@b.com', contactIsOfficial: true, contactRole: '', contactChannels: 0, services: [], audiences: [], segment: 'SaaS' };
  const mkOffer = (rel: number, fit: string, note: string) => ({ name: o.name, relevance: rel, decisionMakers: o.decisionMakers, budgetFitNote: note, budgetFit: fit });
  const hi = scoreLead({ ...base, text: 'email copywriter budget $5,000', offer: mkOffer(90, 'within', 'ok') }), lo = scoreLead({ ...base, text: 'email copywriter budget $5,000', offer: mkOffer(30, 'within', 'ok') });
  assert.ok(hi.breakdown.relevance.points > lo.breakdown.relevance.points); assert.equal(hi.breakdown.relevance.points, 23);
  const below = scoreLead({ ...base, text: 'budget $300', offer: mkOffer(80, 'below_min', 'below your minimum viable deal') });
  assert.equal(below.breakdown.budget.points, 3); assert.match(below.breakdown.budget.why, /minimum viable deal/);
  const dm = scoreLead({ ...base, contactRole: 'Head of Growth', offer: mkOffer(80, 'within', 'ok') }), other = scoreLead({ ...base, contactRole: 'Intern', offer: mkOffer(80, 'within', 'ok') });
  assert.equal(dm.breakdown.authority.points, 10); assert.match(dm.breakdown.authority.why, /target decision-maker/); assert.ok(other.breakdown.authority.points < 10);
  assert.equal(Object.values(hi.breakdown).reduce((a, b) => a + b.max, 0), 100);
});

test('business profile keeps the original fields and adds location, markets, portfolio, competitors, voice and credentials', () => {
  const p = parseProfile(JSON.stringify({ business: 'GrowNowNow', website: 'https://grownownow.com', services: 'a\nb', location: 'Lagos, Nigeria', markets: 'Nigeria\nUK', portfolioUrls: ['https://x.com/a', 'javascript:alert(1)', 'nope'], competitors: ['rival.com', 'Some Agency'], brandVoice: 'Warm and plain', credentials: 'Line one\nLine two' }));
  assert.deepEqual(p.services, ['a', 'b']); assert.equal(p.location, 'Lagos, Nigeria'); assert.deepEqual(p.markets, ['Nigeria', 'UK']); assert.deepEqual(p.portfolioUrls, ['https://x.com/a']);
  assert.deepEqual(p.competitors, ['rival.com', 'Some Agency']); assert.equal(p.brandVoice, 'Warm and plain'); assert.ok(p.excludeDomains.includes('upwork.com'));
  assert.deepEqual(parseProfile('{}').markets, DEFAULT_PROFILE.markets);
});

test('rule-based drafts present only the matched offer, quote only safe owner proof, link portfolio, and never state prices', () => {
  const o = { ...byName('Email marketing'), proof: 'Wrote onboarding emails for a payments startup\nGrew a client list by 40%\nCharged $500 per sequence', proofUrls: ['https://grownownow.com/work'] };
  const profile = { ...DEFAULT_PROFILE, brandVoice: 'Professional and polite', credentials: '' };
  assert.deepEqual(safeProofLines(o, profile), ['Wrote onboarding emails for a payments startup']);
  const prospect = { company: 'Mailly', contact_name: 'Sam Lee', contact_email: 'a@b.com', source_url: 'https://mailly.example/jobs', source_title: 'Mailly needs email help', evidence: 'email', segment: 'e-commerce', facts: [{ claim: 'Source text (explicit request): "We are looking for a freelance email copywriter."', source: 'x' }] };
  const d = ruleBasedDraft({ prospect, profile, signature: 'GrowNowNow', step: 'initial', offer: o });
  assert.match(d.body, /email marketing and conversion copywriting/i); assert.match(d.body, /Dear Sam/); assert.match(d.body, /For reference: Wrote onboarding emails/); assert.match(d.body, /grownownow\.com\/work/);
  assert.ok(!/40%|\$500|lifecycle|proofreading/i.test(d.body)); assert.match(d.notes.join(' '), /Offer used: Email marketing/);
  const none = ruleBasedDraft({ prospect, profile: DEFAULT_PROFILE, signature: 'GrowNowNow', step: 'initial', offer: byName('Lifecycle') });
  assert.ok(!/For reference/.test(none.body), 'no proof on file means no proof claims');
});

test('approach and readiness guidance', () => {
  const o = byName('Lifecycle');
  assert.match(oc.approachFor(['procurement'], o, true).angle, /formal process/); assert.match(oc.approachFor(['hiring'], o, true).angle, /not the same as buying/);
  assert.match(oc.approachFor(['explicit_request'], { ...o, channel: 'LinkedIn' }, true).channel, /send it yourself/); assert.match(oc.approachFor([], o, false).angle, /No explicit buying language/);
  assert.equal(oc.offerReadiness({ ...o, priceFrom: 100, minDeal: 50, proof: 'x', deliveryTime: '1 week', weeklyCapacity: '2' }).length, 0);
  assert.equal(oc.deliveryDays('2 weeks'), 14); assert.equal(oc.deliveryDays('3 days'), 3); assert.equal(oc.deliveryDays('soon'), 0);
});

test('one-credit international discovery prioritizes explicit buyer language over generic pain and location', () => {
  const life = byName('Lifecycle');
  const first = oc.offerQueries(life,['Nigeria','International'],1,'2026-12-26',new Set());
  assert.equal(first.length,1);
  assert.match(first[0], /"looking for" "lifecycle marketing" consultant/);
  assert.doesNotMatch(first[0], /Nigeria|customers churn|International/);
  assert.notDeepEqual(oc.offerQueries(life,['International'],1,'2026-12-26',new Set(first.map(q=>q.toLowerCase()))), first);
  const local=oc.offerQueries(life,['Nigeria'],1,'2026-12-26',new Set());
  assert.match(local[0], /Nigeria$/);
});
