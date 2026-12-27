import test from 'node:test';
import assert from 'node:assert/strict';
import { GROWNOWNOW_OFFERS } from '../../src/offers-seed.ts';
import * as oc from '../../src/offers-core.ts';
import * as mc from '../../src/modes-core.ts';
import * as rc from '../../src/recovery-core.ts';

const SEED: oc.Offer[] = GROWNOWNOW_OFFERS.map((o, i) => ({ id: i + 1, sortOrder: i, ...oc.validateOffer(o) }));
const email = SEED.find((o) => o.name.startsWith('Email'))!, seo = SEED.find((o) => o.name.startsWith('Product-led'))!;
const TODAY = new Date('2026-12-07T10:00:00Z');

test('problem extraction needs a described business problem, not a personal complaint', () => {
  const ok = mc.extractProblem('We run a small SaaS company and our email open rates are low. Nobody clicks our onboarding emails. Any advice?');
  assert.ok(ok && /open rates are low/.test(ok.quote)); assert.equal(ok!.context, true);
  assert.equal(mc.extractProblem('I struggle with my sleep schedule and cannot figure out how to wake up early. Any advice?'), null);
  assert.equal(mc.extractProblem('We love our new office and our team is great.'), null);
});
test('partnership extraction needs an agency-type organisation asking for outside delivery capacity', () => {
  assert.ok(mc.extractPartnership('Pixel Agency is a digital marketing agency looking for white-label freelance writers to handle overflow work.'));
  assert.equal(mc.extractPartnership('We are a bakery looking for white-label packaging.'), null);
  assert.equal(mc.extractPartnership('Dull Studio is a design studio hiring a full-time designer.'), null);
});
test('trigger extraction finds the company and event from a headline, and ignores generic articles', () => {
  assert.deepEqual(mc.extractTrigger('Kolpay raises $2M seed to expand payments', '', [])?.type, 'funding');
  assert.equal(mc.extractTrigger('Kolpay raises $2M seed', '', [])?.company, 'Kolpay');
  assert.equal(mc.extractTrigger('Shopzy launches loyalty app', '', ['Black Friday'])?.type, 'launch');
  assert.equal(mc.extractTrigger('Shopzy launches loyalty app for Black Friday', '', ['Black Friday'])?.type, 'seasonal');
  assert.equal(mc.extractTrigger('Nova expands into Kenya', '', [])?.type, 'expansion');
  for (const t of ['10 tips for founders this year', 'How startups raise money', 'The best fintech apps']) assert.equal(mc.extractTrigger(t, '', []), null, t);
  assert.ok(mc.seasonalTerms(new Date('2026-11-10')).includes('Black Friday')); assert.ok(mc.seasonalTerms(new Date('2026-07-10')).length > 0);
});
test('each mode builds its own kind of search: professional terms, plain-language problems, discussions, news, agencies, company sites', () => {
  const none = new Set<string>(); const go = (m: mc.Mode, n = 6) => mc.modeQueries(m, email, ['Nigeria'], n, 's', none, 'balanced', TODAY);
  const explicit = go('explicit'), problem = go('problem'), opp = go('opportunity'), partner = go('partnership'), trig = go('trigger'), rec = go('recovery');
  assert.ok(explicit.every((j) => [...email.searchPhrases, ...email.problemPhrases].some((p) => j.q.includes(p)))); assert.ok(explicit.every((j) => j.topic === 'general')); assert.equal(explicit[0].timeRange,'week'); assert.ok(explicit[0].includeDomains?.includes('linkedin.com')); assert.ok(explicit.some(j=>!j.includeDomains),'larger budgets include direct procurement/company searches');
  assert.ok(problem.length >= 3 && problem.every((j) => email.problemPhrases.some((p) => j.q.includes(p)))); assert.ok(problem.every((j) => j.includeDomains?.includes('reddit.com')));
  assert.ok(opp.every((j) => /startup|company|business/.test(j.q)) && opp.every((j) => j.excludeDomains!.includes('techcabal.com')));
  assert.ok(partner.every((j) => /agency|white label|network|vendor/i.test(j.q)));
  assert.ok(trig.every((j) => j.topic === 'news')); assert.ok(trig.some((j) => /raises|launches|expands|campaign/.test(j.q)));
  assert.deepEqual(rec, [], 'recovery searches nothing');
  const again = mc.modeQueries('problem', email, [], 6, 's', new Set(problem.map((j) => j.q.toLowerCase())), 'balanced', TODAY); assert.equal(again.filter((j) => problem.some((p) => p.q === j.q)).length, 0);
  assert.ok(mc.modeQueries('problem', { ...email, problemPhrases: [] }, [], 3, 's', none, 'balanced', TODAY).length > 0, 'falls back to the written customer problem');
});
test('credit allocation across modes respects the budget, gives every chosen web mode a share, and ignores recovery', () => {
  const sum = (m: Map<unknown, number>) => [...m.values()].reduce((a, b) => a + b, 0);
  const all: mc.Mode[] = ['explicit', 'problem', 'opportunity', 'partnership', 'trigger', 'recovery'];
  for (const b of [5, 8, 12, 20]) for (const s of ['balanced', 'immediate_cash', 'long_term'] as const) { const a = mc.allocateModes(all, b, s); assert.equal(sum(a), b); assert.ok(!a.has('recovery')); assert.equal(a.size, 5); }
  const cash = mc.allocateModes(['explicit', 'trigger', 'opportunity'], 12, 'immediate_cash'), long = mc.allocateModes(['explicit', 'trigger', 'opportunity'], 12, 'long_term');
  assert.ok(cash.get('explicit')! > long.get('explicit')!); assert.ok(long.get('trigger')! > cash.get('trigger')!);
  assert.equal(sum(mc.allocateModes(all, 3, 'balanced')), 3); assert.equal(mc.allocateModes(['recovery'], 10, 'balanced').size, 0); assert.equal(mc.allocateModes(all, 0, 'balanced').size, 0);
  const plans = mc.planModes(['explicit', 'problem'], SEED, ['Nigeria'], 10, 'balanced', new Set(), 'seed', new Set(), TODAY, []);
  assert.ok(plans.reduce((a, p) => a + p.credits, 0) <= 10); assert.deepEqual(plans.map((p) => p.mode).sort(), ['explicit', 'problem']);
});
test('site analysis reports only gaps that were observed, with the page seen', () => {
  const thin = mc.analyzeSite({ html: '<title>X</title><h1>Pay</h1><p>Fast.</p>', url: 'https://x.example/' }, null, TODAY);
  assert.deepEqual(thin.gaps.map((g) => g.id).sort(), ['no_blog', 'no_email_capture', 'no_meta_description', 'thin_homepage']); assert.ok(thin.gaps.every((g) => g.source === 'https://x.example/' && g.observation.length > 10));
  const words = 'word '.repeat(200);
  const good = `<title>Y</title><meta name="description" content="desc"><h1>Hello</h1><p>${words}</p><a href="/blog">Blog</a><form><input type="email"></form>`;
  const fresh = mc.analyzeSite({ html: good, url: 'https://y.example/' }, { html: '<time datetime="2026-12-01">post</time>', url: 'https://y.example/blog' }, TODAY); assert.deepEqual(fresh.gaps, []);
  const stale = mc.analyzeSite({ html: good, url: 'https://y.example/' }, { html: '<time datetime="2023-02-10">Feb 10, 2023</time>', url: 'https://y.example/blog' }, TODAY);
  assert.deepEqual(stale.gaps.map((g) => g.id), ['stale_blog']); assert.match(stale.gaps[0].observation, /2023-02-10/); assert.equal(stale.gaps[0].source, 'https://y.example/blog');
  assert.equal(mc.analyzeSite({ html: good, url: 'u' }, null, TODAY).summary.description, 'desc');
});
test('gaps map to the offer that addresses them, and triggers to the offer with the best affinity', () => {
  const gaps: mc.Gap[] = [{ id: 'no_email_capture', label: 'x', observation: 'y', source: 's', cats: ['email', 'lifecycle', 'automation'], weight: 3 }];
  assert.match(mc.offerForGaps(gaps, SEED)!.offer.name, /Email|Lifecycle|automation/i);
  assert.equal(mc.offerForGaps([{ ...gaps[0], cats: ['seo'] }], [email]), null, 'no fitting offer means no recommendation');
  assert.ok(mc.offersForTrigger('funding', SEED)); assert.ok([...mc.offerCategories(seo)].includes('seo')); assert.equal(mc.offersForTrigger('launch', SEED.map((o) => ({ ...o, status: 'paused' as const }))), null);
});
test('inferred scoring is separate, capped, and driven by its own evidence', () => {
  const base = { today: TODAY, hasContact: false, segmentMatch: true };
  const strong = mc.scoreInferred({ ...base, mode: 'trigger', trigger: 'funding', offerRelevance: 60, date: '2026-12-05', hasContact: true });
  const weak = mc.scoreInferred({ ...base, mode: 'trigger', trigger: 'seasonal', offerRelevance: 20, date: '2026-09-01', segmentMatch: false });
  assert.ok(strong.total > weak.total); assert.ok(Object.keys(strong.breakdown).includes('evidence')); assert.ok(!Object.keys(strong.breakdown).includes('intent'));
  const opp = mc.scoreInferred({ ...base, mode: 'opportunity', offerRelevance: 40, date: '', gaps: [{ weight: 3 } as mc.Gap, { weight: 3 } as mc.Gap, { weight: 2 } as mc.Gap] }); assert.equal(opp.breakdown.evidence.points, 40);
  assert.equal(mc.INFERRED_CAP, 75); assert.ok(Object.values(strong.breakdown).reduce((a, b) => a + b.max, 0) === 100);
});
test('next actions and approach depend on the mode and never suggest contacting people who opted out', () => {
  const base = { status: 'qualified', track: 'explicit', discovery_mode: 'explicit', contact_email: 'a@b.com', availability: 'open', offerName: 'Email', sentCount: 0, inboundCount: 0 };
  assert.match(mc.nextAction(base)[0], /Draft the first email/); assert.match(mc.nextAction({ ...base, contact_email: '', discovery_mode: 'problem', track: 'inferred' })[0], /public thread/);
  assert.match(mc.nextAction({ ...base, track: 'inferred', discovery_mode: 'opportunity' })[1], /never auto-approved/); assert.match(mc.nextAction({ ...base, status: 'unsubscribed' })[0], /Do not contact/);
  assert.match(mc.nextAction({ ...base, track: 'recovery', discovery_mode: 'recovery', mode_data: { recovery: { category: 'unfinished_negotiation' } } })[0], /check-in/); assert.match(mc.nextAction({ ...base, sentCount: 1 })[0], /follow-up gap/);
  assert.match(mc.modeApproach('problem', []), /Do not pitch/); assert.match(mc.modeApproach('opportunity', []), /verified observation/); assert.match(mc.modeApproach('partnership', []), /subcontractor/); assert.match(mc.modeApproach('trigger', []), /specific event/);
});

const NOW = Math.floor(TODAY.getTime() / 1000), DAY = 86400;
const ev = (o: Partial<rc.MailEv> & { folder: 'inbox' | 'sent' }, days: number): rc.MailEv => ({ id: Math.random().toString(36).slice(2), from: '', to: '', subject: 'Hello', snippet: '', cls: '', at: NOW - days * DAY, ...o });
const analyse = (events: rc.MailEv[], suppressed: string[] = []) => rc.analyzeHistory(events, { own: new Set(['hello@grownownow.com']), suppressed: new Set(suppressed), now: NOW });

test('history analysis finds unanswered enquiries, unfinished negotiations, quiet interest and unanswered outreach', () => {
  const r = analyse([
    ev({ folder: 'inbox', from: 'a@blue.example', subject: 'Question about copy', snippet: 'Can you help with our newsletter? What are your rates?', cls: 'price' }, 6),
    ev({ folder: 'inbox', from: 'b@cedar.example', subject: 'Proposal', snippet: 'Thanks for the quote, budget is tight', cls: 'price' }, 25), ev({ folder: 'sent', to: 'b@cedar.example', subject: 'Re: Proposal', snippet: 'Happy to adjust scope' }, 22),
    ev({ folder: 'inbox', from: 'c@dune.example', subject: 'Interested', snippet: 'Sounds good, tell me more', cls: 'interested' }, 30), ev({ folder: 'sent', to: 'c@dune.example', subject: 'Re: Interested', snippet: 'Here is more detail' }, 20),
    ev({ folder: 'sent', to: 'd@echo.example', subject: 'Intro', snippet: 'I would love to help' }, 10),
  ]);
  const cat = (e: string) => r.candidates.find((c) => c.email === e)?.category;
  assert.equal(cat('a@blue.example'), 'unanswered_enquiry'); assert.equal(cat('b@cedar.example'), 'unfinished_negotiation'); assert.equal(cat('c@dune.example'), 'interested_gone_quiet'); assert.equal(cat('d@echo.example'), 'sent_no_reply');
  assert.equal(r.candidates[0].email, 'a@blue.example', 'unanswered enquiry ranks first');
});
test('history analysis protects and ignores: declines, unsubscribes, bounces, automated senders, suppressed contacts, old and exhausted threads', () => {
  const r = analyse([
    ev({ folder: 'inbox', from: 'no@thanks.example', snippet: 'No thanks', cls: 'decline' }, 5), ev({ folder: 'inbox', from: 'u@sub.example', snippet: 'unsubscribe me', cls: 'unsubscribe' }, 5), ev({ folder: 'inbox', from: 'x@bounce.example', snippet: 'bounce', cls: 'bounce' }, 5),
    ev({ folder: 'inbox', from: 'noreply@auto.example', subject: 'Your receipt', snippet: 'receipt' }, 3), ev({ folder: 'inbox', from: 'billing@vendor.example', subject: 'Your invoice', snippet: 'invoice' }, 3),
    ev({ folder: 'inbox', from: 'sup@pressed.example', snippet: 'Can you help? What are your rates?' }, 3), ev({ folder: 'inbox', from: 'old@ancient.example', snippet: 'Can you help? rates?' }, 400),
    ev({ folder: 'sent', to: 'e@many.example', subject: 'A' }, 20), ev({ folder: 'sent', to: 'e@many.example', subject: 'B' }, 15), ev({ folder: 'sent', to: 'e@many.example', subject: 'C' }, 10),
    ev({ folder: 'inbox', from: 'hello@grownownow.com', snippet: 'own address' }, 2),
  ], ['sup@pressed.example']);
  assert.equal(r.candidates.length, 0, JSON.stringify(r.candidates.map((c) => c.email))); assert.deepEqual(r.hardStops.map((h) => h.reason).sort(), ['bounced', 'declined', 'unsubscribed']);
  const reasons = r.skipped.map((s) => s.reason).join('|'); assert.match(reasons, /automated/); assert.match(reasons, /suppressed/); assert.match(reasons, /older than/); assert.match(reasons, /followed up twice/);
});
test('recovery follow-ups use only mailbox facts, contain no placeholders or prices, and always include an opt-out', () => {
  for (const category of ['unanswered_enquiry', 'unfinished_negotiation', 'interested_gone_quiet', 'sent_no_reply'] as rc.RecCategory[]) {
    const d = rc.recoveryDraft({ category, subject: 'Email copy', lastAt: NOW - 6 * DAY, firstName: '' }, 'GrowNowNow');
    assert.match(d.subject, /^Re: Email copy/); assert.ok(!/\[[^\]]+\]/.test(d.body)); assert.ok(!/[$€£₦]|\d+%/.test(d.body)); assert.match(d.body, /2026-12-01/); assert.match(d.body, /I will stop writing/); assert.match(d.body, /GrowNowNow$/);
  }
  assert.equal(rc.isAutomated('noreply@x.com'), true); assert.equal(rc.isAutomated('alex@blue.example'), false); assert.equal(rc.isAutomated('team@zoho.com'), true);
});

test('one-credit partnership discovery targets original recent buyer posts, with excluded domains honored',()=>{
 const p=mc.modeQueries('partnership',email,['Nigeria','International'],1,'2026-12-26',new Set(),'balanced',TODAY,['upwork.com']);
 assert.equal(p.length,1);
 assert.match(p[0].q,/agency "looking for" "email marketing" freelance/);
 assert.equal(p[0].timeRange,'week');
 assert.ok(p[0].includeDomains?.includes('linkedin.com'));
 assert.ok(!p[0].includeDomains?.includes('upwork.com'));
 const other=mc.modeQueries('partnership',email,['International'],1,'2026-12-26',new Set([p[0].q.toLowerCase()]),'balanced',TODAY,['linkedin.com']);
 assert.notEqual(other[0].q,p[0].q); assert.ok(!other[0].includeDomains?.includes('linkedin.com'));
 assert.equal(other[0].timeRange,'week');
});
