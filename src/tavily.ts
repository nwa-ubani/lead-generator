import { type Env, HttpError } from './types.ts';
import { getSetting } from './settings.ts';
import { bounded, localDate } from './util.ts';

export interface TavilyResult { title: string; url: string; content: string; score: number; published_date?: string }

/** Daily cap: owner setting, never above the hard pilot cap (20). */
export async function dailyLimit(env: Env): Promise<number> {
  const hard = bounded(env.TAVILY_DAILY_HARD_CAP, 1, 1000, 20);
  const own = bounded(await getSetting(env, 'tavily_daily_limit'), 0, hard, hard);
  return Math.min(hard, own);
}

export async function today(env: Env) {
  return localDate((await getSetting(env, 'owner_timezone')) || 'Africa/Lagos');
}

export async function creditsUsedToday(env: Env): Promise<number> {
  const r = await env.DB.prepare('SELECT credits FROM search_usage WHERE day=?').bind(await today(env)).first<{ credits: number }>();
  return r?.credits ?? 0;
}

/** Atomically reserve credits BEFORE calling Tavily. Fails closed when the cap would be exceeded. */
export async function reserveCredits(env: Env, n: number, purpose: 'discovery' | 'research' = 'discovery'): Promise<void> {
  const limit = await dailyLimit(env);
  const day = await today(env);
  await env.DB.prepare('INSERT OR IGNORE INTO search_usage(day,credits) VALUES(?,0)').bind(day).run();
  const r = await env.DB.prepare('UPDATE search_usage SET credits=credits+? WHERE day=? AND credits+?<=?').bind(n, day, n, limit).run();
  if (!r.meta.changes) throw new HttpError(429, `Daily Tavily limit reached (${limit} credits). No search was made. Resets at midnight ${await getSetting(env, 'owner_timezone')}.`, { code: 'credit_limit' });
  if (purpose === 'research') await env.DB.prepare('UPDATE search_usage SET research_credits=research_credits+? WHERE day=?').bind(n, day).run();
}

async function refundCredits(env: Env, n: number) {
  await env.DB.prepare('UPDATE search_usage SET credits=MAX(0,credits-?) WHERE day=?').bind(n, await today(env)).run();
}

export interface SearchOpts {
  query: string;
  maxResults?: number;
  timeRange?: 'day' | 'week' | 'month' | 'year';
  topic?: 'general' | 'news';
  includeDomains?: string[];
  excludeDomains?: string[];
  purpose?: 'discovery' | 'research';
  strictPublicationDate?: boolean;
}

export function tavilyUrl(env: Env) {
  return env.TAVILY_BASE_URL_OVERRIDE || 'https://api.tavily.com/search';
}

/** Basic search only (1 credit). Never uses advanced depth. */
export async function tavilySearch(env: Env, o: SearchOpts): Promise<TavilyResult[]> {
  const key = await getSetting(env, 'tavily_api_key');
  if (!key) throw new HttpError(400, 'Tavily API key is not configured. Add it under Integrations.');
  await reserveCredits(env, 1, o.purpose ?? 'discovery');
  const body: Record<string, unknown> = {
    query: o.query.slice(0, 380),
    search_depth: 'basic',
    topic: o.topic ?? 'general',
    max_results: bounded(o.maxResults, 1, 10, 8),
    include_answer: false,
    include_raw_content: false,
  };
  // General topic does not return publication dates by default. The recent buyer-post
  // lane also excludes unknown-date results, so a search-index refresh isn't treated as a new request.
  if(o.timeRange) { body.time_range=o.timeRange; body.include_published_date=true; }
  if(o.strictPublicationDate) body.filter_by_published_date=true;
  if (o.includeDomains?.length) { body.include_domains = o.includeDomains; body.include_domains_mode='restrict'; }
  if (o.excludeDomains?.length) body.exclude_domains = o.excludeDomains;
  let res: Response;
  try {
    res = await fetch(tavilyUrl(env), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    // The request may or may not have been billed; keep the reservation (fail closed on budget).
    throw new HttpError(502, 'Could not reach Tavily. The credit was kept reserved in case it was billed.');
  }
  if (!res.ok) {
    const txt = (await res.text()).slice(0, 200);
    if (res.status === 401) { await refundCredits(env, 1); throw new HttpError(400, 'Tavily rejected the API key (401). Re-enter the key under Integrations.'); }
    if (res.status === 432 || res.status === 433 || res.status === 429) throw new HttpError(429, 'Tavily reports the plan or rate limit is reached. Overages are not enabled, so nothing more will be searched today.', { code: 'credit_limit' });
    if (res.status >= 400 && res.status < 500) { await refundCredits(env, 1); throw new HttpError(400, 'Tavily rejected the search (' + res.status + '): ' + txt); }
    throw new HttpError(502, 'Tavily had a server problem (' + res.status + ').');
  }
  const j: any = await res.json().catch(() => ({}));
  return (Array.isArray(j.results) ? j.results : []).map((r: any) => ({
    title: String(r.title ?? ''), url: String(r.url ?? ''), content: String(r.content ?? ''),
    score: Number(r.score ?? 0), published_date: r.published_date ? String(r.published_date) : undefined,
  }));
}

export async function testTavily(env: Env) {
  const key = await getSetting(env, 'tavily_api_key');
  if (!key) return { ok: false, detail: 'No Tavily API key saved.' };
  // A real 1-credit basic search is the only reliable test; it counts against today's cap.
  try {
    const r = await tavilySearch(env, { query: 'freelance email marketing request for proposal', maxResults: 1 });
    return { ok: true, detail: `Key accepted. Test used 1 credit (${await creditsUsedToday(env)}/${await dailyLimit(env)} today). ${r.length} result returned.` };
  } catch (e: any) {
    return { ok: false, detail: e.message ?? String(e) };
  }
}
