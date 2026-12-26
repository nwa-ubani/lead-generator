// DNS-only checks: no inbox validation, SMTP probes, guessed addresses or paid email verifier.
import { type Env } from './types.ts';
import { emailDomain, validEmail, now } from './util.ts';
export type DomainState = 'mail_configured' | 'no_mail' | 'unknown';
export type DomainCheck = { domain: string; status: DomainState; reason: string; checkedAt: number };
export function parseMxResponse(body: any): { status: DomainState; reason: string } {
  if (body?.Status === 3) return { status:'no_mail', reason:'DNS reports this domain does not exist.' };
  if (body?.Status !== 0 || body?.TC === true) return { status:'unknown', reason:'DNS response could not confirm mail configuration.' };
  const mx = Array.isArray(body.Answer) ? body.Answer.filter((r:any)=>r?.type===15 && typeof r.data==='string') : [];
  if (mx.length === 1 && /^0\s+\.$/.test(mx[0].data.trim())) return { status:'no_mail', reason:'Domain explicitly declares it does not accept email (null MX).' };
  if (mx.some((r:any)=>/^\d+\s+[^.\s][^\s]*\.?$/.test(r.data.trim()))) return {status:'mail_configured',reason:'Public MX records are configured; individual mailbox delivery is unverified.'};
  return {status:'unknown',reason:'No standard MX record found. Mail may use an address-record fallback; do not infer the mailbox exists.'};
}
export async function checkMailDomain(env: Env, email: string): Promise<DomainCheck> {
  const domain = emailDomain(email);
  const unknown = (reason:string):DomainCheck => ({domain,status:'unknown',reason,checkedAt:now()});
  if (!validEmail(email)) return unknown('Invalid address format.');
  if (env.ALLOW_INSECURE_PROVIDER_URLS==='1') return unknown('Local mock mode: no live DNS query made.');
  try {
    // Only the public domain is transmitted, never the full address or customer data.
    const url = new URL('https://cloudflare-dns.com/dns-query'); url.searchParams.set('name',domain); url.searchParams.set('type','MX');
    const res = await fetch(url,{headers:{Accept:'application/dns-json'},signal:AbortSignal.timeout(5000),redirect:'error'});
    if (!res.ok) return unknown('DNS provider was unavailable.');
    return {domain,...parseMxResponse(await res.json()),checkedAt:now()};
  } catch { return unknown('DNS lookup timed out or failed.'); }
}
export function knownNoMail(prospect:any): boolean {
  try {
    const r = JSON.parse(prospect.research_json || '{}').contact?.mailDomain;
    return r?.status==='no_mail' && r.domain===emailDomain(prospect.contact_email||'');
  } catch { return false; }
}
