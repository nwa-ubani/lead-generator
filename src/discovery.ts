import { type Env, HttpError } from './types.ts';
import { getSetting, setSetting } from './settings.ts';
import { creditsUsedToday, dailyLimit, tavilySearch, today as tavilyToday } from './tavily.ts';
import {
  type Profile, availability, companyFromTitle, DEFAULT_PROFILE, exclusionReason, extractDate, extractEmails, extractSignals,
  extractSocial, findBudget, generateQueries, inferCountry, inferSegment, isAggregator, parseProfile, scoreLead, serviceHits, timezoneFor,
} from './discovery-core.ts';
import { audit, bounded, domainOf, now, plain } from './util.ts';
import { getProfile } from './profile.ts';
import { fetchPage, loadRobots } from './web.ts';
import { listOffers, planDiscovery } from './offers.ts';
import { type Offer, type Strategy, matchOffers, matchOffer, parseMoney, budgetFit, priorityScore } from './offers-core.ts';
import { robotsAllows } from './discovery-core.ts';

export { getProfile };

function canonicalUrl(u: string) {
  try {
    const x = new URL(u); x.hash = '';
    for (const k of [...x.searchParams.keys()]) if (/^(utm_|fbclid|gclid|ref$)/i.test(k)) x.searchParams.delete(k);
    return x.href.replace(/\/$/, '');
  } catch { return u; }
}

/** Domains and emails we must never prospect again: suppressed, already contacted, previously seen in Sent. */
export async function blockedSets(env: Env) {
  const [sup, sent, mail] = await env.DB.batch([
    env.DB.prepare('SELECT value FROM suppressions'),
    env.DB.prepare("SELECT to_email FROM messages WHERE status IN ('sent','sending','uncertain','scheduled')"),
    env.DB.prepare("SELECT to_addr FROM mail_events WHERE folder='sent'"),
  ]);
  const emails = new Set<string>(), domains = new Set<string>(), contactedDomains = new Set<string>();
  for (const r of sup.results as any[]) (r.value.startsWith('@') ? domains.add(r.value.slice(1)) : emails.add(r.value));
  for (const r of [...(sent.results as any[]).map((x) => x.to_email), ...(mail.results as any[]).map((x) => x.to_addr)]) {
    if (!r) continue; emails.add(String(r).toLowerCase()); contactedDomains.add(String(r).split('@')[1]?.toLowerCase());
  }
  return { emails, domains, contactedDomains };
}

export interface DiscoveryReport {
  queries: string[]; creditsUsed: number; creditsToday: number; creditLimit: number;
  resultsSeen: number; created: number; merged: number; skipped: Record<string, number>; stoppedEarly?: string;
  strategy: string; offers: { id: number; name: string; credits: number; prioritized: boolean; queries: string[]; created: number }[];
}

export interface DiscoveryOptions { maxQueries?: number; offerIds?: number[]; prioritizeIds?: number[]; strategy?: Strategy }
const STRATS = ['balanced', 'immediate_cash', 'long_term'];

async function currentStrategy(env: Env, given?: string): Promise<Strategy> {
  const s = given ?? (await getSetting(env, 'discovery_strategy'));
  return (STRATS.includes(s) ? s : 'balanced') as Strategy;
}

const competitorDomains = (list: string[]) => list.map((c) => c.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter((c) => c.includes('.'));

interface Row {
  company: string; domain: string; url: string; title: string; date: string; evidence: string; signals: any[]; facts: any[]; assumptions: any[];
  avail: string; country: string; tz: string; segment: string; score: any; priority: number; offerId: number; matches: any[];
}

const matchSummary = (ms: { offerId: number; name: string; score: number; reasons: string[] }[]) => ms.slice(0, 3).map((m) => ({ offer_id: m.offerId, name: m.name, score: m.score, reasons: m.reasons.slice(0, 4) }));

export async function runDiscovery(env: Env, opts: DiscoveryOptions = {}): Promise<DiscoveryReport> {
  const profile = await getProfile(env);
  const allOffers = await listOffers(env);
  const offers = allOffers.filter((o) => o.status === 'active');
  const useOffers = allOffers.length > 0; // once offers exist, only active offers drive discovery; pausing all stops it
  const strategy = await currentStrategy(env, opts.strategy);
  if (opts.strategy) await setSetting(env, 'discovery_strategy', strategy);
  const limit = await dailyLimit(env);
  const used0 = await creditsUsedToday(env);
  const budgetSetting = bounded(await getSetting(env, 'discovery_credit_budget'), 0, 20, 12);
  const budget = Math.max(0, Math.min(opts.maxQueries ?? budgetSetting, budgetSetting, limit - used0));
  const report: DiscoveryReport = { queries: [], creditsUsed: 0, creditsToday: used0, creditLimit: limit, resultsSeen: 0, created: 0, merged: 0, skipped: {}, strategy, offers: [] };
  const skip = (why: string) => { report.skipped[why] = (report.skipped[why] ?? 0) + 1; };
  if (budget <= 0) { report.stoppedEarly = 'No credits available today under the daily limit.'; return report; }

  const day = await tavilyToday(env);
  const since = now() - 14 * 86400;
  const recentRuns = (await env.DB.prepare('SELECT queries FROM discovery_runs WHERE started_at > ?').bind(since).all<{ queries: string }>()).results;
  const recent = new Set<string>(recentRuns.flatMap((r) => { try { return (JSON.parse(r.queries) as string[]).map((q) => q.toLowerCase()); } catch { return []; } }));

  const jobs: { q: string; offerId: number }[] = [];
  if (useOffers) {
    const plan = await planDiscovery(env, { offerIds: opts.offerIds, prioritizeIds: opts.prioritizeIds, strategy, budget, seed: day, recent });
    if (!plan.offers.length) { report.stoppedEarly = opts.offerIds?.length ? 'None of the selected offers is active or can produce queries.' : 'No active offers. Activate an offer in the Offers tab.'; return report; }
    for (const o of plan.offers) { report.offers.push({ ...o, created: 0 }); for (const q of o.queries) jobs.push({ q, offerId: o.id }); }
  } else {
    for (const q of generateQueries(profile, budget, day, recent)) jobs.push({ q, offerId: 0 });
  }

  const excludeDomains = [...new Set([...profile.excludeDomains, ...competitorDomains(profile.competitors)])];
  const seen = new Map<string, { title: string; url: string; content: string; published?: string; query: string; offerId: number }>();
  for (const j of jobs) {
    try {
      const res = await tavilySearch(env, { query: j.q, maxResults: 8, timeRange: 'month', excludeDomains });
      report.queries.push(j.q); report.creditsUsed++;
      for (const r of res) {
        report.resultsSeen++;
        const key = canonicalUrl(r.url);
        if (!seen.has(key)) seen.set(key, { title: r.title, url: key, content: r.content, published: r.published_date, query: j.q, offerId: j.offerId });
      }
    } catch (e: any) {
      if (e instanceof HttpError && e.extra?.code === 'credit_limit') { report.stoppedEarly = e.message; break; }
      if (e instanceof HttpError && e.status === 400) throw e; // configuration problem (missing/invalid key)
      report.stoppedEarly = e.message; break;
    }
  }

  const existing = (await env.DB.prepare('SELECT id, source_url, domain, offer_match FROM prospects').all<any>()).results;
  const known = new Set(existing.map((r) => r.source_url));
  const byDomain = new Map<string, any>(existing.filter((r) => r.domain).map((r) => [r.domain, r]));
  const blocked = await blockedSets(env);
  const ownDomain = domainOf(profile.website);
  const compDomains = new Set(competitorDomains(profile.competitors));
  const tzOwner = (await getSetting(env, 'owner_timezone')) || 'Africa/Lagos';
  const today = new Date();
  const rows: Row[] = [];
  const pendingDomain = new Map<string, Row>();
  const mergeUpdates = new Map<number, any[]>();
  const offerById = new Map(offers.map((o) => [o.id, o]));

  for (const r of seen.values()) {
    const host = domainOf(r.url);
    if (!host || host === ownDomain) { skip('own site'); continue; }
    if (compDomains.has(host)) { skip('competitor site'); continue; }
    if (known.has(r.url) || rows.some((x) => x.url === r.url)) { skip('already in pipeline'); continue; }
    const text = plain(r.title + '. ' + r.content);
    const why = exclusionReason(text, r.url, profile);
    if (why) { skip(why.startsWith('Excluded source') ? 'excluded source (e.g. Upwork)' : 'unpaid/excluded wording'); continue; }
    if (blocked.domains.has(host) || blocked.contactedDomains.has(host)) { skip('suppressed or already contacted domain'); continue; }
    const segment = inferSegment(text);
    let signals = extractSignals(text);
    let matches: ReturnType<typeof matchOffers> = [];
    let offer: Offer | null = null;
    if (useOffers) {
      matches = matchOffers(text, offers, segment);
      if (!matches.length) {
        const anyExcluded = offers.some((o) => matchOffer(text, o, segment).excluded);
        skip(anyExcluded ? 'excluded by offer negative keywords or exclusions' : 'not relevant to any active offer'); continue;
      }
      offer = offerById.get(matches[0].offerId)!;
      if (!signals.length) {
        const hit = matches[0].reasons.find((x) => x.startsWith('buying signal'));
        if (hit) { const phrase = hit.replace(/^buying signal "|"$/g, ''); const sentence = text.split(/(?<=[.!?])\s+/).find((s) => s.toLowerCase().includes(phrase.toLowerCase())) ?? phrase; signals = [{ type: 'explicit_request', quote: sentence.slice(0, 280) }]; }
      }
    } else if (serviceHits(text, profile.services) < 1) { skip('not relevant to our services'); continue; }
    if (!signals.length) { skip('no buying language'); continue; }
    const agg = isAggregator(host);
    const date = extractDate(text, r.url, r.published, today);
    const av = availability(text, date, today);
    if (av.value === 'closed') { skip('opportunity closed'); continue; }

    // One business, one prospect: a second result for the same business (maybe another offer) merges instead of duplicating.
    if (!agg) {
      const ex = byDomain.get(host); const pend = pendingDomain.get(host);
      if (ex || pend) {
        const incoming = matchSummary(matches);
        if (pend) pend.matches = [...pend.matches, ...incoming.filter((m) => !pend.matches.some((p) => p.offer_id === m.offer_id))];
        else if (incoming.length) mergeUpdates.set(ex.id, [...(mergeUpdates.get(ex.id) ?? JSON.parse(ex.offer_match || '[]')), ...incoming]);
        report.merged++; skip('same business already in pipeline (merged, not duplicated)'); continue;
      }
    }
    const company = companyFromTitle(r.title, host, agg) || (agg ? 'Unknown business' : host);
    const country = inferCountry(text, host);
    const bud = findBudget(text); const money = bud.amount ? parseMoney(bud.amount) : null;
    const bf = budgetFit(offer, money);
    const score = scoreLead({ text, signals, date, avail: av.value, today, contactEmail: '', contactIsOfficial: false, contactRole: '', contactChannels: 0, services: profile.services, audiences: profile.audiences, segment,
      offer: offer ? { name: offer.name, relevance: matches[0].score, decisionMakers: offer.decisionMakers, budgetFitNote: bf.note, budgetFit: bf.fit } : null });
    const facts = [
      { claim: `Source page "${r.title.slice(0, 120)}" returned by search for: ${r.query}`, source: r.url },
      ...signals.map((s) => ({ claim: `Source text (${s.type.replace('_', ' ')}): "${s.quote}"`, source: r.url })),
      ...(date.date ? [{ claim: `Dated ${date.date} (${date.basis === 'tavily' ? 'publication date reported by search' : 'taken from ' + date.basis + ', unverified'})`, source: r.url }] : []),
      ...(bud.amount ? [{ claim: `Budget figure in source: ${bud.amount}`, source: r.url }] : []),
    ];
    const assumptions = [
      { claim: 'Availability: ' + av.value.replace('_', ' '), basis: av.basis },
      ...(segment ? [{ claim: 'Business segment: ' + segment, basis: 'Inferred from keywords in the snippet' }] : []),
      ...(offer ? [{ claim: `Best matching offer: ${offer.name}`, basis: `Match ${matches[0].score}/100 from ${matches[0].reasons.slice(0, 3).join(', ') || 'terms in the source'}` }] : []),
      ...(offer && ['below_min', 'below_start', 'currency_differs'].includes(bf.fit) ? [{ claim: 'Budget check: ' + bf.fit.replace('_', ' '), basis: bf.note }] : []),
      { claim: 'Decision maker is unknown', basis: 'Not stated in the source' },
      ...(agg ? [{ claim: 'The business behind this listing must be identified before contact', basis: 'Listing is on a third-party site (' + host + ')' }] : []),
    ];
    const row: Row = { company: company.slice(0, 160), domain: agg ? '' : host, url: r.url, title: r.title.slice(0, 300), date: date.date, evidence: text.slice(0, 1500), signals, facts, assumptions, avail: av.value, country, tz: timezoneFor(country, tzOwner), segment, score,
      priority: priorityScore(score.total, signals.map((s) => s.type), !!bud.amount, offer, strategy, text, av.value), offerId: offer?.id ?? 0, matches: matchSummary(matches) };
    rows.push(row); if (!agg) pendingDomain.set(host, row);
  }

  const stmts: D1PreparedStatement[] = rows.map((x) => env.DB.prepare(
    `INSERT OR IGNORE INTO prospects(company,domain,source_url,source_title,published_at,evidence,intent_signals,facts,assumptions,availability,
      country,timezone,segment,score,score_breakdown,status,origin,created_at,updated_at,offer_id,offer_match,priority_score)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(x.company, x.domain, x.url, x.title, x.date, x.evidence, JSON.stringify(x.signals), JSON.stringify(x.facts), JSON.stringify(x.assumptions), x.avail, x.country, x.tz, x.segment,
    x.score.total, JSON.stringify(x.score.breakdown), 'discovered', 'tavily', now(), now(), x.offerId, JSON.stringify(x.matches), x.priority));
  for (const [pid, ms] of mergeUpdates) stmts.push(env.DB.prepare('UPDATE prospects SET offer_match=?, updated_at=? WHERE id=?').bind(JSON.stringify(ms.slice(0, 6)), now(), pid));
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  report.created = rows.length;
  for (const x of rows) { const o = report.offers.find((q) => q.id === x.offerId); if (o) o.created++; }
  report.creditsToday = await creditsUsedToday(env);
  await env.DB.prepare('INSERT INTO discovery_runs(started_at,queries,credits_used,results_seen,new_prospects,notes,offer_ids,strategy) VALUES(?,?,?,?,?,?,?,?)')
    .bind(now(), JSON.stringify(report.queries), report.creditsUsed, report.resultsSeen, report.created, JSON.stringify(report.skipped), JSON.stringify(report.offers.map((o) => o.id)), strategy).run();
  await audit(env, 'discovery_run', `${report.creditsUsed} credits, ${report.created} new prospects, ${report.merged} merged, goal ${strategy}`);
  return report;
}

const CONTACT_PATHS = ['/contact', '/contact-us', '/about'];

/**
 * Researches one prospect: finds the business site, reads its public contact pages (robots.txt respected),
 * checks the source page is still live, re-matches the best offer, and recomputes score and qualification.
 * Uses at most one Tavily credit.
 */
export async function enrichProspect(env: Env, id: number) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const profile = await getProfile(env);
  const offers = await listOffers(env, true);
  const strategy = await currentStrategy(env);
  const facts: any[] = JSON.parse(p.facts), assumptions: any[] = JSON.parse(p.assumptions);
  const notes: string[] = [];
  let domain: string = p.domain;
  let researchCredits = 0;
  const robotsCache = new Map<string, string>();
  const robotsFor = async (host: string) => { if (!robotsCache.has(host)) robotsCache.set(host, await loadRobots(env, host)); return robotsCache.get(host)!; };

  if (!domain && p.company && p.company !== 'Unknown business') {
    try {
      const res = await tavilySearch(env, { query: `"${p.company}" official website contact`, maxResults: 5, excludeDomains: [...profile.excludeDomains] });
      researchCredits++;
      const name = p.company.toLowerCase().split(/\s+/)[0];
      const hit = res.find((r) => { const h = domainOf(r.url); return h && !isAggregator(h) && (h.includes(name.replace(/[^a-z0-9]/g, '')) || r.title.toLowerCase().includes(p.company.toLowerCase())); });
      if (hit) {
        domain = domainOf(hit.url);
        assumptions.push({ claim: `Official website is ${domain}`, basis: 'Top search result matched the company name; confirm before sending' });
      } else notes.push('No official website could be matched to this company name.');
    } catch (e: any) { notes.push('Website search skipped: ' + e.message); }
  }

  let email = p.contact_email as string, contactSource = p.contact_source_url as string, official = !!email;
  const channels: string[] = JSON.parse(p.other_channels);
  let siteText = '';
  if (domain && !email) {
    const paths = ['/', ...CONTACT_PATHS];
    const robots = await robotsFor(domain);
    if (robotsAllows(robots, '/')) {
      for (const path of paths) {
        if (!robotsAllows(robots, path)) continue;
        const page = await fetchPage(env, `https://${domain}${path}`);
        if (!page?.ok) continue;
        siteText += ' ' + plain(page.text).slice(0, 1500);
        for (const s of extractSocial(page.text)) if (!channels.includes(s)) channels.push(s);
        const found = extractEmails(page.text, domain).find((e) => e.official);
        if (found) { email = found.email; contactSource = `https://${domain}${path}`; official = true; break; }
        if (path !== '/' && /<form[\s>]/i.test(page.text) && !channels.includes(`https://${domain}${path}`)) channels.push(`https://${domain}${path}`);
      }
    } else notes.push('robots.txt disallows automated reading of this site; contact it manually.');
    if (email) facts.push({ claim: `Public business email ${email} published on the company's own site`, source: contactSource });
    else notes.push('No public business email found on the official site.');
  }

  // Is the source page still live?
  let avail = p.availability as string;
  const srcHost = domainOf(p.source_url);
  const srcRobots = await robotsFor(srcHost);
  const srcAllowed = robotsAllows(srcRobots, new URL(p.source_url).pathname);
  const live = srcAllowed ? await fetchPage(env, p.source_url, 120_000) : null;
  if (!srcAllowed) notes.push('Source page was not re-checked because its robots.txt disallows automated access.');
  if (live) {
    if (live.status === 404 || live.status === 410) { avail = 'closed'; facts.push({ claim: `Source page returned HTTP ${live.status} on ${new Date().toISOString().slice(0, 10)}`, source: p.source_url }); }
    else if (live.ok) {
      const t = plain(live.text);
      const av = availability(t, { date: p.published_at, basis: 'text' }, new Date());
      if (av.value === 'closed') { avail = 'closed'; facts.push({ claim: 'Source page now states the opportunity is closed', source: p.source_url }); }
      else { facts.push({ claim: `Source page still loads (HTTP ${live.status}) on ${new Date().toISOString().slice(0, 10)}`, source: p.source_url }); if (avail === 'unknown' && p.published_at) avail = 'likely_open'; }
    }
  }

  // Re-match the best offer using everything we now know about the business.
  const text = (p.evidence + ' ' + siteText);
  const segment = p.segment || inferSegment(text);
  const country = p.country || inferCountry(text, domain);
  let offer: Offer | null = null; let matches: ReturnType<typeof matchOffers> = [];
  if (offers.length) {
    matches = matchOffers(text, offers, segment);
    const keep = matches.find((m) => m.offerId === p.offer_id);
    const pick = keep ?? matches[0];
    offer = pick ? offers.find((o) => o.id === pick.offerId) ?? null : null;
    if (!offer) notes.push('No active offer matches this prospect any more (offers may be paused).');
  }

  // Dup / suppression gates, including the same business found through another offer.
  const blocked = await blockedSets(env);
  let status = p.status as string;
  const dupeEmail = email ? await env.DB.prepare('SELECT id FROM prospects WHERE contact_email=? AND id<>?').bind(email, id).first() : null;
  const dupeDomain = domain ? await env.DB.prepare("SELECT id, offer_match, status FROM prospects WHERE domain=? AND id<>? AND status NOT IN ('rejected','duplicate') ORDER BY id LIMIT 1").bind(domain, id).first<any>() : null;
  if (['discovered', 'needs_contact', 'qualified'].includes(status)) {
    if (avail === 'closed') status = 'rejected';
    else if (email && (blocked.emails.has(email) || blocked.domains.has(email.split('@')[1]) || blocked.contactedDomains.has(email.split('@')[1]))) { status = 'duplicate'; notes.push('This business was already contacted or is suppressed.'); }
    else if (dupeEmail) { status = 'duplicate'; notes.push('Another prospect already uses this email.'); }
    else if (dupeDomain && (dupeDomain.id < id || !['discovered', 'needs_contact'].includes(dupeDomain.status))) {
      status = 'duplicate'; notes.push('This business is already in the pipeline as prospect #' + dupeDomain.id + ' (found through another offer or listing). It will not be contacted twice.');
      const merged = [...JSON.parse(dupeDomain.offer_match || '[]')]; for (const m of matchSummary(matches)) if (!merged.some((x: any) => x.offer_id === m.offer_id)) merged.push(m);
      await env.DB.prepare('UPDATE prospects SET offer_match=?, updated_at=? WHERE id=?').bind(JSON.stringify(merged.slice(0, 6)), now(), dupeDomain.id).run();
    }
    else status = email ? 'qualified' : 'needs_contact';
  }

  const bud = findBudget(p.evidence); const money = bud.amount ? parseMoney(bud.amount) : null; const bf = budgetFit(offer, money);
  if (offer && ['below_min', 'below_start', 'currency_differs'].includes(bf.fit) && !assumptions.some((a) => a.claim.startsWith('Budget check'))) assumptions.push({ claim: 'Budget check: ' + bf.fit.replace('_', ' '), basis: bf.note });
  if (offer && bf.fit === 'below_min') notes.push(bf.note + ' You decide whether to pursue it.');
  if (offer) assumptions.push({ claim: `Best matching offer: ${offer.name}`, basis: `Match ${matches.find((m) => m.offerId === offer!.id)?.score ?? 0}/100` });
  const signals = JSON.parse(p.intent_signals);
  const score = scoreLead({
    text: p.evidence, signals, date: { date: p.published_at as string, basis: (p.published_at ? 'text' : '') as any }, avail: avail as any, today: new Date(), contactEmail: email, contactIsOfficial: official,
    contactRole: p.contact_role, contactChannels: channels.length, services: profile.services, audiences: profile.audiences, segment,
    offer: offer ? { name: offer.name, relevance: matches.find((m) => m.offerId === offer!.id)?.score ?? 0, decisionMakers: offer.decisionMakers, budgetFitNote: bf.note, budgetFit: bf.fit } : null,
  });
  const priority = priorityScore(score.total, signals.map((s: any) => s.type), !!bud.amount, offer, strategy, p.evidence, avail);
  await env.DB.prepare(
    `UPDATE prospects SET domain=?, contact_email=?, contact_source_url=?, other_channels=?, facts=?, assumptions=?, availability=?, segment=?, country=?,
       timezone=?, score=?, score_breakdown=?, status=?, review_note=?, updated_at=?, offer_id=?, offer_match=?, priority_score=? WHERE id=?`,
  ).bind(domain, email, contactSource, JSON.stringify(channels), JSON.stringify(facts.slice(-14)), JSON.stringify(assumptions.slice(-12)), avail, segment, country,
    timezoneFor(country, p.timezone || 'Africa/Lagos'), score.total, JSON.stringify(score.breakdown), status, notes.join(' '), now(), offer?.id ?? p.offer_id, JSON.stringify(matchSummary(matches).length ? matchSummary(matches) : JSON.parse(p.offer_match || '[]')), priority, id).run();
  return { id, status, domain, contact_email: email, availability: avail, score: score.total, priority, offer: offer?.name ?? '', notes, researchCredits };
}

/** What a run would search, with no network calls and no credits spent. */
export async function previewDiscovery(env: Env, opts: DiscoveryOptions = {}) {
  const allOffers = await listOffers(env);
  const offers = allOffers.filter((o) => o.status === 'active');
  const strategy = await currentStrategy(env, opts.strategy);
  const limit = await dailyLimit(env);
  const budgetSetting = bounded(await getSetting(env, 'discovery_credit_budget'), 0, 20, 12);
  const budget = Math.max(0, Math.min(opts.maxQueries ?? budgetSetting, budgetSetting, limit - (await creditsUsedToday(env))));
  const recentRuns = (await env.DB.prepare('SELECT queries FROM discovery_runs WHERE started_at > ?').bind(now() - 14 * 86400).all<{ queries: string }>()).results;
  const recent = new Set<string>(recentRuns.flatMap((r) => { try { return (JSON.parse(r.queries) as string[]).map((q) => q.toLowerCase()); } catch { return []; } }));
  if (!allOffers.length) return { strategy, budget, usingOffers: false, offers: [], credits: 0, note: 'No offers exist yet, so discovery would use the services list from the business profile.' };
  if (!offers.length) return { strategy, budget, usingOffers: true, offers: [], credits: 0, note: 'All offers are paused. Activate at least one to search.' };
  const plan = await planDiscovery(env, { offerIds: opts.offerIds, prioritizeIds: opts.prioritizeIds, strategy, budget, seed: await tavilyToday(env), recent });
  return { ...plan, budget, usingOffers: true, note: '' };
}
