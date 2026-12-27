import { type Env, HttpError } from './types.ts';
import { getSetting, setSetting } from './settings.ts';
import { creditsUsedToday, dailyLimit, tavilySearch, today as tavilyToday } from './tavily.ts';
import {
  type Profile, availability, companyFromTitle, DEFAULT_PROFILE, exclusionReason, extractDate, extractEmails, extractSignals,
  extractSocial, contactLinks, sameSite, findBudget, generateQueries, inferCountry, inferSegment, isAggregator, parseProfile, scoreLead, serviceHits, timezoneFor,
} from './discovery-core.ts';
import { audit, bounded, domainOf, now, plain } from './util.ts';
import { getProfile } from './profile.ts';
import { fetchPage, loadRobots } from './web.ts';
import { listOffers, planDiscovery } from './offers.ts';
import { type Offer, type Strategy, matchOffers, matchOffer, parseMoney, budgetFit, priorityScore } from './offers-core.ts';
import { type Mode, MODES, MODE_LIST, isMode, planModes, extractProblem, extractPartnership, extractTrigger, seasonalTerms, offersForTrigger, analyzeSite, offerForGaps, scoreInferred, INFERRED_CAP, isMediaHost, type Gap } from './modes-core.ts';
import { getState } from './sync.ts';
import { checkMailDomain } from './mail-domain.ts';
import { businessMailDomain, hasPublishedContact } from './contact-integrity.ts';
import { robotsAllows } from './discovery-core.ts';
import { assess } from './assess.ts';
import { statusFor } from './qualify-core.ts';
import { qualifyCtx, assessRow, applyAssessment } from './qualify.ts';
import { verifyBuyerSource, type SourceCheck } from './buyer-source.ts';
import { CLASS_LABEL, isThirdPartyHost, sameOpportunity, OPPORTUNITY_CLASSES, normName } from './classify.ts';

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
    if (!r) continue; emails.add(String(r).toLowerCase()); const d = businessMailDomain(String(r)); if (d) contactedDomains.add(d);
  }
  return { emails, domains, contactedDomains };
}

export interface DiscoveryReport {
  queries: string[]; creditsUsed: number; creditsToday: number; creditLimit: number;
  resultsSeen: number; created: number; merged: number; upgraded: number; skipped: Record<string, number>; stoppedEarly?: string; error?: { code: string; message: string; fix: string };
  rejected: number; classes: Record<string, number>; researchCandidates: number; researchReserve: number;
  strategy: string; modes: { mode: string; label: string; track: string; credits: number; created: number }[];
  offers: { id: number; name: string; credits: number; prioritized: boolean; queries: string[]; created: number }[];
}

export interface DiscoveryOptions { maxQueries?: number; offerIds?: number[]; prioritizeIds?: number[]; strategy?: Strategy; modes?: string[] }
const STRATS = ['balanced', 'immediate_cash', 'long_term'];

async function currentStrategy(env: Env, given?: string): Promise<Strategy> {
  const s = given ?? (await getSetting(env, 'discovery_strategy'));
  return (STRATS.includes(s) ? s : 'balanced') as Strategy;
}

export async function selectedModes(env: Env, given?: string[]): Promise<Mode[]> {
  let raw: unknown = given;
  if (!raw) { try { raw = JSON.parse((await getSetting(env, 'discovery_modes')) || '["explicit"]'); } catch { raw = ['explicit']; } }
  return [...new Set((Array.isArray(raw) ? raw : []).filter(isMode))] as Mode[];
}

export const competitorDomains = (list: string[]) => list.map((c) => c.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/.*$/, '')).filter((c) => c.includes('.'));

interface Row {
  company: string; domain: string; url: string; title: string; date: string; evidence: string; signals: any[]; facts: any[]; assumptions: any[];
  avail: string; country: string; tz: string; segment: string; score: any; priority: number; offerId: number; matches: any[];
  mode: Mode; track: string; intent: number; inferred: number; modeData: any; channels: string[]; status: string; A: ReturnType<typeof assess>; dupSrcs: string[];
}

const matchSummary = (ms: { offerId: number; name: string; score: number; reasons: string[] }[]) => ms.slice(0, 3).map((m) => ({ offer_id: m.offerId, name: m.name, score: m.score, reasons: m.reasons.slice(0, 4) }));

export interface Blocker { code: string; message: string; fix: string }
/** Everything that would stop or weaken a run, in words the owner can act on. Used to explain a disabled Run discovery button. */
export async function discoveryReadiness(env: Env, modesIn?: string[]) {
  const modes = await selectedModes(env, modesIn);
  const blockers: Blocker[] = [], warnings: Blocker[] = [];
  const tavilyModes = modes.filter((m) => MODES[m].tavily);
  const [limit, used] = [await dailyLimit(env), await creditsUsedToday(env)];
  const perRun = bounded(await getSetting(env, 'discovery_credit_budget'), 0, 20, 12);
  const offers = await listOffers(env); const active = offers.filter((o) => o.status === 'active');
  if (!modes.length) blockers.push({ code: 'no_modes', message: 'No discovery mode is selected.', fix: 'Tick at least one mode (for example Explicit buying intent).' });
  if (tavilyModes.length) {
    if (!(await getSetting(env, 'tavily_api_key'))) blockers.push({ code: 'no_tavily_key', message: 'No Tavily API key is saved, so web searches cannot run.', fix: 'Open Integrations > Tavily, paste your key, Save, then Test connection. Opportunity recovery works without it.' });
    else { const t = await getState(env, 'last_test_tavily'); if (t) { try { if (JSON.parse(t.v).ok === false) warnings.push({ code: 'tavily_test_failed', message: 'The last Tavily connection test failed: ' + String(JSON.parse(t.v).detail).slice(0, 140), fix: 'Open Integrations > Tavily and test the key again.' }); } catch { /* ignore */ } } }
    if (used >= limit) blockers.push({ code: 'credit_limit', message: `Today's search limit is used up (${used} of ${limit} credits). Nothing more will be searched until tomorrow (${(await getSetting(env, 'owner_timezone')) || 'Africa/Lagos'}).`, fix: 'Wait for the reset, or run only Opportunity recovery, which uses no credits.' });
    else if (perRun <= 0) blockers.push({ code: 'budget_zero', message: 'The credits-per-run setting is 0.', fix: 'Open Integrations > Tavily and set Credits per discovery run above 0.' });
    if (offers.length && !active.length) blockers.push({ code: 'no_active_offers', message: 'Every offer is paused, so there is nothing to search for.', fix: 'Open the Offers tab and activate at least one offer.' });
    if (!offers.length) warnings.push({ code: 'no_offers', message: 'No offers exist yet. Discovery will fall back to the services list in your business profile, and only the Explicit mode can use it.', fix: 'Create offers in the Offers tab.' });
    if (!offers.length && modes.some((m) => m !== 'explicit' && MODES[m].tavily)) blockers.push({ code: 'offers_required', message: 'Problem, opportunity, partnership and trigger discovery need offers to know what to look for.', fix: 'Create or load offers in the Offers tab.' });
    if (modes.includes('problem') && active.some((o) => !o.problemPhrases.length)) warnings.push({ code: 'problem_phrases_missing', message: `${active.filter((o) => !o.problemPhrases.length).length} offer(s) have no plain-language problem phrases. Their written customer problem is used instead, which finds fewer discussions.`, fix: 'Add problem phrases in each offer (for example "our email open rates are low").' });
  }
  if (modes.includes('recovery') && !(await getSetting(env, 'zoho_refresh_token'))) (tavilyModes.length ? warnings : blockers).push({ code: 'zoho_not_connected', message: 'Opportunity recovery reads your Zoho mailbox, and Zoho is not connected.', fix: 'Open Integrations > Zoho Mail, exchange the authorization code and test the connection.' });
  return { modes, canRun: blockers.length === 0, blockers, warnings, credits: { used, limit, remaining: Math.max(0, limit - used), perRun } };
}

const aggregatedPlan = (plans: ReturnType<typeof planModes>) => {
  const by = new Map<number, { id: number; name: string; credits: number; prioritized: boolean; queries: string[] }>();
  for (const pl of plans) for (const o of pl.offers) { const x = by.get(o.id) ?? { id: o.id, name: o.name, credits: 0, prioritized: o.prioritized, queries: [] }; x.credits += o.credits; x.queries.push(...o.queries.map((j) => j.q)); by.set(o.id, x); }
  return [...by.values()];
};

async function recentQueries(env: Env) {
  const rows = (await env.DB.prepare('SELECT queries FROM discovery_runs WHERE started_at > ?').bind(now() - 14 * 86400).all<{ queries: string }>()).results;
  return new Set<string>(rows.flatMap((r) => { try { return (JSON.parse(r.queries) as string[]).map((q) => q.toLowerCase()); } catch { return []; } }));
}

async function budgetFor(env: Env, opts: DiscoveryOptions) {
  const limit = await dailyLimit(env); const used = await creditsUsedToday(env);
  const setting = bounded(await getSetting(env, 'discovery_credit_budget'), 0, 20, 12);
  const reserve = bounded(await getSetting(env, 'research_reserve'), 0, 20, 8); // kept back for researching promising candidates
  const ru = await env.DB.prepare('SELECT research_credits r FROM search_usage WHERE day=?').bind(await tavilyToday(env)).first<{ r: number }>();
  const discoveryUsed = Math.max(0, used - (ru?.r ?? 0));
  const discoveryLeft = Math.max(0, Math.min(limit - reserve, limit) - discoveryUsed);
  return { limit, used, reserve, budget: Math.max(0, Math.min(opts.maxQueries ?? setting, setting, limit - used, discoveryLeft)) };
}

export async function runDiscovery(env: Env, opts: DiscoveryOptions = {}): Promise<DiscoveryReport> {
  const profile = await getProfile(env);
  const allOffers = await listOffers(env);
  let offers = allOffers.filter((o) => o.status === 'active');
  if (opts.offerIds?.length) offers = offers.filter((o) => opts.offerIds!.includes(o.id));
  const useOffers = allOffers.length > 0; // once offers exist, only active offers drive discovery; pausing all stops it
  const strategy = await currentStrategy(env, opts.strategy);
  if (opts.strategy) await setSetting(env, 'discovery_strategy', strategy);
  const modes = (await selectedModes(env, opts.modes)).filter((m) => MODES[m].tavily);
  const { limit, used: used0, budget, reserve } = await budgetFor(env, opts);
  const report: DiscoveryReport = { queries: [], creditsUsed: 0, creditsToday: used0, creditLimit: limit, resultsSeen: 0, created: 0, merged: 0, upgraded: 0, skipped: {}, rejected: 0, classes: {}, researchCandidates: 0, researchReserve: reserve, strategy, modes: [], offers: [] };
  const skip = (why: string) => { report.skipped[why] = (report.skipped[why] ?? 0) + 1; };
  const stop = (code: string, message: string, fix: string) => { report.stoppedEarly = message; report.error = { code, message, fix }; return report; };
  if (!modes.length) {
    if ((opts.modes ?? []).includes('recovery') && !(opts.modes ?? []).some((m) => isMode(m) && MODES[m].tavily)) return stop('recovery_only', 'Only Opportunity recovery was selected. It does not search the web.', 'Use the Recover opportunities button, or tick a web-search mode too.');
    throw new HttpError(400, 'No discovery mode is selected. Tick at least one mode, for example Explicit buying intent.', { code: 'no_modes' });
  }
  if (!(await getSetting(env, 'tavily_api_key'))) throw new HttpError(400, 'No Tavily API key is saved, so web searches cannot run. Open Integrations > Tavily, paste your key, Save and Test connection. (Opportunity recovery works without it.)', { code: 'no_tavily_key' });
  if (budget <= 0) return stop(used0 >= limit ? 'credit_limit' : 'budget_zero', used0 >= limit ? `Today's search limit is used up (${used0} of ${limit} credits). Nothing was searched.` : used0 + reserve >= limit ? `The rest of today's credits (${limit - used0}) are reserved for researching candidates you already have. Nothing was searched.` : 'The credits-per-run setting is 0. Nothing was searched.', used0 >= limit ? 'Wait for the daily reset or run Opportunity recovery, which uses no credits.' : 'Set Credits per discovery run above 0 in Integrations > Tavily.');
  if (useOffers && !offers.length) return stop('no_active_offers', opts.offerIds?.length ? 'None of the selected offers is active.' : 'No active offers. Every offer is paused, so there is nothing to search for.', 'Activate an offer in the Offers tab.');
  if (!useOffers && modes.some((m) => m !== 'explicit')) throw new HttpError(400, 'Problem, opportunity, partnership and trigger discovery need offers. Create or load offers in the Offers tab first.', { code: 'offers_required' });

  if (opts.modes) await setSetting(env, 'discovery_modes', JSON.stringify(await selectedModes(env, opts.modes))); // remember a valid selection
  const day = await tavilyToday(env);
  const recent = await recentQueries(env);
  const excludeDomains = [...new Set([...profile.excludeDomains, ...competitorDomains(profile.competitors)])];
  const today = new Date();
  const jobs: { q: string; offerId: number; mode: Mode; topic: 'general' | 'news'; timeRange: 'week' | 'month' | 'year'; includeDomains?: string[]; excludeDomains?: string[] }[] = [];
  if (useOffers) {
    const plans = planModes(modes, offers, profile.markets.length ? profile.markets : profile.locations, budget, strategy, new Set(opts.prioritizeIds ?? []), day, recent, today, excludeDomains);
    if (!plans.length) return stop('no_queries', 'Discovery could not build any new search for the chosen offers and modes (recent searches are not repeated).', 'Add more search phrases or problem phrases to your offers, or choose another mode.');
    for (const pl of plans) { report.modes.push({ mode: pl.mode, label: MODES[pl.mode].label, track: MODES[pl.mode].track, credits: pl.credits, created: 0 }); for (const o of pl.offers) for (const j of o.queries) jobs.push(j); }
    report.offers = aggregatedPlan(plans).map((o) => ({ ...o, created: 0 }));
  } else {
    for (const q of generateQueries(profile, budget, day, recent)) jobs.push({ q, offerId: 0, mode: 'explicit', topic: 'general', timeRange: 'month', excludeDomains });
    report.modes.push({ mode: 'explicit', label: MODES.explicit.label, track: 'explicit', credits: jobs.length, created: 0 });
  }

  const seen = new Map<string, { title: string; url: string; content: string; published?: string; query: string; offerId: number; mode: Mode }>();
  for (const j of jobs) {
    try {
      const res = await tavilySearch(env, { query: j.q, maxResults: 8, timeRange: j.timeRange, topic: j.topic, includeDomains: j.includeDomains, excludeDomains: j.excludeDomains ?? excludeDomains, strictPublicationDate: MODES[j.mode].track==='explicit'&&j.timeRange==='week'&&!!j.includeDomains?.length });
      report.queries.push(j.q); report.creditsUsed++;
      for (const r of res) {
        report.resultsSeen++;
        const key = canonicalUrl(r.url);
        const prior = seen.get(key);
        // If the same source appeared in several searches, preserve explicit buying intent over inferred need.
        if (!prior || (MODES[j.mode].track==='explicit' && MODES[prior.mode].track!=='explicit')) seen.set(key, { title: r.title, url: key, content: r.content, published: r.published_date, query: j.q, offerId: j.offerId, mode: j.mode });
      }
    } catch (e: any) {
      if (e instanceof HttpError && e.extra?.code === 'credit_limit') { stop('credit_limit', e.message, 'Wait for the daily reset. Nothing further was searched.'); break; }
      if (e instanceof HttpError && e.status === 400) throw e; // configuration problem (missing/invalid key)
      stop('search_failed', 'A search failed: ' + e.message + ' Results found before the failure were kept.', 'Try again in a few minutes. Use Integrations > Tavily > Test connection to check the key.'); break;
    }
  }

  const existing = (await env.DB.prepare('SELECT id, source_url, domain, offer_match, track, status, company, facts, intent_signals, score, fingerprint, source_title, dup_sources FROM prospects').all<any>()).results;
  const qctx = await qualifyCtx(env);
  const rawRows: { url: string; host: string; title: string; snippet: string; query: string; mode: string; cls: string; decision: string; reason: string; stage: string }[] = [];
  const byIdentity = new Map<string, { id: number; title: string; srcs: string[] }[]>();
  for (const x of existing) { const k = String(x.fingerprint || '').split('|')[0]; if (k && !['rejected', 'duplicate'].includes(x.status)) byIdentity.set(k, [...(byIdentity.get(k) ?? []), { id: x.id, title: x.source_title, srcs: [] }]); }
  const dupAdds = new Map<number, string[]>();
  const known = new Set(existing.map((r) => r.source_url));
  const byDomain = new Map<string, any>(existing.filter((r) => r.domain).map((r) => [r.domain, r]));
  const byCompany = new Map<string, any>(existing.filter((r) => r.company).map((r) => [String(r.company).toLowerCase(), r]));
  const blocked = await blockedSets(env);
  const ownDomain = domainOf(profile.website);
  const compDomains = new Set(competitorDomains(profile.competitors));
  const tzOwner = (await getSetting(env, 'owner_timezone')) || 'Africa/Lagos';
  const rows: Row[] = [];
  const pendingDomain = new Map<string, Row>();
  const mergeUpdates = new Map<number, any[]>();
  const upgrades: D1PreparedStatement[] = [];
  const offerById = new Map(offers.map((o) => [o.id, o]));
  const season = seasonalTerms(today);

  let sourceChecks=0;
  for (const r of seen.values()) {
    const host = domainOf(r.url);
    let cls = 'irrelevant';
    const raw = (decision: string, reason: string, stage: string) => rawRows.push({ url: r.url, host, title: r.title.slice(0, 300), snippet: r.content.slice(0, 600), query: r.query, mode: r.mode, cls, decision, reason: reason.slice(0, 300), stage });
    const skipRaw = (reason:string,decision='rejected',stage='screening')=>{raw(decision,reason,stage);skip(reason);};
    if (!host || host === ownDomain) { skipRaw('own site'); continue; }
    if (compDomains.has(host)) { skipRaw('competitor site'); continue; }
    if (known.has(r.url) || rows.some((x) => x.url === r.url)) { skipRaw('already in pipeline','merged','identity'); continue; }
    const text = plain(r.title + '. ' + r.content);
    const why = exclusionReason(text, r.url, profile);
    if (why) { skipRaw(why.startsWith('Excluded source') ? 'excluded source (e.g. Upwork)' : 'unpaid/excluded wording'); continue; }
    if (blocked.domains.has(host) || blocked.contactedDomains.has(host)) { skipRaw('suppressed or already contacted domain'); continue; }
    const A = assess({ url: r.url, title: r.title, text: plain(r.content), published: r.published, mode: r.mode, track: MODES[r.mode].track }, qctx);
    cls = A.cls.cls;
    report.classes[A.cls.cls] = (report.classes[A.cls.cls] ?? 0) + 1;
    if (!OPPORTUNITY_CLASSES.has(A.cls.cls)) {
      if (A.cls.cls === 'irrelevant' && useOffers && !A.matches.length) { const anyEx = offers.some((o) => matchOffer(text, o, inferSegment(text)).excluded); raw('rejected', anyEx ? 'Excluded by an offer negative keyword or exclusion' : A.cls.reasons[0], 'classification'); report.rejected++; skip(anyEx ? 'excluded by offer negative keywords or exclusions' : 'not relevant to any active offer'); continue; }
      raw(A.cls.cls === 'irrelevant' ? 'rejected' : 'source', `${CLASS_LABEL[A.cls.cls]}: ${A.cls.reasons[0] ?? ''}`, 'classification'); report.rejected++; skip(CLASS_LABEL[A.cls.cls].toLowerCase() + ' (kept as a source, not a prospect)'); continue; }
    if (A.decision.queue === 'rejected') { raw('rejected', A.decision.reasons[0], A.decision.stage); report.rejected++; skip('not eligible: ' + A.decision.reasons[0].replace(/\(.*$/, '').slice(0, 60)); continue; }
    const segment = inferSegment(text);
    const mode = r.mode;
    const agg = isAggregator(host) || isMediaHost(host) || isThirdPartyHost(host);
    // The same job or request listed on several sites is one opportunity.
    let pendingFp: { id: number; title: string; srcs: string[] } | null = null;
    if (A.fingerprint) {
      const idk = A.identity.key; const same = [...(byIdentity.get(idk) ?? [])].find((c) => sameOpportunity({ key: idk, title: c.title }, { key: idk, title: r.title }));
      if (same) { raw('merged', same.id ? `Same opportunity as prospect #${same.id}` : 'Same opportunity as another result in this run', 'identity'); if (same.id) dupAdds.set(same.id, [...(dupAdds.get(same.id) ?? []), r.url]); else same.srcs.push(r.url); report.merged++; skip('same opportunity listed on another site (merged)'); continue; }
      pendingFp = { id: 0, title: r.title, srcs: [] }; byIdentity.set(idk, [...(byIdentity.get(idk) ?? []), pendingFp]);
    }
    const date = extractDate(text, r.url, r.published, today);
    const av = { value: (A.availability.status === 'open' ? 'open' : A.availability.status === 'closed' ? 'closed' : 'unknown') as 'open' | 'closed' | 'unknown', basis: A.availability.basis };
    const country = inferCountry(text, host);
    const bud = findBudget(text); const money = bud.amount ? parseMoney(bud.amount) : null;
    let signals = extractSignals(text) as { type: string; quote: string }[];
    let matches: ReturnType<typeof matchOffers> = [];
    let offer = null as Offer | null;
    const modeData: any = { mode_label: MODES[mode].label };
    let track = MODES[mode].track as string;
    let company = ''; let domain = agg ? '' : host; let status = 'discovered'; const channels: string[] = [];
    const facts: any[] = [{ claim: `Source page "${r.title.slice(0, 120)}" returned by a ${MODES[mode].label.toLowerCase()} search: ${r.query}`, source: r.url }];
    const assumptions: any[] = [];
    let inferredBreakdown: any = null; let scoreTotal = 0; let breakdown: any = {}; let intent = 0; let inferred = 0; let priority = 0;
    if (date.date) facts.push({ claim: `Dated ${date.date} (${date.basis === 'tavily' ? 'publication date reported by search' : 'taken from ' + date.basis + ', unverified'})`, source: r.url });

    if (useOffers) { matches = matchOffers(text, offers, segment); }
    const needOffer = () => { if (matches.length) { offer = offerById.get(matches[0].offerId)!; return true; } return false; };

    if (mode === 'explicit' || mode === 'partnership') {
      if (useOffers && !needOffer()) { const anyEx = offers.some((o) => matchOffer(text, o, segment).excluded); skipRaw(anyEx ? 'excluded by offer negative keywords or exclusions' : 'not relevant to any active offer'); continue; }
      if (!useOffers && serviceHits(text, profile.services) < 1) { skipRaw('not relevant to our services'); continue; }
      if (mode === 'partnership') {
        const ph = extractPartnership(text);
        if (ph) {
          signals = [{ type: 'partnership', quote: ph.quote }, ...signals.filter((s) => s.type !== 'partnership')];
          modeData.partnership = { quote: ph.quote };
        } else if (['paid_freelance','explicit_request','procurement'].includes(A.cls.cls)) {
          // A direct buyer found while searching for agencies is still a commercial request.
          // Preserve the search-mode provenance but do not falsely label the buyer an agency.
          modeData.directBuyer = true;
        } else { skipRaw('not a contractor or partnership request'); continue; }
      } else if (!signals.length) {
        const hit = matches[0]?.reasons.find((x) => x.startsWith('buying signal'));
        if (hit) { const phrase = hit.replace(/^buying signal "|"$/g, ''); const sentence = text.split(/(?<=[.!?])\s+/).find((s) => s.toLowerCase().includes(phrase.toLowerCase())) ?? phrase; signals = [{ type: 'explicit_request', quote: sentence.slice(0, 280) }]; }
      }
      if (!signals.length) { skipRaw('no buying language'); continue; }
      if (av.value === 'closed') { skipRaw('opportunity closed'); continue; }
      // Only bounded, no-credit GETs for shortlist candidates; pages blocked by robots or login stay in review.
      const check:SourceCheck = sourceChecks < 3
        ? (sourceChecks++, await verifyBuyerSource(env,r.url,offer?[offer]:offers,today,mode,r.published||''))
        : {status:'unverified',reason:'Source check deferred to research (maximum three per run).',checkedAt:0,url:r.url};
      modeData.sourceCheck=check;
      if(check.status==='closed') { skipRaw(check.reason,'rejected','availability'); continue; }
      av.value=check.status==='open'?'open':'unknown';
      av.basis=check.reason;
      facts.push({claim:check.reason,source:r.url});
      const bf = budgetFit(offer, money);
      const sc = scoreLead({ text, signals: signals as any, date, avail: av.value, today, contactEmail: '', contactIsOfficial: false, contactRole: '', contactChannels: 0, services: profile.services, audiences: profile.audiences, segment,
        offer: offer ? { name: (offer as Offer).name, relevance: matches[0].score, decisionMakers: (offer as Offer).decisionMakers, budgetFitNote: bf.note, budgetFit: bf.fit } : null });
      scoreTotal = sc.total; breakdown = sc.breakdown; intent = sc.total;
      for (const s of signals) facts.push({ claim: `Source text (${s.type.replace('_', ' ')}): "${s.quote}"`, source: r.url });
      if (bud.amount) facts.push({ claim: `Budget figure in source: ${bud.amount}`, source: r.url });
      assumptions.push({ claim: 'Availability: ' + av.value.replace('_', ' '), basis: av.basis });
      if (offer) assumptions.push({ claim: `Best matching offer: ${(offer as Offer).name}`, basis: `Match ${matches[0].score}/100 from ${matches[0].reasons.slice(0, 3).join(', ') || 'terms in the source'}` });
      if (offer && ['below_min', 'below_start', 'currency_differs'].includes(bf.fit)) assumptions.push({ claim: 'Budget check: ' + bf.fit.replace('_', ' '), basis: bf.note });
      priority = priorityScore(sc.total, signals.map((s) => s.type), !!bud.amount, offer, strategy, text, av.value);
      company = A.identity.name || companyFromTitle(r.title, host, agg) || (agg ? 'Unknown business' : host);
    } else if (mode === 'problem') {
      const ph = extractProblem(text);
      if (!ph) { skipRaw('no business problem described'); continue; }
      if (!needOffer() || matches[0].score < 25) { skipRaw('problem not related to any offer'); continue; }
      const sc = scoreInferred({ mode: 'problem', offerRelevance: matches[0].score, date: date.date, today, hasContact: false, problem: ph, segmentMatch: !!segment && (offer as Offer).industries.some((i) => i.toLowerCase().includes(segment.toLowerCase())) });
      scoreTotal = Math.min(INFERRED_CAP, sc.total); breakdown = sc.breakdown; inferred = scoreTotal; intent = 0; track = 'inferred';
      facts.push({ claim: `A public post says: "${ph.quote}"`, source: r.url });
      assumptions.push({ claim: `Inferred need: the problem described is one your "${(offer as Offer).name}" offer addresses. The poster has NOT asked to buy anything.`, basis: `Match ${matches[0].score}/100: ${matches[0].reasons.slice(0, 3).join(', ')}` });
      assumptions.push({ claim: 'The poster and their business are not identified', basis: 'Public discussion; no personal details are stored' });
      modeData.problem = { quote: ph.quote }; company = 'Unidentified poster (public discussion)'; domain = ''; status = 'needs_contact'; channels.push(r.url);
      priority = Math.round(scoreTotal * 0.85);
    } else if (mode === 'trigger') {
      const tg = extractTrigger(r.title, text, season);
      if (!tg) { skipRaw('no company event identified'); continue; }
      const pick = matches[0] ? offerById.get(matches[0].offerId) ?? null : offersForTrigger(tg.type, offers);
      if (!pick) { skipRaw('no offer fits this event'); continue; }
      offer = pick; const rel = matches[0]?.score ?? 30;
      const sc = scoreInferred({ mode: 'trigger', offerRelevance: rel, date: date.date, today, hasContact: false, trigger: tg.type, segmentMatch: !!segment && pick.industries.some((i) => i.toLowerCase().includes(segment.toLowerCase())) });
      scoreTotal = Math.min(INFERRED_CAP, sc.total); breakdown = sc.breakdown; inferred = scoreTotal; track = 'inferred';
      facts.push({ claim: `News article dated ${date.date || 'unknown'}: "${tg.quote}"`, source: r.url });
      assumptions.push({ claim: `Inferred need: after a ${tg.type} event, companies often invest in what "${pick.name}" provides. They have NOT asked to buy.`, basis: matches[0] ? `Offer match ${rel}/100` : 'Event-to-offer affinity, not a text match' });
      modeData.trigger = { type: tg.type, title: tg.quote, date: date.date }; company = tg.company; domain = ''; status = 'needs_contact';
      const dup = byCompany.get(tg.company.toLowerCase()); if (dup) { skipRaw('company already in pipeline','merged','identity'); continue; }
      priority = Math.round(scoreTotal * 0.85);
    } else { // opportunity: a candidate whose gaps are checked on their own site during Research
      if (agg) { skipRaw('news or directory page, not a business site'); continue; }
      const ok = matches.length ? true : !!segment;
      if (!ok) { skipRaw('industry not confirmed'); continue; }
      offer = matches[0] ? offerById.get(matches[0].offerId) ?? null : offers.find((o) => o.industries.some((i) => segment && i.toLowerCase().includes(segment.toLowerCase()))) ?? null;
      const sc = scoreInferred({ mode: 'opportunity', offerRelevance: matches[0]?.score ?? 20, date: '', today, hasContact: false, gaps: [], segmentMatch: !!segment });
      scoreTotal = Math.min(INFERRED_CAP, sc.total); breakdown = sc.breakdown; inferred = scoreTotal; track = 'inferred';
      assumptions.push({ claim: 'Possible opportunity. Gaps on their website have NOT been checked yet.', basis: 'Run Research: it reads their public homepage and blog and rejects the prospect if no real gap is found.' });
      modeData.opportunity = { pending: true }; company = host.split('.')[0].replace(/^./, (c) => c.toUpperCase()); status = 'discovered';
      priority = Math.round(scoreTotal * 0.85);
    }
    if (segment) assumptions.push({ claim: 'Business segment: ' + segment, basis: 'Inferred from keywords in the snippet' });
    assumptions.push({ claim: 'Decision maker is unknown', basis: 'Not stated in the source' });
    if (agg && domain === '' && mode !== 'problem') assumptions.push({ claim: 'The business behind this result must be identified before contact', basis: 'Listing is on a third-party site (' + host + ')' });

    // One business, one prospect. A stronger (explicit) request upgrades an earlier inferred one.
    if (domain) {
      const ex = byDomain.get(domain); const pend = pendingDomain.get(domain);
      if (ex || pend) {
        const incoming = matchSummary(matches);
        if (ex && track === 'explicit' && ex.track !== 'explicit' && ['discovered', 'needs_contact', 'qualified', 'drafted'].includes(ex.status)) {
          upgrades.push(env.DB.prepare('UPDATE prospects SET track=?, discovery_mode=?, intent_score=?, score=MAX(score,?), priority_score=MAX(priority_score,?), intent_signals=?, facts=?, updated_at=? WHERE id=?')
            .bind('explicit', mode, intent, scoreTotal, priority, JSON.stringify(signals), JSON.stringify([...JSON.parse(ex.facts || '[]'), ...facts].slice(-14)), now(), ex.id));
          report.upgraded++; skipRaw('existing inferred prospect upgraded to explicit intent','merged','identity'); continue;
        }
        if (pend) pend.matches = [...pend.matches, ...incoming.filter((m) => !pend.matches.some((p) => p.offer_id === m.offer_id))];
        else if (incoming.length) mergeUpdates.set(ex.id, [...(mergeUpdates.get(ex.id) ?? JSON.parse(ex.offer_match || '[]')), ...incoming]);
        report.merged++; skipRaw('same business already in pipeline (merged, not duplicated)','merged','identity'); continue;
      }
    }
    const row: Row = { company: company.slice(0, 160), domain, url: r.url, title: r.title.slice(0, 300), date: date.date, evidence: text.slice(0, 1500), signals, facts, assumptions, avail: av.value, country, tz: timezoneFor(country, tzOwner), segment,
      score: { total: scoreTotal, breakdown }, priority, offerId: (offer as Offer | null)?.id ?? 0, matches: matchSummary(matches), mode, track, intent, inferred, modeData, channels, status, A, dupSrcs: pendingFp?.srcs ?? [] };
    void inferredBreakdown;
    raw('prospect', modeData.sourceCheck?.reason || A.decision.next, 'research');
    rows.push(row); if (domain) pendingDomain.set(domain, row);
  }

  report.rejected = rawRows.filter(r => r.decision==='rejected' || r.decision==='source').length;
  const stmts: D1PreparedStatement[] = rows.map((x) => env.DB.prepare(
    `INSERT OR IGNORE INTO prospects(company,domain,source_url,source_title,published_at,evidence,intent_signals,facts,assumptions,availability,
      country,timezone,segment,score,score_breakdown,status,origin,created_at,updated_at,offer_id,offer_match,priority_score,discovery_mode,track,intent_score,inferred_score,mode_data,other_channels)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(x.company, x.domain, x.url, x.title, x.date, x.evidence, JSON.stringify(x.signals), JSON.stringify(x.facts), JSON.stringify(x.assumptions), x.avail, x.country, x.tz, x.segment,
    x.score.total, JSON.stringify(x.score.breakdown), x.status, 'tavily', now(), now(), x.offerId, JSON.stringify(x.matches), x.priority, x.mode, x.track, x.intent, x.inferred, JSON.stringify(x.modeData), JSON.stringify(x.channels)));
  for (const x of rows) {
    const a = x.A; const d = a.decision;
    stmts.push(env.DB.prepare(`UPDATE prospects SET result_class=?, class_reason=?, queue=?, eligibility=?, identity_name=?, identity_confidence=?, identity_basis=?, fingerprint=?, employment=?, geo_status=?, geo_detail=?,
      contact_route=?, contact_detail=?, dim_relevance=?, dim_intent=?, dim_commercial=?, dim_confidence=?, next_action=?, research_state='pending', dup_sources=? WHERE source_url=?`)
      .bind(a.cls.cls, a.cls.reasons.join('; ').slice(0, 300), d.queue, d.eligible, a.identity.name, a.identity.confidence, a.identity.basis, a.fingerprint, a.employment.type, a.geo.status, (a.geo.evidence || a.geo.regions.join(',')).slice(0, 120),
        a.route.route, a.route.detail.slice(0, 300), d.dims.relevance, d.dims.intent, d.dims.commercial, d.dims.confidence, d.next.slice(0, 300), JSON.stringify(x.dupSrcs.slice(0, 10)), x.url));
    report.researchCandidates++;
  }
  for (const [pid, srcs] of dupAdds) { const ex = existing.find((e) => e.id === pid); const prev = (() => { try { return JSON.parse(ex?.dup_sources || '[]'); } catch { return []; } })(); stmts.push(env.DB.prepare('UPDATE prospects SET dup_sources=?, updated_at=? WHERE id=?').bind(JSON.stringify([...new Set([...prev, ...srcs])].slice(0, 10)), now(), pid)); }
  for (const [pid, ms] of mergeUpdates) stmts.push(env.DB.prepare('UPDATE prospects SET offer_match=?, updated_at=? WHERE id=?').bind(JSON.stringify(ms.slice(0, 6)), now(), pid));
  stmts.push(...upgrades);
  for (let i = 0; i < stmts.length; i += 25) await env.DB.batch(stmts.slice(i, i + 25));
  report.created = rows.length;
  for (const x of rows) { const o = report.offers.find((q) => q.id === x.offerId); if (o) o.created++; const m = report.modes.find((q) => q.mode === x.mode); if (m) m.created++; }
  report.creditsToday = await creditsUsedToday(env);
  const runIns = await env.DB.prepare('INSERT INTO discovery_runs(started_at,queries,credits_used,results_seen,new_prospects,notes,offer_ids,strategy,modes,classes,rejected) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
    .bind(now(), JSON.stringify(report.queries), report.creditsUsed, report.resultsSeen, report.created, JSON.stringify(report.skipped), JSON.stringify(report.offers.map((o) => o.id)), strategy, JSON.stringify(report.modes.map((m) => m.mode)), JSON.stringify(report.classes), report.rejected).run();
  const runId = Number(runIns.meta.last_row_id ?? 0);
  const rawStmts: D1PreparedStatement[] = [];
  for (let i = 0; i < rawRows.length; i += 8) {
    const part = rawRows.slice(i, i + 8);
    rawStmts.push(env.DB.prepare(`INSERT INTO raw_results(run_id,url,host,title,snippet,query,mode,result_class,decision,reason,stage,created_at) VALUES ${part.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}
      ON CONFLICT(url) DO UPDATE SET run_id=excluded.run_id,host=excluded.host,title=excluded.title,snippet=excluded.snippet,query=excluded.query,mode=excluded.mode,result_class=excluded.result_class,decision=excluded.decision,reason=excluded.reason,stage=excluded.stage
      WHERE raw_results.decision<>'prospect'`.replace(/\s+/g, ' '))
      .bind(...part.flatMap((x) => [runId, x.url, x.host, x.title, x.snippet, x.query, x.mode, x.cls, x.decision, x.reason, x.stage, now()])));
  }
  rawStmts.push(env.DB.prepare("UPDATE raw_results SET prospect_id=COALESCE((SELECT id FROM prospects WHERE source_url=raw_results.url),0) WHERE run_id=? AND decision='prospect'").bind(runId));
  for (let i = 0; i < rawStmts.length; i += 25) await env.DB.batch(rawStmts.slice(i, i + 25));
  await audit(env, 'discovery_run', `${report.creditsUsed} credits, ${report.created} new prospects, ${report.merged} merged, modes ${report.modes.map((m) => m.mode).join('+')}, goal ${strategy}`);
  return report;
}

const CONTACT_PATHS = ['/contact', '/contact-us', '/about', '/careers', '/team'];

/**
 * Researches one prospect: finds the business site, reads its public pages (robots.txt respected), looks for a public contact,
 * checks the source is still live, re-matches the best offer and recomputes the right kind of score.
 * Opportunity prospects are only kept if a real gap is observed on their own site. Uses at most one Tavily credit.
 */
export async function enrichProspect(env: Env, id: number) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  if (p.track === 'recovery') throw new HttpError(400, 'This prospect comes from your own mailbox history. There is nothing to research on the web; open its conversation instead.');
  const profile = await getProfile(env);
  const offers = await listOffers(env, true);
  const strategy = await currentStrategy(env);
  const facts: any[] = JSON.parse(p.facts), assumptions: any[] = JSON.parse(p.assumptions);
  const modeData: any = JSON.parse(p.mode_data || '{}');
  const notes: string[] = [];
  let domain: string = isThirdPartyHost(p.domain || '') ? '' : p.domain;
  let researchCredits = 0;
  // Recheck the original request BEFORE spending any contact-enrichment credit.
  let originalCheck:SourceCheck|undefined;
  if(p.origin==='tavily' && p.track==='explicit') {
    originalCheck=await verifyBuyerSource(env,p.source_url,offers,new Date(),p.discovery_mode as Mode,p.published_at||'');
    modeData.sourceCheck=originalCheck;
    if(originalCheck.status!=='open') {
      const data={...safeParse(p.research_json,{}),sourceCheck:originalCheck,pageText:originalCheck.text||'',researchedAt:now(),creditsUsed:0,notes:[originalCheck.reason]};
      const state=originalCheck.status==='closed'?'done':'pending';
      const fresh={...p,mode_data:JSON.stringify(modeData),research_json:JSON.stringify(data),research_state:state};
      await env.DB.prepare('UPDATE prospects SET mode_data=?, research_json=?, research_state=?, review_note=?, updated_at=? WHERE id=?').bind(fresh.mode_data,fresh.research_json,state,originalCheck.reason,now(),id).run();
      const A=assessRow(fresh,await qualifyCtx(env)); await applyAssessment(env,fresh,A);
      return {id,status:statusFor(A.decision.queue,A.decision.stage),queue:A.decision.queue,company:p.company,domain:p.domain,contact_email:p.contact_email,availability:originalCheck.status==='closed'?'closed':'unknown',score:p.score,priority:p.priority_score,offer:A.offerName,notes:[originalCheck.reason],researchCredits:0,track:p.track,gaps:0};
    }
  }
  const robotsCache = new Map<string, string>();
  const robotsFor = async (host: string) => { if (!robotsCache.has(host)) robotsCache.set(host, await loadRobots(env, host)); return robotsCache.get(host)!; };

  const nameForSite = (p.identity_name && p.identity_confidence !== 'none' ? p.identity_name : p.company) as string;
  if (!domain && p.discovery_mode !== 'problem' && nameForSite && !/^(Unknown business|Unidentified)/.test(nameForSite)) {
    try {
      const res = await tavilySearch(env, { query: `"${nameForSite}" official website contact`, maxResults: 5, excludeDomains: [...profile.excludeDomains], purpose: 'research' });
      researchCredits++;
      const name = normName(nameForSite).replace(/ /g,'');
      const hit = res.find(r => {
        const h = domainOf(r.url), label = h.split('.')[0].replace(/[^a-z0-9]/g,'');
        const title = normName(r.title).replace(/ /g,'');
        return name.length >= 3 && h && !isThirdPartyHost(h) && !isAggregator(h) && !isMediaHost(h)
          && (label === name || (label.length >= 4 && name.startsWith(label) && title.includes(name)));
      });
      if (hit) {
        domain = domainOf(hit.url);
        assumptions.push({ claim: `Official website is ${domain}`, basis: 'Top search result matched the company name; confirm before sending' });
      } else notes.push('No official website could be matched to this company name.');
    } catch (e: any) { notes.push('Website search skipped: ' + e.message); }
  }

  let email = p.contact_email as string, contactSource = p.contact_source_url as string, official = hasPublishedContact(p);
  const channels: string[] = JSON.parse(p.other_channels);
  let siteText = ''; let homeHtml = '';
  const needSite = !!domain && (!official || p.discovery_mode === 'opportunity' || p.track === 'inferred');
  if (needSite) {
    const paths = ['/'];
    // An original, first-party opportunity page often includes the right contact, not just the homepage.
    if (sameSite(domain, domainOf(p.source_url))) {
      const path = new URL(p.source_url).pathname;
      if (path !== '/') paths.push(path);
    }
    paths.push(...CONTACT_PATHS);
    const robots = await robotsFor(domain);
    if (robotsAllows(robots, '/')) {
      for (let i = 0; i < Math.min(paths.length, 8); i++) { const path = paths[i];
        if (!robotsAllows(robots, path)) continue;
        if (official && path !== '/') break;
        const page = await fetchPage(env, `https://${domain}${path}`);
        if (!page?.ok) continue;
        if (!env.TEST_SITE_BASE && !sameSite(domain, domainOf(page.finalUrl))) continue;
        if (path === '/') {
          homeHtml = page.text;
          const linked = contactLinks(page.text, `https://${domain}/`).filter(x => !paths.includes(x));
          paths.splice(i + 1, 0, ...linked);
        }
        siteText += ' ' + plain(page.text).slice(0, 1500);
        for (const s of extractSocial(page.text)) if (!channels.includes(s)) channels.push(s);
        if (!official) {
          const found = extractEmails(page.text, domain).find((e) => e.official);
          if (found) { email = found.email; contactSource = `https://${domain}${path}`; official = true; if (p.discovery_mode !== 'opportunity') break; continue; }
          if (path !== '/' && (/<form[\s>]/i.test(page.text) || /contact|career|enquir|request-a-quote/i.test(path)) && !channels.includes(`https://${domain}${path}`)) channels.push(`https://${domain}${path}`);
        }
      }
    } else notes.push('robots.txt disallows automated reading of this site; contact it manually.');
    if (official && (email !== p.contact_email || !hasPublishedContact(p))) facts.push({ claim: `Public business email ${email} published on the company's own site`, source: contactSource });
    else if (!official) notes.push('No public business email found on the official site.');
  }

  // Observed gaps on their own site (opportunity mode). Only what was actually seen is recorded as fact.
  let gaps: Gap[] = [];
  if (p.discovery_mode === 'opportunity' && domain) {
    if (!homeHtml && robotsAllows(await robotsFor(domain), '/')) { const hp = await fetchPage(env, `https://${domain}/`); if (hp?.ok) homeHtml = hp.text; }
    if (homeHtml) {
      const link = [...homeHtml.matchAll(/href=["']([^"'#]+)["']/gi)].map((m) => m[1]).find((l) => /\/(blog|insights|resources|articles|news|learn|journal|stories)(\/|$)/i.test(l));
      let blog: { html: string; url: string } | null = null;
      if (link) { try { const u = new URL(link, `https://${domain}/`); if (u.hostname.replace(/^www\./, '') === domain && robotsAllows(await robotsFor(domain), u.pathname)) { const bp = await fetchPage(env, u.href); if (bp?.ok) blog = { html: bp.text, url: u.href }; } } catch { /* ignore */ } }
      const a = analyzeSite({ html: homeHtml, url: `https://${domain}/` }, blog, new Date());
      gaps = a.gaps; modeData.site = { title: a.summary.title, description: a.summary.description, h1: a.summary.h1, words: a.summary.words, checkedAt: now() };
      modeData.opportunity = { pending: false, gaps: gaps.map((g) => ({ id: g.id, label: g.label, observation: g.observation, source: g.source })) };
      for (const g of gaps) if (!facts.some((f) => f.claim.startsWith(g.label))) facts.push({ claim: `${g.label}: ${g.observation}`, source: g.source });
      if (!gaps.length) notes.push('No observable gap was found on their public site, so this prospect is not an opportunity.');
    } else notes.push('Their homepage could not be read, so no gap could be observed.');
  } else if (homeHtml) {
    const a = analyzeSite({ html: homeHtml, url: `https://${domain}/` }, null, new Date());
    modeData.site = { title: a.summary.title, description: a.summary.description, h1: a.summary.h1, words: a.summary.words, checkedAt: now() };
  }

  // Is the source page still live?
  let avail = p.availability as string; let liveText = '';
  let sourceCheck:SourceCheck|undefined;
  if (p.origin==='tavily' && p.track==='explicit') {
    sourceCheck=originalCheck ?? await verifyBuyerSource(env,p.source_url,offers,new Date(),p.discovery_mode as Mode,p.published_at||'');
    modeData.sourceCheck=sourceCheck; avail=sourceCheck.status==='open'?'open':sourceCheck.status==='closed'?'closed':'unknown';
    liveText=sourceCheck.text||''; notes.push(sourceCheck.reason);
    facts.push({claim:sourceCheck.reason,source:p.source_url});
  } else if (!/^zoho-mail:/.test(p.source_url)) {
    const srcHost = domainOf(p.source_url);
    const srcRobots = await robotsFor(srcHost);
    const srcAllowed = robotsAllows(srcRobots, new URL(p.source_url).pathname);
    const live = srcAllowed ? await fetchPage(env, p.source_url, 120_000) : null;
    if (!srcAllowed) notes.push('Source page was not re-checked because its robots.txt disallows automated access.');
    if (live) {
      if (live.status === 404 || live.status === 410) { avail = 'closed'; facts.push({ claim: `Source page returned HTTP ${live.status} on ${new Date().toISOString().slice(0, 10)}`, source: p.source_url }); }
      else if (live.ok) {
        const t = plain(live.text); liveText = t.slice(0, 2500);
        const av = availability(t, { date: p.published_at, basis: 'text' }, new Date());
        if (av.value === 'closed') { avail = 'closed'; facts.push({ claim: 'Source page now states the opportunity is closed', source: p.source_url }); }
        else { facts.push({ claim: `Source page still loads (HTTP ${live.status}) on ${new Date().toISOString().slice(0, 10)}`, source: p.source_url });  }
      }
    }
  }

  // Re-match the best offer using everything we now know about the business.
  const text = (p.evidence + ' ' + siteText);
  const segment = p.segment || inferSegment(text);
  const country = p.country || inferCountry(text, domain);
  let offer: Offer | null = null; let matches: ReturnType<typeof matchOffers> = [];
  if (offers.length) {
    matches = matchOffers(text, offers, segment);
    if (p.discovery_mode === 'opportunity' && gaps.length) { const g = offerForGaps(gaps, offers); if (g) { offer = g.offer; assumptions.push({ claim: `Inferred opportunity: "${g.offer.name}" may help with ${g.gaps.map((x) => x.label.toLowerCase()).join('; ')}. They have NOT asked to buy.`, basis: 'Observed gaps mapped to your offer categories' }); } }
    if (!offer) { const keep = matches.find((m) => m.offerId === p.offer_id); const pick = keep ?? matches[0]; offer = pick ? offers.find((o) => o.id === pick.offerId) ?? null : (p.offer_id ? offers.find((o) => o.id === p.offer_id) ?? null : null); }
    if (!offer) notes.push('No active offer matches this prospect any more (offers may be paused).');
  }

  // Dup / suppression gates, including the same business found through another offer or mode.
  const blocked = await blockedSets(env);
  let status = p.status as string;
  const dupeEmail = email ? await env.DB.prepare('SELECT id FROM prospects WHERE contact_email=? AND id<>?').bind(email, id).first() : null;
  const dupeDomain = domain ? await env.DB.prepare("SELECT id, offer_match, status FROM prospects WHERE domain=? AND id<>? AND status NOT IN ('rejected','duplicate') ORDER BY id LIMIT 1").bind(domain, id).first<any>() : null;
  if (['discovered', 'needs_contact', 'qualified'].includes(status)) {
    if (avail === 'closed') status = 'rejected';
    else if (p.discovery_mode === 'opportunity' && modeData.opportunity && !modeData.opportunity.pending && !gaps.length && homeHtml) status = 'rejected';
    else if (email && (blocked.emails.has(email) || blocked.domains.has(email.split('@')[1]) || blocked.contactedDomains.has(email.split('@')[1]))) { status = 'duplicate'; notes.push('This business was already contacted or is suppressed.'); }
    else if (dupeEmail) { status = 'duplicate'; notes.push('Another prospect already uses this email.'); }
    else if (dupeDomain && (dupeDomain.id < id || !['discovered', 'needs_contact'].includes(dupeDomain.status))) {
      status = 'duplicate'; notes.push('This business is already in the pipeline as prospect #' + dupeDomain.id + ' (found through another offer, mode or listing). It will not be contacted twice.');
      const merged = [...JSON.parse(dupeDomain.offer_match || '[]')]; for (const m of matchSummary(matches)) if (!merged.some((x: any) => x.offer_id === m.offer_id)) merged.push(m);
      await env.DB.prepare('UPDATE prospects SET offer_match=?, updated_at=? WHERE id=?').bind(JSON.stringify(merged.slice(0, 6)), now(), dupeDomain.id).run();
    }
    else status = email ? 'qualified' : 'needs_contact';
  }

  const bud = findBudget(p.evidence); const money = bud.amount ? parseMoney(bud.amount) : null; const bf = budgetFit(offer, money);
  if (offer && ['below_min', 'below_start', 'currency_differs'].includes(bf.fit) && !assumptions.some((a) => a.claim.startsWith('Budget check'))) assumptions.push({ claim: 'Budget check: ' + bf.fit.replace('_', ' '), basis: bf.note });
  if (offer && bf.fit === 'below_min') notes.push(bf.note + ' You decide whether to pursue it.');
  const rel = offer ? matches.find((m) => m.offerId === offer!.id)?.score ?? (p.discovery_mode === 'trigger' ? 30 : 20) : 0;
  if (offer && !assumptions.some((a) => a.claim.startsWith('Best matching offer') || a.claim.startsWith('Inferred'))) assumptions.push({ claim: `Best matching offer: ${offer.name}`, basis: `Match ${rel}/100` });
  const signals = JSON.parse(p.intent_signals);
  let scoreTotal: number, breakdown: any, priority: number, inferredScore = p.inferred_score, intentScore = p.intent_score;
  if (p.track === 'inferred') {
    const sc = scoreInferred({
      mode: p.discovery_mode as any, offerRelevance: rel, date: p.discovery_mode === 'opportunity' ? '' : p.published_at, today: new Date(), hasContact: !!email && official,
      problem: modeData.problem ? { quote: modeData.problem.quote, context: true, strength: 35 } : null, gaps, trigger: modeData.trigger?.type,
      segmentMatch: !!segment && !!offer && offer.industries.some((i) => i.toLowerCase().includes(segment.toLowerCase())),
    });
    scoreTotal = Math.min(INFERRED_CAP, sc.total); breakdown = sc.breakdown; priority = Math.round(scoreTotal * 0.85); inferredScore = scoreTotal; intentScore = 0;
  } else {
    const sc = scoreLead({
      text: p.evidence, signals, date: { date: p.published_at as string, basis: (p.published_at ? 'text' : '') as any }, avail: avail as any, today: new Date(), contactEmail: email, contactIsOfficial: official,
      contactRole: p.contact_role, contactChannels: channels.length, services: profile.services, audiences: profile.audiences, segment,
      offer: offer ? { name: offer.name, relevance: rel, decisionMakers: offer.decisionMakers, budgetFitNote: bf.note, budgetFit: bf.fit } : null,
    });
    scoreTotal = sc.total; breakdown = sc.breakdown; intentScore = scoreTotal;
    priority = priorityScore(scoreTotal, signals.map((s: any) => s.type), !!bud.amount, offer, strategy, p.evidence, avail);
  }
  await env.DB.prepare(
    `UPDATE prospects SET domain=?, contact_email=?, contact_source_url=?, other_channels=?, facts=?, assumptions=?, availability=?, segment=?, country=?,
       timezone=?, score=?, score_breakdown=?, status=?, review_note=?, updated_at=?, offer_id=?, offer_match=?, priority_score=?, mode_data=?, intent_score=?, inferred_score=? WHERE id=?`,
  ).bind(domain, email, contactSource, JSON.stringify(channels), JSON.stringify(facts.slice(-16)), JSON.stringify(assumptions.slice(-14)), avail, segment, country,
    timezoneFor(country, p.timezone || 'Africa/Lagos'), scoreTotal, JSON.stringify(breakdown), status, notes.join(' '), now(), offer?.id ?? p.offer_id, JSON.stringify(matchSummary(matches).length ? matchSummary(matches) : JSON.parse(p.offer_match || '[]')), priority, JSON.stringify(modeData), intentScore, inferredScore, id).run();

  // Domain DNS evidence supplements source evidence, but does not verify an individual mailbox.
  const mailDomain = official && email ? await checkMailDomain(env,email) : null;
  if (mailDomain?.status === 'no_mail') notes.push(mailDomain.reason + ' Use another published channel instead.');
  // Re-judge with everything research found. Hard eligibility comes first, then queues. Nothing is invented: unknown stays null.
  const rj = {
    researchedAt: now(), pageText: liveText, sourceCheck,
    business: { name: p.identity_name || p.company || null, website: domain || null, sells: modeData.site?.description || modeData.site?.title || null, headline: modeData.site?.h1 || null },
    problem: signals[0]?.quote ?? modeData.problem?.quote ?? modeData.trigger?.title ?? null, relevantOffer: offer ? { name: offer.name, score: rel } : null,
    decisionMaker: p.contact_name || null, contact: { email: email || null, source: contactSource || null, channels, mailDomain }, budget: bud.amount || null, original: { url: p.source_url, title: p.source_title }, otherListings: safeParse(p.dup_sources, []),
    creditsUsed: researchCredits, notes,
  };
  const fresh = { ...p, domain, contact_email: email, contact_source_url: contactSource, other_channels: JSON.stringify(channels), status, availability: avail, company: p.company, research_state: 'done', research_json: JSON.stringify(rj), email_kind: official ? 'published' : email ? 'guessed' : '', evidence: p.evidence, mode_data: JSON.stringify(modeData) };
  const qctx = await qualifyCtx(env);
  const A = assessRow(fresh, qctx);
  if (A.identity.name && A.identity.confidence !== 'none') fresh.company = A.identity.name;
  await applyAssessment(env, fresh, A);
  await env.DB.prepare("UPDATE prospects SET research_state='done', researched_at=?, research_json=?, email_kind=? WHERE id=?").bind(now(), JSON.stringify(rj), fresh.email_kind, id).run();
  const finalStatus = ['discovered', 'needs_contact', 'qualified'].includes(status) ? statusFor(A.decision.queue, A.decision.stage) : status;
  return { id, status: finalStatus, queue: A.decision.queue, company: fresh.company, domain, contact_email: email, availability: avail, score: scoreTotal, priority, offer: offer?.name ?? '', notes, researchCredits, track: p.track, gaps: gaps.length };
}

/** What a run would search, with no network calls and no credits spent. */
export async function previewDiscovery(env: Env, opts: DiscoveryOptions = {}) {
  const allOffers = await listOffers(env);
  let offers = allOffers.filter((o) => o.status === 'active');
  if (opts.offerIds?.length) offers = offers.filter((o) => opts.offerIds!.includes(o.id));
  const strategy = await currentStrategy(env, opts.strategy);
  const modes = (await selectedModes(env, opts.modes)).filter((m) => MODES[m].tavily);
  const { budget } = await budgetFor(env, opts);
  const profile = await getProfile(env);
  if (!allOffers.length) return { strategy, budget, usingOffers: false, offers: [], modes: [], credits: 0, note: 'No offers exist yet, so discovery would use the services list from the business profile.' };
  if (!offers.length) return { strategy, budget, usingOffers: true, offers: [], modes: [], credits: 0, note: 'All offers are paused. Activate at least one to search.' };
  if (!modes.length) return { strategy, budget, usingOffers: true, offers: [], modes: [], credits: 0, note: 'No web-search mode is selected.' };
  const excludeDomains = [...new Set([...profile.excludeDomains, ...competitorDomains(profile.competitors)])];
  const plans = planModes(modes, offers, profile.markets.length ? profile.markets : profile.locations, budget, strategy, new Set(opts.prioritizeIds ?? []), await tavilyToday(env), await recentQueries(env), new Date(), excludeDomains);
  return {
    strategy, budget, usingOffers: true, note: '', credits: plans.reduce((a, p) => a + p.credits, 0),
    modes: plans.map((p) => ({ mode: p.mode, label: MODES[p.mode].label, track: MODES[p.mode].track, credits: p.credits, offers: p.offers.map((o) => ({ id: o.id, name: o.name, credits: o.credits, prioritized: o.prioritized, queries: o.queries.map((j) => j.q), topic: o.queries[0]?.topic ?? 'general', discussions: !!o.queries[0]?.includeDomains, searchDetails: o.queries.map(j=>({query:j.q,timeRange:j.timeRange,domains:j.includeDomains||[],excludedDomains:j.excludeDomains||[]})) })) })),
    offers: aggregatedPlan(plans),
  };
}

function safeParse(v: any, d: any) { try { return JSON.parse(v || ''); } catch { return d; } }
