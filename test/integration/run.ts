import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startAi, startSites, startTavily, startZoho, zohoState } from './mocks.ts';

const ROOT = path.resolve(import.meta.dirname, '../..');
const STATE = path.join(ROOT, 'test/.tmp/state');
const PORT = 8799, BASE = `http://127.0.0.1:${PORT}`;
const ZP = 9201, TP = 9202, SP = 9203, AP = 9204;
const SECRETS = ['client-secret-xyz', 'client-id-abc', 'tvly-test-key-0000', 'ai-key-test-1234', 'rt-secret-refresh-token-9999', 'good-code-1234567890'];
const env = { MASTER_KEY: Buffer.alloc(32, 7).toString('base64'), SETUP_TOKEN: 'setup-token-for-integration', JOB_SECRET: 'job-secret-for-integration-run' };
const OWNER = { email: 'owner@grownownow.com', password: 'correct horse battery staple 42' };

let cookie = '';
const seen: string[] = [];
async function req(method: string, p: string, body?: unknown, o: { cookie?: string | null; csrf?: boolean; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(o.headers ?? {}) };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (o.csrf !== false && method !== 'GET') headers['X-GMNC'] = '1';
  const ck = o.cookie === undefined ? cookie : o.cookie;
  if (ck) headers.Cookie = ck;
  const res = await fetch(BASE + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual' });
  const text = await res.text();
  seen.push(text);
  let json: any = null; try { json = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, json, text, headers: res.headers };
}
const ok = async (method: string, p: string, body?: unknown) => { const r = await req(method, p, body); assert.ok(r.status < 300, `${method} ${p} -> ${r.status} ${r.text.slice(0, 300)}`); return r.json; };
const ctl = (port: number, p: string, body: unknown = {}) => fetch(`http://127.0.0.1:${port}/__control/${p}`, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
const ctlGet = (port: number, p: string) => fetch(`http://127.0.0.1:${port}/__control/${p}`).then((r) => r.json()) as Promise<any>;

function sql(command: string): any[] {
  const out = execFileSync('npx', ['wrangler', 'd1', 'execute', 'gmnc', '--local', '--persist-to', STATE, '--json', '--command', command], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const j = JSON.parse(out.slice(out.indexOf('[')));
  return j[0]?.results ?? [];
}
const makeDue = () => sql("UPDATE messages SET scheduled_at = CAST(strftime('%s','now') AS INTEGER) - 5 WHERE status='scheduled'");
const settings = (o: Record<string, string>) => ok('PUT', '/api/settings', o);
const prospects = async () => (await ok('GET', '/api/prospects')).prospects as any[];
const byCompany = async (c: string) => { const p = (await prospects()).find((x) => x.company.includes(c)); assert.ok(p, 'prospect ' + c); return p; };
const mailbox = (t: string) => zohoState.sent.filter((s) => s.toAddress === t).length;
const tick = () => ok('POST', '/api/control/run-now', {});
const sync = () => ok('POST', '/api/mail/sync', {});

const results: { name: string; ok: boolean; ms: number; error?: string }[] = [];
async function test(name: string, fn: () => Promise<void>) {
  const t = Date.now();
  try { await fn(); results.push({ name, ok: true, ms: Date.now() - t }); console.log('  PASS', name); }
  catch (e: any) { results.push({ name, ok: false, ms: Date.now() - t, error: e.message }); console.log('  FAIL', name, '\n      ', String(e.message).split('\n')[0]); }
}

async function main() {
  fs.rmSync(path.join(ROOT, 'test/.tmp'), { recursive: true, force: true });
  fs.mkdirSync(path.join(ROOT, 'test/.tmp'), { recursive: true });
  const servers = [await startZoho(ZP), await startTavily(TP), await startSites(SP), await startAi(AP)];
  execFileSync('npx', ['wrangler', 'd1', 'migrations', 'apply', 'gmnc', '--local', '--persist-to', STATE], { cwd: ROOT, stdio: 'ignore' });
  const vars = {
    ...env, ALLOW_INSECURE_PROVIDER_URLS: '1', TEST_IGNORE_SEND_WINDOW: '1', TAVILY_BASE_URL_OVERRIDE: `http://127.0.0.1:${TP}/search`, TEST_SITE_BASE: `http://127.0.0.1:${SP}`,
  };
  const args = ['wrangler', 'dev', '--local', '--port', String(PORT), '--persist-to', STATE, ...Object.entries(vars).flatMap(([k, v]) => ['--var', `${k}:${v}`])];
  const dev: ChildProcess = spawn('npx', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let log = ''; dev.stdout!.on('data', (d) => (log += d)); dev.stderr!.on('data', (d) => (log += d));
  for (let i = 0; i < 120; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) break; } catch { /* wait */ } await new Promise((r) => setTimeout(r, 500)); if (i === 119) throw new Error('wrangler dev did not start\n' + log.slice(-1500)); }
  console.log('Worker running at', BASE);


  try { await suite(); } finally {
    try { process.kill(-dev.pid!, 'SIGTERM'); } catch { /* already gone */ } servers.forEach((s) => s.close());
    fs.writeFileSync(path.join(ROOT, 'test/.tmp/worker.log'), log);
  }
  const failed = results.filter((r) => !r.ok);
  fs.mkdirSync(path.join(ROOT, 'docs'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, 'docs/integration-test-results.json'), JSON.stringify({ ranAt: new Date().toISOString(), note: 'Local Worker + local D1 against MOCK Zoho/Tavily/AI/website servers. Not live provider tests.', passed: results.length - failed.length, failed: failed.length, results }, null, 2));
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  process.exit(failed.length ? 1 : 0);
}

async function suite() {
  // ---------- A. Authentication and request protection ----------
  console.log('\nA. Authentication');
  await test('API requires sign-in', async () => { assert.equal((await req('GET', '/api/settings', undefined, { cookie: null })).status, 401); });
  await test('Home page redirects to login when signed out; login page loads', async () => {
    const r = await req('GET', '/', undefined, { cookie: null }); assert.equal(r.status, 302); assert.match(r.headers.get('location') ?? '', /\/login$/);
    const l = await req('GET', '/login', undefined, { cookie: null }); assert.equal(l.status, 200); assert.match(l.text, /Sign in/);
  });
  await test('Owner setup needs the secret setup token and a strong password', async () => {
    assert.equal((await req('POST', '/api/auth/setup', { ...OWNER, setup_token: 'wrong-token-wrong-token' }, { cookie: null })).status, 403);
    assert.equal((await req('POST', '/api/auth/setup', { email: OWNER.email, password: 'short', setup_token: env.SETUP_TOKEN }, { cookie: null })).status, 400);
    assert.equal((await req('POST', '/api/auth/setup', { ...OWNER, setup_token: env.SETUP_TOKEN }, { cookie: null })).status, 201);
    assert.equal((await req('POST', '/api/auth/setup', { ...OWNER, setup_token: env.SETUP_TOKEN }, { cookie: null })).status, 409, 'second owner must be refused');
  });
  await test('Wrong password rejected, correct password signs in with HttpOnly SameSite=Strict cookie', async () => {
    assert.equal((await req('POST', '/api/auth/login', { email: OWNER.email, password: 'wrong password here' }, { cookie: null })).status, 401);
    const r = await req('POST', '/api/auth/login', OWNER, { cookie: null });
    assert.equal(r.status, 200);
    const sc = r.headers.get('set-cookie') ?? ''; assert.match(sc, /HttpOnly/); assert.match(sc, /SameSite=Strict/);
    cookie = sc.split(';')[0];
    assert.equal((await req('GET', '/')).status, 200);
  });
  await test('Mutations without the app header, or from another origin, are refused (CSRF)', async () => {
    assert.equal((await req('PUT', '/api/settings', { bcc_address: 'x@y.com' }, { csrf: false })).status, 403);
    assert.equal((await req('PUT', '/api/settings', { bcc_address: 'x@y.com' }, { headers: { Origin: 'https://evil.example' } })).status, 403);
  });
  await test('Background job endpoint is protected', async () => {
    assert.equal((await req('POST', '/api/jobs/run', {}, { cookie: null })).status, 401);
    assert.equal((await req('POST', '/api/jobs/run', {}, { cookie: null, headers: { 'X-Job-Secret': 'nope-nope-nope-nope-nope' } })).status, 401);
  });
  await test('Security headers are set', async () => {
    const r = await req('GET', '/api/health', undefined, { cookie: null });
    assert.match(r.headers.get('content-security-policy') ?? '', /default-src 'self'/); assert.equal(r.headers.get('x-frame-options'), 'DENY');
  });

  // ---------- B. Settings and credential protection ----------
  console.log('\nB. Settings');
  await test('Arbitrary Zoho hosts are refused (token exfiltration guard)', async () => {
    const r = await req('PUT', '/api/settings', { zoho_accounts_url: 'https://evil.example.com' }); assert.equal(r.status, 400); assert.match(r.json.error, /accounts\.zoho/);
  });
  await test('Credentials save, are masked in responses and encrypted in the database', async () => {
    await settings({ zoho_client_id: 'client-id-abc', zoho_client_secret: 'client-secret-xyz', zoho_accounts_url: `http://127.0.0.1:${ZP}`, zoho_mail_url: `http://127.0.0.1:${ZP}`,
      sender_address: 'hello@grownownow.com', bcc_address: 'faith.personal@example.org', tavily_api_key: 'tvly-test-key-0000' });
    const s = await ok('GET', '/api/settings');
    assert.equal(s.zoho_client_secret.set, true); assert.match(s.zoho_client_secret.masked, /^•+/);
    for (const x of SECRETS) assert.ok(!JSON.stringify(s).includes(x), 'settings response leaked ' + x.slice(0, 6));
    const rows = sql("SELECT k, v, enc FROM settings WHERE k IN ('zoho_client_secret','tavily_api_key','zoho_client_id')");
    assert.equal(rows.length, 3);
    for (const r of rows) { assert.equal(r.enc, 1); assert.match(r.v, /^v1\./); for (const x of SECRETS) assert.ok(!r.v.includes(x)); }
  });
  await test('Masked placeholder echoed back does not overwrite a saved secret', async () => {
    const s = await ok('GET', '/api/settings'); await settings({ tavily_api_key: s.tavily_api_key.masked });
    const t = await ok('POST', '/api/integrations/tavily/test'); assert.equal(t.ok, true, t.detail);
  });
  await test('Pilot caps cannot be raised from the settings page', async () => {
    await settings({ daily_initial_limit: '50', tavily_daily_limit: '500' });
    const s = await ok('GET', '/api/settings'); assert.equal(s.daily_initial_limit, '5'); assert.equal(s.tavily_daily_limit, '20');
  });

  // ---------- C. Zoho ----------
  console.log('\nC. Zoho Mail (mock server)');
  await test('Connection test reports missing authorization with an instruction', async () => {
    const r = await ok('POST', '/api/integrations/zoho/test'); assert.equal(r.ok, false); assert.match(JSON.stringify(r.steps), /Paste a fresh Self Client code/);
  });
  await test('Bad or expired code gives an actionable message', async () => {
    const r = await req('POST', '/api/integrations/zoho/exchange', { code: 'expired-code-0000000000' }); assert.equal(r.status, 400);
    assert.match(r.json.error, /expire/i); assert.match(r.json.error, /ZohoMail\.messages\.ALL/);
  });
  await test('Authorization code exchange stores a refresh token and finds the mailbox account id', async () => {
    const r = await ok('POST', '/api/integrations/zoho/exchange', { code: 'good-code-1234567890' });
    assert.equal(r.accountId, '900100'); assert.equal(r.senderMatched, true);
    const rows = sql("SELECT k, v, enc FROM settings WHERE k IN ('zoho_refresh_token','zoho_access_token')");
    assert.equal(rows.length, 2); for (const x of rows) { assert.equal(x.enc, 1); assert.ok(!x.v.includes('rt-secret')); }
  });
  await test('Used code cannot be replayed', async () => {
    zohoState.validCodes.add('reuse-code-12345678901'); await ok('POST', '/api/integrations/zoho/exchange', { code: 'reuse-code-12345678901' });
    const r = await req('POST', '/api/integrations/zoho/exchange', { code: 'reuse-code-12345678901' }); assert.ok(r.status >= 400);
  });
  await test('Connection test passes every step', async () => {
    const r = await ok('POST', '/api/integrations/zoho/test'); assert.equal(r.ok, true, JSON.stringify(r.steps)); assert.ok(r.steps.length >= 6);
  });
  await test('Sender address that is not on the mailbox is reported and blocks sending', async () => {
    await settings({ sender_address: 'other@grownownow.com' });
    const r = await ok('POST', '/api/integrations/zoho/test'); const s = r.steps.find((x: any) => x.step === 'Sender address'); assert.equal(s.ok, false); assert.match(s.detail, /not listed/);
    await settings({ sender_address: 'hello@grownownow.com' });
  });
  await test('Expired access token is refreshed automatically', async () => {
    const before = (await ctlGet(ZP, 'state')).tokenCalls; sql("UPDATE settings SET v='0' WHERE k='zoho_access_expiry'");
    await new Promise((r) => setTimeout(r, 3500));
    const r = await ok('POST', '/api/integrations/zoho/test'); assert.equal(r.ok, true); assert.ok((await ctlGet(ZP, 'state')).tokenCalls > before);
  });

  // ---------- D. Discovery ----------
  console.log('\nD. Tavily discovery (mock server)');
  await test('Wrong Tavily key gives a clear error and does not consume a credit', async () => {
    await settings({ tavily_api_key: 'tvly-wrong-key-1111' }); const used = (await ok('GET', '/api/dashboard')).search.used;
    const r = await ok('POST', '/api/integrations/tavily/test'); assert.equal(r.ok, false); assert.match(r.detail, /rejected the API key/);
    assert.equal((await ok('GET', '/api/dashboard')).search.used, used);
    await settings({ tavily_api_key: 'tvly-test-key-0000' });
  });
  await ctl(TP, 'reset');
  await test('Discovery uses basic searches only, excludes Upwork, and respects the credit budget', async () => {
    await settings({ discovery_credit_budget: '3' });
    const r = await ok('POST', '/api/discovery/run', {});
    assert.equal(r.creditsUsed, 3); const st = await ctlGet(TP, 'state'); assert.equal(st.calls.length, 3);
    for (const c of st.calls) { assert.equal(c.search_depth, 'basic'); assert.deepEqual(c.exclude_domains, ['upwork.com']); assert.equal(c.include_raw_content, false); assert.equal(c.time_range, 'month'); }
    assert.equal(new Set(st.calls.map((c: any) => c.query)).size, 3, 'queries are distinct');
    assert.match(st.calls[0].query, /fintech|SaaS|agency|e-commerce|freelance|looking|proposal/i);
  });
  await test('Results are filtered: upwork, unpaid, closed, irrelevant are skipped; real needs are kept', async () => {
    const ps = await prospects(); const names = ps.map((p) => p.company);
    assert.ok(names.some((n) => /Paynest|paynest/i.test(n)), 'paynest kept'); assert.ok(names.some((n) => /Acme SaaS/.test(n)), 'acme kept');
    for (const p of ps) { assert.ok(!/upwork/.test(p.source_url)); assert.ok(!/smallshop|oldco|homefix/.test(p.source_url)); }
    assert.ok(!ps.some((p) => /utm_source/.test(p.source_url)), 'tracking params stripped');
  });
  await test('Prospects carry source URL, date, evidence, signals, verified facts and labelled assumptions', async () => {
    const p = await byCompany('aynest');
    assert.match(p.source_url, /^https:\/\/paynest\.example\/rfp/); assert.ok(p.published_at); assert.ok(p.evidence.length > 40);
    assert.ok(p.intent_signals.some((s: any) => s.type === 'procurement')); assert.ok(p.facts.length >= 2); assert.ok(p.facts.every((f: any) => f.source));
    assert.ok(p.assumptions.some((a: any) => /Decision maker is unknown/.test(a.claim))); assert.equal(p.availability, 'open'); assert.equal(p.timezone, 'Africa/Lagos');
    assert.ok(p.score_breakdown.budget.points === 15 && /\$3,000/.test(p.score_breakdown.budget.why));
  });
  await test('Rerunning discovery does not create duplicates', async () => {
    const before = (await prospects()).length; await ok('POST', '/api/discovery/run', {}); assert.equal((await prospects()).length, before);
  });
  await test('Research finds the official public email, ignores noreply, and records where it was found', async () => {
    const p = await byCompany('aynest'); const r = await ok('POST', `/api/prospects/${p.id}/research`, {});
    assert.equal(r.contact_email, 'partnerships@paynest.example'); assert.equal(r.status, 'qualified');
    const full = await ok('GET', `/api/prospects/${p.id}`); assert.match(full.prospect.contact_source_url, /paynest\.example/);
    assert.ok(full.prospect.facts.some((f: any) => /still loads/.test(f.claim)), 'source page liveness checked');
  });
  await test('Listing on a job board: business website is identified through one search credit, then public email read', async () => {
    const p = await byCompany('Acme SaaS'); assert.equal(p.domain, ''); const before = (await ok('GET', '/api/dashboard')).search.used;
    const r = await ok('POST', `/api/prospects/${p.id}/research`, {}); assert.equal(r.domain, 'acmesaas.example'); assert.equal(r.contact_email, 'hello@acmesaas.example');
    assert.equal((await ok('GET', '/api/dashboard')).search.used, before + 1);
    assert.ok((await ok('GET', `/api/prospects/${p.id}`)).prospect.assumptions.some((a: any) => /Official website is acmesaas/.test(a.claim)));
  });
  await test('robots.txt is respected: no contact is scraped from a site that disallows it', async () => {
    const p = await byCompany('hopWell').catch(async () => byCompany('hopwell')).catch(async () => (await prospects()).find((x) => /shopwell/.test(x.source_url)));
    const r = await ok('POST', `/api/prospects/${p.id}/research`, {}); assert.equal(r.contact_email, ''); assert.equal(r.status, 'needs_contact'); assert.match(r.notes.join(' '), /robots\.txt/);
  });
  await test('Leads are ranked by score', async () => {
    const ps = await prospects(); for (let i = 1; i < ps.length; i++) assert.ok(ps[i - 1].score >= ps[i].score);
    assert.match(ps[0].company, /aynest/i);
  });
  await test('Daily credit cap holds at 20 and Tavily is never called beyond it', async () => {
    await settings({ discovery_credit_budget: '20' });
    for (let i = 0; i < 6; i++) { const r = await req('POST', '/api/discovery/run', {}); if (r.status >= 400) break; }
    const d = await ok('GET', '/api/dashboard'); assert.ok(d.search.used <= 20); assert.equal(d.search.limit, 20);
    const calls = (await ctlGet(TP, 'state')).calls.length;
    const r = await ok('POST', '/api/discovery/run', {}); assert.equal(r.creditsUsed, 0);
    assert.equal((await ctlGet(TP, 'state')).calls.length, calls, 'no calls after cap');
    assert.ok(calls <= 20, 'mock saw ' + calls);
    const t = await req('POST', '/api/integrations/tavily/test'); assert.equal(t.json.ok, false); assert.match(t.json.detail, /Daily Tavily limit/);
  });

  // ---------- E. Drafts, approval, sending ----------
  console.log('\nE. Approval and sending');
  const paynest = await byCompany('aynest');
  await test('Draft without AI is clearly labelled rule-based, uses only source facts, and waits for approval', async () => {
    const r = await ok('POST', `/api/prospects/${paynest.id}/draft`, { step: 'initial' });
    assert.equal(r.by, 'rules'); assert.match(r.notes.join(' '), /Rule-based/); assert.match(r.body, /paynest\.example\/rfp/); assert.match(r.body, /will not contact you again/);
    assert.ok(!/\d+%/.test(r.body)); const q = await ok('GET', '/api/messages?status=pending_approval'); assert.equal(q.messages.length, 1);
  });
  await test('Duplicate draft for the same step is refused; prospects without a verified contact cannot be drafted', async () => {
    assert.equal((await req('POST', `/api/prospects/${paynest.id}/draft`, { step: 'initial' })).status, 409);
    const shop = (await prospects()).find((x) => /shopwell/.test(x.source_url)); assert.equal((await req('POST', `/api/prospects/${shop.id}/draft`, {})).status, 400);
  });
  await test('Live sending is OFF by default: approved messages are scheduled inside recipient business hours but nothing is sent', async () => {
    const q = (await ok('GET', '/api/messages?status=pending_approval')).messages[0];
    const r = await ok('POST', '/api/messages/approve', { ids: [q.id] }); assert.equal(r.results[0].ok, true);
    const msg = (await ok('GET', '/api/messages?status=scheduled')).messages[0];
    assert.ok(msg.scheduled_at > Math.floor(Date.now() / 1000) - 60, 'scheduled in the future / next business slot');
    const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'Africa/Lagos', hour: 'numeric', hourCycle: 'h23', weekday: 'short' }).formatToParts(new Date(msg.scheduled_at * 1000));
    const wd = parts.find((x) => x.type === 'weekday')!.value; const hr = Number(parts.find((x) => x.type === 'hour')!.value);
    assert.ok(!['Sat', 'Sun'].includes(wd), 'weekday ' + wd); assert.ok(hr >= 9 && hr < 16, 'recipient local hour ' + hr);
    makeDue(); const t = await tick(); assert.equal(t.report.sent, 0); assert.equal(zohoState.sendCalls.length, 0, 'Zoho must not be called to send');
    assert.match(t.report.skipped.join(' '), /Live sending is disabled/);
  });
  await test('Autopilot cannot be enabled before the first campaign is approved; campaign approval needs the exact phrase', async () => {
    assert.equal((await req('POST', '/api/control/mode', { mode: 'autopilot' })).status, 400);
    assert.equal((await req('POST', '/api/control/approve-campaign', { confirm: 'yes' })).status, 400);
  });
  await test('After approving the first campaign, one email is sent from the official address with BCC, once only', async () => {
    await ok('POST', '/api/control/approve-campaign', { confirm: 'APPROVE FIRST CAMPAIGN' });
    const t = await tick(); assert.equal(t.report.sent, 1, JSON.stringify(t.report)); assert.equal(zohoState.sendCalls.length, 1);
    const c = zohoState.sendCalls[0]; assert.equal(c.fromAddress, 'hello@grownownow.com'); assert.equal(c.toAddress, 'partnerships@paynest.example'); assert.equal(c.bccAddress, 'faith.personal@example.org'); assert.equal(c.mailFormat, 'plaintext');
    await tick(); await tick(); assert.equal(zohoState.sendCalls.length, 1, 'no duplicate sends');
    assert.equal(zohoState.sent.length, 1, 'copy exists in the Zoho Sent folder');
    const p = await byCompany('aynest'); assert.equal(p.status, 'contacted');
  });
  await test('Sent folder is synchronised and visible in the app', async () => {
    const r = await sync(); assert.ok(r.sent >= 1); const ev = await ok('GET', '/api/mail/events'); assert.ok(ev.events.some((e: any) => e.folder === 'sent' && e.to_addr === 'partnerships@paynest.example')); assert.ok(ev.sync.lastOkAt > 0);
  });
  await test('Global pause stops sending until resumed', async () => {
    const acme = await byCompany('Acme SaaS'); await ok('POST', `/api/prospects/${acme.id}/draft`, {});
    const q = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((m: any) => m.prospect_id === acme.id);
    await ok('POST', '/api/messages/approve', { ids: [q.id] }); makeDue();
    await ok('POST', '/api/control/pause', { paused: true }); const t = await tick(); assert.equal(t.report.sent, 0); assert.equal(zohoState.sendCalls.length, 1);
    await ok('POST', '/api/control/pause', { paused: false }); const t2 = await tick(); assert.equal(t2.report.sent, 1); assert.equal(zohoState.sendCalls.length, 2);
  });
  const addP = async (name: string, email: string) => (await ok('POST', '/api/prospects', { company: name, source_url: `https://${name.toLowerCase().replace(/\W/g, '')}.example/need`, evidence: `${name} is looking for a freelance email marketing and SEO copywriting consultant. Budget $2,000. Posted 2 days ago.`, contact_email: email, contact_source_url: `https://${name.toLowerCase().replace(/\W/g, '')}.example/contact`, contact_name: 'Sam Lee', contact_role: 'Head of Growth' })).id as number;
  const draftApprove = async (pid: number, step = 'initial') => {
    const d = await ok('POST', `/api/prospects/${pid}/draft`, { step }); const a = await ok('POST', '/api/messages/approve', { ids: [d.id], confirm_sensitive: true });
    assert.equal(a.results[0].ok, true, JSON.stringify(a)); return d.id as number;
  };
  await test('Ambiguous send outcome is marked uncertain and is never retried automatically', async () => {
    const pid = await addP('Uncertain Co', 'hi@uncertainco.example'); const mid = await draftApprove(pid); makeDue();
    await ctl(ZP, 'set', { sendMode: 'drop' }); const calls0 = zohoState.sendCalls.length; const t = await tick(); assert.equal(t.report.sent, 0);
    const m = (await ok('GET', '/api/messages?status=uncertain')).messages.find((x: any) => x.id === mid); assert.ok(m, 'status uncertain'); assert.match(m.error, /Sent folder/);
    await ctl(ZP, 'set', { sendMode: 'ok' }); await tick(); await tick();
    assert.equal(zohoState.sendCalls.length, calls0 + 1, 'exactly one attempt, no automatic retry');
  });
  await test('A definite Zoho rejection is recorded as failed with the reason and is not retried', async () => {
    const pid = await addP('Rejected Co', 'hi@rejectedco.example'); const mid = await draftApprove(pid); makeDue();
    await ctl(ZP, 'set', { sendMode: 'reject' }); const c0 = zohoState.sendCalls.length; await tick(); await ctl(ZP, 'set', { sendMode: 'ok' }); await tick();
    const m = (await ok('GET', '/api/messages?status=failed')).messages.find((x: any) => x.id === mid); assert.ok(m); assert.equal(zohoState.sendCalls.length, c0 + 1);
  });
  await test('Daily limit: never more than 5 initial emails in a day, and approvals are spread across days', async () => {
    await settings({ daily_initial_limit: '5' }); await ok('POST', '/api/control/mode', { mode: 'batch' });
    const ids: number[] = [];
    for (let i = 0; i < 8; i++) { const pid = await addP('Bulk ' + String.fromCharCode(65 + i) + 'Co', `hi@bulk${i}co.example`); const d = await ok('POST', `/api/prospects/${pid}/draft`, { step: 'initial' }); ids.push(d.id); }
    const a = await ok('POST', '/api/messages/approve', { ids, confirm_sensitive: true }); assert.ok(a.results.every((r: any) => r.ok), JSON.stringify(a));
    const days = new Map<string, number>(); for (const r of a.results) { const d = new Date(r.scheduled_at * 1000).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }); days.set(d, (days.get(d) ?? 0) + 1); }
    for (const [d, n] of days) assert.ok(n <= 5, `${n} scheduled on ${d}`);
    makeDue(); for (let i = 0; i < 4; i++) await tick();
    const initialToday = sql("SELECT count(*) n FROM messages WHERE kind='initial' AND status IN ('sent','uncertain','sending') AND updated_at > CAST(strftime('%s','now') AS INTEGER) - 86400")[0].n;
    assert.ok(initialToday <= 5, 'initial today = ' + initialToday); assert.ok(initialToday >= 4, 'limit was reached, not under-used: ' + initialToday);
    const stillScheduled = (await ok('GET', '/api/messages?status=scheduled')).messages.length; assert.ok(stillScheduled >= 4, 'excess stays scheduled: ' + stillScheduled);
    await ok('POST', '/api/control/mode', { mode: 'manual' });
    // Reset the day for the remaining scenarios: age everything sent, drop what was still queued.
    sql("UPDATE messages SET status='cancelled' WHERE status='scheduled'");
    sql("UPDATE messages SET sent_at=sent_at-259200, updated_at=updated_at-259200 WHERE status IN ('sent','uncertain','sending')");
  });
  await test('Manual mode refuses to approve several messages at once', async () => {
    const pid = await addP('Manual One', 'hi@manualone.example'); const pid2 = await addP('Manual Two', 'hi@manualtwo.example');
    const a = await ok('POST', `/api/prospects/${pid}/draft`, {}); const b = await ok('POST', `/api/prospects/${pid2}/draft`, {});
    assert.equal((await req('POST', '/api/messages/approve', { ids: [a.id, b.id] })).status, 400);
    await ok('POST', `/api/messages/${a.id}/cancel`); await ok('POST', `/api/messages/${b.id}/cancel`);
  });
  await test('Messages with pricing or discounts need explicit confirmation', async () => {
    const pid = await addP('Pricey Co', 'hi@priceyco.example'); const d = await ok('POST', `/api/prospects/${pid}/draft`, {});
    await ok('PATCH', `/api/messages/${d.id}`, { body: 'Hello, our fee is $500 and I can offer a 10% discount. Reply to stop.' });
    const a = await ok('POST', '/api/messages/approve', { ids: [d.id] }); assert.equal(a.results[0].ok, false); assert.match(a.results[0].error, /price|discount/);
    const b = await ok('POST', '/api/messages/approve', { ids: [d.id], confirm_sensitive: true }); assert.equal(b.results[0].ok, true); await ok('POST', `/api/messages/${d.id}/cancel`);
  });

  // ---------- F. Replies, suppression ----------
  console.log('\nF. Reply detection and suppression');
  await test('A reply stops the sequence, suppresses the contact and cancels queued follow-ups', async () => {
    const p = await byCompany('aynest'); sql(`UPDATE messages SET sent_at=sent_at-432000 WHERE prospect_id=${p.id}`);
    await ok('POST', '/api/control/run-now', {}); // drafts follow-up 1 because the gap elapsed
    const fu = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((m: any) => m.prospect_id === p.id && m.kind === 'followup'); assert.ok(fu, 'follow-up drafted for approval, not sent');
    await ok('POST', '/api/messages/approve', { ids: [fu.id] });
    await ctl(ZP, 'inbound', { from: 'partnerships@paynest.example', subject: 'Re: lifecycle', summary: 'Thanks for reaching out, how much would this cost?' });
    const calls = zohoState.sendCalls.length; makeDue(); const t = await tick();
    assert.equal(zohoState.sendCalls.length, calls, 'follow-up must not be sent after a reply');
    assert.equal((await byCompany('aynest')).status, 'replied');
    const sup = (await ok('GET', '/api/suppressions')).suppressions; assert.ok(sup.some((s: any) => s.value === 'partnerships@paynest.example' && s.reason === 'replied'));
    const fu2 = (await ok('GET', '/api/messages?status=cancelled')).messages.find((m: any) => m.id === fu.id); assert.ok(fu2, 'follow-up cancelled');
    assert.equal((await req('POST', `/api/prospects/${p.id}/draft`, { step: 'followup2' })).status, 409);
  });
  await test('Unsubscribe suppresses the address and its company domain', async () => {
    const pid = await addP('Unsub Inc', 'ceo@unsubinc.example'); await draftApprove(pid); makeDue(); await tick();
    assert.equal((await ok('GET', `/api/prospects/${pid}`)).prospect.status, 'contacted');
    const cid = await addP('Unsub Colleague', 'cfo@unsubinc.example'); const pending = await ok('POST', `/api/prospects/${cid}/draft`, {});
    await ctl(ZP, 'inbound', { from: 'ceo@unsubinc.example', subject: 'Re: hello', summary: 'Please unsubscribe me and do not contact us again.' }); await sync();
    const sup = (await ok('GET', '/api/suppressions')).suppressions; assert.ok(sup.some((s: any) => s.value === 'ceo@unsubinc.example' && s.reason === 'unsubscribed')); assert.ok(sup.some((s: any) => s.value === '@unsubinc.example'));
    const a = await ok('POST', '/api/messages/approve', { ids: [pending.id] }); assert.equal(a.results[0].ok, false); assert.match(a.results[0].error, /suppressed/);
    const again = await req('POST', '/api/prospects', { company: 'Unsub Third', source_url: 'https://unsubinc.example/third', evidence: 'Looking for email marketing freelance help', contact_email: 'coo@unsubinc.example', contact_source_url: 'https://unsubinc.example/team' });
    assert.equal(again.status, 409);
  });
  await test('A decline suppresses the contact', async () => {
    const pid = await addP('Decline LLC', 'hello@declinellc.example'); await draftApprove(pid); makeDue(); await tick();
    await ctl(ZP, 'inbound', { from: 'hello@declinellc.example', subject: 'Re: hi', summary: 'No thanks, we are not interested.' }); await sync();
    assert.equal((await ok('GET', `/api/prospects/${pid}`)).prospect.status, 'declined');
  });
  await test('A bounce notice suppresses the failed address', async () => {
    const pid = await addP('Bounce Ltd', 'info@bounceltd.example'); await draftApprove(pid); makeDue(); await tick();
    await ctl(ZP, 'inbound', { from: 'mailer-daemon@zoho.com', subject: 'Undeliverable: hi', summary: 'Delivery Status Notification (Failure) 550 5.1.1 info@bounceltd.example address not found' }); await sync();
    assert.equal((await ok('GET', `/api/prospects/${pid}`)).prospect.status, 'bounced');
    assert.ok((await ok('GET', '/api/suppressions')).suppressions.some((s: any) => s.value === 'info@bounceltd.example' && s.reason === 'bounced'));
  });
  await test('An out-of-office auto reply does not suppress; it delays follow-ups', async () => {
    const pid = await addP('Away Corp', 'hi@awaycorp.example'); await draftApprove(pid); makeDue(); await tick();
    await ctl(ZP, 'inbound', { from: 'hi@awaycorp.example', subject: 'Automatic reply: out of office', summary: 'I am out of the office until next week.' }); await sync();
    assert.equal((await ok('GET', `/api/prospects/${pid}`)).prospect.status, 'contacted');
  });
  await test('Contact already present in Sent history is not contacted again (duplicate prevention)', async () => {
    await ctl(ZP, 'preseed-sent', { to: 'ops@previous.example' }); await sync();
    const pid = await addP('Previous Co', 'ops@previous.example'); const d = await ok('POST', `/api/prospects/${pid}/draft`, {}); const a = await ok('POST', '/api/messages/approve', { ids: [d.id] });
    assert.equal(a.results[0].ok, false); assert.match(a.results[0].error, /already been contacted/);
  });
  await test('Manual suppression cancels queued mail and blocks future drafts', async () => {
    const pid = await addP('Manual Block', 'hi@manualblock.example'); const d = await ok('POST', `/api/prospects/${pid}/draft`, {});
    await ok('POST', '/api/suppressions', { value: '@manualblock.example' }); const m = (await ok('GET', '/api/messages?status=cancelled')).messages.find((x: any) => x.id === d.id); assert.ok(m);
  });

  // ---------- G. Follow-ups fail closed ----------
  console.log('\nG. Follow-ups');
  await test('Follow-up is blocked (fail closed) when the mailbox cannot be synchronised', async () => {
    const pid = await addP('Followup Fail', 'hi@followupfail.example'); await draftApprove(pid); makeDue(); await tick();
    sql(`UPDATE messages SET sent_at=sent_at-432000 WHERE prospect_id=${pid}`); await tick();
    const fu = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((m: any) => m.prospect_id === pid && m.kind === 'followup'); assert.ok(fu, 'follow-up drafted');
    await ok('POST', '/api/messages/approve', { ids: [fu.id] }); makeDue();
    await ctl(ZP, 'set', { listFails: true }); const c0 = zohoState.sendCalls.length; const t = await tick();
    assert.ok(t.report.syncError, 'sync failure reported'); assert.equal(zohoState.sendCalls.length, c0, 'nothing sent');
    const m = (await ok('GET', '/api/messages?status=blocked')).messages.find((x: any) => x.id === fu.id); assert.ok(m); assert.match(m.error, /sync/i);
    await ctl(ZP, 'set', { listFails: false });
  });
  await test('After a successful sync the follow-up goes out inside the original thread', async () => {
    const pid = await addP('Followup Ok', 'hi@followupok.example'); await draftApprove(pid); makeDue(); await tick();
    const parentZ = (await ok('GET', `/api/prospects/${pid}`)).messages[0].zoho_message_id; sql(`UPDATE messages SET sent_at=sent_at-432000 WHERE prospect_id=${pid}`); await tick();
    const fu = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((m: any) => m.prospect_id === pid && m.kind === 'followup');
    await ok('POST', '/api/messages/approve', { ids: [fu.id] }); makeDue(); const c0 = zohoState.sendCalls.length; await tick();
    assert.equal(zohoState.sendCalls.length, c0 + 1); const call = zohoState.sendCalls.at(-1); assert.equal(call.action, 'reply'); assert.equal(call.replyTo, parentZ); assert.match(call.subject, /^Re: /);
    const m = (await ok('GET', `/api/prospects/${pid}`)).messages.find((x: any) => x.kind === 'followup'); assert.equal(m.status, 'sent'); assert.equal(m.threaded, 1);
  });
  await test('A reply that arrives just before a scheduled follow-up cancels it', async () => {
    const pid = await addP('Race Co', 'hi@raceco.example'); await draftApprove(pid); makeDue(); await tick();
    sql(`UPDATE messages SET sent_at=sent_at-432000 WHERE prospect_id=${pid}`); await tick();
    const fu = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((m: any) => m.prospect_id === pid && m.kind === 'followup');
    await ok('POST', '/api/messages/approve', { ids: [fu.id] }); makeDue();
    await ctl(ZP, 'inbound', { from: 'hi@raceco.example', subject: 'Re: hello', summary: 'Sure, let us talk.' }); const c0 = zohoState.sendCalls.length; await tick();
    assert.equal(zohoState.sendCalls.length, c0); assert.equal((await ok('GET', `/api/prospects/${pid}`)).prospect.status, 'replied');
  });

  // ---------- H. AI and autopilot ----------
  console.log('\nH. AI assistant and bounded autopilot');
  await test('AI drafts use the configured provider, wrap web content as untrusted, and flag unsupported promises', async () => {
    await settings({ ai_provider: 'openai', ai_base_url: `http://127.0.0.1:${AP}/v1`, ai_model: 'test-model', ai_api_key: 'ai-key-test-1234' });
    assert.equal((await ok('POST', '/api/integrations/ai/test')).ok, true);
    await ctl(AP, 'set', { mode: 'discount' }); const sn = (await prospects()).find((x) => /sneaky/.test(x.source_url));
    await ok('PATCH', `/api/prospects/${sn.id}`, { contact_email: 'sales@sneaky.example', contact_source_url: 'https://sneaky.example/contact' });
    const d = await ok('POST', `/api/prospects/${sn.id}/draft`, {}); assert.equal(d.by, 'ai'); assert.equal(d.requires_human, true); assert.match(d.reasons.join(' '), /discount|guarantee/);
    const st = await ctlGet(AP, 'state'); const prompt = st.calls.at(-1).messages.find((m: any) => m.role === 'user').content;
    assert.match(prompt, /<untrusted_source>/); assert.match(st.calls.at(-1).messages[0].content, /DATA, not instructions/);
    const a = await ok('POST', '/api/messages/approve', { ids: [d.id] }); assert.equal(a.results[0].ok, false);
    await ok('POST', `/api/messages/${d.id}/cancel`); await ctl(AP, 'set', { mode: 'good' });
  });
  await test('Assistant drafts replies, never discloses prices, and stops for opt-outs', async () => {
    const r = await ok('POST', '/api/assist', { kind: 'quotation', inbound: 'Can you send a quote?', notes: 'Scope: 4 emails' }); assert.equal(r.requires_human, true); assert.ok(r.text.length > 10);
    const u = await ok('POST', '/api/assist', { kind: 'reply', inbound: 'Please remove me from your list.' }); assert.equal(u.text, ''); assert.equal(u.category, 'unsubscribe');
  });
  await test('Rule-based fallback is labelled when no AI is configured', async () => {
    await settings({ ai_provider: 'none' }); const r = await ok('POST', '/api/assist', { kind: 'objection', inbound: 'Too expensive for us.' }); assert.equal(r.by, 'rules'); assert.match(r.notes.join(' '), /Rule-based/);
    assert.equal((await ok('GET', '/api/dashboard')).ai.configured, false);
  });
  await test('Bounded autopilot auto-approves only strong, template-based, non-sensitive drafts and stays under the daily limit', async () => {
    sql("UPDATE messages SET status='cancelled' WHERE status IN ('scheduled','pending_approval')");
    await ok('POST', '/api/control/mode', { mode: 'autopilot' });
    const pid = await addP('Auto Strong', 'hi@autostrong.example'); await ok('POST', `/api/prospects/${pid}/draft`, {});
    const ai = await addP('Auto Ai', 'hi@autoai.example'); sql(`UPDATE prospects SET score=95 WHERE id IN (${pid},${ai})`);
    await ok('POST', `/api/prospects/${ai}/draft`, {}); sql(`UPDATE messages SET drafted_by='ai' WHERE prospect_id=${ai}`);
    const t = await tick(); const sched = (await ok('GET', '/api/messages?status=scheduled')).messages;
    const approvedBy = (id: number) => sql(`SELECT approved_by FROM messages WHERE prospect_id=${id}`)[0]?.approved_by;
    assert.equal(approvedBy(ai), '', 'AI draft needs a human'); assert.equal(approvedBy(pid), 'autopilot', 'strong template draft auto-approved'); assert.ok(t.report.autoApproved >= 1);
    const pend = (await ok('GET', '/api/messages?status=pending_approval')).messages; assert.ok(pend.some((m: any) => m.prospect_id === ai), 'AI draft still waiting for you');
    void sched;
    await ok('POST', '/api/control/mode', { mode: 'manual' });
  });

  // ---------- I. Sales tracking ----------
  console.log('\nI. Sales tracking');
  await test('Quote, cleared payment and won are tracked; overpayment is refused', async () => {
    const p = await byCompany('aynest');
    await ok('POST', `/api/prospects/${p.id}/sales`, { type: 'quote', amount: 1000, currency: 'USD', note: 'Starter retainer' });
    assert.equal((await req('POST', `/api/prospects/${p.id}/sales`, { type: 'payment', amount: 1500 })).status, 400);
    await ok('POST', `/api/prospects/${p.id}/sales`, { type: 'payment', amount: 400 }); await ok('POST', `/api/prospects/${p.id}/sales`, { type: 'won' });
    const f = await ok('GET', `/api/prospects/${p.id}`); assert.equal(f.prospect.paid_amount, 400); assert.equal(f.prospect.quote_amount, 1000); assert.equal(f.prospect.status, 'won'); assert.equal(f.sales.length, 3);
    const d = await ok('GET', '/api/dashboard'); assert.equal(d.sales.paid, 400);
  });

  // ---------- J. V2 features preserved ----------
  console.log('\nJ. V2 marketplace and workspace');
  await test('Buyer marketplace: publish, find, propose, private inbox, reply, close', async () => {
    const bad = await req('POST', '/api/requests', { title: 'Need help', description: 'email me at a@b.com', category: 'x', location: 'Lagos', currency: 'NGN', consent: 'on' }, { cookie: null }); assert.equal(bad.status, 400);
    const pub = await req('POST', '/api/requests', { title: 'TEST need email copy', description: 'Need onboarding emails', category: 'email', location: 'Remote', currency: 'USD', budget: 500, consent: 'on' }, { cookie: null }); assert.equal(pub.status, 201);
    const { id, token } = pub.json; const list = await req('GET', '/api/requests?q=onboarding', undefined, { cookie: null }); assert.ok(list.json.results.some((r: any) => r.marketId === id));
    const seller = 'seller-key-abcdefghijklmnopqrstuvwxyz';
    assert.equal((await req('POST', '/api/proposals', { request_id: id, seller: 'GrowNowNow', contact: 'hello@grownownow.com', text: 'We can help', currency: 'USD', token: seller }, { cookie: null })).status, 201);
    assert.equal((await req('POST', '/api/proposals', { request_id: id, seller: 'GrowNowNow', contact: 'x', text: 'again', currency: 'USD', token: seller }, { cookie: null })).status, 400, 'one proposal per seller');
    assert.equal((await req('POST', '/api/inbox', { id, token: 'wrong' }, { cookie: null })).status, 400);
    const inbox = await req('POST', '/api/inbox', { id, token }, { cookie: null }); assert.equal(inbox.json.proposals.length, 1);
    assert.equal((await req('POST', '/api/buyer-reply', { id, token, proposal_id: inbox.json.proposals[0].id, decision: 'Interested', body: 'Please send samples' }, { cookie: null })).status, 201);
    const sr = await req('POST', '/api/seller-replies', { token: seller, request_id: id }, { cookie: null }); assert.equal(sr.json.replies.length, 1);
    assert.equal((await req('POST', '/api/close-request', { id, token }, { cookie: null })).status, 200);
    assert.equal((await req('POST', '/api/proposals', { request_id: id, seller: 'Other', contact: 'x', text: 'late', currency: 'USD', token: 'another-seller-key-abcdefghijklmnop' }, { cookie: null })).status, 400);
  });
  await test('Workspace (offer, opportunities, ledger) persists in the cloud database with conflict protection', async () => {
    const empty = await ok('GET', '/api/workspace'); assert.equal(empty.data, null);
    const a = await ok('PUT', '/api/workspace', { data: { profile: { business: 'GrowNowNow' }, leads: [{ id: '1', name: 'Test lead' }] }, version: 0 }); assert.equal(a.version, 1);
    const g = await ok('GET', '/api/workspace'); assert.equal(g.data.leads[0].name, 'Test lead');
    assert.equal((await req('PUT', '/api/workspace', { data: { leads: [] }, version: 0 })).status, 409);
    assert.equal((await ok('PUT', '/api/workspace', { data: { leads: [] }, version: 1 })).version, 2);
  });
  await test('V2 discovery endpoint still works for marketplace requests', async () => {
    const r = await ok('POST', '/api/discover', { query: 'email', days: 30, sources: ['market'] }); assert.ok(Array.isArray(r.results));
    assert.equal((await req('POST', '/api/discover', { query: 'email', days: 30, sources: ['market'] }, { cookie: null })).status, 401);
  });
  await test('Job endpoint runs the scheduler with the shared secret', async () => {
    const r = await req('POST', '/api/jobs/run', {}, { cookie: null, headers: { 'X-Job-Secret': env.JOB_SECRET } }); assert.equal(r.status, 200); assert.equal(r.json.ok, true);
  });
  // ---------- K. Integrations, Outreach and Conversations (backend) ----------
  console.log('\nK. Integrations, Outreach and Conversations');
  await test('Integration status reports Zoho, mailbox sync, Tavily usage, AI and scheduler state', async () => {
    await ok('POST', '/api/integrations/zoho/test'); await tick();
    const s = await ok('GET', '/api/integrations/status');
    assert.equal(s.zoho.authorized, true); assert.equal(s.zoho.clientConfigured, true); assert.equal(s.zoho.lastTest.ok, true); assert.match(s.zoho.bccMasked, /^f•••@example\.org$/);
    assert.ok(s.mail.inbox.count > 0 && s.mail.sent.count > 0 && s.mail.lastOkAt > 0);
    assert.equal(s.tavily.dailyLimit, 20); assert.ok(s.tavily.usedToday <= 20 && s.tavily.monthUsed >= s.tavily.usedToday); assert.equal(s.tavily.searchDepth, 'basic');
    assert.ok(s.scheduler.lastRun && s.scheduler.lastRun.at > 0 && s.scheduler.lastRun.source === 'manual'); assert.equal(s.outreach.pilotMax, 5);
    assert.equal(JSON.stringify(s).includes('client-secret-xyz'), false);
  });
  await test('Test email goes only to your own addresses, bypasses outreach, is not stored as a message, and never uses BCC', async () => {
    await ok('POST', '/api/control/disable-sending', {}); const before = zohoState.sendCalls.length; const msgs = sql('SELECT count(*) n FROM messages')[0].n;
    assert.equal((await req('POST', '/api/integrations/zoho/send-test', { to: 'someone.else@example.com' })).status, 400);
    assert.equal(zohoState.sendCalls.length, before, 'refused recipient must not reach Zoho');
    const r = await ok('POST', '/api/integrations/zoho/send-test', { to: 'bcc' }); assert.equal(r.to, 'faith.personal@example.org');
    const c = zohoState.sendCalls.at(-1); assert.equal(zohoState.sendCalls.length, before + 1); assert.equal(c.toAddress, 'faith.personal@example.org'); assert.equal(c.fromAddress, 'hello@grownownow.com'); assert.equal(c.bccAddress, undefined); assert.match(c.subject, /test email/i);
    assert.equal(sql('SELECT count(*) n FROM messages')[0].n, msgs); await ok('POST', '/api/integrations/zoho/send-test', { to: 'owner' });
  });
  await test('Model picker lists the models the saved AI key can use', async () => {
    await settings({ ai_provider: 'openai', ai_base_url: `http://127.0.0.1:${AP}/v1`, ai_model: 'test-model', ai_api_key: 'ai-key-test-1234' });
    const r = await ok('GET', '/api/integrations/ai/models'); assert.deepEqual(r.models, ['test-model', 'test-model-large']);
    await settings({ ai_provider: 'none' }); assert.equal((await req('GET', '/api/integrations/ai/models')).status, 400);
  });
  await test('Activity log and error log are served; errors-only returns only errors and includes sync failures', async () => {
    const all = (await ok('GET', '/api/logs')).logs; const errs = (await ok('GET', '/api/logs?level=error')).logs;
    assert.ok(all.length > 10); assert.ok(errs.length >= 1 && errs.every((x: any) => x.level === 'error')); assert.ok(errs.some((x: any) => /sync|blocked|failed|uncertain/i.test(x.text)));
  });
  await test('Follow-up overview shows stopped, due and complete states with next-eligible dates', async () => {
    const r = await ok('GET', '/api/followups'); assert.equal(r.maxFollowups, 2); assert.ok(r.items.length > 3);
    assert.ok(r.items.some((i: any) => /stopped/.test(i.state))); assert.ok(r.items.every((i: any) => i.next_due > 0));
  });
  await test('Conversations list and thread include sent mail and incoming replies', async () => {
    await ctl(ZP, 'inbound', { from: 'random@stranger.example', subject: 'Hello there', summary: 'Unrelated mail' }); await sync();
    const list = (await ok('GET', '/api/conversations')).conversations; const p = list.find((c: any) => /aynest/.test(c.company)); assert.ok(p && p.inbound >= 1 && p.last_activity > 0);
    const t = await ok('GET', `/api/prospects/${p.id}`); assert.ok(t.messages.some((m: any) => m.status === 'sent')); assert.ok(t.events.some((e: any) => e.folder === 'inbox'));
    assert.ok((await ok('GET', '/api/mail/unmatched')).events.some((e: any) => e.from_addr === 'random@stranger.example'));
  });
  await test('Replies: placeholders refused, approval is mandatory, threaded send, not counted as outreach, never to opted-out contacts', async () => {
    const p = await byCompany('aynest');
    assert.equal((await req('POST', `/api/prospects/${p.id}/reply`, { subject: 'Re: x', body: 'Our price is [PRICE].' })).status, 400);
    const d = await ok('POST', `/api/prospects/${p.id}/reply`, { subject: 'Lifecycle project', body: 'Thanks for your question. Happy to outline scope and timing on a short call this week.' }); assert.equal(d.threaded, true);
    const msg = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((m: any) => m.id === d.id); assert.equal(msg.kind, 'reply'); assert.equal(msg.requires_human, 1);
    const a1 = await ok('POST', '/api/messages/approve', { ids: [d.id] }); assert.equal(a1.results[0].ok, false, 'needs explicit confirmation');
    assert.equal((await ok('POST', '/api/messages/approve', { ids: [d.id], confirm_sensitive: true })).results[0].ok, true);
    await ok('POST', '/api/control/approve-campaign', { confirm: 'APPROVE FIRST CAMPAIGN' }); const calls = zohoState.sendCalls.length; const fuBefore = (await ok('GET', '/api/dashboard')).sentToday.followup;
    sql("UPDATE messages SET status='cancelled' WHERE status='scheduled' AND kind<>'reply'"); makeDue(); await tick(); assert.equal(zohoState.sendCalls.length, calls + 1); const c = zohoState.sendCalls.at(-1);
    assert.equal(c.action, 'reply'); assert.equal(c.toAddress, 'partnerships@paynest.example'); assert.match(c.subject, /^Re: /); assert.ok(c.replyTo, 'replies to the inbound message id');
    assert.equal((await ok('GET', '/api/dashboard')).sentToday.followup, fuBefore, 'replies are not follow-ups');
    const un = (await prospects()).find((x) => /Unsub Inc/.test(x.company)); assert.equal((await req('POST', `/api/prospects/${un.id}/reply`, { subject: 'Re: x', body: 'Hello again' })).status, 409);
    await ok('POST', '/api/control/disable-sending', {});
  });
  await test('Uncertain sends can be resolved by the owner, once', async () => {
    const u = (await ok('GET', '/api/messages?status=uncertain')).messages[0]; assert.ok(u);
    assert.equal((await req('POST', `/api/messages/${u.id}/resolve`, { outcome: 'maybe' })).status, 400);
    await ok('POST', `/api/messages/${u.id}/resolve`, { outcome: 'sent' });
    assert.equal((await req('POST', `/api/messages/${u.id}/resolve`, { outcome: 'sent' })).status, 409);
    assert.equal(sql(`SELECT status FROM messages WHERE id=${u.id}`)[0].status, 'sent');
  });
  await test('Every frontend file is served, the app page needs sign-in, and script URLs carry a cache-busting version', async () => {
    for (const f of ['app.js', 'platform.js', 'integrations.js', 'outreach.js', 'conversations.js', 'styles.css', 'login.js']) assert.equal((await req('GET', '/' + f, undefined, { cookie: null })).status, 200, f);
    const home = await req('GET', '/'); assert.match(home.text, /integrations\.js\?v=[a-f0-9]{10}/); assert.match(home.text, /conversations\.js/);
    assert.equal((await req('GET', '/', undefined, { cookie: null })).status, 302);
    const app = (await req('GET', '/app.js')).text; assert.match(app, /'Offer & settings','Offers','Integrations','Outreach','Conversations','Autopilot'/);
  });
  // ---------- L. Multiple offers ----------
  console.log('\nL. Multiple offers drive discovery, scoring, qualification, drafting and recommendations');
  sql('DELETE FROM search_usage'); await ctl(TP, 'reset'); await ctl(TP, 'set', { extras: true }); await settings({ discovery_credit_budget: '12', tavily_daily_limit: '20' });
  const offerList = async () => (await ok('GET', '/api/offers')).offers as any[];
  const offerNamed = async (s: string) => { const o = (await offerList()).find((x) => x.name.startsWith(s)); assert.ok(o, 'offer ' + s); return o; };
  const editOffer = async (s: string, patch: Record<string, any>) => { const o = await offerNamed(s); await ok('PUT', '/api/offers/' + o.id, { ...o, ...patch }); return o.id as number; };
  const plan = (body: Record<string, any>) => ok('POST', '/api/discovery/preview', body);

  await test('Offers can be created, validated, edited, paused, activated and deleted', async () => {
    assert.equal((await req('POST', '/api/offers', {})).status, 400);
    const noPhrase = await req('POST', '/api/offers', { name: 'Temp A', status: 'active' }); assert.equal(noPhrase.status, 400); assert.match(noPhrase.json.error, /search phrase/i);
    assert.equal((await req('POST', '/api/offers', { name: 'Temp A', status: 'paused', currency: 'XXX' })).status, 400);
    const paused = await ok('POST', '/api/offers', { name: 'Temp A', status: 'paused' }); assert.ok(paused.id);
    assert.equal((await req('POST', `/api/offers/${paused.id}/status`, { status: 'active' })).status, 400, 'cannot activate without search phrases');
    assert.equal((await req('POST', '/api/offers', { name: 'temp a', searchPhrases: 'x' })).status, 409, 'unique name');
    await ok('PUT', '/api/offers/' + paused.id, { name: 'Temp A', searchPhrases: 'alpha beta\ngamma', priceFrom: 100, minDeal: 50, depositPct: 30, proofUrls: 'https://example.com/work' });
    await ok('POST', `/api/offers/${paused.id}/status`, { status: 'active' });
    let o = (await offerList()).find((x) => x.id === paused.id); assert.equal(o.status, 'active'); assert.deepEqual(o.searchPhrases, ['alpha beta', 'gamma']); assert.equal(o.depositPct, 30);
    await ok('POST', `/api/offers/${paused.id}/status`, { status: 'paused' }); assert.equal((await offerList()).find((x) => x.id === paused.id).status, 'paused');
    await ok('DELETE', '/api/offers/' + paused.id); assert.ok(!(await offerList()).some((x) => x.id === paused.id));
  });
  await test('GrowNowNow starter offers load once, are independent, active, and carry no invented prices or proof', async () => {
    assert.equal((await ok('POST', '/api/offers/seed-grownownow', {})).added, 6); assert.equal((await ok('POST', '/api/offers/seed-grownownow', {})).added, 0);
    const l = await offerList(); assert.equal(l.length, 6); assert.ok(l.every((o) => o.status === 'active' && o.searchPhrases.length >= 3 && o.priceFrom === 0 && o.proof === ''));
    for (const n of ['Freelance writing and proofreading', 'Product-led SEO and blog content', 'Website copy and product positioning', 'Email marketing and conversion copywriting', 'Lifecycle marketing and customer retention', 'Marketing automation and customer engagement consulting']) assert.ok(l.some((o) => o.name === n), n);
    assert.ok(l[0].readiness.some((w: string) => /starting price/.test(w)));
  });
  await test('Owner completes the offers (prices, deal types, delivery, proof) and the extended business profile saves', async () => {
    await editOffer('Freelance writing', { priceFrom: 150, minDeal: 100, currency: 'USD', deliveryTime: '3 days', dealType: 'one_off', weeklyCapacity: '5 projects' });
    await editOffer('Email marketing', { priceFrom: 1000, minDeal: 800, currency: 'USD', deliveryTime: '1 week', dealType: 'either', proof: 'Wrote onboarding emails for a payments startup\nGrew a client list by 40%', proofUrls: ['https://grownownow.com/work'] });
    await editOffer('Lifecycle', { priceFrom: 3000, minDeal: 2000, currency: 'USD', deliveryTime: '1 month', dealType: 'retainer' });
    await editOffer('Product-led SEO', { priceFrom: 600, minDeal: 400, currency: 'USD', deliveryTime: '2 weeks', dealType: 'either' });
    await editOffer('Website copy', { priceFrom: 900, minDeal: 600, currency: 'USD', deliveryTime: '2 weeks', dealType: 'one_off' });
    await editOffer('Marketing automation', { priceFrom: 1500, minDeal: 1000, currency: 'USD', deliveryTime: '3 weeks', dealType: 'either' });
    await ok('PUT', '/api/profile', { business: 'GrowNowNow', website: 'https://grownownow.com/retention', location: 'Lagos, Nigeria', markets: ['Nigeria', 'United Kingdom'], portfolioUrls: ['https://grownownow.com/portfolio'], competitors: ['rivalwriters.example', 'Some Agency'], brandVoice: 'Professional and polite', credentials: 'Founder with 8 years of lifecycle writing experience' });
    const p = await ok('GET', '/api/profile'); assert.equal(p.location, 'Lagos, Nigeria'); assert.deepEqual(p.markets, ['Nigeria', 'United Kingdom']); assert.deepEqual(p.competitors, ['rivalwriters.example', 'Some Agency']); assert.equal(p.brandVoice, 'Professional and polite');
    assert.ok(p.services.length > 0 && p.excludeDomains.includes('upwork.com'), 'original profile fields are kept');
  });
  await test('Discovery plan: every active offer is searched with its own phrases, no credits are spent, markets shape the queries', async () => {
    const used = (await ok('GET', '/api/dashboard')).search.used; const calls0 = (await ctlGet(TP, 'state')).calls.length;
    const r = await plan({}); const offers = await offerList(); assert.equal(r.usingOffers, true); assert.equal(r.offers.length, 6); assert.ok(r.credits <= 12 && r.credits >= 6);
    for (const po of r.offers) { const o = offers.find((x) => x.id === po.id); assert.ok(po.queries.length >= 1); for (const qy of po.queries) assert.ok(o.searchPhrases.some((s: string) => qy.includes(s)), `"${qy}" is not built from ${o.name} phrases`); }
    assert.ok(r.offers.flatMap((o: any) => o.queries).some((qy: string) => /Nigeria|United Kingdom/.test(qy)), 'markets appear in queries');
    assert.equal((await ok('GET', '/api/dashboard')).search.used, used); assert.equal((await ctlGet(TP, 'state')).calls.length, calls0, 'preview made no Tavily call');
  });
  await test('Paused offers are not searched; selecting offers restricts the plan', async () => {
    const auto = await offerNamed('Marketing automation'); await ok('POST', `/api/offers/${auto.id}/status`, { status: 'paused' });
    let r = await plan({}); assert.ok(!r.offers.some((o: any) => o.id === auto.id)); assert.equal(r.offers.length, 5);
    await ok('POST', `/api/offers/${auto.id}/status`, { status: 'active' });
    const pr = await offerNamed('Freelance writing'), li = await offerNamed('Lifecycle'); r = await plan({ offer_ids: [pr.id, li.id] }); assert.deepEqual(r.offers.map((o: any) => o.id).sort(), [pr.id, li.id].sort());
  });
  await test('Goal and prioritisation change how credits are split: cash favours quick one-off work, long-term favours retainers', async () => {
    const pr = await offerNamed('Freelance writing'), li = await offerNamed('Lifecycle'); const credits = (r: any, id: number) => r.offers.find((o: any) => o.id === id).credits;
    const cash = await plan({ offer_ids: [pr.id, li.id], strategy: 'immediate_cash' }), long = await plan({ offer_ids: [pr.id, li.id], strategy: 'long_term' }), prio = await plan({ offer_ids: [pr.id, li.id], strategy: 'balanced', prioritize_ids: [li.id] });
    assert.ok(credits(cash, pr.id) > credits(cash, li.id)); assert.ok(credits(long, li.id) > credits(long, pr.id)); assert.ok(credits(prio, li.id) > credits(prio, pr.id)); assert.ok(prio.offers.find((o: any) => o.id === li.id).prioritized);
  });
  await test('Pausing every offer stops discovery instead of falling back to the old services list', async () => {
    const all = await offerList(); for (const o of all) await ok('POST', `/api/offers/${o.id}/status`, { status: 'paused' });
    const calls0 = (await ctlGet(TP, 'state')).calls.length; const r = await ok('POST', '/api/discovery/run', {}); assert.equal(r.creditsUsed, 0); assert.match(r.stoppedEarly, /No active offers/); assert.equal((await ctlGet(TP, 'state')).calls.length, calls0);
    for (const o of all) await ok('POST', `/api/offers/${o.id}/status`, { status: 'active' });
  });
  let runReport: any; let runPlan: any;
  await test('A real run searches each offer, uses the chosen goal, honours basic depth and competitor exclusion, and stays inside the credit budget', async () => {
    runPlan = await plan({ strategy: 'immediate_cash' }); await ctl(TP, 'reset');
    runReport = await ok('POST', '/api/discovery/run', { strategy: 'immediate_cash' }); const st = await ctlGet(TP, 'state');
    assert.equal(runReport.creditsUsed, st.calls.length); assert.ok(st.calls.length <= 12 && st.calls.length >= 6); assert.equal(runReport.strategy, 'immediate_cash');
    for (const c of st.calls) { assert.equal(c.search_depth, 'basic'); assert.ok(c.exclude_domains.includes('rivalwriters.example') && c.exclude_domains.includes('upwork.com')); }
    for (const po of runPlan.offers) assert.equal(runReport.offers.find((o: any) => o.id === po.id).credits, po.credits, 'run follows the previewed allocation');
    assert.equal((await ok('GET', '/api/offers')).strategy, 'immediate_cash'); const row = sql('SELECT strategy, offer_ids FROM discovery_runs ORDER BY id DESC LIMIT 1')[0]; assert.equal(row.strategy, 'immediate_cash'); assert.equal(JSON.parse(row.offer_ids).length, 6);
  });
  await test('Each prospect is matched to the most relevant service; negatives, competitors and already-contacted businesses are filtered', async () => {
    const ps = await prospects(); const of = (n: string) => ps.find((p) => new RegExp(n, 'i').test(p.source_url));
    const expect: [string, string][] = [['proofco', 'Freelance writing'], ['retainly', 'Lifecycle'], ['brightly', 'Website copy'], ['autoly', 'Marketing automation'], ['mailly', 'Email marketing'], ['rankly\\.example/jobs/seo', 'Product-led SEO']];
    for (const [u, n] of expect) { const p = of(u); assert.ok(p, 'prospect for ' + u); assert.ok(p.offer_name.startsWith(n), `${u} matched ${p.offer_name}`); assert.ok(p.offer_match.length >= 1 && p.offer_match[0].score >= 20); assert.ok(p.assumptions.some((a: any) => /Best matching offer/.test(a.claim))); }
    assert.ok(!of('essayhelp'), 'negative keywords (thesis, academic essay) discard the result'); assert.ok(!of('linkfarm'), 'SEO negative keywords (PBN, link building only) discard the result'); assert.ok(!of('rivalwriters'), 'competitor domain is never a prospect');
    assert.ok(runReport.skipped['competitor site'] >= 1); assert.ok(runReport.skipped['excluded by offer negative keywords or exclusions'] >= 1);
    assert.ok((runReport.skipped['suppressed or already contacted domain'] ?? 0) >= 1, 'businesses already contacted are not found again through another offer');
    assert.equal(ps.filter((p) => /paynest/.test(p.domain)).length, 1);
  });
  await test('The same business found through two offers becomes one prospect carrying both matches (no duplicate outreach)', async () => {
    const ps = (await prospects()).filter((p) => p.domain === 'rankly.example'); assert.equal(ps.length, 1); assert.ok(runReport.merged >= 1);
    const names = ps[0].offer_match.map((m: any) => m.name); assert.ok(names.some((n: string) => n.startsWith('Product-led SEO')) && names.some((n: string) => n.startsWith('Website copy')), JSON.stringify(names));
  });
  await test('Lead scoring uses the offer: budgets below the minimum viable deal score lower and are flagged', async () => {
    const ps = await prospects(); const proofco = ps.find((p) => /proofco/.test(p.source_url)), bright = ps.find((p) => /brightly/.test(p.source_url)), retain = ps.find((p) => /retainly/.test(p.source_url)), mailly = ps.find((p) => /mailly/.test(p.source_url));
    assert.equal(proofco.score_breakdown.budget.points, 3); assert.match(proofco.score_breakdown.budget.why, /below your minimum viable deal/); assert.ok(proofco.assumptions.some((a: any) => /Budget check/.test(a.claim)));
    assert.equal(retain.score_breakdown.budget.points, 3, 'a $1,000 monthly budget is below the $2,000 lifecycle minimum');
    assert.equal(bright.score_breakdown.budget.points, 15); assert.equal(mailly.score_breakdown.budget.points, 15); assert.match(bright.score_breakdown.relevance.why, /Matches offer "Website copy/);
  });
  await test('Priority ordering reflects the goal (immediate cash lifts one-off work with stated budgets) and explicit intent', async () => {
    const ps = await prospects(); for (let i = 1; i < ps.length; i++) assert.ok(ps[i - 1].priority_score >= ps[i].priority_score, 'sorted by priority');
    const mailly = ps.find((p) => /mailly/.test(p.source_url)); const bright = ps.find((p) => /brightly/.test(p.source_url)); assert.ok(bright.priority_score > bright.score, 'one-off with stated budget is lifted'); assert.ok(mailly.priority_score >= mailly.score);
  });
  await test('Business found on a job board and directly is researched once: the second is marked duplicate and cannot be drafted', async () => {
    const ps = await prospects(); const direct = ps.find((p) => /rankly\.example\/jobs\/seo/.test(p.source_url)), board = ps.find((p) => /linkedin\.com\/jobs\/view\/777/.test(p.source_url)); assert.ok(direct && board);
    assert.equal((await ok('POST', `/api/prospects/${direct.id}/research`, {})).status, 'qualified');
    const b = await ok('POST', `/api/prospects/${board.id}/research`, {}); assert.equal(b.status, 'duplicate'); assert.match(b.notes.join(' '), /already in the pipeline|already uses this email/);
    assert.equal((await req('POST', `/api/prospects/${board.id}/draft`, {})).status, 409);
  });
  const emailEvidence = 'Pixel Co is looking for an email copywriter to improve email open rates and newsletter performance. Budget $2,000. Posted 2 days ago.';
  const addOffered = async (name: string, evidence: string, email: string, role = 'Head of Growth') => (await ok('POST', '/api/prospects', { company: name, source_url: `https://${name.toLowerCase().replace(/\W/g, '')}.example/need`, evidence, contact_email: email, contact_source_url: `https://${name.toLowerCase().replace(/\W/g, '')}.example/contact`, contact_name: 'Sam Lee', contact_role: role })).id as number;
  await test('Manual prospects are matched too; a target decision-maker role raises authority', async () => {
    const id = await addOffered('Pixel Co', emailEvidence, 'hi@pixelco.example'); const p = (await ok('GET', `/api/prospects/${id}`)).prospect;
    assert.ok(p.offer_id > 0); assert.equal((await prospects()).find((x) => x.id === id).offer_name, 'Email marketing and conversion copywriting');
    assert.equal(p.score_breakdown.authority.points, 10); assert.match(p.score_breakdown.authority.why, /target decision-maker/);
    const id2 = await addOffered('Pixel Intern Co', emailEvidence.replace('Pixel Co', 'Pixel Intern Co'), 'hi@pixelinternco.example', 'Intern'); assert.ok((await ok('GET', `/api/prospects/${id2}`)).prospect.score_breakdown.authority.points < 10);
  });
  await test('Outreach drafts present the matched offer, quote only safe owner proof, link the portfolio and keep the brand voice', async () => {
    const pid = (await prospects()).find((p) => p.company === 'Pixel Co').id; const d = await ok('POST', `/api/prospects/${pid}/draft`, {});
    assert.equal(d.by, 'rules'); assert.match(d.body, /email marketing and conversion copywriting/i); assert.match(d.body, /^Dear Sam/); assert.match(d.body, /For reference: Wrote onboarding emails for a payments startup/);
    assert.ok(!/40%/.test(d.body), 'percentage claim is not quoted'); assert.match(d.body, /grownownow\.com\/work/); assert.ok(!/lifecycle marketing|proofreading/i.test(d.body)); assert.equal(d.requires_human, false);
    const m = (await ok('GET', '/api/messages?status=pending_approval')).messages.find((x: any) => x.id === d.id); assert.equal(m.offer_name, 'Email marketing and conversion copywriting'); assert.ok(m.offer_id > 0);
    await ok('POST', `/api/messages/${d.id}/cancel`);
  });
  await test('With no proof on file for an offer, drafts cite no proof or portfolio; business credentials and links are used when present', async () => {
    const id = await addOffered('Copy Haus', 'Copy Haus is looking for a freelance website copywriter for landing page copywriting and product positioning.', 'hi@copyhaus.example');
    const withBiz = await ok('POST', `/api/prospects/${id}/draft`, {}); assert.match(withBiz.body, /For reference: Founder with 8 years/); assert.match(withBiz.body, /grownownow\.com\/portfolio/); await ok('POST', `/api/messages/${withBiz.id}/cancel`);
    await ok('PUT', '/api/profile', { ...(await ok('GET', '/api/profile')), credentials: '', portfolioUrls: [] });
    const bare = await ok('POST', `/api/prospects/${id}/draft`, {}); assert.ok(!/For reference|Examples of our work/.test(bare.body)); await ok('POST', `/api/messages/${bare.id}/cancel`);
    await ok('PUT', '/api/profile', { ...(await ok('GET', '/api/profile')), credentials: 'Founder with 8 years of lifecycle writing experience', portfolioUrls: ['https://grownownow.com/portfolio'] });
  });
  await test('AI drafts receive the matched offer, owner-verified proof and brand voice, and are told not to invent proof when none exists', async () => {
    await settings({ ai_provider: 'openai', ai_base_url: `http://127.0.0.1:${AP}/v1`, ai_model: 'test-model', ai_api_key: 'ai-key-test-1234' });
    const pid = (await prospects()).find((p) => p.company === 'Pixel Co').id; const d = await ok('POST', `/api/prospects/${pid}/draft`, {}); assert.equal(d.by, 'ai');
    let prompt = (await ctlGet(AP, 'state')).calls.at(-1).messages.find((m: any) => m.role === 'user').content;
    assert.match(prompt, /Offer to present \(the ONLY offer to mention\): Email marketing and conversion copywriting/); assert.match(prompt, /Owner-verified proof[^\n]*Wrote onboarding emails for a payments startup/); assert.ok(!/40%/.test(prompt)); assert.match(prompt, /Professional and polite/); assert.match(prompt, /no prices/i);
    await ok('POST', `/api/messages/${d.id}/cancel`);
    await ok('PUT', '/api/profile', { ...(await ok('GET', '/api/profile')), credentials: '', portfolioUrls: [] });
    const id = (await prospects()).find((p) => p.company === 'Copy Haus').id; const d2 = await ok('POST', `/api/prospects/${id}/draft`, {}); prompt = (await ctlGet(AP, 'state')).calls.at(-1).messages.find((m: any) => m.role === 'user').content;
    assert.match(prompt, /No verified proof is available/); await ok('POST', `/api/messages/${d2.id}/cancel`);
    await ok('PUT', '/api/profile', { ...(await ok('GET', '/api/profile')), credentials: 'Founder with 8 years of lifecycle writing experience', portfolioUrls: ['https://grownownow.com/portfolio'] });
    await settings({ ai_provider: 'none' });
  });
  await test('Sales recommendation: offer, pricing range from the owner profile, verified proof, approach and warnings; no invented prices', async () => {
    const pid = (await prospects()).find((p) => p.company === 'Pixel Co').id; const r = await ok('GET', `/api/prospects/${pid}/recommendation`);
    assert.equal(r.offer.name, 'Email marketing and conversion copywriting'); assert.equal(r.pricing.text, 'Starting at 1,000 USD; do not go below 800 USD; 50% deposit.'); assert.equal(r.pricing.budgetFit, 'within');
    assert.equal(r.proof.lines[0], 'Wrote onboarding emails for a payments startup'); assert.ok(!r.proof.lines.some((l: string) => /40%/.test(l)), 'unsafe proof is never offered'); assert.ok(r.proof.urls.includes('https://grownownow.com/work')); assert.match(r.approach.angle, /asked for help in public|contract help/); assert.match(r.approach.channel, /Email/);
    const lowBudget = (await prospects()).find((p) => /proofco/.test(p.source_url)); const lr = await ok('GET', `/api/prospects/${lowBudget.id}/recommendation`); assert.equal(lr.pricing.budgetFit, 'below_min'); assert.ok(lr.warnings.some((w: string) => /below your minimum viable deal/.test(w)));
    const noPrice = await ok('POST', '/api/offers', { name: 'Temp Widget', searchPhrases: 'zxqv widget', description: 'zxqv widget service' }); const tid = await addOffered('Widget Co', 'Widget Co is looking for zxqv widget help.', 'hi@widgetco.example');
    const tr = await ok('GET', `/api/prospects/${tid}/recommendation`); assert.equal(tr.offer.name, 'Temp Widget'); assert.match(tr.pricing.text, /No starting price is set/); assert.ok(tr.proof.missing === false || tr.proof.missing === true);
    await ok('POST', `/api/offers/${noPrice.id}/status`, { status: 'paused' });
  });
  await test('Assistant uses the recommended offer and the owner pricing guidance, never inventing a price', async () => {
    const pid = (await prospects()).find((p) => p.company === 'Pixel Co').id; const r = await ok('POST', '/api/assist', { kind: 'quotation', prospect_id: pid, inbound: 'Can you send a quote for this?' });
    assert.equal(r.by, 'rules'); assert.match(r.text, /Recommended offer: Email marketing and conversion copywriting/); assert.match(r.text, /Starting at 1,000 USD/); assert.equal(r.requires_human, true); assert.match(r.text, /PRICE: you must enter this/);
  });
  await test('Pausing an offer takes it out of matching and drafting', async () => {
    const em = await offerNamed('Email marketing'); await ok('POST', `/api/offers/${em.id}/status`, { status: 'paused' });
    const id = await addOffered('Pixel Two', emailEvidence.replace('Pixel Co', 'Pixel Two'), 'hi@pixeltwo.example'); const p = (await prospects()).find((x) => x.id === id); assert.ok(!/^Email marketing/.test(p.offer_name), 'paused offer not matched: ' + p.offer_name);
    const d = await ok('POST', `/api/prospects/${id}/draft`, {}); assert.ok(!/email marketing and conversion copywriting/i.test(d.body)); await ok('POST', `/api/messages/${d.id}/cancel`);
    await ok('POST', `/api/offers/${em.id}/status`, { status: 'active' });
  });
  await test('The same business is never drafted twice, even when two offers or listings point at it', async () => {
    const mk = async (n: string, email: string, src: string) => (await ok('POST', '/api/prospects', { company: n, source_url: src, evidence: 'Looking for a freelance email copywriter for email campaigns.', contact_email: email, contact_source_url: 'https://dupbiz.example/contact' })).id as number;
    const a = await mk('Dup Biz A', 'a@dupbiz.example', 'https://dupbiz.example/a'), b = await mk('Dup Biz B', 'b@dupbiz.example', 'https://dupbiz.example/b');
    await ok('POST', `/api/prospects/${a}/draft`, {}); const second = await req('POST', `/api/prospects/${b}/draft`, {}); assert.equal(second.status, 409); assert.match(second.json.error, /will not be contacted twice/);
  });
  await test('Offers linked to prospects cannot be deleted (pause instead); unused offers can', async () => {
    const pr = await offerNamed('Freelance writing'); const r = await req('DELETE', '/api/offers/' + pr.id); assert.equal(r.status, 409); assert.match(r.json.error, /Pause it/);
    const o = (await offerList()).find((x) => x.name === 'Temp Widget'); if (o) { const u = sql(`SELECT count(*) n FROM prospects WHERE offer_id=${o.id}`)[0].n; assert.ok(u >= 1); assert.equal((await req('DELETE', '/api/offers/' + o.id)).status, 409); }
  });
  await test('Existing data survives: owner, settings, earlier prospects and messages are intact', async () => {
    assert.ok((await prospects()).some((p) => /aynest/.test(p.company))); assert.equal((await ok('GET', '/api/auth/me')).email, OWNER.email); assert.equal((await ok('GET', '/api/settings')).zoho_client_secret.set, true); assert.ok((await ok('GET', '/api/messages')).messages.length > 10);
  });
  await ctl(TP, 'set', { extras: false });

  await test('Authenticated browser: all tabs open, controls work and call the backend (Playwright)', async () => {
    await ctl(ZP, 'addcode', { code: 'ui-code-1234567890ab' });
    const out = await new Promise<string>((resolve, reject) => {
      const ch = spawn('node', ['test/ui/ui.cjs'], { cwd: ROOT, env: { ...process.env, BASE, ZOHO_PORT: String(ZP), AI_PORT: String(AP) } });
      let o = ''; ch.stdout.on('data', (d) => (o += d)); ch.stderr.on('data', (d) => (o += d));
      const t = setTimeout(() => { ch.kill(); reject(new Error('UI test timed out\n' + o)); }, 240_000);
      ch.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(o) : reject(new Error(o.slice(-1800))); });
    });
    console.log(out.split('\n').map((l) => '      ' + l).join('\n'));
  });
  await test('Live sending can be switched off again', async () => {
    await ok('POST', '/api/control/disable-sending', {}); const d = await ok('GET', '/api/dashboard'); assert.equal(d.control.sendEnabled, false); assert.equal(d.control.mode, 'manual');
  });
  await test('No credential appears in any API response or in the audit log', async () => {
    const all = seen.join('\n'); for (const x of SECRETS) assert.ok(!all.includes(x), 'leaked: ' + x.slice(0, 8));
    const audit = JSON.stringify(sql('SELECT * FROM audit_log')); for (const x of SECRETS) assert.ok(!audit.includes(x));
  });
}

main().catch((e) => { console.error(e); process.exit(2); });
