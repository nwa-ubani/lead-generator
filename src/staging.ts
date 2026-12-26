import { type Env, HttpError } from './types.ts';
import { normEmail, validEmail } from './util.ts';

export function isStaging(env: Env): boolean { return env.ENV_NAME === 'staging'; }

/** Never read an existing production mailbox from staging. Require the explicit, dedicated test sender. */
export function assertStagingSender(env: Env, sender: string): void {
  if (!isStaging(env)) return;
  const expected = normEmail(env.STAGING_TEST_SENDER ?? '');
  if (!validEmail(expected) || normEmail(sender) !== expected) {
    throw new HttpError(403, 'Staging Zoho is locked. Configure only a dedicated, approved test mailbox.');
  }
}

/** Hard allowlist at the provider boundary: UI settings and approved drafts cannot override it. */
export function assertStagingRecipient(env: Env, recipient: string): void {
  if (!isStaging(env)) return;
  const expected = normEmail(env.STAGING_TEST_RECIPIENT ?? '');
  if (!validEmail(expected) || !validEmail(recipient) || normEmail(recipient) !== expected) {
    throw new HttpError(403, 'Staging email is locked to the approved test recipient.');
  }
}

export const STAGING_TEST_SUBJECT = 'GetMyNextCustomer test email';

/** Provider-side search plus local validation; never list the full staging Inbox or Sent. */
export function stagingTestSearch(env: Env, folder: 'inbox' | 'sent', cutoff: number): string {
  const sender = normEmail(env.STAGING_TEST_SENDER ?? ''), recipient = normEmail(env.STAGING_TEST_RECIPIENT ?? '');
  assertStagingSender(env, sender); assertStagingRecipient(env, recipient);
  if (!Number.isFinite(cutoff) || cutoff <= 0) throw new HttpError(403, 'No staging test message has been sent yet.');
  const [from, to] = folder === 'sent' ? [sender, recipient] : [recipient, sender];
  const day = new Date(cutoff * 1000).toLocaleDateString('en-GB', { day:'2-digit', month:'short', year:'numeric', timeZone:'UTC' }).replace(/ /g,'-');
  return `subject:"${STAGING_TEST_SUBJECT}"::sender:${from}::to:${to}::in:${folder === 'sent' ? 'Sent' : 'Inbox'}::fromDate:${day}`;
}

export function stagingTestMailMatches(env: Env, folder: 'inbox' | 'sent', m: {from:string;to:string;subject:string;at:number}, cutoff:number): boolean {
  const sender = normEmail(env.STAGING_TEST_SENDER ?? ''), recipient = normEmail(env.STAGING_TEST_RECIPIENT ?? '');
  const [from, to] = folder === 'sent' ? [sender, recipient] : [recipient, sender];
  const subject = m.subject.trim().replace(/^(?:re:\s*)+/i,'').toLowerCase();
  return validEmail(sender) && validEmail(recipient) && m.from === from && m.to === to &&
    subject === STAGING_TEST_SUBJECT.toLowerCase() && m.at >= cutoff;
}

/** Reserved QA label and dedicated staging addresses never count as business performance.
 * SQL identifiers are internal constants, not user input. The recipient is bound, not interpolated. */
export function businessProspectScope(env: Env, alias = ''): { sql: string; args: string[] } {
  if (!isStaging(env)) return {sql:'1=1',args:[]};
  const a = alias ? alias + '.' : '';
  const recipient = normEmail(env.STAGING_TEST_RECIPIENT ?? '');
  const sender = normEmail(env.STAGING_TEST_SENDER ?? '');
  return { sql: `UPPER(TRIM(${a}company)) NOT LIKE 'STAGING QA%' AND (${a}contact_email='' OR LOWER(${a}contact_email) NOT IN (?,?))`, args:[recipient,sender] };
}
