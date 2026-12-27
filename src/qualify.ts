// Database side of qualification: requalify stored prospects, merge duplicate listings, funnel metrics, research queue.
import { type Env, HttpError } from './types.ts';
import { getProfile } from './profile.ts';
import { listOffers } from './offers.ts';
import { assess, type Assessment } from './assess.ts';
import { sellerFrom, QUEUE_LABEL, statusFor } from './qualify-core.ts';
import { CLASS_LABEL, isThirdPartyHost, sameOpportunity } from './classify.ts';
import { audit, now, domainOf, bounded } from './util.ts';
import { knownNoMail } from './mail-domain.ts';
import { hasPublishedContact } from './contact-integrity.ts';
import { getSetting } from './settings.ts';
import { creditsUsedToday, dailyLimit, today as tavilyToday } from './tavily.ts';
import { enrichProspect, competitorDomains } from './discovery.ts';
import { sourceCheckFresh, type SourceCheck } from './buyer-source.ts';
import { businessProspectScope } from './staging.ts';

const LIVE = new Set(['discovered', 'needs_contact', 'qualified']);

export async function qualifyCtx(env: Env) {
  const profile = await getProfile(env); const offers = await listOffers(env, true);
  const min = bounded(await getSetting(env, 'min_deal_value_usd'), 0, 1_000_000, 0);
  return { offers, profile, seller: sellerFrom(profile, min), competitors: competitorDomains(profile.competitors), today: new Date() };
}

export function assessRow(p: any, ctx: Awaited<ReturnType<typeof qualifyCtx>>): Assessment {
  const rj = safeJson(p.research_json);
  const check:SourceCheck|undefined = rj.sourceCheck || safeJson(p.mode_data).sourceCheck;
  const sourceVerification = p.origin==='tavily' && p.track==='explicit' ? (check?.status==='closed'?'closed':sourceCheckFresh(check,now())?'open':'unverified') : undefined;
  return assess({
    url: p.source_url, title: p.source_title, text: sourceVerification==='open'&&check?.text?check.text:(p.evidence || '') + ' ' + (rj.pageText || ''), published: p.published_at, mode: (p.discovery_mode || 'explicit') as any, track: p.track,
    sourceVerification, pageLive:sourceVerification==='open',
    contactEmail: knownNoMail(p) ? '' : p.contact_email || '', emailPublished: hasPublishedContact(p) && !knownNoMail(p), channels: safeJson(p.other_channels, []), researched: p.research_state === 'done',
    officialDomain: p.domain && !isThirdPartyHost(p.domain) && p.research_state === 'done' ? p.domain : '', companyOverride: p.research_state === 'done' && p.company && !/^(Unknown|Unidentified)/.test(p.company) ? p.company : '',
  }, ctx);
}
function safeJson(s: any, d: any = {}) { try { return JSON.parse(s || ''); } catch { return d; } }

/** Apply a decision to a stored prospect without touching the original evidence. */
export function applyAssessment(env: Env, p: any, a: Assessment) { return statements(env, p, a).run(); }
function statements(env: Env, p: any, a: Assessment) {
  const d = a.decision; let status = p.status; let prev = p.prev_status || '';
  if (LIVE.has(p.status)) { status = statusFor(d.queue, d.stage); if (d.queue === 'rejected') prev = prev || p.status; }
  else if (p.status === 'rejected' && p.prev_status && d.queue !== 'rejected') { status = statusFor(d.queue, d.stage); prev = ''; } // a rule change can restore it
  const company = a.identity.name && a.identity.confidence !== 'none' ? a.identity.name : (p.company && !/^(Unknown business|Unidentified)/.test(p.company) && p.research_state === 'done' ? p.company : (a.identity.name || p.company || 'Unknown business'));
  const domain = p.domain && isThirdPartyHost(p.domain) ? '' : p.domain;
  const note = d.queue === 'rejected' ? d.reasons[0] : p.review_note;
  return env.DB.prepare(`UPDATE prospects SET result_class=?, class_reason=?, queue=?, eligibility=?, reject_reason=?, reject_stage=?, prev_status=?, status=?, company=?, domain=?,
      identity_name=?, identity_confidence=?, identity_basis=?, fingerprint=?, employment=?, geo_status=?, geo_detail=?, contact_route=?, contact_detail=?,
      dim_relevance=?, dim_intent=?, dim_commercial=?, dim_confidence=?, next_action=?, availability=?, review_note=?, updated_at=? WHERE id=?`)
    .bind(a.cls.cls, a.cls.reasons.join('; ').slice(0, 300), d.queue, d.eligible, d.queue === 'rejected' ? d.reasons.join(' ').slice(0, 400) : '', d.queue === 'rejected' ? d.stage : '', prev, status, company.slice(0, 160), domain,
      a.identity.name, a.identity.confidence, a.identity.basis, a.fingerprint, a.employment.type, a.geo.status, (a.geo.evidence || a.geo.regions.join(',')).slice(0, 120), a.route.route, a.route.detail.slice(0, 300),
      d.dims.relevance, d.dims.intent, d.dims.commercial, d.dims.confidence, d.next.slice(0, 300), a.availability.status === 'open' ? 'open' : a.availability.status === 'closed' ? 'closed' : 'unknown', (note || '').slice(0, 500), now(), p.id);
}

/** Re-judge every stored prospect that has not been contacted. Original evidence is never deleted. Also merges duplicate listings. */
export async function requalifyAll(env: Env, opts: { ids?: number[] } = {}) {
  const ctx = await qualifyCtx(env);
  const rows = (await env.DB.prepare("SELECT * FROM prospects WHERE track<>'recovery' AND status IN ('discovered','needs_contact','qualified','rejected')").all<any>()).results
    .filter((p) => !opts.ids?.length || opts.ids.includes(p.id)).filter((p) => p.status !== 'rejected' || p.prev_status);
  const stmts: D1PreparedStatement[] = []; const summary = { checked: rows.length, rejected: 0, research: 0, qualified: 0, contactable: 0, outreach_ready: 0, merged: 0, byReason: {} as Record<string, number>, changed: [] as { id: number; company: string; from: string; to: string; reason: string }[] };
  const results: { p: any; a: Assessment }[] = [];
  for (const p of rows) { const a = assessRow(p, ctx); results.push({ p, a }); }
  // duplicate listings of the same opportunity: keep the one with the best contact and score
  const live = results.filter((r) => r.a.decision.queue !== 'rejected' && r.a.fingerprint);
  const groups = new Map<string, typeof live>();
  for (const r of live) { const k = r.a.identity.key; groups.set(k, [...(groups.get(k) ?? []), r]); }
  const dupOf = new Map<number, number>(); const dupSources = new Map<number, string[]>();
  for (const g of groups.values()) {
    const sorted = [...g].sort((x, y) => (y.p.contact_email ? 1 : 0) - (x.p.contact_email ? 1 : 0) || y.a.decision.dims.confidence - x.a.decision.dims.confidence || x.p.id - y.p.id);
    const keepers: typeof g = [];
    for (const r of sorted) { const k = keepers.find((x) => sameOpportunity({ key: x.a.identity.key, title: x.p.source_title }, { key: r.a.identity.key, title: r.p.source_title })); if (k) { dupOf.set(r.p.id, k.p.id); dupSources.set(k.p.id, [...(dupSources.get(k.p.id) ?? []), r.p.source_url]); } else keepers.push(r); }
  }
  for (const { p, a } of results) {
    const to = dupOf.get(p.id);
    if (to && LIVE.has(p.status)) { stmts.push(env.DB.prepare("UPDATE prospects SET status='duplicate', queue='rejected', reject_reason=?, reject_stage='identity', prev_status=?, opp_group=?, result_class=?, fingerprint=?, updated_at=? WHERE id=?").bind(`Same opportunity as prospect #${to} listed on another site (${domainOf(p.source_url)}). The source is kept as supporting evidence.`, p.prev_status || p.status, to, a.cls.cls, a.fingerprint, now(), p.id)); summary.merged++; continue; }
    stmts.push(statements(env, p, a));
    summary[a.decision.queue]++; if (a.decision.queue === 'rejected') { const k = a.decision.reasons[0].replace(/\(.*$/, '').slice(0, 70); summary.byReason[k] = (summary.byReason[k] ?? 0) + 1; }
    const toStatus = LIVE.has(p.status) || p.status === 'rejected' ? statusFor(a.decision.queue, a.decision.stage) : p.status;
    if (toStatus !== p.status || p.queue !== a.decision.queue) summary.changed.push({ id: p.id, company: a.identity.name || p.company, from: p.status, to: a.decision.queue, reason: a.decision.queue === 'rejected' ? a.decision.reasons[0] : a.decision.next });
  }
  for (const [keep, srcs] of dupSources) stmts.push(env.DB.prepare('UPDATE prospects SET dup_sources=?, updated_at=? WHERE id=?').bind(JSON.stringify(srcs), now(), keep));
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  await audit(env, 'requalify', `${summary.checked} checked: ${summary.rejected} rejected, ${summary.research} to research, ${summary.merged} merged duplicates, ${summary.contactable + summary.outreach_ready} contactable`);
  return summary;
}

/** Owner decision on a single prospect or a selection. Reversible. */
export async function bulkSetQueue(env: Env, ids: number[], action: 'reject' | 'restore', reason = '') {
  if (!ids.length) throw new HttpError(400, 'Choose at least one prospect.');
  const stmts: D1PreparedStatement[] = []; let n = 0;
  for (const id of ids.slice(0, 200)) {
    const p = await env.DB.prepare('SELECT id,status,prev_status FROM prospects WHERE id=?').bind(id).first<any>(); if (!p) continue;
    if (action === 'reject' && LIVE.has(p.status)) { stmts.push(env.DB.prepare("UPDATE prospects SET status='rejected', queue='rejected', prev_status=?, reject_reason=?, reject_stage='owner', updated_at=? WHERE id=?").bind(p.status, (reason || 'Rejected by you').slice(0, 300), now(), id)); n++; }
    if (action === 'restore' && p.status === 'rejected' && p.prev_status) { stmts.push(env.DB.prepare("UPDATE prospects SET status=?, queue='research', prev_status='', reject_reason='', reject_stage='', updated_at=? WHERE id=?").bind(p.prev_status, now(), id)); n++; }
  }
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  await audit(env, 'bulk_' + action, `${n} prospects`);
  return { changed: n };
}

/** The funnel and efficiency metrics for the dashboard. */
export async function funnel(env: Env) {
  const q = async (sql: string, ...b: any[]) => (await env.DB.prepare(sql).bind(...b).first<any>()) ?? {};
  const raw = await q('SELECT COUNT(*) n FROM raw_results'); const rawBy = (await env.DB.prepare("SELECT decision, COUNT(*) n FROM raw_results GROUP BY decision").all<any>()).results;
  // The discovery conversion numerator must be a prospect created by a logged source, not an imported/manual/test record.
  const scope = businessProspectScope(env, 'p');
  const discoveryScope = `p.origin='tavily' AND p.track<>'recovery' AND (${scope.sql}) AND EXISTS (SELECT 1 FROM raw_results r WHERE r.prospect_id=p.id AND r.decision='prospect')`;
  const qs = (sql: string) => env.DB.prepare(sql).bind(...scope.args);
  const queues = (await qs(`SELECT p.queue, COUNT(*) n FROM prospects p WHERE ${discoveryScope} AND p.status NOT IN ('duplicate') GROUP BY p.queue`).all<any>()).results;
  const rejReasons = (await qs(`SELECT p.reject_stage s, p.reject_reason r, COUNT(*) n FROM prospects p WHERE p.queue='rejected' AND ${discoveryScope} GROUP BY p.reject_stage, substr(p.reject_reason,1,60) ORDER BY n DESC LIMIT 12`).all<any>()).results;
  const rawRej = (await env.DB.prepare("SELECT result_class c, COUNT(*) n FROM raw_results WHERE decision IN ('rejected','source') GROUP BY result_class ORDER BY n DESC").all<any>()).results;
  const conv = await q(`SELECT COUNT(*) n FROM prospects p WHERE p.status IN ('replied','in_conversation','quote_sent','accepted','won') AND ${discoveryScope}`,...scope.args);
  const sales = await q(`SELECT COUNT(*) n FROM prospects p WHERE p.status='won' AND ${discoveryScope}`,...scope.args);
  const manual = await q(`SELECT COUNT(*) n FROM prospects p WHERE p.origin<>'tavily' AND (${scope.sql})`,...scope.args);
  const tests = await q(`SELECT COUNT(*) n FROM prospects p WHERE NOT (${scope.sql})`,...scope.args);
  const runs = await q('SELECT COALESCE(SUM(credits_used),0) c, COALESCE(SUM(research_credits),0) rc, COALESCE(SUM(results_seen),0) seen FROM discovery_runs');
  const limit = await dailyLimit(env); const used = await creditsUsedToday(env);
  const ru = await q('SELECT research_credits r FROM search_usage WHERE day=?', await tavilyToday(env));
  const reserve = bounded(await getSetting(env, 'research_reserve'), 0, 20, 8);
  const qn = (k: string) => queues.find((r: any) => r.queue === k)?.n ?? 0;
  const actionable = qn('contactable') + qn('outreach_ready');
  const routes = (await qs(`SELECT p.contact_route route, COUNT(*) n FROM prospects p WHERE ${discoveryScope} AND p.queue IN ('qualified','contactable','outreach_ready') AND p.status NOT IN ('duplicate','rejected') GROUP BY p.contact_route`).all<any>()).results;
  const manualRoutes = routes.filter(r => ['application_form','apply_via_source','contact_page','professional_profile'].includes(r.route)).reduce((n,r) => n+Number(r.n),0);
  const credits = (runs.c ?? 0) + (runs.rc ?? 0);
  return {
    stages: [
      { key: 'raw', label: 'Unique source results per run', n: raw.n ?? 0, note: 'Unique stored source URLs across runs. Older records may have incomplete logs.' },
      { key: 'rejected', label: 'Rejected', n: qn('rejected') + (rawBy.find((r: any) => r.decision === 'rejected')?.n ?? 0), note: 'Not eligible or not a buyer. Reasons shown below' },
      { key: 'research', label: 'Research candidates', n: qn('research'), note: 'Promising, but identity, contact or eligibility is unconfirmed' },
      { key: 'qualified', label: 'Qualified prospects', n: qn('qualified') + actionable, note: 'Eligible and researched' },
      { key: 'contactable', label: 'Contactable prospects', n: actionable, note: 'A published business email exists' },
      { key: 'outreach_ready', label: 'Outreach ready', n: qn('outreach_ready'), note: 'Strong evidence, ready for a draft you approve' },
      { key: 'conversations', label: 'Conversations', n: conv.n ?? 0, note: '' },
      { key: 'sales', label: 'Sales', n: sales.n ?? 0, note: '' },
    ],
    contactRoutes: routes, manualRoutes, excluded: { manualOrRecovered: manual.n ?? 0, test: tests.n ?? 0 },
    sources: rawBy.reduce((m: any, r: any) => ({ ...m, [r.decision]: r.n }), {}),
    rejectedByClass: rawRej.map((r: any) => ({ cls: r.c, label: CLASS_LABEL[r.c as keyof typeof CLASS_LABEL] ?? r.c, n: r.n })),
    rejectedByReason: rejReasons.map((r: any) => ({ stage: r.s, reason: r.r, n: r.n })),
    efficiency: { creditsAllTime: credits, rawResults: raw.n ?? 0, providerHits: runs.seen ?? 0, actionable, creditsPerActionable: actionable ? Math.round((credits / actionable) * 10) / 10 : null, keepRate: raw.n ? Math.round((actionable / raw.n) * 1000) / 10 : 0 },
    credits: { limit, used, remaining: Math.max(0, limit - used), researchUsed: ru.r ?? 0, discoveryUsed: used - (ru.r ?? 0), reserve, discoveryCap: Math.max(0, limit - reserve) },
    queueLabels: QUEUE_LABEL,
  };
}

/** Researches the most promising unresearched candidates. Small batches keep each request inside Worker limits. */
export async function runResearchQueue(env: Env, max = 3) {
  const limit = await dailyLimit(env); const used = await creditsUsedToday(env);
  const rows = (await env.DB.prepare("SELECT id, company, source_url FROM prospects WHERE track<>'recovery' AND status IN ('discovered','needs_contact','qualified') AND queue IN ('research','qualified') AND research_state IN ('pending','failed') AND researched_at < ? ORDER BY dim_intent DESC, dim_relevance DESC, priority_score DESC LIMIT ?").bind(now() - 3600, bounded(max, 1, 5, 3)).all<any>()).results;
  const out: any[] = []; let credits = 0;
  for (const r of rows) {
    if (used + credits >= limit) { out.push({ id: r.id, skipped: 'No credits left today. Research that needs no search still runs.' }); }
    try { const x = await enrichProspect(env, r.id); credits += x.researchCredits; out.push({ id: r.id, company: x.company, queue: x.queue, status: x.status, credits: x.researchCredits, notes: x.notes }); }
    catch (e: any) { out.push({ id: r.id, error: e.message }); await env.DB.prepare("UPDATE prospects SET research_state='failed', researched_at=? WHERE id=?").bind(now(), r.id).run(); }
  }
  const left = await env.DB.prepare("SELECT COUNT(*) n FROM prospects WHERE track<>'recovery' AND status IN ('discovered','needs_contact','qualified') AND queue IN ('research','qualified') AND research_state IN ('pending','failed') AND researched_at < ?").bind(now() - 3600).first<any>();
  return { researched: out.length, credits, remaining: left?.n ?? 0, results: out };
}
