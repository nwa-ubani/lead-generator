import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyResult, detectGeo, employmentType, extractIdentity, judgeAvailability, parsePay, sameOpportunity, OPPORTUNITY_CLASSES } from '../../src/classify.ts';

const ctx = { competitors: [], hasOfferMatch: true };

test('how-to-hire Klaviyo articles are educational, not businesses hiring', () => {
  for (const [url, title] of [
    ['https://www.example-agency.com/blog/how-to-hire-a-klaviyo-expert', 'How to Hire a Klaviyo Expert: What to Look For'],
    ['https://www.somesite.com/resources/klaviyo-expert-cost', 'Hire a Klaviyo Expert: Cost and Agency Rates in 2026'],
  ]) {
    const c = classifyResult({ url, title, text: 'Looking for a Klaviyo expert? Here is a guide to choosing one and what they cost.' }, ctx);
    assert.equal(c.cls, 'educational_article', title);
    assert.equal(OPPORTUNITY_CLASSES.has(c.cls), false);
  }
});

test('job list pages and directories are not opportunities', () => {
  const c = classifyResult({ url: 'https://www.shine.com/job-search/freelance-content-writer-jobs', title: '1,284 Freelance Content Writer Jobs hiring now', text: 'Browse jobs' }, ctx);
  assert.equal(c.cls, 'aggregator');
  assert.equal(classifyResult({ url: 'https://clutch.co/agencies/email-marketing', title: 'Top email marketing agencies', text: 'x' }, ctx).cls, 'aggregator');
});

test('a service provider page is not a buyer', () => {
  const c = classifyResult({ url: 'https://writeagency.io/services', title: 'Hire a freelance copywriter | Writeagency', text: 'Our team of vetted writers. Book a free call. Get a free quote.' }, ctx);
  assert.ok(['provider_ad', 'competitor'].includes(c.cls));
});

test('Complexly USA-only listing is rejected for a Nigeria-based seller', () => {
  const g = detectGeo('Freelance Content Writer at Complexly', 'Remote Location 🇺🇸 USA Only. Contract role. Apply now', 'https://remotive.com/remote-jobs/writing/x-1');
  assert.ok(g.regions.includes('US'));
  assert.ok(g.status === 'strict' || g.status === 'stated');
});

test('remote alone is not worldwide', () => {
  assert.equal(detectGeo('Content writer', 'This is a remote role. Apply now.', 'https://x.com/a').status, 'unspecified_remote');
  assert.equal(detectGeo('Content writer', 'Work from anywhere in the world', 'https://x.com/a').status, 'worldwide');
});

test('full-time staff jobs are not freelance', () => {
  assert.equal(employmentType('Email Marketing Manager', 'Full-time. Salary $90,000 per year. Benefits package. Apply now').type, 'full_time');
  assert.equal(employmentType('Freelance Email Copywriter', 'Contract basis, per project').type, 'freelance');
});

test('recent publication does not make an opportunity likely open', () => {
  const today = new Date('2026-12-07');
  const a = judgeAvailability('Copywriter wanted for projects.', '2026-12-05', today);
  assert.notEqual(a.status, 'open');
  assert.equal(judgeAvailability('Apply by 2027-01-15', '', today).status, 'open');
  assert.equal(judgeAvailability('Applications closed', '2026-12-05', today).status, 'closed');
  assert.equal(judgeAvailability('Apply by 2026-10-01', '', today).status, 'closed');
});

test('identity: aggregator hosts never become the business', () => {
  const i = extractIdentity('https://www.shine.com/jobs/freelance-email-marketer/seal-commerce/12345678', 'Freelance Email Marketer at Seal Commerce', 'Seal Commerce is looking for a freelance email marketer. Apply now.');
  assert.match(i.name, /Seal Commerce/i);
  const j = extractIdentity('https://up2staff.com/jobs/email-marketer-seal-commerce-98765', 'Email Marketer - Seal Commerce', 'Seal Commerce is hiring an email marketer on contract.');
  assert.equal(i.key, j.key);
  assert.ok(sameOpportunity({ key: i.key, title: 'Freelance Email Marketer at Seal Commerce' }, { key: j.key, title: 'Email Marketer - Seal Commerce' }));
});

test('different roles at one business are separate opportunities', () => {
  assert.equal(sameOpportunity({ key: 'acme', title: 'Freelance email copywriter' }, { key: 'acme', title: 'SEO blog writer' }), false);
});

test('pay parsing separates rates from deal value', () => {
  const p = parsePay('Pays $50/hour');
  assert.equal(p.perUnit, true);
  assert.equal(parsePay('Budget $3,000 for the project').totalMax, 3000);
});
