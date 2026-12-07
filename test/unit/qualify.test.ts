import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluate, contactRouteFor, type Seller, type Facts } from '../../src/qualify-core.ts';
import { detectGeo, employmentType, parsePay, judgeAvailability, extractIdentity, classifyResult } from '../../src/classify.ts';

const seller: Seller = { country: 'NG', minDealValueUsd: 500, excludeTerms: ['unpaid'], excludeDomains: [], skills: [], allowFullTime: false };
const base = (over: Partial<Facts> & { text?: string; title?: string; url?: string } = {}): Facts => {
  const title = over.title ?? 'Freelance email copywriter at Acme'; const text = over.text ?? 'Acme is looking for a freelance email copywriter. Apply now.'; const url = over.url ?? 'https://acme.example/jobs/1';
  return {
    cls: classifyResult({ url, title, text }, { competitors: [], hasOfferMatch: true }), geo: detectGeo(title, text, url), employment: employmentType(title, text), pay: parsePay(text), identity: extractIdentity(url, title, text),
    availability: judgeAvailability(text, '', new Date('2026-12-07')), host: new URL(url).hostname, text, relevance: 60, offerName: 'Email', requestQuote: 'looking for', hasEmail: false, contactRoute: 'none', researched: false, track: 'explicit', ...over,
  } as Facts;
};

test('hard eligibility beats a high score: location, on-site, full-time and minimum value reject before anything else', () => {
  assert.equal(evaluate(base({ text: 'Acme is looking for a freelance email copywriter. USA only. Apply now.' }), seller).queue, 'rejected');
  assert.equal(evaluate(base({ text: 'Acme is looking for a freelance email copywriter. On-site in Chicago. Apply now.' }), seller).queue, 'rejected');
  assert.equal(evaluate(base({ title: 'Email Marketing Manager', text: 'Acme is hiring. Full-time. Salary $90,000 per year. Benefits. Apply now.' }), seller).queue, 'rejected');
  const low = evaluate(base({ text: 'Acme is looking for a freelance email copywriter. Budget $100 for the project. Apply now.' }), seller); assert.equal(low.queue, 'rejected'); assert.match(low.reasons[0], /minimum deal value/);
  assert.equal(evaluate(base({ relevance: 100, text: 'Acme is looking for a freelance copywriter. Unpaid trial. Apply now.' }), seller).queue, 'rejected');
});

test('worldwide listings are not rejected, and unresearched ones go to the research queue, never outreach', () => {
  const d = evaluate(base({ text: 'Acme is looking for a freelance email copywriter. Worldwide, remote. Apply now.' }), seller);
  assert.equal(d.queue, 'research'); assert.equal(d.eligible, 'yes');
});

test('after research a published email makes it contactable, a form or listing never becomes an email route', () => {
  const mail = evaluate(base({ researched: true, hasEmail: true, contactRoute: 'published_email', text: 'Acme is looking for a freelance email copywriter. Worldwide. Apply now.' }), seller); assert.ok(['contactable', 'outreach_ready'].includes(mail.queue));
  const form = evaluate(base({ researched: true, contactRoute: 'application_form', text: 'Acme is looking for a freelance email copywriter. Worldwide. Apply now.' }), seller); assert.equal(form.queue, 'qualified'); assert.match(form.next, /Do not email/);
  const none = evaluate(base({ researched: true, contactRoute: 'none', text: 'Acme is looking for a freelance email copywriter. Worldwide. Apply now.' }), seller); assert.equal(none.queue, 'research');
  const guessed = evaluate(base({ researched: true, contactRoute: 'guessed_email', text: 'Acme is looking for a freelance email copywriter. Worldwide. Apply now.' }), seller); assert.equal(guessed.queue, 'research');
});

test('an unknown buyer cannot leave the research queue; the four measures are reported separately', () => {
  const d = evaluate(base({ researched: true, contactRoute: 'published_email', hasEmail: true, identity: { name: '', key: '', confidence: 'none', basis: 'x', kind: 'listing' }, text: 'Looking for a freelance email copywriter. Worldwide. Apply now.' }), seller);
  assert.equal(d.queue, 'research'); assert.deepEqual(Object.keys(d.dims).sort(), ['commercial', 'confidence', 'intent', 'relevance']);
});

test('route order: published email, form, listing, contact page, profile, guess, none', () => {
  assert.equal(contactRouteFor({ emails: [{ email: 'a@b.co', published: true }], formUrl: 'x' }).route, 'published_email');
  assert.equal(contactRouteFor({ emails: [{ email: 'a@b.co', published: false }], guessed: 'a@b.co' }).route, 'guessed_email');
  assert.equal(contactRouteFor({ emails: [] }).route, 'none');
});
