'use strict';
/* Server-backed platform tabs: Autopilot (discovery, approvals, calendar, inbox) and Integrations (settings). */
window.Platform = (() => {
  const q = (id) => document.getElementById(id);
  const E = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const call = (path, method = 'GET', body) => api(path, method, body);
  const fmt = (ts, tz) => ts ? new Date(ts * 1000).toLocaleString('en-GB', { timeZone: tz || undefined, dateStyle: 'medium', timeStyle: 'short' }) : '';
  const btn = (label, act, id = '', cls = 'secondary', extra = '') => `<button type="button" class="${cls}" data-ap="${act}" data-id="${E(id)}" ${extra}>${E(label)}</button>`;
  const pill = (t, warn) => `<span class="pill ${warn ? 'warn' : ''}">${E(t)}</span>`;

  // ---------- cloud workspace sync ----------
  let version = 0, timer = 0, conflict = false;
  async function loadWorkspace(local) {
    const r = await call('/api/workspace');
    version = r.version || 0;
    if (r.data) return r.data;
    const has = (local.leads && local.leads.length) || (local.profile && (local.profile.offer || local.profile.business));
    if (has) { const s = await call('/api/workspace', 'PUT', { data: local, force: true }); version = s.version; }
    return null;
  }
  function queueSave(state) {
    if (conflict) return;
    clearTimeout(timer);
    timer = setTimeout(async () => {
      try { const s = await call('/api/workspace', 'PUT', { data: state, version }); version = s.version; }
      catch (e) {
        if (/changed in another session/.test(e.message)) { conflict = true; notify('Workspace changed elsewhere. Reload the page to continue; local edits were not saved.'); }
        else if (e.message !== 'Signed out') notify('Cloud save failed: ' + e.message);
      }
    }, 1200);
  }

  // ---------- Autopilot ----------
  let sub = 'Overview';
  const subs = ['Overview', 'Prospects', 'Approval queue', 'Calendar', 'Mailbox', 'Assistant', 'Sales', 'Suppression', 'Activity'];
  let cache = {};
  let busy = '';

  async function autopilot() {
    q('view').innerHTML = `<section class="panel"><h2>Autopilot</h2><p class="muted">Loading…</p></section>`;
    try {
      const d = await call('/api/dashboard');
      cache.dash = d;
      const nav = `<div class="actions" style="margin:12px 0">${subs.map((s) => btn(s, 'sub', s, s === sub ? 'primary' : 'secondary')).join('')}</div>`;
      q('view').innerHTML = banner(d) + nav + `<div id="apBody"></div>`;
      await renderSub();
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Autopilot</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  function banner(d) {
    const c = d.control;
    const live = c.sendEnabled && !c.paused;
    return `<section class="panel"><div class="sectionhead"><h2>Control centre</h2>${live ? pill('LIVE SENDING ON') : pill(c.paused ? 'PAUSED' : 'Live sending OFF', true)}</div>
    <div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      <div class="stat"><small>Mode</small><b style="font-size:20px">${E(c.mode)}</b><small>${E({ manual: 'Every message approved one by one', batch: 'Approve several at once', autopilot: 'Bounded: strong template drafts only' }[c.mode])}</small></div>
      <div class="stat"><small>Initial emails today</small><b>${d.sentToday.initial} / ${c.initialLimit}</b><small>Pilot maximum ${c.pilotMax} per day</small></div>
      <div class="stat"><small>Search credits today</small><b>${d.search.used} / ${d.search.limit}</b><small>${d.search.configured ? 'Tavily basic searches' : 'Tavily key not set'}</small></div>
      <div class="stat"><small>Mailbox sync</small><b style="font-size:18px">${d.sync.lastOkAt ? fmt(d.sync.lastOkAt, c.tz) : 'never'}</b><small>${d.sync.lastError ? E(d.sync.lastError.slice(0, 90)) : d.zoho.connected ? 'Last successful sync' : 'Zoho not connected'}</small></div>
    </div>
    <p class="muted">${E(d.ai.label)} · Sender ${E(d.zoho.sender)} · ${d.zoho.connected ? 'Zoho connected' : 'Zoho not connected'}</p>
    <div class="actions">
      ${btn(c.paused ? 'Resume everything' : 'PAUSE ALL SENDING', 'pause', c.paused ? '0' : '1', c.paused ? 'primary' : 'secondary')}
      ${btn('Run scheduler now', 'runnow')}
      ${['manual', 'batch', 'autopilot'].map((m) => btn('Mode: ' + m, 'mode', m, c.mode === m ? 'primary' : 'secondary')).join('')}
    </div>
    <p class="muted">Messages that include pricing, discounts, contract terms or sensitive replies always wait for you. Follow-ups stop the moment someone replies or opts out, and are blocked if the mailbox cannot be synced first.</p></section>`;
  }

  async function renderSub() {
    const body = q('apBody'); if (!body) return;
    const d = cache.dash, c = d.control;
    if (sub === 'Overview') {
      const p = d.prospects, m = d.messages;
      const n = (o, k) => o[k] || 0;
      body.innerHTML = `<section class="panel"><h2>Where things stand</h2><div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
        ${[['Discovered', n(p, 'discovered')], ['Qualified', n(p, 'qualified')], ['Needs contact', n(p, 'needs_contact')], ['Awaiting approval', n(m, 'pending_approval')], ['Scheduled', n(m, 'scheduled')], ['Contacted', n(p, 'contacted')], ['Replied', n(p, 'replied')], ['Won', n(p, 'won')]].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('')}</div></section>
        <section class="panel" style="margin-top:16px"><h2>Find new opportunities</h2><p class="muted">Runs basic Tavily searches built from your offer. Each search uses 1 credit; the daily cap is ${d.search.limit}. Nothing is contacted by discovery.</p>
        <div class="actions">${btn(busy === 'disc' ? 'Searching…' : 'Run discovery', 'discover', '', 'primary', busy ? 'disabled' : '')}${btn('Research next 4 prospects', 'researchBatch')}</div><div id="discOut"></div></section>
        <section class="panel" style="margin-top:16px"><h2>Live sending</h2>${c.sendEnabled
          ? `<p>Live sending is <b>enabled</b>. Pilot limit: ${c.initialLimit} approved initial emails per day.</p>${btn('Disable live sending', 'disableSending')}`
          : `<p class="notice">Live sending is <b>off</b>. Nothing leaves your mailbox. Review a few drafts first, then approve the first campaign. This switch is yours alone.</p>
             <div class="field"><label for="campConfirm">Type APPROVE FIRST CAMPAIGN to enable live sending</label><input id="campConfirm" autocomplete="off"></div>${btn('Approve first campaign', 'approveCampaign', '', 'primary')}`}</section>`;
    } else if (sub === 'Prospects') {
      const r = await call('/api/prospects'); cache.prospects = r.prospects;
      body.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Ranked prospects</h2>${btn('+ Add manually', 'addProspect')}</div><p class="muted">Ranked by relevance, buying intent, budget evidence, timing, decision-maker authority and contact route. Facts come from the source page; assumptions are labelled.</p>
        ${r.prospects.map(prospectCard).join('') || '<div class="empty">No prospects yet. Run discovery from the Overview tab.</div>'}</section>`;
    } else if (sub === 'Approval queue') {
      const r = await call('/api/messages?status=pending_approval'); cache.queue = r.messages;
      body.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Approval queue</h2>${c.mode !== 'manual' ? btn('Approve all selected', 'approveSelected', '', 'primary') : ''}</div>
        <p class="muted">Nothing here is sent until you approve it. Edit freely. Approved messages are scheduled into the recipient's local business hours.</p>
        ${r.messages.map(queueCard).join('') || '<div class="empty">No drafts waiting. Create a draft from a qualified prospect.</div>'}</section>`;
    } else if (sub === 'Calendar') {
      const r = await call('/api/calendar');
      body.innerHTML = `<section class="panel"><h2>Sending calendar</h2><p class="muted">Times shown in ${E(r.tz)}. Window: ${r.window.startHour}:00 to ${r.window.endHour}:00 Monday to Friday in each recipient's time zone. Initial limit ${r.initialLimit} per day. Sent today: ${r.today.initial} initial, ${r.today.followup} follow-up.</p>
        <h3 style="margin:14px 0 6px">Scheduled</h3>${r.scheduled.map((x) => `<div class="listrow"><b>${E(fmt(x.scheduled_at, r.tz))}</b> · ${E(x.company)} · ${E(x.kind)} ${x.sequence_no || ''} · ${E(x.subject)} ${btn('Cancel', 'cancelMsg', x.id)}</div>`).join('') || '<div class="empty">Nothing scheduled.</div>'}
        <h3 style="margin:14px 0 6px">Sent in the last 14 days</h3>${r.sent.map((x) => `<div class="listrow">${E(fmt(x.sent_at, r.tz))} · ${E(x.company)} · ${E(x.kind)} · ${E(x.subject)}</div>`).join('') || '<div class="empty">Nothing sent yet.</div>'}</section>`;
    } else if (sub === 'Mailbox') {
      const [ev, ms] = await Promise.all([call('/api/mail/events'), call('/api/messages')]);
      body.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Zoho mailbox sync</h2>${btn('Sync Inbox and Sent now', 'syncNow', '', 'primary')}</div>
        <p class="muted">${ev.sync.lastOkAt ? 'Last successful sync ' + fmt(ev.sync.lastOkAt, c.tz) : 'No successful sync yet.'} ${ev.sync.lastError ? '<b>Last error:</b> ' + E(ev.sync.lastError) : ''}</p>
        ${ev.events.map((e) => `<div class="listrow">${pill(e.folder)} ${e.classification ? pill(e.classification, ['bounce', 'unsubscribe', 'decline'].includes(e.classification)) : ''} <b>${E(e.folder === 'inbox' ? e.from_addr : e.to_addr)}</b> · ${E(e.subject)} <small>${E(fmt(e.occurred_at, c.tz))}</small><br><small>${E(e.snippet.slice(0, 200))}</small></div>`).join('') || '<div class="empty">No mail synced yet.</div>'}</section>
        <section class="panel" style="margin-top:16px"><h2>Message history</h2>${ms.messages.map((m) => `<div class="listrow">${pill(m.status, ['blocked', 'failed', 'uncertain'].includes(m.status))} ${E(m.company)} · ${E(m.kind)} · ${E(m.subject)} <small>${E(m.error || '')}</small></div>`).join('') || '<div class="empty">No messages yet.</div>'}</section>`;
    } else if (sub === 'Assistant') {
      const ps = (await call('/api/prospects')).prospects;
      body.innerHTML = `<section class="panel"><h2>Sales assistant</h2><p class="muted">${E(d.ai.label)}. Drafts only: you review and send. Prices, discounts, terms and payment requests always need your own numbers.</p>
        <form id="assistForm"><div class="two"><div class="field"><label>Task</label><select name="kind">${[['reply', 'Reply to a customer'], ['objection', 'Handle an objection'], ['negotiation', 'Negotiation'], ['quotation', 'Quotation'], ['followup', 'Follow-up'], ['payment', 'Payment reminder'], ['repeat', 'Repeat purchase']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
        <div class="field"><label>Prospect (optional)</label><select name="prospect_id"><option value="">None</option>${ps.map((p) => `<option value="${p.id}">${E(p.company)}</option>`).join('')}</select></div></div>
        <div class="field"><label>Their message (treated as untrusted text)</label><textarea name="inbound" rows="5"></textarea></div>
        <div class="field"><label>Your notes (facts, scope, price you decided)</label><textarea name="notes" rows="3"></textarea></div><button class="primary" type="submit">Draft</button></form><div id="assistOut"></div></section>`;
      q('assistForm').onsubmit = async (e) => {
        e.preventDefault(); const o = Object.fromEntries(new FormData(e.target));
        q('assistOut').innerHTML = '<p class="muted">Drafting…</p>';
        try {
          const r = await call('/api/assist', 'POST', { ...o, prospect_id: o.prospect_id ? Number(o.prospect_id) : undefined });
          q('assistOut').innerHTML = `<div class="listrow">${pill(r.by === 'ai' ? 'AI draft' : 'Rule-based template', r.by !== 'ai')} ${r.category ? pill('detected: ' + r.category) : ''} ${r.requires_human ? pill('needs your approval', true) : ''}<br><small>${E(r.notes.join(' '))}</small>${r.reasons.length ? `<p class="notice">Review needed: ${E(r.reasons.join('; '))}</p>` : ''}<pre style="white-space:pre-wrap;font:inherit">${E(r.text)}</pre></div>`;
        } catch (er) { q('assistOut').innerHTML = `<p class="notice">${E(er.message)}</p>`; }
      };
    } else if (sub === 'Sales') {
      const ps = (await call('/api/prospects')).prospects.filter((p) => ['contacted', 'replied', 'in_conversation', 'quote_sent', 'won'].includes(p.status) || p.quote_amount > 0);
      body.innerHTML = `<section class="panel"><h2>Sales tracking</h2><p class="muted">Record real events only. Payments are entered by you once cleared in your own account; nothing is inferred from email.</p>
        <div class="stats" style="grid-template-columns:repeat(2,1fr)"><div class="stat"><small>Quoted</small><b>${(d.sales.quoted || 0).toLocaleString()}</b></div><div class="stat"><small>Cash received</small><b>${(d.sales.paid || 0).toLocaleString()}</b></div></div>
        ${ps.map((p) => `<article class="lead"><div class="sectionhead"><h3>${E(p.company)}</h3>${pill(p.status)}</div><p class="tag">Quote ${p.quote_amount} ${E(p.currency)} · Paid ${p.paid_amount}</p>
          <form data-sale="${p.id}" class="two"><select name="type">${['quote', 'accepted', 'payment', 'won', 'lost', 'note'].map((t) => `<option>${t}</option>`).join('')}</select><input name="amount" type="number" min="0" step="0.01" placeholder="Amount"><select name="currency">${['USD', 'NGN', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD'].map((cu) => `<option ${cu === p.currency ? 'selected' : ''}>${cu}</option>`).join('')}</select><input name="note" placeholder="Note"><button class="secondary">Record</button></form></article>`).join('') || '<div class="empty">No active deals yet.</div>'}</section>`;
    } else if (sub === 'Suppression') {
      const r = await call('/api/suppressions');
      body.innerHTML = `<section class="panel"><h2>Do-not-contact list</h2><p class="muted">Added automatically when someone replies, declines, bounces or unsubscribes. No automated message can reach these contacts.</p>
        <form id="supForm" class="two"><input name="value" placeholder="name@company.com or @company.com" required><button class="secondary">Add</button></form>
        ${r.suppressions.map((s) => `<div class="listrow"><b>${E(s.value)}</b> ${pill(s.reason, s.reason !== 'manual')} <small>${E(fmt(s.created_at, c.tz))}</small> ${btn('Remove', 'unsuppress', s.value)}</div>`).join('') || '<div class="empty">Empty.</div>'}</section>`;
      q('supForm').onsubmit = async (e) => { e.preventDefault(); try { await call('/api/suppressions', 'POST', Object.fromEntries(new FormData(e.target))); notify('Added'); renderSub(); } catch (er) { notify(er.message); } };
    } else if (sub === 'Activity') {
      const r = await call('/api/audit');
      body.innerHTML = `<section class="panel"><h2>Activity log</h2>${r.log.map((l) => `<div class="listrow"><small>${E(fmt(l.at, c.tz))}</small> · <b>${E(l.event)}</b> · ${E(l.detail)} <small>(${E(l.actor)})</small></div>`).join('')}</section>`;
    }
  }

  function prospectCard(p) {
    const b = p.score_breakdown || {};
    const dis = ['replied', 'declined', 'bounced', 'unsubscribed', 'duplicate', 'rejected', 'won', 'lost'].includes(p.status);
    return `<article class="lead"><div class="sectionhead"><h3>${E(p.company)}</h3>${pill(p.status, dis)} ${pill(p.score + '/100')}</div>
      <div class="scorebar"><i style="width:${p.score}%"></i></div>
      <p class="tag">${E(p.segment || 'segment unknown')} · ${E(p.country || 'country unknown')} · availability: ${E((p.availability || '').replace('_', ' '))} · dated ${E(p.published_at || 'unknown')}</p>
      <p>${E((p.evidence || '').slice(0, 260))}</p>
      <p><a href="${E(p.source_url)}" target="_blank" rel="noopener noreferrer">Original source ↗</a> ${p.contact_email ? `· contact <b>${E(p.contact_email)}</b> (<a href="${E(p.contact_source_url)}" target="_blank" rel="noopener noreferrer">where found ↗</a>)` : '· no verified contact yet'}</p>
      <details><summary>Verified facts, assumptions and score</summary>
        <p><b>Verified from source</b></p>${(p.facts || []).map((f) => `<div class="listrow">${E(f.claim)} <a href="${E(f.source)}" target="_blank" rel="noopener noreferrer">↗</a></div>`).join('')}
        <p><b>Assumptions (not verified)</b></p>${(p.assumptions || []).map((f) => `<div class="listrow">${E(f.claim)} <small>${E(f.basis)}</small></div>`).join('')}
        <p><b>Score</b></p>${Object.entries(b).map(([k, v]) => `<div class="listrow">${E(k)}: ${v.points}/${v.max} <small>${E(v.why)}</small></div>`).join('')}
        ${p.review_note ? `<p class="notice">${E(p.review_note)}</p>` : ''}${p.analysis ? `<p><b>Assistant view</b> (${E(p.analysis.by)}): ${E((p.analysis.problems || []).join('; '))}. Offer: ${E(p.analysis.offer)}</p>` : ''}</details>
      <div class="actions">${dis ? '' : btn('Research contact', 'research', p.id) + (p.contact_email ? btn('Draft outreach', 'draft', p.id, 'primary') : '') + btn('Reject', 'reject', p.id)}</div></article>`;
  }

  function queueCard(m) {
    return `<article class="lead"><div class="sectionhead"><h3>${E(m.company)} · ${E(m.kind)}${m.sequence_no ? ' ' + m.sequence_no : ''}</h3>${pill(m.drafted_by === 'ai' ? 'AI draft' : m.drafted_by === 'human' ? 'Edited by you' : 'Rule-based template', m.drafted_by === 'rules')}${m.requires_human ? pill('needs confirmation', true) : ''}</div>
      <p class="tag">To ${E(m.to_email)} · recipient time zone ${E(m.timezone)} · score ${m.score}</p>${m.requires_human ? `<p class="notice">Sensitive content: ${E(m.human_reason)}. You must tick the box to approve.</p>` : ''}
      <form data-edit="${m.id}"><div class="field"><label>Subject</label><input name="subject" value="${E(m.subject)}"></div><div class="field"><label>Message</label><textarea name="body" rows="9">${E(m.body)}</textarea></div>
      <div class="actions"><label><input type="checkbox" data-sel="${m.id}"> Select</label>${m.requires_human ? `<label><input type="checkbox" data-sens="${m.id}"> I reviewed the pricing/terms</label>` : ''}<button class="secondary" type="submit">Save edits</button>${btn('Approve and schedule', 'approve', m.id, 'primary')}${btn('Discard', 'cancelMsg', m.id)}</div></form></article>`;
  }

  async function integrations() {
    q('view').innerHTML = `<section class="panel"><h2>Integrations</h2><p class="muted">Loading…</p></section>`;
    try {
      const s = await call('/api/settings');
      const prof = await call('/api/discovery/profile');
      const mk = (k) => s[k] && s[k].set ? `placeholder="${E(s[k].masked)} (saved; leave empty to keep)"` : 'placeholder="Not set"';
      const st = (k) => (s[k] && s[k].set !== undefined ? '' : s[k] || '');
      q('view').innerHTML = `<div class="layout"><div class="stack">
      <section class="panel"><h2>Zoho Mail</h2><p class="muted">Official sender mailbox. Credentials are encrypted on the server and never shown again.</p>
        <form id="zohoForm" autocomplete="off"><div class="field"><label>Client ID</label><input name="zoho_client_id" type="password" ${mk('zoho_client_id')}></div>
        <div class="field"><label>Client Secret</label><input name="zoho_client_secret" type="password" ${mk('zoho_client_secret')}></div>
        <div class="two"><div class="field"><label>Accounts URL (region)</label><input name="zoho_accounts_url" value="${E(st('zoho_accounts_url'))}"></div><div class="field"><label>Mail API URL (region)</label><input name="zoho_mail_url" value="${E(st('zoho_mail_url'))}"></div></div>
        <div class="two"><div class="field"><label>Official sender address</label><input name="sender_address" type="email" value="${E(st('sender_address'))}"></div><div class="field"><label>Optional BCC copy to</label><input name="bcc_address" type="email" value="${E(st('bcc_address'))}"></div></div>
        <button class="primary" type="submit">Save Zoho settings</button></form>
        <hr><h3>Authorize</h3><p class="muted">In the Zoho API console, open your Self Client, choose "Generate Code" with scopes <code>ZohoMail.messages.ALL,ZohoMail.accounts.READ,ZohoMail.folders.READ</code> and a 10 minute duration. Paste the code here straight away.</p>
        <form id="exchangeForm"><div class="field"><label>Temporary authorization code</label><input name="code" type="password" autocomplete="off"></div><button class="primary" type="submit">Exchange code</button> ${btn('Test connection', 'testZoho')} ${s.zoho_connected ? btn('Disconnect', 'disconnectZoho') : ''}</form>
        <p>${s.zoho_connected ? pill('Refresh token stored') : pill('Not authorized', true)}</p><div id="zohoOut"></div></section>
      <section class="panel"><h2>Tavily discovery</h2><form id="tavForm" autocomplete="off"><div class="field"><label>API key</label><input name="tavily_api_key" type="password" ${mk('tavily_api_key')}></div>
        <div class="two"><div class="field"><label>Daily credit limit (pilot maximum 20)</label><input name="tavily_daily_limit" type="number" min="0" max="20" value="${E(st('tavily_daily_limit'))}"></div><div class="field"><label>Credits per discovery run</label><input name="discovery_credit_budget" type="number" min="0" max="20" value="${E(st('discovery_credit_budget'))}"></div></div>
        <label><input type="checkbox" name="auto_discovery" ${s.auto_discovery === '1' ? 'checked' : ''}> Run discovery automatically once a day</label>
        <p class="muted">Basic searches only (1 credit each). Keep pay-as-you-go overage switched off in your Tavily dashboard; this app also stops at the daily cap.</p>
        <button class="primary" type="submit">Save</button> ${btn('Test connection (uses 1 credit)', 'testTavily')}</form><div id="tavOut"></div></section>
      <section class="panel"><h2>AI provider (optional)</h2><form id="aiForm" autocomplete="off"><div class="two"><div class="field"><label>Provider</label><select name="ai_provider">${[['none', 'None (rule-based drafting)'], ['openai', 'OpenAI compatible API'], ['anthropic', 'Anthropic']].map(([v, l]) => `<option value="${v}" ${s.ai_provider === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
        <div class="field"><label>Model name</label><input name="ai_model" value="${E(st('ai_model'))}" placeholder="exact model id from your provider"></div></div>
        <div class="field"><label>Base URL</label><input name="ai_base_url" value="${E(st('ai_base_url'))}"></div><div class="field"><label>API key</label><input name="ai_api_key" type="password" ${mk('ai_api_key')}></div>
        <button class="primary" type="submit">Save</button> ${btn('Test connection', 'testAi')}</form><div id="aiOut"></div></section></div>
      <aside class="stack"><section class="panel"><h2>Pilot business</h2><form id="profForm"><div class="field"><label>Business</label><input name="business" value="${E(prof.business)}"></div><div class="field"><label>Website</label><input name="website" value="${E(prof.website)}"></div>
        ${['services', 'audiences', 'locations', 'excludeDomains', 'excludeTerms'].map((k) => `<div class="field"><label>${E({ services: 'Services', audiences: 'Target customers', locations: 'Locations', excludeDomains: 'Excluded sites', excludeTerms: 'Excluded wording' }[k])} (comma separated)</label><input name="${k}" value="${E(prof[k].join(', '))}"></div>`).join('')}<button class="primary">Save profile</button></form></section>
      <section class="panel"><h2>Sending rules</h2><form id="ruleForm"><div class="two"><div class="field"><label>Owner time zone</label><input name="owner_timezone" value="${E(st('owner_timezone'))}"></div><div class="field"><label>Initial emails per day (max 5 in pilot)</label><input name="daily_initial_limit" type="number" min="0" max="5" value="${E(st('daily_initial_limit'))}"></div>
        <div class="field"><label>Follow-ups per day</label><input name="daily_followup_limit" type="number" min="0" max="20" value="${E(st('daily_followup_limit'))}"></div><div class="field"><label>Days between messages</label><input name="followup_gap_days" type="number" min="3" max="30" value="${E(st('followup_gap_days'))}"></div>
        <div class="field"><label>Max follow-ups (0 to 2)</label><input name="max_followups" type="number" min="0" max="2" value="${E(st('max_followups'))}"></div><div class="field"><label>Send window (recipient hours)</label><div class="two"><input name="send_window_start" type="number" min="0" max="23" value="${E(st('send_window_start'))}"><input name="send_window_end" type="number" min="1" max="24" value="${E(st('send_window_end'))}"></div></div></div>
        <div class="field"><label>Email signature (include your business name; add a postal address if your law requires one)</label><textarea name="email_signature" rows="3">${E(s.email_signature || 'GrowNowNow\nhttps://grownownow.com/retention')}</textarea></div><button class="primary">Save rules</button></form></section>
      <section class="panel"><h2>Account</h2><form id="pwForm"><div class="field"><label>Current password</label><input name="current" type="password" autocomplete="current-password"></div><div class="field"><label>New password (12+ characters)</label><input name="next" type="password" autocomplete="new-password"></div><button class="secondary">Change password</button></form><p></p>${btn('Sign out', 'logout')}</section></aside></div>`;
      const save = (form, extra) => async (e) => {
        e.preventDefault(); const f = new FormData(e.target); const o = {};
        for (const [k, v] of f) { if (String(v) !== '') o[k] = v; }
        for (const el of e.target.querySelectorAll('input[type=checkbox]')) o[el.name] = el.checked ? '1' : '0';
        if (extra) extra(o);
        try { await call('/api/settings', 'PUT', o); notify('Saved'); e.target.querySelectorAll('input[type=password]').forEach((i) => (i.value = '')); integrations(); } catch (er) { notify(er.message); }
      };
      q('zohoForm').onsubmit = save();
      q('tavForm').onsubmit = save();
      q('aiForm').onsubmit = save();
      q('ruleForm').onsubmit = save();
      q('profForm').onsubmit = async (e) => { e.preventDefault(); const o = Object.fromEntries(new FormData(e.target)); for (const k of ['services', 'audiences', 'locations', 'excludeDomains', 'excludeTerms']) o[k] = o[k].split(',').map((x) => x.trim()).filter(Boolean); try { await call('/api/discovery/profile', 'PUT', o); notify('Profile saved'); } catch (er) { notify(er.message); } };
      q('exchangeForm').onsubmit = async (e) => { e.preventDefault(); const code = new FormData(e.target).get('code'); q('zohoOut').innerHTML = '<p class="muted">Exchanging…</p>'; try { const r = await call('/api/integrations/zoho/exchange', 'POST', { code }); e.target.reset(); q('zohoOut').innerHTML = `<p class="notice">Authorized. Mailbox account found. ${r.senderMatched ? 'Sender address matches this mailbox.' : 'Warning: your sender address was not found on this mailbox (' + E(r.addresses.join(', ')) + ').'}</p>`; } catch (er) { q('zohoOut').innerHTML = `<p class="notice">${E(er.message)}</p>`; } };
      q('pwForm').onsubmit = async (e) => { e.preventDefault(); try { await call('/api/auth/password', 'POST', Object.fromEntries(new FormData(e.target))); location.href = '/login'; } catch (er) { notify(er.message); } };
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Integrations</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  function showTest(id, r) {
    const el = q(id); if (!el) return;
    el.innerHTML = r.steps ? r.steps.map((s) => `<div class="listrow">${s.ok ? '✅' : '❌'} <b>${E(s.step)}</b> ${E(s.detail)}</div>`).join('') : `<div class="listrow">${r.ok ? '✅' : '❌'} ${E(r.detail)}</div>`;
  }

  // ---------- actions ----------
  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-ap]'); if (!el) return;
    const a = el.dataset.ap, id = el.dataset.id;
    try {
      if (a === 'sub') { sub = id; return autopilot(); }
      if (a === 'pause') { await call('/api/control/pause', 'POST', { paused: id === '1' }); return autopilot(); }
      if (a === 'mode') { await call('/api/control/mode', 'POST', { mode: id }); return autopilot(); }
      if (a === 'runnow') { notify('Running…'); const r = await call('/api/control/run-now', 'POST', {}); notify(`Sent ${r.report.sent}, blocked ${r.report.blocked}${r.report.syncError ? '. Sync failed: ' + r.report.syncError : ''}`); return autopilot(); }
      if (a === 'discover') {
        busy = 'disc'; q('discOut').innerHTML = '<p class="muted">Searching…</p>';
        try { const r = await call('/api/discovery/run', 'POST', {}); q('discOut').innerHTML = `<div class="listrow">Used ${r.creditsUsed} credits (${r.creditsToday}/${r.creditLimit} today). ${r.resultsSeen} results, ${r.created} new prospects. ${r.stoppedEarly ? '<b>' + E(r.stoppedEarly) + '</b>' : ''}<br><small>Skipped: ${E(Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none')}</small><br><small>Queries: ${E(r.queries.join(' | '))}</small></div>`; }
        finally { busy = ''; }
        return;
      }
      if (a === 'researchBatch') { const ps = (await call('/api/prospects?status=discovered')).prospects.slice(0, 4); let n = 0; for (const p of ps) { try { await call(`/api/prospects/${id || p.id}/research`, 'POST', {}); n++; } catch (er) { notify(er.message); } } notify(`Researched ${n} prospects`); sub = 'Prospects'; return autopilot(); }
      if (a === 'approveCampaign') { await call('/api/control/approve-campaign', 'POST', { confirm: q('campConfirm').value }); notify('Live sending enabled'); return autopilot(); }
      if (a === 'disableSending') { await call('/api/control/disable-sending', 'POST', {}); return autopilot(); }
      if (a === 'research') { notify('Researching…'); const r = await call(`/api/prospects/${id}/research`, 'POST', {}); notify(r.notes.join(' ') || 'Updated'); return renderSub(); }
      if (a === 'draft') { await call(`/api/prospects/${id}/draft`, 'POST', { step: 'initial' }); notify('Draft added to the approval queue'); sub = 'Approval queue'; return autopilot(); }
      if (a === 'reject') { await call(`/api/prospects/${id}`, 'PATCH', { status: 'rejected' }); return renderSub(); }
      if (a === 'addProspect') return addProspectDialog();
      if (a === 'approve') {
        const box = document.querySelector(`[data-sens="${id}"]`); const f = document.querySelector(`[data-edit="${id}"]`);
        await call(`/api/messages/${id}`, 'PATCH', Object.fromEntries(new FormData(f)));
        const r = await call('/api/messages/approve', 'POST', { ids: [Number(id)], confirm_sensitive: !!box?.checked });
        if (!r.results[0].ok) throw Error(r.results[0].error); notify('Scheduled for ' + fmt(r.results[0].scheduled_at)); return renderSub();
      }
      if (a === 'approveSelected') {
        const ids = [...document.querySelectorAll('[data-sel]:checked')].map((x) => Number(x.dataset.sel)); if (!ids.length) return notify('Select messages first');
        const sens = ids.some((i) => document.querySelector(`[data-sens="${i}"]`)?.checked);
        const r = await call('/api/messages/approve', 'POST', { ids, confirm_sensitive: sens }); notify(`${r.results.filter((x) => x.ok).length} scheduled, ${r.results.filter((x) => !x.ok).length} not approved${r.results.find((x) => !x.ok) ? ': ' + r.results.find((x) => !x.ok).error : ''}`); return renderSub();
      }
      if (a === 'cancelMsg') { await call(`/api/messages/${id}/cancel`, 'POST', {}); return renderSub(); }
      if (a === 'syncNow') { const r = await call('/api/mail/sync', 'POST', {}); notify(`Synced ${r.inbox} inbox and ${r.sent} sent messages; ${r.replies} replies handled`); return renderSub(); }
      if (a === 'unsuppress') { if (!confirm('Remove this contact from the do-not-contact list?')) return; try { await call('/api/suppressions?value=' + encodeURIComponent(id), 'DELETE'); } catch (er) { if (/confirm=REMOVE/.test(er.message) && confirm('This contact asked not to be contacted or bounced. Remove anyway?')) await call('/api/suppressions?confirm=REMOVE&value=' + encodeURIComponent(id), 'DELETE'); else throw er; } return renderSub(); }
      if (a === 'testZoho') { showTest('zohoOut', await call('/api/integrations/zoho/test', 'POST', {})); return; }
      if (a === 'testTavily') { showTest('tavOut', await call('/api/integrations/tavily/test', 'POST', {})); return; }
      if (a === 'testAi') { showTest('aiOut', await call('/api/integrations/ai/test', 'POST', {})); return; }
      if (a === 'disconnectZoho') { if (confirm('Disconnect Zoho and turn off live sending?')) { await call('/api/integrations/zoho/disconnect', 'POST', {}); return integrations(); } return; }
      if (a === 'logout') { await call('/api/auth/logout', 'POST', {}); location.href = '/login'; }
    } catch (er) { if (er.message !== 'Signed out') notify(er.message); }
  });

  document.addEventListener('submit', async (e) => {
    const f = e.target;
    if (f.dataset?.edit) { e.preventDefault(); try { await call(`/api/messages/${f.dataset.edit}`, 'PATCH', Object.fromEntries(new FormData(f))); notify('Saved'); } catch (er) { notify(er.message); } }
    if (f.dataset?.sale) { e.preventDefault(); try { await call(`/api/prospects/${f.dataset.sale}/sales`, 'POST', Object.fromEntries(new FormData(f))); notify('Recorded'); autopilot(); } catch (er) { notify(er.message); } }
  });

  function addProspectDialog() {
    const o = {};
    for (const [k, l] of [['company', 'Company'], ['source_url', 'Original source URL'], ['evidence', 'Evidence of the need (quote from the source)'], ['contact_email', 'Public business email (optional)'], ['contact_source_url', 'Public page where you found that email'], ['contact_name', 'Contact name (optional)'], ['contact_role', 'Role (optional)']]) o[k] = (prompt(l) || '').trim();
    if (!o.company || !o.source_url || !o.evidence) return notify('Company, source and evidence are required');
    call('/api/prospects', 'POST', o).then(() => { notify('Added'); renderSub(); }).catch((er) => notify(er.message));
  }

  document.addEventListener('DOMContentLoaded', () => {});
  const lo = document.getElementById('logout'); if (lo) lo.onclick = async () => { await call('/api/auth/logout', 'POST', {}); location.href = '/login'; };
  return { autopilot, integrations, loadWorkspace, queueSave };
})();
