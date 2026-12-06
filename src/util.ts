import { type Env, HttpError } from './types.ts';

export const now = () => Math.floor(Date.now() / 1000);

export const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers },
  });

export function str(v: unknown, max = 500): string {
  return String(v ?? '').trim().slice(0, max);
}

export function bounded(n: unknown, min: number, max: number, dflt: number): number {
  const x = Number(n);
  if (!Number.isFinite(x)) return dflt;
  return Math.min(max, Math.max(min, Math.floor(x)));
}

const EMAIL_RE = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,}$/;
export function validEmail(e: unknown): e is string {
  return typeof e === 'string' && e.length < 255 && EMAIL_RE.test(e) && !/[\r\n]/.test(e);
}
export const normEmail = (e: string) => e.trim().toLowerCase();

/** Registrable-ish domain: strips scheme, www and path. Not a public-suffix lookup. */
export function domainOf(urlOrHost: string): string {
  try {
    const u = urlOrHost.includes('://') ? new URL(urlOrHost) : new URL('https://' + urlOrHost);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}
export const emailDomain = (e: string) => e.split('@')[1]?.toLowerCase() ?? '';

export function safeHttpUrl(u: unknown): string {
  try {
    const x = new URL(String(u));
    return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : '';
  } catch {
    return '';
  }
}

/** yyyy-mm-dd in an IANA time zone. */
export function localDate(tz: string, at = new Date()): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  return p;
}

export function validTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Local hour/minute/weekday (0=Sun) in a time zone. */
export function localParts(tz: string, at: Date) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hour: '2-digit', minute: '2-digit', weekday: 'short', hourCycle: 'h23',
  }).formatToParts(at);
  const get = (t: string) => f.find((x) => x.type === t)?.value ?? '';
  const wd = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  return { hour: Number(get('hour')), minute: Number(get('minute')), weekday: wd };
}

export async function audit(env: Env, event: string, detail = '', actor = 'system') {
  // Never log secrets: callers pass short descriptions only.
  await env.DB.prepare('INSERT INTO audit_log(at,actor,event,detail) VALUES(?,?,?,?)')
    .bind(now(), actor, event, detail.slice(0, 600))
    .run();
}

export async function readJson(req: Request, maxBytes = 64_000): Promise<Record<string, any>> {
  const text = await req.text();
  if (text.length > maxBytes) throw new HttpError(413, 'Request too large');
  if (!text) return {};
  try {
    const v = JSON.parse(text);
    if (typeof v !== 'object' || v === null || Array.isArray(v)) throw 0;
    return v;
  } catch {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
}

export function plain(s: string): string {
  return s
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
