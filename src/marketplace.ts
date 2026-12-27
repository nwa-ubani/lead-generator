import { isStaging } from './staging.ts';
// Port of the V2 buyer marketplace and live-source search to the Worker + D1.
import { type Env, HttpError } from './types.ts';
import { constantTimeEqual, randomToken, sha256Hex } from './crypto.ts';
import { getSetting } from './settings.ts';
import { tavilySearch } from './tavily.ts';
import { bounded, plain, str } from './util.ts';

const CUR = new Set(['NGN', 'USD', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD']);
const isoDate = () => new Date().toISOString().slice(0, 10);
const money = (v: unknown) => Math.min(1e12, Math.max(0, Number(v) || 0));

export async function requestRows(env: Env, q = '') {
  const rows = (await env.DB.prepare('SELECT * FROM market_requests WHERE closed=0 AND expires>=? ORDER BY created DESC LIMIT 200').bind(isoDate()).all<any>()).results;
  const stop = new Set(['the', 'and', 'for', 'with', 'need', 'looking', 'someone', 'help']);
  const ts = new Set((q.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []).filter((t) => !stop.has(t)));
  const out: any[] = [];
  for (const r of rows) {
    const body = [r.title, r.description, r.category, r.location].join(' ').toLowerCase();
    if (ts.size && ![...ts].some((t) => body.includes(t))) continue;
    out.push({ id: 'market-' + r.id, marketId: r.id, title: r.title, evidence: r.description, location: r.location, date: r.created.slice(0, 10), origin: 'Buyer request', url: '', budget: r.budget, currency: r.currency, deadline: r.deadline });
  }
  return out.slice(0, 50);
}

async function getJson(url: string, headers: Record<string, string> = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': 'GetMyNextCustomer/3.1', Accept: 'application/json', ...headers }, signal: AbortSignal.timeout(9000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json<any>();
}

async function source(env: Env, src: string, q: string, days: number, loc: string): Promise<any[]> {
  if (src === 'market') return requestRows(env, q);
  if (src === 'hn') {
    const d = await getJson('https://hn.algolia.com/api/v1/search_by_date?' + new URLSearchParams({ query: q, tags: 'story', hitsPerPage: '30', numericFilters: 'created_at_i>' + Math.floor(Date.now() / 1000 - days * 86400) }));
    return (d.hits ?? []).map((x: any) => ({ id: 'hn-' + x.objectID, title: plain(x.title ?? ''), evidence: plain(x.story_text || x.title || '').slice(0, 1500), url: 'https://news.ycombinator.com/item?id=' + x.objectID, date: String(x.created_at ?? '').slice(0, 10), origin: 'Hacker News', location: '' }));
  }
  if (src === 'jobs') {
    const d = await getJson('https://remotive.com/api/remote-jobs?' + new URLSearchParams({ search: q, limit: '25' }));
    const cut = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    return (d.jobs ?? []).filter((x: any) => String(x.publication_date ?? '').slice(0, 10) >= cut).map((x: any) => ({ id: 'job-' + x.id, title: plain(x.title ?? '') + ' | ' + plain(x.company_name ?? ''), evidence: plain(x.description ?? '').slice(0, 1500), url: x.url ?? '', date: String(x.publication_date ?? '').slice(0, 10), origin: 'Remote jobs', location: plain(x.candidate_required_location ?? '') }));
  }
  if (src === 'brave') {
    // The V2 "web search" source now runs on Tavily (basic depth) and counts against the daily credit cap.
    const query = `${q} ${loc} ("looking for" OR "need help" OR "request for proposal")`.slice(0, 350);
    const res = await tavilySearch(env, { query, maxResults: 10, timeRange: days <= 7 ? 'week' : days <= 30 ? 'month' : 'year', excludeDomains: ['upwork.com'] });
    return res.map((x) => ({ id: 'web-' + x.url.replace(/[^a-z0-9]/gi, '').slice(-24), title: plain(x.title), evidence: plain(x.content).slice(0, 1500), url: x.url, date: (x.published_date ?? '').slice(0, 10), origin: 'Web search', location: '' }));
  }
  return [];
}

export async function discover(env: Env, d: Record<string, any>) {
  const q = str(d.query, 150);
  if (!q) throw new HttpError(400, 'Enter search query');
  const days = Number(d.days ?? 30);
  if (![7, 30, 90].includes(days)) throw new HttpError(400, 'Invalid time window');
  const allowed = new Set(['hn', 'jobs', 'brave', 'market']);
  const srcs = [...new Set<string>((Array.isArray(d.sources) ? d.sources : []).filter((s: string) => allowed.has(s)))];
  const results: any[] = [], warnings: string[] = [];
  await Promise.all(srcs.map(async (s) => {
    try { results.push(...(await source(env, s, q, days, str(d.location, 100)))); }
    catch (e: any) { warnings.push(`${s === 'brave' ? 'web search' : s} unavailable: ${e.message}. No replacement results invented.`); }
  }));
  return { results, warnings };
}

export async function status(env: Env, signedIn: boolean) {
  if (!signedIn) return { server: true, signedIn: false };
  const { aiConfig, aiReady } = await import('./ai.ts');
  const tav = !!(await getSetting(env, 'tavily_api_key'));
  return { server: true, signedIn: true, staging:isStaging(env), brave: tav, tavily: tav, ai: aiReady(await aiConfig(env)) };
}

const CONTACT_RE = /\b[\w.+-]+@[\w.-]+\.[a-zA-Z]{2,}\b|\b\+?\d[\d ()-]{8,}\d\b/;

export async function marketPost(env: Env, route: string, d: Record<string, any>) {
  const st = str;
  if (route === '/api/requests') {
    const title = st(d.title, 150), desc = st(d.description, 2500), cat = st(d.category, 120), loc = st(d.location, 120), currency = st(d.currency, 3), deadline = st(d.deadline, 10);
    if (d.consent !== 'on' || !title || !desc || !cat || !loc || !CUR.has(currency)) throw new HttpError(400, 'Required fields or publication consent missing');
    if (CONTACT_RE.test([title, desc, cat, loc].join(' '))) throw new HttpError(400, 'Remove contact details from public requests');
    let exp = new Date(Date.now() + 30 * 86400000).toISOString().slice(0, 10);
    if (deadline) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(deadline) || deadline < isoDate()) throw new HttpError(400, 'Deadline is in the past');
      exp = deadline < exp ? deadline : exp;
    }
    const open = (await env.DB.prepare('SELECT count(*) n FROM market_requests WHERE closed=0 AND expires>=?').bind(isoDate()).first<any>())!.n;
    if (open >= 2000) throw new HttpError(503, 'The marketplace is full right now. Try again later.');
    const id = randomToken(9), token = randomToken(24);
    await env.DB.prepare('INSERT INTO market_requests(id,token_hash,title,description,category,location,budget,currency,deadline,created,expires,closed) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)')
      .bind(id, await sha256Hex(token), title, desc, cat, loc, money(d.budget), currency, deadline, new Date().toISOString(), exp).run();
    return [{ id, token }, 201] as const;
  }
  if (route === '/api/inbox' || route === '/api/close-request') {
    const r = await ownedRequest(env, d);
    if (route === '/api/close-request') { await env.DB.prepare('UPDATE market_requests SET closed=1 WHERE id=?').bind(r.id).run(); return [{ closed: true }, 200] as const; }
    const ps = (await env.DB.prepare('SELECT id,seller,contact,text,price,currency,created FROM market_proposals WHERE request_id=? ORDER BY created DESC').bind(r.id).all<any>()).results;
    for (const p of ps) p.replies = (await env.DB.prepare('SELECT id,body,decision,created FROM market_replies WHERE proposal_id=? ORDER BY created').bind(p.id).all<any>()).results;
    return [{ title: r.title, proposals: ps, closed: !!r.closed }, 200] as const;
  }
  if (route === '/api/proposals') {
    const rid = st(d.request_id, 100), seller = st(d.seller, 100), contact = st(d.contact, 200), text = st(d.text, 4000), token = st(d.token, 200), currency = st(d.currency, 3);
    if (token.length < 20 || !seller || !text || !CUR.has(currency)) throw new HttpError(400, 'Missing proposal fields');
    const r = await env.DB.prepare('SELECT id FROM market_requests WHERE id=? AND closed=0 AND expires>=?').bind(rid, isoDate()).first();
    if (!r) throw new HttpError(400, 'Request closed or expired');
    const n = (await env.DB.prepare('SELECT count(*) n FROM market_proposals WHERE request_id=?').bind(rid).first<any>())!.n;
    if (n >= 50) throw new HttpError(400, 'Proposal limit reached');
    try {
      await env.DB.prepare('INSERT INTO market_proposals(id,request_id,seller,contact,text,price,currency,created,seller_hash) VALUES(?,?,?,?,?,?,?,?,?)')
        .bind(randomToken(9), rid, seller, contact, text, money(d.price), currency, new Date().toISOString(), await sha256Hex(token)).run();
    } catch { throw new HttpError(400, 'You already submitted a proposal for this request.'); }
    return [{ sent: true }, 201] as const;
  }
  if (route === '/api/buyer-reply') {
    const r = await ownedRequest(env, d);
    const pid = st(d.proposal_id, 100), body = st(d.body, 2000), decision = st(d.decision, 30);
    if (!['Question', 'Interested', 'Declined'].includes(decision) || !body) throw new HttpError(400, 'Enter reply and decision');
    const p = await env.DB.prepare('SELECT id FROM market_proposals WHERE id=? AND request_id=?').bind(pid, r.id).first();
    if (!p) throw new HttpError(400, 'Proposal not found');
    await env.DB.prepare('INSERT INTO market_replies(id,proposal_id,body,decision,created) VALUES(?,?,?,?,?)').bind(randomToken(9), pid, body, decision, new Date().toISOString()).run();
    return [{ sent: true }, 201] as const;
  }
  if (route === '/api/seller-replies') {
    const token = st(d.token, 200);
    if (token.length < 20) throw new HttpError(400, 'Invalid seller key');
    const rows = (await env.DB.prepare('SELECT r.id,r.body,r.decision,r.created FROM market_replies r JOIN market_proposals p ON p.id=r.proposal_id WHERE p.seller_hash=? AND p.request_id=? ORDER BY r.created')
      .bind(await sha256Hex(token), st(d.request_id, 100)).all<any>()).results;
    return [{ replies: rows }, 200] as const;
  }
  return null;
}

async function ownedRequest(env: Env, d: Record<string, any>) {
  const id = str(d.id, 100), token = str(d.token, 200);
  const r = await env.DB.prepare('SELECT * FROM market_requests WHERE id=?').bind(id).first<any>();
  if (!r || !constantTimeEqual(r.token_hash, await sha256Hex(token))) throw new HttpError(400, 'Invalid inbox key');
  return r;
}
export { bounded };
