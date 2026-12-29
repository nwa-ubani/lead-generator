import { type Env, HttpError } from './types.ts';
import { checkCsrf, changePassword, currentUser, ip, isSecure, login, logout, rateLimit, requireUser, sessionCookie, setupOwner } from './auth.ts';
import { audit, json, now, readJson, str, bounded, validEmail, normEmail, domainOf, safeHttpUrl, emailDomain } from './util.ts';
import { getSetting, invalidateSettings, publicSettings, setSetting, deleteSetting, WRITABLE_KEYS, SECRET_KEYS } from './settings.ts';
import * as zoho from './zoho.ts';
import { testTavily, creditsUsedToday, dailyLimit } from './tavily.ts';
import { testAi, assist, aiConfig, aiReady, listModels } from './ai.ts';
import { requalifyAll, bulkSetQueue, funnel, runResearchQueue } from './qualify.ts';
import { enrichProspect, getProfile, runDiscovery, previewDiscovery, discoveryReadiness, selectedModes } from './discovery.ts';
import { dossier } from './dossier.ts';
import { runRecovery, draftRecoveryFollowup } from './recovery.ts';
import { MODES, MODE_LIST } from './modes-core.ts';
import * as offersApi from './offers.ts';
import { offerReadiness, matchOffers, parseMoney, budgetFit, priorityScore, type Strategy } from './offers-core.ts';
import { recommend, recommendationText } from './recommend.ts';
import { DEFAULT_PROFILE, extractDate, findBudget, availability, exclusionReason, extractSignals, scoreLead, inferCountry, inferSegment, timezoneFor, parseProfile } from './discovery-core.ts';
import * as out from './outreach.ts';
import { syncMailbox, syncStatus, setState, getState } from './sync.ts';
import * as market from './marketplace.ts';
import { constantTimeEqual } from './crypto.ts';
import { ASSETS } from './assets.generated.ts';
import { isStaging, businessProspectScope } from './staging.ts';
import { importSources, listSources, listSourcePipeline } from './source-intake.ts';
import { officeBuyerFeed } from './office-buyer-feed.ts';

const SEC_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Strict-Transport-Security': 'max-age=31536000',
  'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
};
function secure(res: Response) {
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(SEC_HEADERS)) r.headers.set(k, v);
  return r;
}

const PUBLIC_MARKET = new Set(['/api/requests', '/api/inbox', '/api/close-request', '/api/proposals', '/api/buyer-reply', '/api/seller-replies']);

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return secure(await route(req, env));
    } catch (e: any) {
      if (e instanceof HttpError) return secure(json({ error: e.message, ...(e.extra ?? {}) }, e.status));
      if (e instanceof zoho.ZohoError) return secure(json({ error: e.message }, e.status >= 400 && e.status < 500 ? 400 : 502));
      console.error('unhandled', e?.name, String(e?.message).slice(0, 200));
      return secure(json({ error: 'Unexpected server error. Check the Worker logs.' }, 500));
    }
  },
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext) {
    if (isStaging(env)) return;
    ctx.waitUntil(runScheduled(env).catch((e) => console.error('scheduled failed', String(e?.message).slice(0, 200))));
  },
} satisfies ExportedHandler<Env>;

export async function runScheduled(env: Env, source = 'cron') {
  try {
    const t = await runScheduledInner(env);
    await setState(env, 'scheduler_last_run', JSON.stringify({ at: now(), source, ok: !t.syncError, report: t }));
    return t;
  } catch (e: any) {
    await setState(env, 'scheduler_last_run', JSON.stringify({ at: now(), source, ok: false, error: String(e.message).slice(0, 300) }));
    throw e;
  }
}

async function runScheduledInner(env: Env) {
  const t = await out.tick(env);
  const c = await out.control(env);
  if (!isStaging(env) && !c.paused && (await getSetting(env, 'auto_discovery')) === '1' && (await getSetting(env, 'tavily_api_key'))) {
    const last = await env.DB.prepare('SELECT max(started_at) t FROM discovery_runs').first<any>();
    if (now() - (last?.t ?? 0) > 20 * 3600) await runDiscovery(env);
  }
  // One-time, non-destructive re-check of records saved before the qualification rules existed.
  if ((await getSetting(env, 'requalified_v1')) !== '1') { try { await requalifyAll(env); await setSetting(env, 'requalified_v1', '1'); } catch { /* next tick */ } }
  try { await runResearchQueue(env, 2); } catch { /* next tick */ }
  return t;
}

async function route(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  // ---- pages (static files are embedded in the Worker) ----
  if (!path.startsWith('/api/')) {
    const asset = (p: string) => { const a = ASSETS[p]; return a ? new Response(a.body, { headers: { 'Content-Type': a.type, 'Cache-Control': p.endsWith('.html') ? 'no-store' : 'no-cache' } }) : new Response('Not found', { status: 404 }); };
    if (path === '/login' || path === '/login.html') return asset('/login.html');
    if (path === '/' || path === '/index.html') {
      const u = await currentUser(env, req);
      if (!u) return Response.redirect(url.origin + '/login', 302);
      return asset('/index.html');
    }
    if (ASSETS[path] && !path.endsWith('.html')) return asset(path);
    return new Response('Not found', { status: 404 });
  }

  // Narrow staging-only read capability: never reuse owner/session/job credentials.
  if (path === '/api/office/buyer-feed') return officeBuyerFeed(req,env);

  // ---- scheduled-job endpoint (shared secret) ----
  if (path === '/api/jobs/run' && method === 'POST') {
    const secret = req.headers.get('X-Job-Secret') ?? '';
    if (env.JOB_SECRET && env.JOB_SECRET.length >= 16 && constantTimeEqual(secret, env.JOB_SECRET)) {
      await rateLimit(env, 'job:' + ip(req), 30, 600);
      return json({ ok: true, report: await runScheduled(env, 'job endpoint') });
    }
    await requireUser(env, req);
    checkCsrf(req);
    return json({ ok: true, report: await runScheduled(env, 'job endpoint') });
  }

  checkCsrf(req);

  // ---- public routes ----
  if (path === '/api/health') return json({ ok: true, time: now() });
  if (path === '/api/auth/setup' && method === 'POST') { await setupOwner(env, req, await readJson(req)); return json({ ok: true }, 201); }
  if (path === '/api/auth/login' && method === 'POST') {
    const { token, maxAge } = await login(env, req, await readJson(req));
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie(token, maxAge, isSecure(req)) });
  }
  if (path === '/api/auth/logout' && method === 'POST') {
    await logout(env, req);
    return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0, isSecure(req)) });
  }
  if (path === '/api/status' && method === 'GET') return json(await market.status(env, !!(await currentUser(env, req))));
  if (PUBLIC_MARKET.has(path)) {
    if (isStaging(env)) await requireUser(env, req);
    if (path === '/api/requests' && method === 'GET') return json({ results: await market.requestRows(env, str(url.searchParams.get('q'), 200)) });
    if (method === 'POST') {
      await rateLimit(env, 'market:' + path + ':' + ip(req), path === '/api/requests' ? 10 : 40, 600);
      const r = await market.marketPost(env, path, await readJson(req, 32_000));
      if (r) return json(r[0], r[1]);
    }
    throw new HttpError(404, 'Not found');
  }

  // ---- everything below needs a signed-in owner ----
  const user = await requireUser(env, req);
  const body = method === 'GET' || method === 'DELETE' ? {} : await readJson(req, 128_000);
  const id = (re: RegExp) => { const m = path.match(re); return m ? Number(m[1]) : 0; };
  let n = 0;

  if (path === '/api/auth/me') return json({ email: user.email });
  if (path === '/api/auth/password' && method === 'POST') { await changePassword(env, user.id, body); return json({ ok: true }, 200, { 'Set-Cookie': sessionCookie('', 0, isSecure(req)) }); }

  // V2 workspace (offer, opportunities, ledger)
  if (path === '/api/workspace' && method === 'GET') {
    const r = await env.DB.prepare('SELECT data, version, updated_at FROM workspace WHERE id=1').first<any>();
    return json(r ? { data: JSON.parse(r.data), version: r.version, updated_at: r.updated_at } : { data: null, version: 0 });
  }
  if (path === '/api/workspace' && method === 'PUT') {
    if (!body.data || typeof body.data !== 'object') throw new HttpError(400, 'Workspace data required');
    const text = JSON.stringify(body.data);
    if (text.length > 900_000) throw new HttpError(413, 'Workspace is too large to sync. Export a backup and remove old records.');
    const cur = await env.DB.prepare('SELECT version FROM workspace WHERE id=1').first<any>();
    if (cur && body.version !== undefined && Number(body.version) !== cur.version && !body.force) throw new HttpError(409, 'This workspace was changed in another session. Reload to get the latest version.', { version: cur.version });
    const v = (cur?.version ?? 0) + 1;
    await env.DB.prepare('INSERT INTO workspace(id,data,version,updated_at) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data, version=excluded.version, updated_at=excluded.updated_at').bind(text, v, now()).run();
    return json({ ok: true, version: v });
  }

  // Settings
  if (path === '/api/settings' && method === 'GET') return json(await publicSettings(env));
  if (path === '/api/settings' && method === 'PUT') return json(await saveSettings(env, body));

  // Integrations
  if (path === '/api/integrations/zoho/exchange' && method === 'POST') {
    await rateLimit(env, 'zoho-exchange', 10, 600);
    const r = await zoho.exchangeCode(env, str(body.code, 400));
    await audit(env, 'zoho_connected', 'account ' + r.accountId, user.email);
    return json({ ok: true, accountId: r.accountId, senderMatched: r.matched, addresses: r.addresses });
  }
  if (path === '/api/integrations/zoho/test' && method === 'POST') { const r = await zoho.testConnection(env); await setState(env, 'last_test_zoho', JSON.stringify({ ok: r.ok, steps: r.steps })); return json(r); }
  if (path === '/api/integrations/zoho/disconnect' && method === 'POST') {
    for (const k of ['zoho_refresh_token', 'zoho_access_token', 'zoho_access_expiry', 'zoho_account_id']) await deleteSetting(env, k);
    await out.disableSending(env);
    await audit(env, 'zoho_disconnected', '', user.email);
    return json({ ok: true });
  }
  if (path === '/api/integrations/tavily/test' && method === 'POST') { const r = await testTavily(env); await setState(env, 'last_test_tavily', JSON.stringify(r)); return json(r); }
  if (path === '/api/integrations/ai/test' && method === 'POST') { const r = await testAi(env); await setState(env, 'last_test_ai', JSON.stringify(r)); return json(r); }

  if (path === '/api/integrations/status' && method === 'GET') return json(await integrationStatus(env));
  if (path === '/api/integrations/ai/models' && method === 'GET') return json({ models: await listModels(env) });
  if (path === '/api/integrations/zoho/send-test' && method === 'POST') {
    await rateLimit(env, 'zoho-send-test', 5, 3600);
    const [sender, bcc] = [await getSetting(env, 'sender_address'), await getSetting(env, 'bcc_address')];
    const allowed = [...new Set([bcc, sender, user.email].filter(Boolean).map((x) => x.toLowerCase()))];
    const alias: Record<string, string> = { bcc: bcc.toLowerCase(), sender: sender.toLowerCase(), owner: user.email.toLowerCase() };
    const wanted = str(body.to, 254).toLowerCase();
    const to = alias[wanted] ?? (wanted || allowed[0]);
    if (!to) throw new HttpError(400, 'No recipient available. Save an optional BCC address or use your sender address.');
    if (!allowed.includes(to)) throw new HttpError(400, 'A test email can only go to your own addresses: ' + allowed.join(', '));
    if (!(await zoho.senderMatchesMailbox(env))) throw new HttpError(400, 'The sender address does not belong to the connected Zoho mailbox. Run Test connection for details.');
    const r = await zoho.sendMail(env, { to, subject: 'GetMyNextCustomer test email', noBcc: true, content: 'This is a test email from your GetMyNextCustomer workspace. It was sent through the Zoho Mail API from ' + sender + '. It is not part of any outreach campaign.\n\nIf you can read this and see it in your Zoho Sent folder, sending works.' });
    await audit(env, 'test_email_sent', 'to ' + to.split('@')[1], user.email);
    return json({ ok: true, to, messageId: r.messageId });
  }
  if (path === '/api/logs' && method === 'GET') return json({ logs: await logs(env, url.searchParams.get('level') === 'error') });
  if (path === '/api/followups' && method === 'GET') return json(await out.followupsOverview(env));
  if (path === '/api/conversations' && method === 'GET') return json({ conversations: await conversations(env) });
  if (path === '/api/mail/unmatched' && method === 'GET') return json({ events: (await env.DB.prepare("SELECT * FROM mail_events WHERE prospect_id=0 AND folder='inbox' ORDER BY occurred_at DESC LIMIT 40").all<any>()).results });
  n = id(/^\/api\/messages\/(\d+)\/resolve$/);
  if (n && method === 'POST') { await out.resolveUncertain(env, n, str(body.outcome, 10)); return json({ ok: true }); }
  n = id(/^\/api\/prospects\/(\d+)\/reply$/);
  if (n && method === 'POST') return json(await out.createReplyDraft(env, n, str(body.subject, 200), str(body.body, 8000)), 201);

  // Dashboard
  if (path === '/api/dashboard') return json(await dashboard(env));

  // Control
  if (path === '/api/control/mode' && method === 'POST') { await out.setMode(env, str(body.mode, 20)); return json({ ok: true }); }
  if (path === '/api/control/pause' && method === 'POST') { await out.setPaused(env, !!body.paused); return json({ ok: true }); }
  if (path === '/api/control/approve-campaign' && method === 'POST') { await out.approveCampaign(env, str(body.confirm, 60)); return json({ ok: true }); }
  if (path === '/api/control/disable-sending' && method === 'POST') { await out.disableSending(env); return json({ ok: true }); }
  if (path === '/api/control/run-now' && method === 'POST') return json({ ok: true, report: await runScheduled(env, 'manual') });

  // Owner-reviewed direct sources (staging only; no provider calls or sending).
  if (path === '/api/source-intake/pipeline' && method === 'GET') return json(await listSourcePipeline(env));
  if (path === '/api/source-intake' && method === 'GET') return json(await listSources(env));
  if (path === '/api/source-intake' && method === 'POST') return json(await importSources(env, body.records));

  // Discovery and prospects
  if (path === '/api/discovery/run' && method === 'POST') return json(await runDiscovery(env, discoveryOpts(body)));
  if (path === '/api/discovery/preview' && method === 'POST') return json(await previewDiscovery(env, discoveryOpts(body)));
  if (path === '/api/discovery/readiness' && method === 'GET') {
    const m = url.searchParams.get('modes');
    return json({ ...(await discoveryReadiness(env, m === null ? undefined : m.split(',').filter(Boolean))), modeInfo: MODE_LIST.map((k) => ({ id: k, ...MODES[k] })) });
  }
  if (path === '/api/recovery/run' && method === 'POST') return json(await runRecovery(env, { pages: body.pages ? bounded(body.pages, 1, 3, 2) : undefined }));
  if (path === '/api/recovery' && method === 'GET') {
    const rows = (await env.DB.prepare("SELECT id, company, contact_email, status, score, mode_data, published_at FROM prospects WHERE track='recovery' ORDER BY score DESC, id DESC LIMIT 100").all<any>()).results;
    const last = await getState(env, 'recovery_last_run');
    return json({ items: rows.map((r) => ({ id: r.id, company: r.company, email: r.contact_email, status: r.status, score: r.score, recovery: JSON.parse(r.mode_data || '{}').recovery ?? null })), lastRun: last ? { ...JSON.parse(last.v), recordedAt: last.at } : null, cursor: { inbox: Number((await getState(env, 'hist_inbox'))?.v ?? 1), sent: Number((await getState(env, 'hist_sent'))?.v ?? 1) } });
  }
  n = id(/^\/api\/prospects\/(\d+)\/recovery-draft$/);
  if (n && method === 'POST') return json(await draftRecoveryFollowup(env, n), 201);
  n = id(/^\/api\/prospects\/(\d+)\/dossier$/);
  if (n && method === 'GET') return json(await dossier(env, n));
  if (path === '/api/offers' && method === 'GET') return json(await offersOverview(env));
  if (path === '/api/offers' && method === 'POST') return json({ id: await offersApi.createOffer(env, body) }, 201);
  if (path === '/api/offers/seed-grownownow' && method === 'POST') return json(await offersApi.seedGrowNowNow(env), 201);
  n = id(/^\/api\/offers\/(\d+)$/);
  if (n && method === 'PUT') { await offersApi.updateOffer(env, n, body); return json({ ok: true }); }
  if (n && method === 'DELETE') { await offersApi.deleteOffer(env, n); return json({ ok: true }); }
  n = id(/^\/api\/offers\/(\d+)\/status$/);
  if (n && method === 'POST') { await offersApi.setOfferStatus(env, n, str(body.status, 10)); return json({ ok: true }); }
  n = id(/^\/api\/prospects\/(\d+)\/recommendation$/);
  if (n && method === 'GET') { const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(n).first<any>(); if (!p) throw new HttpError(404, 'Prospect not found'); return json(await recommend(env, p)); }
  if ((path === '/api/discovery/profile' || path === '/api/profile') && method === 'GET') return json(await getProfile(env));
  if ((path === '/api/discovery/profile' || path === '/api/profile') && method === 'PUT') {
    const p = parseProfile(JSON.stringify(body));
    await setSetting(env, 'business_profile', JSON.stringify(p));
    return json(p);
  }
  if (path === '/api/qualification/funnel' && method === 'GET') return json(await funnel(env));
  if (path === '/api/qualification/requalify' && method === 'POST') return json(await requalifyAll(env, { ids: Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : undefined }));
  if (path === '/api/qualification/bulk' && method === 'POST') return json(await bulkSetQueue(env, Array.isArray(body.ids) ? body.ids.map(Number).filter(Number.isFinite) : [], body.action === 'restore' ? 'restore' : 'reject', str(body.reason, 300)));
  if (path === '/api/qualification/raw' && method === 'GET') {
    const dec = url.searchParams.get('decision');
    const rows = (await env.DB.prepare(`SELECT id, url, host, title, snippet, query, mode, result_class, decision, reason, stage, prospect_id, created_at FROM raw_results ${dec ? 'WHERE decision=?' : ''} ORDER BY id DESC LIMIT 200`).bind(...(dec ? [dec] : [])).all<any>()).results;
    return json({ results: rows });
  }
  if (path === '/api/research/run' && method === 'POST') return json(await runResearchQueue(env, Number(body.max) || 3));
  if (path === '/api/prospects' && method === 'GET') return json(await listProspects(env, url));
  if (path === '/api/prospects' && method === 'POST') return json(await addProspect(env, body), 201);
  n = id(/^\/api\/prospects\/(\d+)\/research$/);
  if (n && method === 'POST') return json(await enrichProspect(env, n));
  n = id(/^\/api\/prospects\/(\d+)\/draft$/);
  if (n && method === 'POST') return json(await out.createDraft(env, n, (['initial', 'followup1', 'followup2'].includes(body.step) ? body.step : 'initial')), 201);
  n = id(/^\/api\/prospects\/(\d+)$/);
  if (n && method === 'PATCH') return json(await patchProspect(env, n, body));
  if (n && method === 'GET') return json(await getProspect(env, n));
  n = id(/^\/api\/prospects\/(\d+)\/sales$/);
  if (n && method === 'POST') return json(await recordSale(env, n, body), 201);

  // Messages
  if (path === '/api/messages' && method === 'GET') {
    const st = url.searchParams.get('status');
    const rows = st
      ? (await env.DB.prepare('SELECT m.*, p.company, p.timezone, p.score, o.name offer_name FROM messages m JOIN prospects p ON p.id=m.prospect_id LEFT JOIN offers o ON o.id=m.offer_id WHERE m.status=? ORDER BY m.id DESC LIMIT 200').bind(st).all<any>()).results
      : (await env.DB.prepare('SELECT m.*, p.company, p.timezone, p.score, o.name offer_name FROM messages m JOIN prospects p ON p.id=m.prospect_id LEFT JOIN offers o ON o.id=m.offer_id ORDER BY m.id DESC LIMIT 200').all<any>()).results;
    return json({ messages: rows.map((r) => ({ ...r, offer_name: r.offer_name ?? '' })) });
  }
  if (path === '/api/messages/approve' && method === 'POST') {
    const ids = (Array.isArray(body.ids) ? body.ids : []).map(Number).filter((x: number) => Number.isInteger(x) && x > 0);
    if (!ids.length) throw new HttpError(400, 'No messages selected');
    return json({ results: await out.approve(env, ids, { confirmSensitive: !!body.confirm_sensitive, actor: user.email }) });
  }
  n = id(/^\/api\/messages\/(\d+)$/);
  if (n && method === 'PATCH') { await out.updateDraft(env, n, body); return json({ ok: true }); }
  n = id(/^\/api\/messages\/(\d+)\/cancel$/);
  if (n && method === 'POST') { await out.cancel(env, n); return json({ ok: true }); }

  if (path === '/api/calendar' && method === 'GET') {
    const c = await out.control(env);
    const sched = (await env.DB.prepare("SELECT m.id,m.kind,m.sequence_no,m.subject,m.to_email,m.scheduled_at,m.status,p.company,p.timezone FROM messages m JOIN prospects p ON p.id=m.prospect_id WHERE m.status IN ('scheduled','sending') ORDER BY m.scheduled_at LIMIT 200").all<any>()).results;
    const sent = (await env.DB.prepare("SELECT m.id,m.kind,m.subject,m.to_email,m.sent_at,p.company FROM messages m JOIN prospects p ON p.id=m.prospect_id WHERE m.status='sent' AND m.sent_at>? ORDER BY m.sent_at DESC LIMIT 100").bind(now() - 14 * 86400).all<any>()).results;
    return json({ tz: c.tz, window: c.window, initialLimit: c.initialLimit, scheduled: sched, sent, today: await out.sentToday(env, c.tz) });
  }

  // Mailbox
  if (path === '/api/mail/sync' && method === 'POST') return json({ ok: true, ...(await syncMailbox(env)) });
  if (path === '/api/mail/events' && method === 'GET') return json({ events: (await env.DB.prepare('SELECT * FROM mail_events ORDER BY occurred_at DESC LIMIT 100').all<any>()).results, sync: await syncStatus(env) });

  // Suppressions
  if (path === '/api/suppressions' && method === 'GET') return json({ suppressions: (await env.DB.prepare('SELECT * FROM suppressions ORDER BY created_at DESC LIMIT 500').all<any>()).results });
  if (path === '/api/suppressions' && method === 'POST') {
    const v = str(body.value, 200).toLowerCase();
    const isDomain = v.startsWith('@');
    if (!(isDomain ? /^@[a-z0-9.-]+\.[a-z]{2,}$/.test(v) : validEmail(v))) throw new HttpError(400, 'Enter an email address or @domain.com');
    await env.DB.prepare('INSERT OR IGNORE INTO suppressions(value,kind,reason,source,created_at) VALUES(?,?,?,?,?)').bind(v, isDomain ? 'domain' : 'email', 'manual', 'owner', now()).run();
    await env.DB.prepare("UPDATE messages SET status='cancelled', error='Suppressed manually', updated_at=? WHERE status IN ('pending_approval','scheduled') AND (lower(to_email)=? OR lower(to_email) LIKE ?)").bind(now(), v, isDomain ? '%' + v : v).run();
    await audit(env, 'suppressed_manual', v.split('@').pop() ?? '', user.email);
    return json({ ok: true }, 201);
  }
  if (path === '/api/suppressions' && method === 'DELETE') {
    const v = str(url.searchParams.get('value'), 200).toLowerCase();
    const row = await env.DB.prepare('SELECT reason FROM suppressions WHERE value=?').bind(v).first<any>();
    if (row && row.reason !== 'manual' && url.searchParams.get('confirm') !== 'REMOVE') throw new HttpError(400, 'This contact asked not to be contacted or bounced. Add confirm=REMOVE to override.');
    await env.DB.prepare('DELETE FROM suppressions WHERE value=?').bind(v).run();
    await audit(env, 'suppression_removed', v.split('@').pop() ?? '', user.email);
    return json({ ok: true });
  }

  // AI assistant
  if (path === '/api/assist' && method === 'POST') {
    const profile = await getProfile(env);
    const c = await out.control(env);
    let prospect; let recText = '';
    if (body.prospect_id) {
      const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(Number(body.prospect_id)).first<any>();
      if (p) { prospect = { company: p.company, contact_name: p.contact_name, facts: JSON.parse(p.facts).map((f: any) => '- ' + f.claim).join('\n') }; recText = recommendationText(await recommend(env, p)); }
    }
    const kinds = ['reply', 'objection', 'negotiation', 'quotation', 'followup', 'payment', 'repeat'];
    const kind = kinds.includes(body.kind) ? body.kind : 'reply';
    return json(await assist(env, { kind, recommendation: recText, inbound: str(body.inbound, 3000), prospect, profile, signature: c.signature, ownerNotes: str(body.notes, 800) }));
  }
  if (path === '/api/coach' && method === 'POST') {
    // V2 compatibility: reply coach
    const profile = await getProfile(env);
    const c = await out.control(env);
    const a = await assist(env, { kind: 'reply', inbound: str(body.reply, 1800), profile, signature: c.signature, ownerNotes: ['offer', 'proof', 'price', 'scope', 'need'].map((k) => `${k}: ${str(body[k], 600)}`).join('\n') });
    return json({ message: a.text || a.notes.join(' '), by: a.by, requires_human: a.requires_human, reasons: a.reasons });
  }
  if (path === '/api/discover' && method === 'POST') return json(await market.discover(env, body));

  if (path === '/api/audit' && method === 'GET') return json({ log: (await env.DB.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 100').all<any>()).results });

  throw new HttpError(404, 'Not found');
}

async function saveSettings(env: Env, body: Record<string, any>) {
  const changed: string[] = [];
  for (const [k, raw] of Object.entries(body)) {
    if (!WRITABLE_KEYS.has(k) && k !== 'email_signature') throw new HttpError(400, 'Unknown setting: ' + k);
    const v = String(raw ?? '').trim();
    if (SECRET_KEYS.has(k) && v.startsWith('••')) continue; // masked placeholder echoed back: ignore
    switch (k) {
      case 'zoho_accounts_url': await setSetting(env, k, zoho.cleanUrl(env, v, 'accounts')); break;
      case 'zoho_mail_url': await setSetting(env, k, zoho.cleanUrl(env, v, 'mail')); break;
      case 'sender_address': case 'bcc_address':
        if (v && !validEmail(v)) throw new HttpError(400, k.replace('_', ' ') + ' is not a valid email address');
        if (k === 'sender_address' && !v) throw new HttpError(400, 'The official sender address is required');
        await setSetting(env, k, v.toLowerCase()); break;
      case 'owner_timezone':
        try { new Intl.DateTimeFormat('en', { timeZone: v }); } catch { throw new HttpError(400, 'Unknown time zone. Use a name like Africa/Lagos.'); }
        await setSetting(env, k, v); break;
      case 'ai_base_url':
        if (v && !/^https:\/\//.test(v) && !(env.ALLOW_INSECURE_PROVIDER_URLS === '1' && /^http:\/\/(127\.0\.0\.1|localhost)/.test(v))) throw new HttpError(400, 'AI base URL must start with https://');
        await setSetting(env, k, v.replace(/\/+$/, '')); break;
      case 'ai_provider':
        if (!['none', 'openai', 'anthropic'].includes(v)) throw new HttpError(400, 'AI provider must be none, openai (any OpenAI compatible API) or anthropic');
        await setSetting(env, k, v); break;
      case 'business_profile': await setSetting(env, k, JSON.stringify(parseProfile(v))); break;
      case 'daily_initial_limit': await setSetting(env, k, String(Math.min(bounded(env.PILOT_MAX_INITIAL_PER_DAY, 1, 100, 5), bounded(v, 0, 100, 5)))); break;
      case 'tavily_daily_limit': await setSetting(env, k, String(Math.min(bounded(env.TAVILY_DAILY_HARD_CAP, 1, 1000, 20), bounded(v, 0, 1000, 20)))); break;
      case 'auto_discovery': await setSetting(env, k, v === '1' ? '1' : '0'); break;
      case 'discovery_modes': { let arr: unknown; try { arr = JSON.parse(v); } catch { arr = null; } if (!Array.isArray(arr) || !arr.every((x) => MODE_LIST.includes(x as any))) throw new HttpError(400, 'Discovery modes must be a list of: ' + MODE_LIST.join(', ')); await setSetting(env, k, JSON.stringify(arr)); break; }
      case 'discovery_strategy': await setSetting(env, k, ['balanced', 'immediate_cash', 'long_term'].includes(v) ? v : 'balanced'); break;
      default:
        if (v === '' && SECRET_KEYS.has(k)) await deleteSetting(env, k); else await setSetting(env, k, v.slice(0, 2000));
    }
    changed.push(k);
  }
  if (changed.some((k) => k.startsWith('zoho_'))) for (const k of ['zoho_account_id']) await deleteSetting(env, k);
  await audit(env, 'settings_changed', changed.join(','), 'owner');
  return { ok: true, changed, settings: await publicSettings(env) };
}

async function dashboard(env: Env) {
  const c = await out.control(env);
  const real = businessProspectScope(env,'p');
  const [byStatus, msgStatus, used] = await Promise.all([
    env.DB.prepare(`SELECT p.status, count(*) n FROM prospects p WHERE ${real.sql} GROUP BY p.status`).bind(...real.args).all<any>(),
    env.DB.prepare(`SELECT m.status, count(*) n FROM messages m JOIN prospects p ON m.prospect_id=p.id WHERE ${real.sql} GROUP BY m.status`).bind(...real.args).all<any>(),
    out.sentToday(env, c.tz),
  ]);
  const ai = await aiConfig(env);
  const sales = await env.DB.prepare(`SELECT sum(p.quote_amount) q, sum(p.paid_amount) p FROM prospects p WHERE ${real.sql}`).bind(...real.args).first<any>();
  const qa = await env.DB.prepare(`SELECT COUNT(*) n FROM prospects p WHERE NOT (${real.sql})`).bind(...real.args).first<any>();
  return {
    control: { mode: c.mode, paused: c.paused, sendEnabled: c.sendEnabled, campaignApproved: c.campaignApproved, tz: c.tz, initialLimit: c.initialLimit, pilotMax: c.pilotMax, followupLimit: c.followupLimit, window: c.window },
    staging: isStaging(env), excludedTestProspects: qa?.n ?? 0,
    prospects: Object.fromEntries(byStatus.results.map((r) => [r.status, r.n])),
    messages: Object.fromEntries(msgStatus.results.map((r) => [r.status, r.n])),
    sentToday: used,
    search: { used: await creditsUsedToday(env), limit: await dailyLimit(env), configured: !!(await getSetting(env, 'tavily_api_key')) },
    zoho: { configured: !!(await getSetting(env, 'zoho_client_id')), connected: !!(await getSetting(env, 'zoho_refresh_token')), sender: c.sender },
    sync: await syncStatus(env),
    ai: { configured: aiReady(ai), provider: ai.provider, model: ai.model, label: aiReady(ai) ? 'AI provider: ' + ai.provider : 'Rule-based drafting (no AI configured)' },
    sales: { quoted: sales?.q ?? 0, paid: sales?.p ?? 0 },
  };
}

async function listProspects(env: Env, url: URL) {
  const st = url.searchParams.get('status'), track = url.searchParams.get('track'), mode = url.searchParams.get('mode'), queue = url.searchParams.get('queue');
  const where: string[] = [], args: any[] = [];
  if (st) { where.push('p.status=?'); args.push(st); }
  if (track && ['explicit', 'inferred', 'recovery'].includes(track)) { where.push('p.track=?'); args.push(track); }
  if (queue && ['rejected', 'research', 'qualified', 'contactable', 'outreach_ready'].includes(queue)) { where.push('p.queue=?'); args.push(queue); }
  if (mode && (MODE_LIST as string[]).includes(mode)) { where.push('p.discovery_mode=?'); args.push(mode); }
  const sql = 'SELECT p.*, o.name offer_name FROM prospects p LEFT JOIN offers o ON o.id=p.offer_id' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY (p.track=\'explicit\') DESC, p.priority_score DESC, p.score DESC, p.id DESC LIMIT 300';
  const rows = (await env.DB.prepare(sql).bind(...args).all<any>()).results;
  return { prospects: rows.map((r) => shape({ ...r, offer_name: r.offer_name ?? '' })) };
}
const shape = (p: any) => ({ ...p, mode_data: JSON.parse(p.mode_data || '{}'), offer_match: JSON.parse(p.offer_match || '[]'), intent_signals: JSON.parse(p.intent_signals), facts: JSON.parse(p.facts), assumptions: JSON.parse(p.assumptions), score_breakdown: JSON.parse(p.score_breakdown), other_channels: JSON.parse(p.other_channels), analysis: p.analysis ? JSON.parse(p.analysis) : null, research: (() => { try { const r = JSON.parse(p.research_json || '{}'); delete r.pageText; return r; } catch { return {}; } })(), dup_sources: (() => { try { return JSON.parse(p.dup_sources || '[]'); } catch { return []; } })(), research_json: undefined });

async function getProspect(env: Env, id: number) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const messages = (await env.DB.prepare('SELECT * FROM messages WHERE prospect_id=? ORDER BY id').bind(id).all<any>()).results;
  const events = (await env.DB.prepare('SELECT * FROM mail_events WHERE prospect_id=? ORDER BY occurred_at').bind(id).all<any>()).results;
  const sales = (await env.DB.prepare('SELECT * FROM sales_events WHERE prospect_id=? ORDER BY at').bind(id).all<any>()).results;
  return { prospect: shape(p), messages, events, sales };
}

async function addProspect(env: Env, d: Record<string, any>) {
  const email = normEmail(str(d.contact_email, 254));
  const source = safeHttpUrl(d.source_url), contactSrc = safeHttpUrl(d.contact_source_url);
  const evidence = str(d.evidence, 3000), company = str(d.company, 160);
  if (!company || !source || !evidence) throw new HttpError(400, 'Company, original source URL and evidence are required');
  if (email && (!validEmail(email) || !contactSrc)) throw new HttpError(400, 'A contact email needs a valid address and the public page where you found it');
  const profile = await getProfile(env);
  const why = exclusionReason(evidence + ' ' + source, source, profile);
  if (why) throw new HttpError(400, why + '. This opportunity is outside your rules.');
  if (await env.DB.prepare('SELECT 1 FROM prospects WHERE source_url=? OR (contact_email<>\'\' AND contact_email=?)').bind(source, email).first()) throw new HttpError(409, 'This prospect or source is already in the pipeline.');
  const sup = email ? await env.DB.prepare('SELECT 1 FROM suppressions WHERE value IN (?,?)').bind(email, '@' + emailDomain(email)).first() : null;
  if (sup) throw new HttpError(409, 'This contact is suppressed.');
  const host = domainOf(contactSrc || source);
  const tz = (await getSetting(env, 'owner_timezone')) || 'Africa/Lagos';
  const country = inferCountry(evidence, host), segment = inferSegment(evidence);
  const today = new Date();
  const signals = extractSignals(evidence);
  const given = str(d.published_at, 10);
  const date = given ? { date: given, basis: 'text' as const } : extractDate(evidence, source, undefined, today);
  const av = availability(evidence, date, today);
  const offers = await offersApi.listOffers(env, true);
  const ms = offers.length ? matchOffers(evidence, offers, segment) : [];
  const offer = ms.length ? offers.find((o) => o.id === ms[0].offerId) ?? null : null;
  const bud = findBudget(evidence), money = bud.amount ? parseMoney(bud.amount) : null, bf = budgetFit(offer, money);
  const sc = scoreLead({ text: evidence, signals, date, avail: av.value, today, contactEmail: email, contactIsOfficial: !!email, contactRole: str(d.contact_role, 80), contactChannels: 0, services: profile.services, audiences: profile.audiences, segment,
    offer: offer ? { name: offer.name, relevance: ms[0].score, decisionMakers: offer.decisionMakers, budgetFitNote: bf.note, budgetFit: bf.fit } : null });
  const strategy = ((await getSetting(env, 'discovery_strategy')) || 'balanced') as Strategy;
  const prio = priorityScore(sc.total, signals.map((s) => s.type), !!bud.amount, offer, strategy, evidence, av.value);
  const facts = [{ claim: 'Added manually from ' + source, source }, ...(email ? [{ claim: `Contact ${email} published at ${contactSrc}`, source: contactSrc }] : [])];
  const r = await env.DB.prepare(
    `INSERT INTO prospects(company,domain,contact_name,contact_role,contact_email,contact_source_url,source_url,source_title,published_at,evidence,intent_signals,facts,assumptions,availability,country,timezone,segment,score,score_breakdown,status,origin,created_at,updated_at,offer_id,offer_match,priority_score,intent_score)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).bind(company, domainOf(contactSrc || source), str(d.contact_name, 120), str(d.contact_role, 80), email, contactSrc, source, str(d.source_title, 200) || company, date.date, evidence, JSON.stringify(signals), JSON.stringify(facts),
    JSON.stringify([{ claim: 'Availability: ' + av.value, basis: av.basis }]), av.value, country, timezoneFor(country, tz), segment, sc.total, JSON.stringify(sc.breakdown), email ? 'qualified' : 'needs_contact', 'manual', now(), now(), offer?.id ?? 0, JSON.stringify(ms.slice(0, 3).map((m) => ({ offer_id: m.offerId, name: m.name, score: m.score, reasons: m.reasons.slice(0, 4) }))), prio, sc.total).run();
  // You added it with evidence yourself, so it skips the research queue.
  await env.DB.prepare("UPDATE prospects SET queue=?, eligibility='yes', research_state='skipped', contact_route=?, contact_detail=?, email_kind=?, result_class='explicit_request', class_reason='Added by you with your own evidence', next_action=? WHERE id=?")
    .bind(email ? 'contactable' : 'qualified', email ? 'published_email' : 'none', email, email ? 'published' : '', email ? 'Draft a message and approve it.' : 'Find a contact route.', r.meta.last_row_id).run();
  return { id: r.meta.last_row_id, score: sc.total };
}

async function patchProspect(env: Env, id: number, d: Record<string, any>) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const allowed = ['qualified', 'needs_contact', 'rejected', 'in_conversation', 'quote_sent', 'won', 'lost'];
  if (d.status !== undefined) {
    if (!allowed.includes(d.status)) throw new HttpError(400, 'Status cannot be set to ' + str(d.status, 30) + ' by hand');
    if (['replied', 'declined', 'bounced', 'unsubscribed'].includes(p.status) && ['qualified', 'needs_contact'].includes(d.status)) throw new HttpError(400, 'This contact replied, declined, bounced or opted out and cannot go back into outreach.');
    await env.DB.prepare('UPDATE prospects SET status=?, updated_at=? WHERE id=?').bind(d.status, now(), id).run();
    if (d.status === 'rejected') await env.DB.prepare("UPDATE prospects SET queue='rejected', prev_status=?, reject_reason='Rejected by you', reject_stage='owner' WHERE id=?").bind(p.status, id).run();
    else if (['qualified', 'needs_contact'].includes(d.status)) await env.DB.prepare("UPDATE prospects SET queue=CASE WHEN contact_email<>'' THEN 'contactable' ELSE 'qualified' END, reject_reason='', reject_stage='' WHERE id=?").bind(id).run();
    if (['rejected', 'lost', 'won'].includes(d.status)) await env.DB.prepare("UPDATE messages SET status='cancelled', error='Prospect closed', updated_at=? WHERE prospect_id=? AND status IN ('pending_approval','scheduled') AND kind<>'reply'").bind(now(), id).run();
  }
  if (d.contact_email !== undefined) {
    const e = normEmail(str(d.contact_email, 254)); const src = safeHttpUrl(d.contact_source_url);
    if (e && (!validEmail(e) || !src)) throw new HttpError(400, 'A contact email needs a valid address and the public page where it was found');
    if (e && await env.DB.prepare("SELECT 1 FROM prospects WHERE id<>? AND lower(contact_email)=?").bind(id,e).first()) throw new HttpError(409, 'This address is already attached to another prospect.');
    if (e && await env.DB.prepare('SELECT 1 FROM suppressions WHERE value IN (?,?)').bind(e, '@' + emailDomain(e)).first()) throw new HttpError(409, 'This contact is suppressed.');
    await env.DB.batch([
      env.DB.prepare(`UPDATE prospects SET contact_email=?, contact_source_url=?, contact_name=COALESCE(?,contact_name), contact_role=COALESCE(?,contact_role),
      email_kind=?, contact_route=?, contact_detail=?, queue=CASE WHEN queue='rejected' THEN queue WHEN ?<>'' THEN 'contactable' ELSE 'qualified' END,
      status=CASE WHEN status IN ('needs_contact','qualified','drafted','scheduled') THEN CASE WHEN ?<>'' THEN 'qualified' ELSE 'needs_contact' END ELSE status END, updated_at=? WHERE id=?`)
      .bind(e, src, d.contact_name === undefined ? null : str(d.contact_name, 120), d.contact_role === undefined ? null : str(d.contact_role, 80), e ? 'published' : '', e ? 'published_email' : 'none', e, e, e, now(), id),
      env.DB.prepare("UPDATE messages SET status='cancelled', error='Recipient changed; draft again', updated_at=? WHERE prospect_id=? AND lower(to_email)<>? AND status IN ('scheduled','pending_approval')").bind(now(), id, e),
    ]);
  }
  if (d.review_note !== undefined) await env.DB.prepare('UPDATE prospects SET review_note=?, updated_at=? WHERE id=?').bind(str(d.review_note, 1000), now(), id).run();
  return { ok: true };
}

async function recordSale(env: Env, id: number, d: Record<string, any>) {
  const p = await env.DB.prepare('SELECT * FROM prospects WHERE id=?').bind(id).first<any>();
  if (!p) throw new HttpError(404, 'Prospect not found');
  const type = str(d.type, 20);
  if (!['quote', 'accepted', 'payment', 'won', 'lost', 'note'].includes(type)) throw new HttpError(400, 'Unknown sales event type');
  const amount = Math.max(0, Number(d.amount) || 0);
  const currency = ['USD', 'NGN', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD'].includes(d.currency) ? d.currency : p.currency;
  if (!Number.isFinite(amount) || amount > 1e12) throw new HttpError(400, 'Invalid amount');
  if (type === 'quote' && amount <= 0) throw new HttpError(400, 'Enter the quoted amount');
  if (type === 'payment') {
    if (amount <= 0) throw new HttpError(400, 'Enter the cleared payment amount');
    if (p.quote_amount > 0 && p.paid_amount + amount > p.quote_amount + 0.005) throw new HttpError(400, 'This payment would exceed the quoted total');
  }
  const stmts = [env.DB.prepare('INSERT INTO sales_events(prospect_id,type,amount,currency,note,at) VALUES(?,?,?,?,?,?)').bind(id, type, amount, currency, str(d.note, 500), now())];
  if (type === 'quote') stmts.push(env.DB.prepare("UPDATE prospects SET quote_amount=?, currency=?, status='quote_sent', updated_at=? WHERE id=?").bind(amount, currency, now(), id));
  if (type === 'payment') stmts.push(env.DB.prepare('UPDATE prospects SET paid_amount=paid_amount+?, updated_at=? WHERE id=?').bind(amount, now(), id));
  if (type === 'won') stmts.push(env.DB.prepare("UPDATE prospects SET status='won', updated_at=? WHERE id=?").bind(now(), id));
  if (type === 'lost') stmts.push(env.DB.prepare("UPDATE prospects SET status='lost', updated_at=? WHERE id=?").bind(now(), id));
  await env.DB.batch(stmts);
  await audit(env, 'sales_' + type, `prospect ${id}`, 'owner');
  return { ok: true };
}
export { invalidateSettings, DEFAULT_PROFILE };


async function logs(env: Env, errorsOnly: boolean) {
  const out: { at: number; level: string; source: string; text: string }[] = [];
  for (const r of (await env.DB.prepare('SELECT at, actor, event, detail FROM audit_log ORDER BY id DESC LIMIT 150').all<any>()).results) {
    const level = /fail|block|uncertain|suppress|disabled|paused/i.test(r.event) ? 'warn' : 'info';
    out.push({ at: r.at, level: /failed|uncertain|blocked/.test(r.event) ? 'error' : level, source: r.actor, text: `${r.event}${r.detail ? ': ' + r.detail : ''}` });
  }
  for (const r of (await env.DB.prepare("SELECT id, status, error, updated_at FROM messages WHERE error<>'' AND status IN ('blocked','failed','uncertain') ORDER BY updated_at DESC LIMIT 50").all<any>()).results)
    out.push({ at: r.updated_at, level: 'error', source: 'message ' + r.id, text: `${r.status}: ${r.error}` });
  const se = await getState(env, 'last_error');
  if (se && se.v) out.push({ at: se.at, level: 'error', source: 'mailbox sync', text: se.v });
  out.sort((a, b) => b.at - a.at);
  return (errorsOnly ? out.filter((x) => x.level === 'error') : out).slice(0, 150);
}

async function conversations(env: Env) {
  const rows = (await env.DB.prepare(
    `SELECT p.id, p.company, p.contact_email, p.status,
       (SELECT max(occurred_at) FROM mail_events e WHERE e.prospect_id=p.id) last_event,
       (SELECT max(sent_at) FROM messages m WHERE m.prospect_id=p.id AND m.status='sent') last_sent,
       (SELECT count(*) FROM mail_events e WHERE e.prospect_id=p.id AND e.folder='inbox') inbound,
       (SELECT classification FROM mail_events e WHERE e.prospect_id=p.id AND e.folder='inbox' ORDER BY occurred_at DESC LIMIT 1) last_class,
       (SELECT snippet FROM mail_events e WHERE e.prospect_id=p.id AND e.folder='inbox' ORDER BY occurred_at DESC LIMIT 1) last_snippet
     FROM prospects p
     WHERE EXISTS (SELECT 1 FROM messages m WHERE m.prospect_id=p.id AND m.status='sent') OR EXISTS (SELECT 1 FROM mail_events e WHERE e.prospect_id=p.id)
     LIMIT 300`,
  ).all<any>()).results;
  return rows.map((r) => ({ ...r, last_activity: Math.max(r.last_event ?? 0, r.last_sent ?? 0) })).sort((a, b) => b.last_activity - a.last_activity);
}

async function integrationStatus(env: Env) {
  const c = await out.control(env);
  const mask = (e: string) => (e ? e.replace(/^(.).*(@.*)$/, '$1•••$2') : '');
  const test = async (k: string) => { const r = await getState(env, k); if (!r) return null; try { return { ...JSON.parse(r.v), at: r.at }; } catch { return null; } };
  const day = await (await import('./tavily.ts')).today(env);
  const month = day.slice(0, 7);
  const monthUsed = (await env.DB.prepare('SELECT COALESCE(SUM(credits),0) n FROM search_usage WHERE day LIKE ?').bind(month + '%').first<any>())!.n;
  const [inbox, sent, unmatched] = await Promise.all([
    env.DB.prepare("SELECT count(*) n, max(occurred_at) t FROM mail_events WHERE folder='inbox'").first<any>(),
    env.DB.prepare("SELECT count(*) n, max(occurred_at) t FROM mail_events WHERE folder='sent'").first<any>(),
    env.DB.prepare("SELECT count(*) n FROM mail_events WHERE folder='inbox' AND prospect_id=0").first<any>(),
  ]);
  const sync = await syncStatus(env);
  const ai = await aiConfig(env);
  const lastRun = await getState(env, 'scheduler_last_run');
  const counts = Object.fromEntries((await env.DB.prepare('SELECT status, count(*) n FROM messages GROUP BY status').all<any>()).results.map((r) => [r.status, r.n]));
  const sender = await getSetting(env, 'sender_address'), bcc = await getSetting(env, 'bcc_address');
  return {
    zoho: {
      clientConfigured: !!(await getSetting(env, 'zoho_client_id')) && !!(await getSetting(env, 'zoho_client_secret')),
      authorized: !!(await getSetting(env, 'zoho_refresh_token')), accountIdKnown: !!(await getSetting(env, 'zoho_account_id')),
      accountsUrl: await getSetting(env, 'zoho_accounts_url'), mailUrl: await getSetting(env, 'zoho_mail_url'), sender, bccMasked: mask(bcc), bccSet: !!bcc,
      lastTest: await test('last_test_zoho'),
    },
    mail: { testOnly: isStaging(env), inbox: { count: inbox.n, lastAt: inbox.t ?? 0 }, sent: { count: sent.n, lastAt: sent.t ?? 0 }, unmatchedInbox: unmatched.n, lastOkAt: sync.lastOkAt, coverageComplete: sync.coverageComplete, lastError: sync.lastError, lastErrorAt: sync.lastErrorAt },
    tavily: { configured: !!(await getSetting(env, 'tavily_api_key')), usedToday: await creditsUsedToday(env), dailyLimit: await dailyLimit(env), hardCap: Number(env.TAVILY_DAILY_HARD_CAP ?? 20), monthUsed, month, perRunBudget: Number(await getSetting(env, 'discovery_credit_budget')), searchDepth: 'basic', lastTest: await test('last_test_tavily') },
    ai: { provider: ai.provider, model: ai.model, keySet: !!ai.key, configured: aiReady(ai), baseUrl: ai.baseUrl, lastTest: await test('last_test_ai') },
    scheduler: { cron: 'Every 10 minutes', lastRun: lastRun ? { ...JSON.parse(lastRun.v), recordedAt: lastRun.at } : null },
    outreach: { mode: c.mode, paused: c.paused, sendEnabled: c.sendEnabled, campaignApproved: c.campaignApproved, initialLimit: c.initialLimit, pilotMax: c.pilotMax, followupLimit: c.followupLimit, gapDays: c.gapDays, maxFollowups: c.maxFollowups, window: c.window, tz: c.tz, messageCounts: counts },
  };
}


function discoveryOpts(body: Record<string, any>) {
  const ids = (v: unknown) => (Array.isArray(v) ? v.map(Number).filter((x) => Number.isInteger(x) && x > 0) : undefined);
  const s = String(body.strategy ?? '');
  return {
    maxQueries: body.max_queries ? bounded(body.max_queries, 1, 20, 12) : undefined,
    offerIds: ids(body.offer_ids), prioritizeIds: ids(body.prioritize_ids), modes: Array.isArray(body.modes) ? body.modes.map(String) : undefined,
    strategy: (['balanced', 'immediate_cash', 'long_term'].includes(s) ? s : undefined) as Strategy | undefined,
  };
}

async function offersOverview(env: Env) {
  const offers = await offersApi.listOffers(env);
  const real = businessProspectScope(env,'p');
  const counts = (await env.DB.prepare(`SELECT p.offer_id, count(*) n, sum(CASE WHEN p.status IN ('contacted','replied','in_conversation','quote_sent','won') THEN 1 ELSE 0 END) engaged, sum(CASE WHEN p.status='won' THEN 1 ELSE 0 END) won, sum(p.paid_amount) paid FROM prospects p WHERE ${real.sql} GROUP BY p.offer_id`).bind(...real.args).all<any>()).results;
  const by = new Map<number, any>(counts.map((c) => [c.offer_id, c]));
  return {
    strategy: (await getSetting(env, 'discovery_strategy')) || 'balanced',
    offers: offers.map((o) => ({ ...o, readiness: offerReadiness(o), stats: { prospects: by.get(o.id)?.n ?? 0, engaged: by.get(o.id)?.engaged ?? 0, won: by.get(o.id)?.won ?? 0, paid: by.get(o.id)?.paid ?? 0 } })),
  };
}
