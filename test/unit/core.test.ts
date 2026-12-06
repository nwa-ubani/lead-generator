import test from 'node:test';
import assert from 'node:assert/strict';
import { inWindow, nextSlot } from '../../src/schedule.ts';
import * as core from '../../src/discovery-core.ts';
import { classifyInbound, sensitiveReasons, unsupportedClaims, ruleBasedDraft } from '../../src/ai.ts';
import { decrypt, encrypt, hashPassword, mask, constantTimeEqual } from '../../src/crypto.ts';
import { explainZoho, cleanUrl } from '../../src/zoho.ts';

const W = { startHour: 9, endHour: 16 };
const KEY = Buffer.alloc(32, 3).toString('base64');

test('send window: Mon-Fri 09:00-16:00 in the recipient zone, including daylight saving', () => {
  assert.equal(inWindow('Africa/Lagos', new Date('2026-12-07T09:30:00+01:00'), W), true);   // Monday
  assert.equal(inWindow('Africa/Lagos', new Date('2026-12-06T10:00:00+01:00'), W), false);  // Sunday
  assert.equal(inWindow('Africa/Lagos', new Date('2026-12-07T16:00:00+01:00'), W), false);  // closes at 16:00
  assert.equal(inWindow('America/New_York', new Date('2026-07-08T09:00:00-04:00'), W), true); // EDT
  assert.equal(inWindow('America/New_York', new Date('2026-07-08T14:00:00Z'), W), true);     // 10:00 EDT
  assert.equal(inWindow('Europe/London', new Date('2026-12-07T08:59:00Z'), W), false);
});
test('nextSlot lands in the recipient window and never in the past', () => {
  const from = new Date('2026-12-06T20:00:00Z'); // Sunday evening UTC
  for (const tz of ['Africa/Lagos', 'Europe/London', 'America/New_York', 'Australia/Sydney']) {
    const s = nextSlot(tz, from, W); assert.ok(s >= from); assert.equal(inWindow(tz, s, W), true, tz);
  }
  assert.equal(nextSlot('Africa/Lagos', from, W).toISOString(), '2026-12-07T08:00:00.000Z'); // Monday 09:00 WAT
});

test('queries are generated from services x audiences, avoid recent ones, and are distinct', () => {
  const q = core.generateQueries(core.DEFAULT_PROFILE, 8, '2026-12-06', new Set());
  assert.equal(q.length, 8); assert.equal(new Set(q).size, 8);
  const q2 = core.generateQueries(core.DEFAULT_PROFILE, 8, '2026-12-06', new Set(q.map((x) => x.toLowerCase())));
  assert.equal(q2.filter((x) => q.includes(x)).length, 0);
  assert.ok(q.every((x) => x.length < 380));
  assert.ok(q.some((x) => /fintech|SaaS|e-commerce|agency/i.test(x)));
});
test('signals: procurement, explicit request, freelance and hiring are recognised', () => {
  const s = core.extractSignals('We issue a Request for Proposal. We are looking for a freelance writer. Apply now.').map((x) => x.type);
  assert.deepEqual(s.sort(), ['explicit_request', 'freelance', 'hiring', 'procurement']);
  assert.deepEqual(core.extractSignals('Our blog about cats'), []);
});
test('exclusions: Upwork and unpaid work', () => {
  const p = core.DEFAULT_PROFILE;
  assert.match(core.exclusionReason('hi', 'https://www.upwork.com/jobs/1', p), /upwork/);
  assert.match(core.exclusionReason('This is an unpaid role for exposure', 'https://x.com/a', p), /unpaid/);
  assert.equal(core.exclusionReason('paid retainer', 'https://acme.example/a', p), '');
});
test('dates: explicit, relative and URL dates carry their basis; closed text is detected', () => {
  const today = new Date('2026-12-06T00:00:00Z');
  assert.deepEqual(core.extractDate('x', 'https://a.b/c', '2026-12-01T10:00:00Z', today), { date: '2026-12-01', basis: 'tavily' });
  assert.deepEqual(core.extractDate('Posted 3 days ago', 'https://a.b/c', undefined, today), { date: '2026-12-03', basis: 'relative' });
  assert.deepEqual(core.extractDate('Published on 12 November 2026', 'https://a.b/c', undefined, today), { date: '2026-11-12', basis: 'text' });
  assert.deepEqual(core.extractDate('nothing', 'https://a.b/2026/10/05/post', undefined, today), { date: '2026-10-05', basis: 'url' });
  assert.equal(core.extractDate('nothing', 'https://a.b/post', undefined, today).date, '');
  assert.equal(core.availability('Applications are closed', { date: '', basis: '' }, today).value, 'closed');
  assert.equal(core.availability('Deadline: 2026-11-01', { date: '', basis: '' }, today).value, 'closed');
  assert.equal(core.availability('Deadline: 2027-01-15', { date: '', basis: '' }, today).value, 'open');
  assert.equal(core.availability('We want a writer', { date: '2026-12-01', basis: 'tavily' }, today).value, 'likely_open');
  assert.equal(core.availability('We want a writer', { date: '2026-05-01', basis: 'tavily' }, today).value, 'unknown');
});
test('scoring rewards intent, budget, recency, authority and a verified contact; closed leads are capped', () => {
  const base = { text: 'RFP for email marketing and SEO copywriting. Budget $5,000.', signals: core.extractSignals('Request for proposal. We are looking for an agency.'), date: { date: '2026-12-04', basis: 'tavily' as const }, avail: 'open' as const, today: new Date('2026-12-06'), contactEmail: 'marketing@x.com', contactIsOfficial: true, contactRole: 'Head of Growth', contactChannels: 0, services: core.DEFAULT_PROFILE.services, audiences: core.DEFAULT_PROFILE.audiences, segment: 'fintech' };
  const strong = core.scoreLead(base);
  const weak = core.scoreLead({ ...base, text: 'a page about cats', segment: '', signals: [], contactEmail: '', contactIsOfficial: false, contactRole: '', date: { date: '', basis: '' } });
  const closed = core.scoreLead({ ...base, avail: 'closed' });
  assert.ok(strong.total >= 85, 'strong ' + strong.total); assert.ok(weak.total <= 15, 'weak ' + weak.total); assert.ok(closed.total <= 15);
  assert.equal(Object.values(strong.breakdown).reduce((a, b) => a + b.max, 0), 100);
});
test('contact extraction prefers official role mailboxes and drops noreply/asset/placeholder addresses', () => {
  const html = '<a href="mailto:hello@acme.com">x</a> noreply@acme.com logo@2x.png press@other.com jane&#64;acme.com you@example.com marketing@acme.com';
  const e = core.extractEmails(html, 'acme.com'); const list = e.map((x) => x.email);
  assert.equal(list[0], 'marketing@acme.com'); assert.ok(list.includes('hello@acme.com') && list.includes('jane@acme.com'));
  assert.ok(!list.includes('noreply@acme.com') && !list.includes('you@example.com') && !list.some((x) => x.endsWith('.png')));
  assert.equal(e.find((x) => x.email === 'press@other.com')?.official, false);
});
test('robots.txt rules', () => {
  assert.equal(core.robotsAllows('User-agent: *\nDisallow: /', '/contact'), false);
  assert.equal(core.robotsAllows('User-agent: *\nDisallow: /admin\n', '/contact'), true);
  assert.equal(core.robotsAllows('User-agent: *\nDisallow: /\nAllow: /contact', '/contact'), true);
  assert.equal(core.robotsAllows('User-agent: googlebot\nDisallow: /', '/contact'), true);
  assert.equal(core.robotsAllows('', '/x'), true);
});
test('SSRF guard rejects private and non-public hosts', () => {
  for (const h of ['localhost', '127.0.0.1', '10.0.0.5', 'intranet', 'host.internal', '[::1]', 'a b.com']) assert.equal(core.safePublicHost(h), false, h);
  assert.equal(core.safePublicHost('acme.co.uk'), true);
});
test('segment, country and timezone inference', () => {
  assert.equal(core.inferSegment('a payments company'), 'fintech'); assert.equal(core.inferSegment('online store on Shopify'), 'e-commerce');
  assert.equal(core.inferCountry('based in Lagos', 'x.com'), 'NG'); assert.equal(core.inferCountry('', 'x.co.ke'), 'KE');
  assert.equal(core.timezoneFor('GB', 'Africa/Lagos'), 'Europe/London'); assert.equal(core.timezoneFor('', 'Africa/Lagos'), 'Africa/Lagos');
});

test('inbound classification: bounce, unsubscribe, auto reply, decline, price, interest', () => {
  assert.equal(classifyInbound('mailer-daemon@zoho.com', 'Undeliverable', ''), 'bounce');
  assert.equal(classifyInbound('a@b.com', 'Re: hi', 'please unsubscribe me'), 'unsubscribe');
  assert.equal(classifyInbound('a@b.com', 'Automatic reply: away', 'I am out of the office'), 'auto_reply');
  assert.equal(classifyInbound('a@b.com', 'Re', 'No thanks, not interested'), 'decline');
  assert.equal(classifyInbound('a@b.com', 'Re', 'How much does it cost?'), 'price');
  assert.equal(classifyInbound('a@b.com', 'Re', 'Sounds good, let us schedule a call'), 'interested');
});
test('sensitive content detection: prices, discounts, terms, payment, complaints', () => {
  assert.ok(sensitiveReasons('Our fee is $500').length); assert.ok(sensitiveReasons('20% off for you, a discount').length);
  assert.ok(sensitiveReasons('sign this contract with exclusivity').length); assert.ok(sensitiveReasons('send a deposit').length); assert.ok(sensitiveReasons('I will take legal action').length);
  assert.deepEqual(sensitiveReasons('Happy to share a short outline of how we would approach it.'), []);
});
test('unsupported claims: invented statistics and testimonials are caught', () => {
  assert.ok(unsupportedClaims('We increased retention by 43%', 'source text').length); assert.ok(unsupportedClaims('Our clients like Acme saw results', 'nothing').length);
  assert.deepEqual(unsupportedClaims('We would write emails', 'nothing'), []);
});
test('rule-based draft uses only source facts, includes opt-out, and never states prices', () => {
  const d = ruleBasedDraft({ prospect: { company: 'Paynest', contact_name: '', contact_email: 'a@b.com', source_url: 'https://paynest.example/rfp', source_title: 'RFP', evidence: 'lifecycle marketing', segment: 'fintech', facts: [{ claim: 'Source text (explicit request): "We are seeking an agency for lifecycle marketing."', source: 'x' }, { claim: 'Budget figure in source: $3,000', source: 'x' }] }, profile: core.DEFAULT_PROFILE, signature: 'GrowNowNow', step: 'initial' });
  assert.equal(d.by, 'rules'); assert.match(d.body, /seeking an agency/); assert.match(d.body, /will not contact you again/); assert.deepEqual(sensitiveReasons(d.body), []); assert.ok(!/\d+%|guarantee/i.test(d.body));
});

test('credential encryption: round trip, per-name binding, tamper detection, random IV', async () => {
  const c1 = await encrypt(KEY, 'secret-value', 'tavily_api_key'); const c2 = await encrypt(KEY, 'secret-value', 'tavily_api_key');
  assert.notEqual(c1, c2); assert.ok(!c1.includes('secret-value'));
  assert.equal(await decrypt(KEY, c1, 'tavily_api_key'), 'secret-value');
  await assert.rejects(decrypt(KEY, c1, 'zoho_client_secret'), 'ciphertext bound to its setting name');
  await assert.rejects(decrypt(Buffer.alloc(32, 4).toString('base64'), c1, 'tavily_api_key'), 'wrong master key');
  const parts = c1.split('.'); parts[2] = parts[2].slice(0, -4) + 'AAAA'; await assert.rejects(decrypt(KEY, parts.join('.'), 'tavily_api_key'), 'tampered');
  await assert.rejects(encrypt('', 'x', 'k'));
});
test('password hashing is salted and verifiable; masking shows at most the last 4 characters', async () => {
  const a = await hashPassword('a long passphrase 123'); const b = await hashPassword('a long passphrase 123');
  assert.notEqual(a.hash, b.hash); assert.equal((await hashPassword('a long passphrase 123', a.salt)).hash, a.hash); assert.notEqual((await hashPassword('other', a.salt)).hash, a.hash);
  assert.equal(constantTimeEqual('abc', 'abc'), true); assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.equal(mask('short'), '••••••••'); assert.equal(mask('abcdefghijklmnop'), '••••••••mnop');
});
test('Zoho URL allow-list and actionable error messages', () => {
  const env: any = {};
  assert.equal(cleanUrl(env, 'https://accounts.zoho.eu/', 'accounts'), 'https://accounts.zoho.eu');
  assert.equal(cleanUrl(env, 'https://mail.zoho.com.au', 'mail'), 'https://mail.zoho.com.au');
  for (const bad of ['https://evil.com', 'https://accounts.zoho.com.evil.com', 'http://accounts.zoho.com', 'https://mail.zoho.com', 'http://127.0.0.1:9']) assert.throws(() => cleanUrl(env, bad, 'accounts'), bad);
  assert.match(explainZoho(200, { error: 'invalid_code' }, 'x'), /expire/); assert.match(explainZoho(200, { error: 'invalid_client' }, 'x'), /Client ID/);
  assert.match(explainZoho(403, {}, 'x'), /scopes/); assert.match(explainZoho(429, {}, 'x'), /rate limiting/); assert.match(explainZoho(404, {}, 'x'), /region/);
});
