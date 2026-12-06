import { type Env, HttpError } from './types.ts';
import { getSetting } from './settings.ts';
import { creditsUsedToday, dailyLimit, tavilySearch, today as tavilyToday } from './tavily.ts';
import {
  type Profile, availability, companyFromTitle, DEFAULT_PROFILE, exclusionReason, extractDate, extractEmails, extractSignals,
  extractSocial, findBudget, generateQueries, inferCountry, inferSegment, isAggregator, parseProfile, scoreLead, serviceHits, timezoneFor,
} from './discovery-core.ts';
import { audit, bounded, domainOf, now, plain } from './util.ts';
import { fetchPage, loadRobots } from './web.ts';
import { robotsAllows } from './discovery-core.ts';

export async function getProfile(env: Env): Promise<Profile> {
  const raw = await getSetting(env, 'business_profile');
  return raw ? parseProfile(raw) : DEFAULT_PROFILE;
}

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
  resultsSeen: number; created: number; skipped: Record<string, number>; stoppedEarly?: string;
}

export async function runDiscovery(env: Env, opts: { maxQueries?: number } = {}): Promise<DiscoveryReport> {
  const profile = await getProfile(env);
  const limit = await dailyLimit(env);
  const used0 = await creditsUsedToday(env);
  const budgetSetting = bounded(await getSetting(env, 'discovery_credit_budget'), 0, 20, 12);
  const budget = Math.max(0, Math.min(opts.maxQueries ?? budgetSetting, budgetSetting, limit - used0));
  const report: DiscoveryReport = { queries: [], creditsUsed: 0, creditsToday: used0, creditLimit: limit, resultsSeen: 0, created: 0, skipped: {} };
  const skip = (why: string) => { report.skipped[why] = (report.skipped[why] ?? 0) + 1; };
  if (budget <= 0) { report.stoppedEarly = 'No credits available today under the daily limit.'; return report; }

  const day = await tavilyToday(env);
  const since = now() - 14 * 86400;
  const recentRuns = (await env.DB.prepare('SELECT queries FROM discovery_runs WHERE started_at > ?').bind(since).all<{ queries: string }>()).results;
  const recent = new Set<string>(recentRuns.flatMap((r) => { try { return (JSON.parse(r.queries) as string[]).map((q) => q.toLowerCase()); } catch { return []; } }));
  const queries = generateQueries(profile, budget, day, recent);

  const seen = new Map<string, { title: string; url: string; content: string; published?: string; query: string }>();
  for (const q of queries) {
    try {
      const res = await tavilySearch(env, { query: q, maxResults: 8, timeRange: 'month', excludeDomains: profile.excludeDomains });
      report.queries.push(q); report.creditsUsed++;
      for (const r of res) {
        report.resultsSeen++;
        const key = canonicalUrl(r.url);
        if (!seen.has(key)) seen.set(key, { title: r.title, url: key, content: r.content, published: r.published_date, query: q });
      }
    } catch (e: any) {
      if (e instanceof HttpError && e.extra?.code === 'credit_limit') { report.stoppedEarly = e.message; break; }
      if (e instanceof HttpError && e.status === 400) throw e; // configuration problem (missing/invalid key)
      report.stoppedEarly = e.message; break;
    }
  }

  const existing = (await env.DB.prepare('SELECT source_url FROM prospects').all<{ source_url: string }>()).results.map((r) => r.source_url);
  const known = new Set(existing);
  const blocked = await blockedSets(env);
  const ownDomain = domainOf(profile.website);
  const tzOwner = (await getSetting(env, 'owner_timezone')) || 'Africa/Lagos';
  const today = new Date();
  const stmts: D1PreparedStatement[] = [];
  const pendingKeys = new Set<string>();

  for (const r of seen.values()) {
    const host = domainOf(r.url);
    if (!host || host === ownDomain) { skip('own site'); continue; }
    if (known.has(r.url) || pendingKeys.has(r.url)) { skip('already in pipeline'); continue; }
    const text = plain(r.title + '. ' + r.content);
    const why = exclusionReason(text, r.url, profile);
    if (why) { skip(why.startsWith('Excluded source') ? 'excluded source (e.g. Upwork)' : 'unpaid/excluded wording'); continue; }
    if (blocked.domains.has(host) || blocked.contactedDomains.has(host)) { skip('suppressed or already contacted domain'); continue; }
    const signals = extractSignals(text);
    if (!signals.length) { skip('no buying language'); continue; }
    if (serviceHits(text, profile.services) < 1) { skip('not relevant to our services'); continue; }
    const agg = isAggregator(host);
    const date = extractDate(text, r.url, r.published, today);
    const av = availability(text, date, today);
    if (av.value === 'closed') { skip('opportunity closed'); continue; }
    const company = companyFromTitle(r.title, host, agg) || (agg ? 'Unknown business' : host);
    const country = inferCountry(text, host);
    const segment = inferSegment(text);
    const tz = timezoneFor(country, tzOwner);
    const bud = findBudget(text);
    const score = scoreLead({ text, signals, date, avail: av.value, today, contactEmail: '', contactIsOfficial: false, contactRole: '', contactChannels: 0, services: profile.services, audiences: profile.audiences, segment });
    const facts = [
      { claim: `Source page "${r.title.slice(0, 120)}" returned by search for: ${r.query}`, source: r.url },
      ...signals.map((s) => ({ claim: `Source text (${s.type.replace('_', ' ')}): "${s.quote}"`, source: r.url })),
      ...(date.date ? [{ claim: `Dated ${date.date} (${date.basis === 'tavily' ? 'publication date reported by search' : 'taken from ' + date.basis + ', unverified'})`, source: r.url }] : []),
      ...(bud.amount ? [{ claim: `Budget figure in source: ${bud.amount}`, source: r.url }] : []),
    ];
    const assumptions = [
      { claim: 'Availability: ' + av.value.replace('_', ' '), basis: av.basis },
      ...(segment ? [{ claim: 'Business segment: ' + segment, basis: 'Inferred from keywords in the snippet' }] : []),
      { claim: 'Decision maker is unknown', basis: 'Not stated in the source' },
      ...(agg ? [{ claim: 'The business behind this listing must be identified before contact', basis: 'Listing is on a third-party site (' + host + ')' }] : []),
    ];
    pendingKeys.add(r.url);
    stmts.push(env.DB.prepare(
      `INSERT OR IGNORE INTO prospects(company,domain,source_url,source_title,published_at,evidence,intent_signals,facts,assumptions,availability,
        country,timezone,segment,score,score_breakdown,status,origin,created_at,updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).bind(company.slice(0, 160), agg ? '' : host, r.url, r.title.slice(0, 300), date.date, text.slice(0, 1500), JSON.stringify(signals),
      JSON.stringify(facts), JSON.stringify(assumptions), av.value, country, tz, segment, score.total, JSON.stringify(score.breakdown),
      'discovered', 'tavily', now(), now()));
  }
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  report.created = stmts.length;
  report.creditsToday = await creditsUsedToday(env);
  await env.DB.prepare('INSERT INTO discovery_runs(started_at,queries,credits_used,results_seen,new_prospects,notes) VALUES(?,?,?,?,?,?)')
    .bind(now(), JSON.stringify(report.queries), report.creditsUsed, report.resultsSeen, report.created, JSON.stringify(report.skipped)).run();
  await audit(env, 'discovery_run', `${report.creditsUsed} credits, ${report.created} new prospects`);
  return report;
}

const CONTACT_PATHS = ['/contact', '/contact-us', '/about'];

/**
 * Researches one prospect: finds the business site, reads its public contact pages (robots.txt respected),
 * checks the source page is still live, and recomputes the score. Uses at most one Tavily credit.
 */
export async function enrichProspect(env: Env, id: number) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const profile = await getProfile(env);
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

  // Dup / suppression gates
  const blocked = await blockedSets(env);
  let status = p.status as string;
  const dupeEmail = email ? await env.DB.prepare('SELECT id FROM prospects WHERE contact_email=? AND id<>?').bind(email, id).first() : null;
  if (['discovered', 'needs_contact', 'qualified'].includes(status)) {
    if (avail === 'closed') status = 'rejected';
    else if (email && (blocked.emails.has(email) || blocked.domains.has(email.split('@')[1]) || blocked.contactedDomains.has(email.split('@')[1]))) { status = 'duplicate'; notes.push('This business was already contacted or is suppressed.'); }
    else if (dupeEmail) { status = 'duplicate'; notes.push('Another prospect already uses this email.'); }
    else status = email ? 'qualified' : 'needs_contact';
  }

  const text = (p.evidence + ' ' + siteText);
  const date = { date: p.published_at as string, basis: (p.published_at ? 'text' : '') as any };
  const signals = JSON.parse(p.intent_signals);
  const segment = p.segment || inferSegment(text);
  const country = p.country || inferCountry(text, domain);
  const score = scoreLead({
    text: p.evidence, signals, date, avail: avail as any, today: new Date(), contactEmail: email, contactIsOfficial: official,
    contactRole: p.contact_role, contactChannels: channels.length, services: profile.services, audiences: profile.audiences, segment,
  });
  await env.DB.prepare(
    `UPDATE prospects SET domain=?, contact_email=?, contact_source_url=?, other_channels=?, facts=?, assumptions=?, availability=?, segment=?, country=?,
       timezone=?, score=?, score_breakdown=?, status=?, review_note=?, updated_at=? WHERE id=?`,
  ).bind(domain, email, contactSource, JSON.stringify(channels), JSON.stringify(facts.slice(-14)), JSON.stringify(assumptions.slice(-10)), avail, segment, country,
    timezoneFor(country, p.timezone || 'Africa/Lagos'), score.total, JSON.stringify(score.breakdown), status, notes.join(' '), now(), id).run();
  return { id, status, domain, contact_email: email, availability: avail, score: score.total, notes, researchCredits };
}
