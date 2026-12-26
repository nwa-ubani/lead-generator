'use strict';
/* Integrations tab: Zoho Mail, Tavily, AI provider and Outreach automation. Every control calls a real server endpoint.
   Secrets are write-only: the server returns only a masked tail and never the value. */
(() => {
  const { q, E, call, fmt, pill, ok, mkbtn } = window.Platform.h;
  const btn = mkbtn('ig');
  let logLevel = 'all';

  const field = (label, name, value = '', type = 'text', extra = '') => `<div class="field"><label for="ig_${name}">${E(label)}</label><input id="ig_${name}" name="${name}" type="${type}" value="${E(value)}" ${extra}></div>`;
  const secret = (label, name, s) => `<div class="field"><label for="ig_${name}">${E(label)}</label><input id="ig_${name}" name="${name}" type="password" autocomplete="off" placeholder="${s && s.set ? E(s.masked) + '  (saved, leave empty to keep)' : 'Not set'}">${s && s.set ? '<small>Stored encrypted on the server. It cannot be viewed again, only replaced.</small>' : ''}</div>`;
  const steps = (t) => !t ? '<p class="muted">No test run yet.</p>' : (t.steps
    ? t.steps.map((s) => `<div class="listrow">${s.ok ? '✅' : '❌'} <b>${E(s.step)}</b> ${E(s.detail)}</div>`).join('')
    : `<div class="listrow">${t.ok ? '✅' : '❌'} ${E(t.detail || '')}</div>`) + (t.at ? `<small>Last tested ${E(fmt(t.at))}</small>` : '');

  async function integrations() {
    q('view').innerHTML = `<section class="panel"><h2>Integrations</h2><p class="muted">Loading…</p></section>`;
    try {
      const [s, st] = await Promise.all([call('/api/settings'), call('/api/integrations/status')]);
      const z = st.zoho, m = st.mail, t = st.tavily, a = st.ai, o = st.outreach, tz = o.tz;
      const zStatus = !z.clientConfigured ? ['Credentials not saved', false] : !z.authorized ? ['Saved, not yet authorized', false] : z.lastTest ? [z.lastTest.ok ? 'Connected and tested' : 'Authorized, last test FAILED', z.lastTest.ok] : ['Authorized, not tested yet', true];
      q('view').innerHTML = `
      <nav class="actions" aria-label="Integration sections">${[['igZoho', 'Zoho Mail'], ['igTav', 'Tavily'], ['igAi', 'AI provider'], ['igOut', 'Outreach automation'], ['igAcc', 'Account']].map(([id, l]) => `<a class="chip" href="#${id}" data-ig="jump" data-id="${id}">${l}</a>`).join('')}</nav>

      <section class="panel" id="igZoho" style="margin-top:12px"><div class="sectionhead"><h2>1. Zoho Mail</h2><span>${ok(zStatus[1], zStatus[0])}</span></div>
        <p class="muted">The official sender mailbox. Sent mail appears in your Zoho Sent folder. Credentials are encrypted on the server.</p>
        <form id="zohoForm" autocomplete="off">
          <div class="two">${secret('Client ID', 'zoho_client_id', s.zoho_client_id)}${secret('Client Secret', 'zoho_client_secret', s.zoho_client_secret)}</div>
          <div class="two">${field('Accounts URL (your data centre)', 'zoho_accounts_url', s.zoho_accounts_url)}${field('Mail API URL (your data centre)', 'zoho_mail_url', s.zoho_mail_url)}</div>
          <div class="two">${field('Sender email (official mailbox)', 'sender_address', s.sender_address, 'email')}${field('Optional BCC email (your personal copy)', 'bcc_address', s.bcc_address, 'email')}</div>
          <button class="primary" type="submit">Save credentials</button></form>
        <hr><h3>Authorize</h3>
        <p class="muted">In the Zoho API console open your Self Client, choose <b>Generate Code</b> with scopes <code>ZohoMail.messages.READ,ZohoMail.messages.CREATE,ZohoMail.accounts.READ,ZohoMail.folders.READ</code> and a 10 minute duration. Paste the code and exchange it straight away. It works once.</p>
        <form id="exchangeForm" autocomplete="off"><div class="field"><label for="ig_code">Temporary authorization code</label><input id="ig_code" name="code" type="password" autocomplete="off"></div>
          <button class="primary" type="submit">Exchange code</button></form>
        <hr><div class="actions">${btn('Test connection', 'testZoho', '', 'primary')}${btn('Sync Inbox and Sent now', 'syncNow')}
          <select id="ig_testTo" aria-label="Test email recipient"><option value="bcc">Send test to my BCC address${z.bccSet ? ' (' + E(z.bccMasked) + ')' : ' (not set)'}</option><option value="sender">Send test to ${E(z.sender)}</option><option value="owner">Send test to my login email</option></select>
          ${btn('Send test email', 'sendTest')}${z.authorized ? btn('Disconnect Zoho', 'disconnectZoho') : ''}</div>
        <p class="muted">The test email goes only to your own addresses, is not outreach, and works even while live outreach is off.</p>
        <div id="zohoOut">${steps(z.lastTest)}</div>
        <h3 style="margin-top:14px">Mailbox status</h3>
        ${m.testOnly ? '<p class="notice">Staging: only the new dedicated test conversation is queried and saved; live outreach and historical recovery are disabled.</p>' : ''}
        <div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">
          <div class="stat"><small>Connection</small><b style="font-size:17px">${ok(zStatus[1], zStatus[0])}</b><small>${z.accountIdKnown ? 'Mailbox account id found' : 'Account id not found yet'}</small></div>
          <div class="stat"><small>Inbox sync</small><b>${m.inbox.count}</b><small>messages stored · latest ${E(m.inbox.lastAt ? fmt(m.inbox.lastAt, tz) : 'none')}</small></div>
          <div class="stat"><small>Sent sync</small><b>${m.sent.count}</b><small>messages stored · latest ${E(m.sent.lastAt ? fmt(m.sent.lastAt, tz) : 'none')}</small></div>
          <div class="stat"><small>Last successful sync</small><b style="font-size:17px">${E(m.lastOkAt ? fmt(m.lastOkAt, tz) : 'never')}</b><small>${m.lastError ? '<b>Error:</b> ' + E(m.lastError.slice(0, 120)) : (m.coverageComplete ? (m.testOnly ? 'Test conversation coverage confirmed' : 'Mailbox coverage confirmed') : 'Mailbox coverage not confirmed; sending blocked')}</small></div>
        </div>
        ${m.unmatchedInbox ? `<p class="muted">${m.unmatchedInbox} inbox message(s) are not linked to any prospect. See Conversations.</p>` : ''}</section>

      <section class="panel" id="igTav" style="margin-top:16px"><div class="sectionhead"><h2>2. Tavily</h2><span>${ok(t.configured && (!t.lastTest || t.lastTest.ok), !t.configured ? 'No API key saved' : t.lastTest ? (t.lastTest.ok ? 'Key accepted' : 'Last test FAILED') : 'Saved, not tested yet')}</span></div>
        <form id="tavForm" autocomplete="off">${secret('API key', 'tavily_api_key', s.tavily_api_key)}
          <div class="two">${field('Daily credit limit (pilot maximum ' + t.hardCap + ')', 'tavily_daily_limit', s.tavily_daily_limit, 'number', `min="0" max="${t.hardCap}"`)}${field('Credits per discovery run', 'discovery_credit_budget', s.discovery_credit_budget, 'number', `min="0" max="${t.hardCap}"`)}</div>
          <label><input type="checkbox" name="auto_discovery" ${s.auto_discovery === '1' ? 'checked' : ''}> Run discovery automatically once a day</label>
          <p class="muted">Searches are always basic depth (1 credit). The app refuses to search past the daily limit, and stops if Tavily reports a plan limit. Keep pay-as-you-go overage turned off in your Tavily dashboard.</p>
          <div class="actions"><button class="primary" type="submit">Save credentials</button>${btn('Test connection (uses 1 credit)', 'testTav')}</div></form>
        <div id="tavOut">${steps(t.lastTest)}</div>
        <div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(190px,1fr))">
          <div class="stat"><small>Credits used today</small><b>${t.usedToday} / ${t.dailyLimit}</b><small>${Math.max(0, t.dailyLimit - t.usedToday)} left today</small></div>
          <div class="stat"><small>Credits used this month (${E(t.month)})</small><b>${t.monthUsed}</b><small>Counted by this app. Your Tavily plan's own monthly allowance is shown in the Tavily dashboard.</small></div>
          <div class="stat"><small>Search limits</small><b style="font-size:17px">${E(t.searchDepth)} depth</b><small>${t.perRunBudget} per run · ${t.dailyLimit} per day maximum</small></div></div></section>

      <section class="panel" id="igAi" style="margin-top:16px"><div class="sectionhead"><h2>3. AI provider</h2><span>${ok(a.configured && (!a.lastTest || a.lastTest.ok), !a.configured ? 'Not configured: rule-based drafting in use' : a.lastTest ? (a.lastTest.ok ? 'Connected' : 'Last test FAILED') : 'Saved, not tested yet')}</span></div>
        <form id="aiForm" autocomplete="off"><div class="two"><div class="field"><label for="ig_ai_provider">Provider</label><select id="ig_ai_provider" name="ai_provider">${[['none', 'None (rule-based drafting)'], ['openai', 'OpenAI or any OpenAI-compatible API'], ['anthropic', 'Anthropic']].map(([v, l]) => `<option value="${v}" ${s.ai_provider === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
          ${field('Base URL', 'ai_base_url', s.ai_base_url)}</div>
          ${secret('API key', 'ai_api_key', s.ai_api_key)}
          <div class="field"><label for="ig_ai_model">Model</label><input id="ig_ai_model" name="ai_model" list="aiModels" value="${E(s.ai_model)}" placeholder="Pick from the list or type a model name"><datalist id="aiModels"></datalist></div>
          <div class="actions"><button class="primary" type="submit">Save</button>${btn('Load models from provider', 'loadModels')}${btn('Test connection', 'testAi')}</div></form>
        <p class="muted">The key is stored encrypted. "Load models" asks your provider which models this key can use (free call). Website and email text is always treated as untrusted data. Nothing is sent without your approval.</p>
        <div id="aiOut">${steps(a.lastTest)}</div></section>

      <section class="panel" id="igOut" style="margin-top:16px"><div class="sectionhead"><h2>4. Outreach automation</h2><span>${o.paused ? pill('PAUSED', true) : o.sendEnabled ? pill('LIVE SENDING ON') : pill('Live sending OFF', true)}</span></div>
        <h3>Mode</h3><div id="modeBox" role="radiogroup">${[['manual', 'Manual approval', 'You approve every message one at a time. Recommended for the pilot.'], ['batch', 'Semi-automatic (batch approval)', 'You review drafts, then approve several at once.'], ['autopilot', 'Bounded autopilot', 'Auto-approves only strong, template-based, non-sensitive messages inside the limits. Needs the first campaign approved.']].map(([v, l, d]) => `<label class="radio"><input type="radio" name="mode" value="${v}" data-ig="mode" data-id="${v}" ${o.mode === v ? 'checked' : ''}> <b>${l}</b><br><small>${d}</small></label>`).join('')}</div>
        <div class="actions">${btn(o.paused ? 'Resume campaign' : 'Pause campaign', 'pause', o.paused ? '0' : '1', o.paused ? 'primary' : 'secondary')}
          ${o.sendEnabled ? btn('Turn live sending OFF', 'disableSending') : ''}</div>
        ${o.sendEnabled ? '' : `<p class="notice">Live sending is off. When you have reviewed drafts, type <code>APPROVE FIRST CAMPAIGN</code>: <input id="ig_confirm" autocomplete="off" style="max-width:260px"> ${btn('Enable live sending', 'enableSending', '', 'primary')}</p>`}
        <form id="ruleForm"><h3>Limits and follow-ups</h3><div class="two">
          ${field('Initial emails per day (pilot maximum ' + o.pilotMax + ')', 'daily_initial_limit', s.daily_initial_limit, 'number', `min="0" max="${o.pilotMax}"`)}${field('Follow-ups per day', 'daily_followup_limit', s.daily_followup_limit, 'number', 'min="0" max="20"')}
          ${field('Days between messages (minimum 3)', 'followup_gap_days', s.followup_gap_days, 'number', 'min="3" max="30"')}${field('Maximum follow-ups per prospect (0 to 2)', 'max_followups', s.max_followups, 'number', 'min="0" max="2"')}
          ${field('Send window opens (recipient local hour)', 'send_window_start', s.send_window_start, 'number', 'min="0" max="23"')}${field('Send window closes (recipient local hour)', 'send_window_end', s.send_window_end, 'number', 'min="1" max="24"')}
          ${field('Your time zone', 'owner_timezone', s.owner_timezone)}</div>
          <div class="field"><label for="ig_email_signature">Email signature (add a postal address if your law requires one)</label><textarea id="ig_email_signature" name="email_signature" rows="3">${E(s.email_signature || '')}</textarea></div>
          <button class="primary" type="submit">Save limits</button></form>
        <p class="muted">Messages go out Monday to Friday inside the window in each recipient's time zone. Follow-ups need a fresh successful mailbox sync and stop when someone replies, declines, bounces or opts out.</p>
        <h3>Scheduler</h3>${schedulerBlock(st.scheduler, m, tz)}
        <div class="actions">${btn('Run scheduler now', 'runNow')}${btn('Sync mailbox now', 'syncNow')}</div>
        <h3 style="margin-top:14px">Activity and error logs</h3>
        <div class="actions">${btn('All activity', 'logs', 'all', logLevel === 'all' ? 'primary' : 'secondary')}${btn('Errors only', 'logs', 'error', logLevel === 'error' ? 'primary' : 'secondary')}${btn('Refresh', 'logs', logLevel)}</div>
        <div id="logBox" class="logbox"><p class="muted">Loading…</p></div></section>

      <section class="panel" id="igAcc" style="margin-top:16px"><h2>Account</h2><form id="pwForm"><div class="two">${field('Current password', 'current', '', 'password', 'autocomplete="current-password"')}${field('New password (12+ characters)', 'next', '', 'password', 'autocomplete="new-password"')}</div><div class="actions"><button class="secondary" type="submit">Change password</button>${btn('Sign out', 'logout')}</div></form></section>`;
      wire(); loadLogs();
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Integrations</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  function schedulerBlock(sc, m, tz) {
    const r = sc.lastRun;
    if (!r) return `<p>${ok(false, 'No scheduler run recorded yet')} <small>Runs ${E(sc.cron.toLowerCase())}. Click Run scheduler now to test.</small></p>`;
    const rep = r.report || {};
    return `<p>${ok(r.ok, r.ok ? 'Last run succeeded' : 'Last run reported a problem')} · ${E(fmt(r.at, tz))} · started by ${E(r.source)}<br><small>Runs ${E(sc.cron.toLowerCase())}. ${r.error ? 'Error: ' + E(r.error) : `Mailbox synced: ${rep.synced ? 'yes' : 'no'}${rep.syncError ? ' (' + E(rep.syncError.slice(0, 100)) + ')' : ''} · sent ${rep.sent ?? 0} · blocked ${rep.blocked ?? 0} · auto-approved ${rep.autoApproved ?? 0} · follow-ups drafted ${rep.followupsDrafted ?? 0}`}${(rep.skipped || []).length ? '<br>Skipped: ' + E(rep.skipped.slice(0, 4).join('; ')) : ''}</small></p>`;
  }

  async function loadLogs() {
    const box = q('logBox'); if (!box) return;
    try {
      const r = await call('/api/logs' + (logLevel === 'error' ? '?level=error' : ''));
      box.innerHTML = r.logs.map((l) => `<div class="listrow"><span class="dot ${l.level === 'error' ? 'bad' : l.level === 'warn' ? 'warn' : 'good'}"></span><small>${E(fmt(l.at))}</small> · <b>${E(l.source)}</b> · ${E(l.text)}</div>`).join('') || '<div class="empty">Nothing logged.</div>';
    } catch (e) { box.innerHTML = `<p class="notice">${E(e.message)}</p>`; }
  }

  const grab = (form, skipEmptySecrets = true) => {
    const o = {};
    for (const el of form.elements) {
      if (!el.name || el.type === 'submit') continue;
      if (el.type === 'checkbox') { o[el.name] = el.checked ? '1' : '0'; continue; }
      if (el.type === 'password' && skipEmptySecrets && el.value === '') continue;
      o[el.name] = el.value;
    }
    return o;
  };
  const save = (form, done) => async (e) => {
    e.preventDefault();
    try { await call('/api/settings', 'PUT', grab(form)); notify('Saved'); if (done) done(); else integrations(); } catch (er) { notify(er.message); }
  };

  function wire() {
    q('zohoForm').onsubmit = save(q('zohoForm'));
    q('tavForm').onsubmit = save(q('tavForm'));
    q('aiForm').onsubmit = save(q('aiForm'));
    q('ruleForm').onsubmit = save(q('ruleForm'));
    q('exchangeForm').onsubmit = async (e) => {
      e.preventDefault(); const code = q('ig_code').value.trim(); q('zohoOut').innerHTML = '<p class="muted">Exchanging code with Zoho…</p>';
      try {
        const r = await call('/api/integrations/zoho/exchange', 'POST', { code });
        q('ig_code').value = '';
        const t = await call('/api/integrations/zoho/test', 'POST', {});
        notify(r.senderMatched ? 'Zoho authorized' : 'Authorized, but the sender address is not on this mailbox'); return integrations(t);
      } catch (er) { q('zohoOut').innerHTML = `<div class="listrow">❌ ${E(er.message)}</div>`; }
    };
    q('pwForm').onsubmit = async (e) => { e.preventDefault(); try { await call('/api/auth/password', 'POST', grab(e.target, false)); location.href = '/login'; } catch (er) { notify(er.message); } };
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-ig]'); if (!el) return;
    const a = el.dataset.ig, id = el.dataset.id;
    if (a === 'jump') { e.preventDefault(); document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); return; }
    if (a === 'mode') return; // handled on change
    const run = async (outId, path, label) => { const out = q(outId); out.innerHTML = `<p class="muted">${label}…</p>`; try { const r = await call(path, 'POST', {}); out.innerHTML = steps({ ...r, at: Date.now() / 1000 }); } catch (er) { out.innerHTML = `<div class="listrow">❌ ${E(er.message)}</div>`; } };
    try {
      if (a === 'testZoho') { await run('zohoOut', '/api/integrations/zoho/test', 'Testing the Zoho connection'); return; }
      if (a === 'testTav') { await run('tavOut', '/api/integrations/tavily/test', 'Running a 1 credit search'); return; }
      if (a === 'testAi') { await run('aiOut', '/api/integrations/ai/test', 'Contacting the AI provider'); return; }
      if (a === 'loadModels') {
        const r = await call('/api/integrations/ai/models'); q('aiModels').innerHTML = r.models.map((m) => `<option value="${E(m)}">`).join(''); notify(r.models.length + ' models available. Click the Model box to choose one.'); return;
      }
      if (a === 'sendTest') {
        if (!confirm('Send a test email through Zoho to your own address? This is not outreach.')) return;
        q('zohoOut').innerHTML = '<p class="muted">Sending test email…</p>';
        try { const r = await call('/api/integrations/zoho/send-test', 'POST', { to: q('ig_testTo').value }); q('zohoOut').innerHTML = `<div class="listrow">✅ Test email sent to <b>${E(r.to)}</b>. Check that mailbox and your Zoho Sent folder, then click "Sync Inbox and Sent now".</div>`; } catch (er) { q('zohoOut').innerHTML = `<div class="listrow">❌ ${E(er.message)}</div>`; }
        return;
      }
      if (a === 'syncNow') { notify('Syncing…'); const r = await call('/api/mail/sync', 'POST', {}); notify(`Synced ${r.inbox} inbox and ${r.sent} sent messages; ${r.replies} replies handled`); return integrations(); }
      if (a === 'disconnectZoho') { if (confirm('Disconnect Zoho and turn off live sending?')) { await call('/api/integrations/zoho/disconnect', 'POST', {}); return integrations(); } return; }
      if (a === 'pause') { await call('/api/control/pause', 'POST', { paused: id === '1' }); return integrations(); }
      if (a === 'disableSending') { await call('/api/control/disable-sending', 'POST', {}); return integrations(); }
      if (a === 'enableSending') { await call('/api/control/approve-campaign', 'POST', { confirm: q('ig_confirm').value }); notify('Live sending enabled'); return integrations(); }
      if (a === 'runNow') { notify('Running…'); const r = await call('/api/control/run-now', 'POST', {}); notify(`Sent ${r.report.sent}, blocked ${r.report.blocked}${r.report.syncError ? '. Sync failed: ' + r.report.syncError : ''}`); return integrations(); }
      if (a === 'logs') { logLevel = id === 'error' ? 'error' : 'all'; return integrations(); }
      if (a === 'logout') { await call('/api/auth/logout', 'POST', {}); location.href = '/login'; }
    } catch (er) { if (er.message !== 'Signed out') notify(er.message); }
  });

  document.addEventListener('change', async (e) => {
    const el = e.target.closest('[data-ig="mode"]'); if (!el) return;
    try { await call('/api/control/mode', 'POST', { mode: el.dataset.id }); notify('Mode set to ' + el.dataset.id); integrations(); } catch (er) { notify(er.message); integrations(); }
  });

  window.Platform.integrations = integrations;
})();
