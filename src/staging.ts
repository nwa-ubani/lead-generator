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
