// Shared mailbox/contact safeguards. Domain-level suppression is only valid for a business domain,
// not a public email provider used by unrelated customers.
import { emailDomain, normEmail, validEmail, plain } from './util.ts';
const SHARED = new Set(['gmail.com','googlemail.com','yahoo.com','ymail.com','outlook.com','hotmail.com','live.com','icloud.com','me.com','mac.com','proton.me','protonmail.com','aol.com','zoho.com','zohomail.com','yandex.com','mail.com','gmx.com','gmx.net','fastmail.com','hey.com','msn.com','qq.com','163.com','126.com']);
export const businessMailDomain = (address: string) => {
  const d = emailDomain(normEmail(address));
  return d && !SHARED.has(d) && !/^(yahoo|hotmail|outlook|live|gmx|yandex)\.[a-z.]+$/.test(d) ? d : '';
};
export const subjectKey = (subject: string) => subject.replace(/^(?:(?:re|fw|fwd)\s*:\s*)+/i, '').trim().replace(/\s+/g, ' ').toLowerCase();
export function exactSentMatch<T extends { id: string; to: string; subject: string; at: number; snippet: string }>(
  message: { to_email: string; subject: string; body: string; updated_at: number }, sent: T[], used: Set<string>,
): T | undefined {
  const preview = (v:string) => plain(v).toLowerCase().replace(/\s+/g,' ').trim();
  const written = preview(message.body);
  const sameBody = (s:string) => { const actual=preview(s); const length=Math.min(60,written.length,actual.length); return length>=Math.min(24,written.length) && length>0 && actual.slice(0,length)===written.slice(0,length); };
  const candidates = sent.filter(s => !used.has(s.id) && normEmail(s.to) === normEmail(message.to_email)
    && !!subjectKey(message.subject) && subjectKey(s.subject) === subjectKey(message.subject)
    && sameBody(s.snippet) && s.at >= message.updated_at - 120 && s.at <= message.updated_at + 600);
  return candidates.length === 1 ? candidates[0] : undefined;
}
export function exactBounceRecipient(text: string, emails: string[]): string | undefined {
  const addresses = new Set((text.match(/[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g) || []).map(normEmail).filter(validEmail));
  const hits = [...new Set(emails.map(normEmail))].filter(e => addresses.has(e));
  return hits.length === 1 ? hits[0] : undefined;
}
export function hasPublishedContact(p: {contact_email?: string; contact_source_url?: string; email_kind?: string; track?: string}) {
  return validEmail(p.contact_email) && (p.track === 'recovery'
    ? /^zoho-mail:\/\//.test(p.contact_source_url || '')
    : ['published','verified'].includes(p.email_kind || '') && /^https?:\/\//i.test(p.contact_source_url || ''));
}
