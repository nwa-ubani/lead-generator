import type { Env } from './types.ts';
import { robotsAllows, safePublicHost } from './discovery-core.ts';

export interface Page { ok: boolean; status: number; text: string; finalUrl: string }

const UA = 'GetMyNextCustomerBot/3.1 (+https://grownownow.com; business contact lookup, respects robots.txt)';

function target(env: Env, url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (env.ALLOW_INSECURE_PROVIDER_URLS === '1' && env.TEST_SITE_BASE) {
    return env.TEST_SITE_BASE.replace(/\/+$/, '') + '/' + u.hostname + u.pathname + u.search;
  }
  if (u.protocol !== 'https:' || !safePublicHost(u.hostname) || u.username || u.password || u.port) return null;
  return u.href;
}

/** Fetches untrusted public HTML with a size cap and a timeout. Returns null when blocked by policy. */
export async function fetchPage(env: Env, url: string, maxBytes = 300_000): Promise<Page | null> {
  const t = target(env, url);
  if (!t) return null;
  try {
    // Validate each redirect before a request is made, never follow an untrusted private URL.
    let next=t; let res:Response; let redirects=0;
    while (true) {
      res = await fetch(next, { headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml' }, redirect: 'manual', signal: AbortSignal.timeout(8000) });
      if (![301,302,303,307,308].includes(res.status)) break;
      const loc=res.headers.get('location'); if(!loc||++redirects>3) return null;
      const dest=new URL(loc,next); const approved=target(env,dest.href);
      if(!approved || (env.TEST_SITE_BASE===undefined && dest.hostname.replace(/^www\./,'')!==new URL(t).hostname.replace(/^www\./,''))) return null;
      next=approved;
    }
    if (env.TEST_SITE_BASE === undefined) {
      const final = new URL(res.url);
      if (final.protocol !== 'https:' || !safePublicHost(final.hostname)) return null;
    }
    const type = res.headers.get('content-type') ?? '';
    if (res.ok && !/text\/html|xhtml|text\/plain/i.test(type)) return { ok: false, status: res.status, text: '', finalUrl: res.url };
    const reader = res.body?.getReader();
    let text = '';
    if (reader) {
      const dec = new TextDecoder(); let n = 0;
      while (n < maxBytes) {
        const { done, value } = await reader.read();
        if (done) break;
        n += value.length; text += dec.decode(value, { stream: true });
      }
      reader.cancel().catch(() => {});
    }
    return { ok: res.ok, status: res.status, text, finalUrl: res.url };
  } catch {
    return { ok: false, status: 0, text: '', finalUrl: url };
  }
}

/** One robots.txt fetch per site (subrequests are scarce on the free plan). Missing file means allowed. */
export async function loadRobots(env: Env, host: string): Promise<string> {
  const r = await fetchPage(env, `https://${host}/robots.txt`, 50_000);
  return r && r.ok ? r.text : '';
}
export { robotsAllows };
