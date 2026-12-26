import { type Env, HttpError } from './types.ts';
import { deleteSetting, getMany, getSetting, setSetting } from './settings.ts';
import { now, plain } from './util.ts';
import { assertStagingRecipient, assertStagingSender, isStaging, stagingTestSearch, stagingTestMailMatches, STAGING_TEST_SUBJECT } from './staging.ts';

export const ZOHO_SCOPES = 'ZohoMail.messages.READ,ZohoMail.messages.CREATE,ZohoMail.accounts.READ,ZohoMail.folders.READ';

const DC = '(zoho\\.(com|eu|in|com\\.au|jp|com\\.cn|sa|uk)|zohocloud\\.ca)';
const ACCOUNTS_RE = new RegExp(`^https://accounts\\.${DC}$`);
const MAIL_RE = new RegExp(`^https://mail\\.${DC}$`);

export function cleanUrl(env: Env, url: string, kind: 'accounts' | 'mail'): string {
  const u = url.trim().replace(/\/+$/, '');
  if (env.ALLOW_INSECURE_PROVIDER_URLS === '1' && /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/.test(u)) return u;
  if (!(kind === 'accounts' ? ACCOUNTS_RE : MAIL_RE).test(u)) {
    throw new HttpError(
      400,
      kind === 'accounts'
        ? 'Zoho accounts URL must look like https://accounts.zoho.com (or .eu, .in, .com.au, .jp, .sa, .ca). Use the data centre shown in your Zoho login address.'
        : 'Zoho Mail API URL must look like https://mail.zoho.com (or .eu, .in, .com.au, .jp, .sa, .ca) and match your accounts region.',
    );
  }
  return u;
}

export class ZohoError extends Error {
  constructor(message: string, public status = 0, public uncertain = false, public code = '') {
    super(message);
  }
}

/** Turn Zoho failures into instructions the owner can act on. */
export function explainZoho(status: number, body: any, context: string): string {
  const code = String(body?.error ?? body?.data?.errorCode ?? body?.status?.description ?? body?.data?.moreInfo ?? '').trim();
  const lc = code.toLowerCase();
  if (lc.includes('invalid_code') || lc.includes('invalid code'))
    return 'Zoho rejected the authorization code. Codes expire after a few minutes and work once. Generate a new code in api-console.zoho.com > Self Client with scopes ' + ZOHO_SCOPES + ' and paste it again straight away.';
  if (lc.includes('invalid_client') || lc.includes('invalid_client_secret'))
    return 'Zoho does not recognise this Client ID/Secret for this region. Re-copy them from the Self Client "Client Secret" tab and check the accounts URL matches the data centre where you created the client.';
  if (lc.includes('invalid_oauthtoken') || lc.includes('invalid_token') || status === 401)
    return 'Zoho rejected the access token. Re-run the authorization code exchange in Settings to create a fresh refresh token.';
  if (lc.includes('scope') || status === 403)
    return 'The token lacks permission for this call. Generate a new Self Client code with scopes ' + ZOHO_SCOPES + '.';
  if (lc.includes('url_rule_not_configured') || status === 404)
    return 'Zoho could not find that mail resource. Check that the Mail API URL matches your region (for example mail.zoho.eu for EU accounts).';
  if (status === 429 || lc.includes('too_many'))
    return 'Zoho is rate limiting requests. Wait a few minutes; sending and sync will retry on the next scheduled run.';
  if (status >= 500) return 'Zoho Mail had a server problem (' + status + '). Nothing was changed; try again later.';
  return `Zoho ${context} failed (${status || 'network'})${code ? ': ' + code.slice(0, 160) : ''}.`;
}

async function cfg(env: Env) {
  const s = await getMany(env, [
    'zoho_client_id', 'zoho_client_secret', 'zoho_accounts_url', 'zoho_mail_url', 'zoho_refresh_token',
    'zoho_access_token', 'zoho_access_expiry', 'zoho_account_id', 'sender_address', 'bcc_address',
  ]);
  assertStagingSender(env, s.sender_address || '');
  return {
    clientId: s.zoho_client_id, clientSecret: s.zoho_client_secret,
    accounts: cleanUrl(env, s.zoho_accounts_url || 'https://accounts.zoho.com', 'accounts'),
    mail: cleanUrl(env, s.zoho_mail_url || 'https://mail.zoho.com', 'mail'),
    refreshToken: s.zoho_refresh_token, accessToken: s.zoho_access_token,
    expiry: Number(s.zoho_access_expiry || 0), accountId: s.zoho_account_id,
    sender: (s.sender_address || '').toLowerCase(), bcc: (s.bcc_address || '').trim(),
  };
}

async function tokenRequest(env: Env, accountsUrl: string, form: Record<string, string>) {
  let res: Response;
  try {
    res = await fetch(accountsUrl + '/oauth/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(form),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new ZohoError('Could not reach ' + accountsUrl + '. Check the accounts URL and try again.', 0);
  }
  const body: any = await res.json().catch(() => ({}));
  if (!res.ok || body.error || !body.access_token) {
    throw new ZohoError(explainZoho(res.status, body, 'token request'), res.ok ? 400 : res.status, false, String(body.error ?? ''));
  }
  return body as { access_token: string; refresh_token?: string; expires_in?: number; api_domain?: string };
}

/** Exchange the temporary Self Client code for a refresh token and discover the mailbox account id. */
export async function exchangeCode(env: Env, code: string) {
  const c = await cfg(env);
  if (!c.clientId || !c.clientSecret) throw new HttpError(400, 'Save the Zoho Client ID and Client Secret first.');
  if (!code || code.length < 10 || /\s/.test(code.trim())) throw new HttpError(400, 'Paste the full authorization code from the Zoho API console (no spaces).');
  const t = await tokenRequest(env, c.accounts, {
    grant_type: 'authorization_code', client_id: c.clientId, client_secret: c.clientSecret, code: code.trim(),
  });
  if (!t.refresh_token) {
    throw new HttpError(400, 'Zoho returned no refresh token. This happens when the code was already used. Generate a new Self Client code and try again.');
  }
  await setSetting(env, 'zoho_refresh_token', t.refresh_token);
  await setSetting(env, 'zoho_access_token', t.access_token);
  await setSetting(env, 'zoho_access_expiry', String(now() + (t.expires_in ?? 3600) - 60));
  await deleteSetting(env, 'zoho_account_id');
  return discoverAccount(env);
}

export async function accessToken(env: Env, force = false): Promise<string> {
  const c = await cfg(env);
  if (!c.refreshToken) throw new ZohoError('Zoho is not connected. Open Integrations and complete the authorization code exchange.');
  if (!force && c.accessToken && c.expiry > now()) return c.accessToken;
  const t = await tokenRequest(env, c.accounts, {
    grant_type: 'refresh_token', client_id: c.clientId, client_secret: c.clientSecret, refresh_token: c.refreshToken,
  });
  await setSetting(env, 'zoho_access_token', t.access_token);
  await setSetting(env, 'zoho_access_expiry', String(now() + (t.expires_in ?? 3600) - 60));
  return t.access_token;
}

async function zfetch(env: Env, path: string, init: { method?: string; body?: unknown } = {}, retry = true): Promise<any> {
  const c = await cfg(env);
  const token = await accessToken(env);
  let res: Response;
  try {
    res = await fetch(c.mail + path, {
      method: init.method ?? 'GET',
      headers: { Authorization: 'Zoho-oauthtoken ' + token, Accept: 'application/json', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(25_000),
    });
  } catch {
    // Network error or timeout: for writes the outcome is unknown.
    throw new ZohoError('No response from Zoho Mail.', 0, init.method === 'POST');
  }
  if (res.status === 401 && retry) {
    await accessToken(env, true);
    return zfetch(env, path, init, false);
  }
  const body: any = await res.json().catch(() => ({}));
  const codeInBody = Number(body?.status?.code ?? res.status);
  if (!res.ok || codeInBody >= 400) {
    const status = res.ok ? codeInBody : res.status;
    throw new ZohoError(explainZoho(status, body, path.split('/').pop() || 'request'), status, status >= 500 && init.method === 'POST');
  }
  return body;
}

const addrRe = /[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/;
export function extractAddr(v: unknown): string {
  const s = plain(String(v ?? '')).replace(/&lt;|&gt;/g, ' ');
  return (s.match(addrRe)?.[0] ?? '').toLowerCase();
}

export interface ZohoAccount { accountId: string; addresses: string[]; primary: string }

export async function discoverAccount(env: Env): Promise<{ accountId: string; matched: boolean; addresses: string[] }> {
  const body = await zfetch(env, '/api/accounts');
  const list: any[] = Array.isArray(body.data) ? body.data : [];
  if (!list.length) throw new ZohoError('The Zoho token works but no mail account was returned. Make sure the authorising user has a Zoho Mail mailbox.');
  const sender = (await getSetting(env, 'sender_address')).toLowerCase();
  const infos = list.map((a) => {
    const addrs = new Set<string>();
    for (const k of ['primaryEmailAddress', 'mailboxAddress', 'incomingUserName']) if (a[k]) addrs.add(extractAddr(a[k]));
    for (const e of a.emailAddress ?? []) addrs.add(extractAddr(e?.mailId ?? e));
    for (const s of a.sendMailDetails ?? []) addrs.add(extractAddr(s?.fromAddress));
    for (const p of a.aliases ?? []) addrs.add(extractAddr(p));
    addrs.delete('');
    return { accountId: String(a.accountId), addresses: [...addrs], primary: extractAddr(a.primaryEmailAddress || a.mailboxAddress || '') };
  });
  const match = infos.find((i) => isStaging(env) ? i.primary === sender : i.addresses.includes(sender));
  if (isStaging(env) && !match) throw new HttpError(403, 'The Zoho token is not for the dedicated staging mailbox.');
  const chosen = match ?? infos[0];
  await setSetting(env, 'zoho_account_id', chosen.accountId);
  return { accountId: chosen.accountId, matched: !!match, addresses: chosen.addresses };
}

async function accountId(env: Env) {
  if (isStaging(env)) return (await discoverAccount(env)).accountId;
  let id = await getSetting(env, 'zoho_account_id');
  if (!id) id = (await discoverAccount(env)).accountId;
  return id;
}

export async function getFolders(env: Env): Promise<{ inbox: string; sent: string }> {
  const id = await accountId(env);
  const body = await zfetch(env, `/api/accounts/${id}/folders`);
  const list: any[] = body.data ?? [];
  const find = (type: string) => list.find((f) => String(f.folderType ?? '').toLowerCase() === type || String(f.folderName ?? '').toLowerCase() === type);
  const inbox = find('inbox'), sent = find('sent');
  if (!inbox || !sent) throw new ZohoError('Could not find the Inbox and Sent folders in this Zoho mailbox.');
  return { inbox: String(inbox.folderId), sent: String(sent.folderId) };
}

export interface SendResult { messageId: string; threadId: string }
export interface SendArgs { to: string; subject: string; content: string; replyToMessageId?: string; noBcc?: boolean }

/**
 * Sends from the official mailbox so a copy lands in the Zoho Sent folder.
 * Throws ZohoError with `uncertain = true` when the outcome cannot be known (timeout / 5xx after POST).
 */
export async function sendMail(env: Env, a: SendArgs): Promise<SendResult> {
  assertStagingRecipient(env, a.to);
  if (isStaging(env) && a.subject !== STAGING_TEST_SUBJECT) throw new HttpError(403, 'Staging can send only the dedicated test message.');
  const c = await cfg(env);
  const id = await accountId(env);
  const payload: Record<string, unknown> = {
    fromAddress: c.sender, toAddress: a.to, subject: a.subject, content: a.content, mailFormat: 'plaintext', askReceipt: 'no',
  };
  if (!isStaging(env) && c.bcc && !a.noBcc) payload.bccAddress = c.bcc;
  let path = `/api/accounts/${id}/messages`;
  if (a.replyToMessageId) {
    path += '/' + encodeURIComponent(a.replyToMessageId);
    payload.action = 'reply';
  }
  const body = await zfetch(env, path, { method: 'POST', body: payload }, false);
  const d = body.data ?? {};
  const messageId = String(d.messageId ?? d.mailId ?? '');
  if (!messageId) throw new ZohoError('Zoho accepted the request but returned no message id; check the Sent folder before retrying.', 200, true);
  return { messageId, threadId: String(d.threadId ?? '') };
}

export interface MailItem {
  id: string; folder: 'inbox' | 'sent'; from: string; to: string; subject: string; snippet: string; threadId: string; at: number;
}

export async function listMessages(env: Env, folder: 'inbox' | 'sent', limit = 50, start = 1, folders?: { inbox: string; sent: string }): Promise<MailItem[]> {
  const id = await accountId(env);
  const f = folders ?? (await getFolders(env));
  const folderId = folder === 'inbox' ? f.inbox : f.sent;
  const qs = new URLSearchParams({ folderId, start: String(start), limit: String(Math.min(200, limit)), sortBy: 'date', sortorder: 'false', includeto: 'true' });
  let cutoff = 0;
  let body: any;
  if (isStaging(env)) {
    const row = await env.DB.prepare("SELECT MIN(at) at FROM audit_log WHERE event='test_email_sent'").first<{at:number|null}>();
    // A short provider clock tolerance includes the test request preceding its audit entry.
    // Without a test send, don't inspect any previous mailbox content.
    if (!row?.at) return [];
    cutoff = row.at - 120;
    const searchKey = stagingTestSearch(env, folder, cutoff);
    const search = new URLSearchParams({ searchKey, start: String(start), limit: String(Math.min(200, limit)), includeto: 'true', receivedTime: String(Date.now()) });
    body = await zfetch(env, `/api/accounts/${id}/messages/search?${search}`);
  } else {
    body = await zfetch(env, `/api/accounts/${id}/messages/view?${qs}`);
  }
  // An absent/malformed provider payload is not an empty mailbox. Never treat it as a successful sync.
  if (!Array.isArray(body.data)) throw new ZohoError('Zoho returned an invalid message list. Mailbox coverage is unknown.');
  const list: any[] = body.data;
  if (list.some(m => !m || !m.messageId || !(Number(m.receivedTime ?? m.sentDateInGMT ?? 0) > 0))) {
    throw new ZohoError('Zoho returned a message without an ID or timestamp. Mailbox coverage is unknown.');
  }
  const items: MailItem[] = list.map((m) => {
    const rawTime = Number(m.receivedTime ?? m.sentDateInGMT ?? 0);
    return {
      id: String(m.messageId), folder,
      from: extractAddr(m.fromAddress || m.sender), to: extractAddr(m.toAddress),
      subject: plain(String(m.subject ?? '')), snippet: plain(String(m.summary ?? '')).slice(0, 600),
      threadId: String(m.threadId ?? ''), at: Math.floor((rawTime > 1e12 ? rawTime : rawTime * 1000) / 1000),
    };
  }).filter((m) => m.id && m.id !== 'undefined');
  if (!isStaging(env)) return items;
  return items.filter(m => stagingTestMailMatches(env, folder, m, cutoff) && list.some(raw => String(raw.messageId) === m.id && String(raw.folderId) === folderId));
}

export async function testConnection(env: Env) {
  const steps: { step: string; ok: boolean; detail: string }[] = [];
  const done = (step: string, ok: boolean, detail: string) => steps.push({ step, ok, detail });
  try {
    const c = await cfg(env);
    if (!c.clientId || !c.clientSecret) { done('Credentials', false, 'Save the Zoho Client ID and Client Secret.'); return { ok: false, steps }; }
    done('Credentials', true, 'Client ID and secret saved. Region: ' + c.accounts.replace('https://accounts.', ''));
    if (!c.refreshToken) { done('Authorization', false, 'No refresh token yet. Paste a fresh Self Client code and click Exchange.'); return { ok: false, steps }; }
    await accessToken(env, true);
    done('Token refresh', true, 'Refresh token accepted; access token issued.');
    const acc = await discoverAccount(env);
    done('Mailbox account', true, 'Account id ' + acc.accountId + ' found.');
    done('Sender address', acc.matched, acc.matched
      ? 'Official sender ' + c.sender + ' belongs to this mailbox.'
      : 'Sender ' + c.sender + ' is not listed on this mailbox (found: ' + (acc.addresses.join(', ') || 'none') + '). Add it as an alias or change the sender address; sending is blocked until it matches.');
    const f = await getFolders(env);
    done('Folders', true, 'Inbox and Sent folders found.');
    const inbox = await listMessages(env, 'inbox', 1);
    const sent = await listMessages(env, 'sent', 1);
    done('Read access', true, `${isStaging(env) ? 'Test-only search: ' : ''}Inbox readable (${inbox.length ? 'has mail' : 'empty'}), Sent readable (${sent.length ? 'has mail' : 'empty'}).`);
    return { ok: steps.every((s) => s.ok), steps };
  } catch (e: any) {
    done('Failed', false, e?.message ?? String(e));
    return { ok: false, steps };
  }
}

/** True when the sender address is part of the connected mailbox (checked before every send). */
export async function senderMatchesMailbox(env: Env): Promise<boolean> {
  const acc = await discoverAccount(env);
  return acc.matched;
}
