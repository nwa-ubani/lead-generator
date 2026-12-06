'use strict';
/* Core for the server-backed tabs: cloud workspace sync, shared helpers and the Autopilot tab
   (discovery, prospects, assistant, sales tracking, do-not-contact list). Other tabs live in
   integrations.js, outreach.js and conversations.js and attach themselves to window.Platform. */
window.Platform = (() => {
  const q = (id) => document.getElementById(id);
  const E = (x) => String(x ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const call = (path, method = 'GET', body) => api(path, method, body);
  const fmt = (ts, tz) => ts ? new Date(ts * 1000).toLocaleString('en-GB', { timeZone: tz || undefined, dateStyle: 'medium', timeStyle: 'short' }) : 'never';
  const pill = (t, warn) => `<span class="pill ${warn ? 'warn' : ''}">${E(t)}</span>`;
  const ok = (good, text) => `<span class="dot ${good ? 'good' : 'bad'}"></span>${E(text)}`;
  const mkbtn = (attr) => (label, act, id = '', cls = 'secondary', extra = '') => `<button type="button" class="${cls}" data-${attr}="${act}" data-id="${E(id)}" ${extra}>${E(label)}</button>`;
  const go = (t) => { tab = t; render(); };
  const recHtml = (r) => {
    if (!r.offer) return `<p class="notice">${E(r.message || 'No recommendation available.')}</p>`;
    const pr = r.pricing, ap = r.approach;
    return `<div class="rec"><div class="sectionhead"><h3>Recommended: ${E(r.offer.name)}</h3>${pill('match ' + r.matchScore + '/100')}</div>
      <p class="tag">${E(r.offer.dealType)} · delivery ${E(r.delivery)} · capacity ${E(r.capacity)} · ${E(r.why.slice(0, 4).join(', '))}</p>
      ${r.alternatives.length ? `<p class="tag">Other matching offers: ${r.alternatives.map((a) => E(a.name) + ' (' + a.score + ')').join(', ')}</p>` : ''}
      <p><b>Pricing</b> ${E(pr.text)}${pr.theirBudget ? `<br><small>Their stated budget ${E(pr.theirBudget)}: ${E(pr.note)}</small>` : ''}</p>
      <p><b>Proof</b> ${r.proof.missing ? 'None on file. Do not cite results until you add real proof to the offer.' : [...r.proof.lines.map(E), ...r.proof.urls.map((u) => `<a href="${E(u)}" target="_blank" rel="noopener noreferrer">${E(u)}</a>`)].join(' · ')}</p>
      <p><b>Approach</b> ${E(ap.angle)}<br><small>${E(ap.channel)}</small></p>
      ${r.warnings.length ? `<p class="notice">${r.warnings.map(E).join('<br>')}</p>` : ''}</div>`;
  };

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

  // ---------- Autopilot tab ----------
  const btn = mkbtn('ap');
  let sub = 'Overview', busy = '';
  const subs = ['Overview', 'Prospects', 'Assistant', 'Sales', 'Suppression'];

  async function autopilot() {
    q('view').innerHTML = `<section class="panel"><h2>Autopilot</h2><p class="muted">Loading…</p></section>`;
    try {
      const d = await call('/api/dashboard');
      window.Platform.dash = d;
      q('view').innerHTML = banner(d) + `<div class="actions" style="margin:12px 0">${subs.map((s) => btn(s, 'sub', s, s === sub ? 'primary' : 'secondary')).join('')}</div><div id="apBody"></div>`;
      await renderSub(d);
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Autopilot</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  function banner(d) {
    const c = d.control, live = c.sendEnabled && !c.paused;
    return `<section class="panel"><div class="sectionhead"><h2>Control centre</h2>${live ? pill('LIVE SENDING ON') : pill(c.paused ? 'PAUSED' : 'Live sending OFF', true)}</div>
    <div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">
      <div class="stat"><small>Mode</small><b style="font-size:20px">${E({ manual: 'Manual approval', batch: 'Semi-automatic', autopilot: 'Autopilot' }[c.mode])}</b><small>${E({ manual: 'Every message approved one by one', batch: 'Approve several at once', autopilot: 'Bounded: strong template drafts only' }[c.mode])}</small></div>
      <div class="stat"><small>Initial emails today</small><b>${d.sentToday.initial} / ${c.initialLimit}</b><small>Pilot maximum ${c.pilotMax} per day</small></div>
      <div class="stat"><small>Search credits today</small><b>${d.search.used} / ${d.search.limit}</b><small>${d.search.configured ? 'Tavily basic searches' : 'Tavily key not set'}</small></div>
      <div class="stat"><small>Mailbox sync</small><b style="font-size:18px">${d.sync.lastOkAt ? fmt(d.sync.lastOkAt, c.tz) : 'never'}</b><small>${d.sync.lastError ? E(d.sync.lastError.slice(0, 90)) : d.zoho.connected ? 'Last successful sync' : 'Zoho not connected'}</small></div>
    </div>
    <p class="muted">${E(d.ai.label)} · Sender ${E(d.zoho.sender)} · ${d.zoho.connected ? 'Zoho connected' : 'Zoho not connected. Open the Integrations tab.'}</p>
    <div class="actions">${btn(c.paused ? 'Resume everything' : 'PAUSE ALL SENDING', 'pause', c.paused ? '0' : '1', c.paused ? 'primary' : 'secondary')}${btn('Run scheduler now', 'runnow')}</div>
    <p class="muted">Messages with pricing, discounts, contract terms or sensitive replies always wait for you. Follow-ups stop when someone replies or opts out, and are blocked if the mailbox cannot be synced first. Change modes and limits under Integrations > Outreach automation.</p></section>`;
  }

  async function renderSub(d) {
    const body = q('apBody'); if (!body) return;
    const c = d.control;
    if (sub === 'Overview') {
      const od = await call('/api/offers'); const offerPicker = pickerHtml(od);
      const p = d.prospects, m = d.messages, n = (o, k) => o[k] || 0;
      body.innerHTML = `<section class="panel"><h2>Where things stand</h2><div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
        ${[['Discovered', n(p, 'discovered')], ['Qualified', n(p, 'qualified')], ['Needs contact', n(p, 'needs_contact')], ['Awaiting approval', n(m, 'pending_approval')], ['Scheduled', n(m, 'scheduled')], ['Contacted', n(p, 'contacted')], ['Replied', n(p, 'replied')], ['Won', n(p, 'won')]].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('')}</div></section>
        <section class="panel" style="margin-top:16px"><h2>Find new opportunities</h2><p class="muted">Runs basic Tavily searches built from each active offer's own search phrases, industries and your markets. Each search uses 1 credit; the daily cap is ${d.search.limit}. Nothing is contacted by discovery.</p>
        ${offerPicker}
        <div class="actions">${btn('Preview searches', 'planPreview')}${btn(busy === 'disc' ? 'Searching…' : 'Run discovery', 'discover', '', 'primary', busy ? 'disabled' : '')}${btn('Research next 4 prospects', 'researchBatch')}</div><div id="discOut"></div></section>
        <section class="panel" style="margin-top:16px"><h2>Live sending</h2>${c.sendEnabled
          ? `<p>Live sending is <b>enabled</b>. Pilot limit: ${c.initialLimit} approved initial emails per day.</p>${btn('Disable live sending', 'disableSending')}`
          : `<p class="notice">Live sending is <b>off</b>. Nothing leaves your mailbox. Review a few drafts first, then approve the first campaign. This switch is yours alone.</p>
             <div class="field"><label for="campConfirm">Type APPROVE FIRST CAMPAIGN to enable live sending</label><input id="campConfirm" autocomplete="off"></div>${btn('Approve first campaign', 'approveCampaign', '', 'primary')}`}</section>`;
    } else if (sub === 'Prospects') {
      const r = await call('/api/prospects');
      body.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Ranked prospects</h2>${btn('+ Add manually', 'addProspect')}</div><p class="muted">Ranked by relevance, buying intent, budget evidence, timing, decision-maker authority and contact route. Facts come from the source page; assumptions are labelled.</p>
        ${r.prospects.map(prospectCard).join('') || '<div class="empty">No prospects yet. Run discovery from the Overview section.</div>'}</section>`;
    } else if (sub === 'Assistant') {
      const ps = (await call('/api/prospects')).prospects;
      body.innerHTML = `<section class="panel"><h2>Sales assistant</h2><p class="muted">${E(d.ai.label)}. Drafts only: you review and send. Prices, discounts, terms and payment requests always need your own numbers.</p>
        <form id="assistForm"><div class="two"><div class="field"><label>Task</label><select name="kind">${[['reply', 'Reply to a customer'], ['objection', 'Handle an objection'], ['negotiation', 'Negotiation'], ['quotation', 'Quotation'], ['followup', 'Follow-up'], ['payment', 'Payment reminder'], ['repeat', 'Repeat purchase']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select></div>
        <div class="field"><label>Prospect (optional)</label><select name="prospect_id"><option value="">None</option>${ps.map((p) => `<option value="${p.id}">${E(p.company)}</option>`).join('')}</select></div></div>
        <div class="field"><label>Their message (treated as untrusted text)</label><textarea name="inbound" rows="5"></textarea></div>
        <div class="field"><label>Your notes (facts, scope, price you decided)</label><textarea name="notes" rows="3"></textarea></div><button class="primary" type="submit">Draft</button></form><div id="assistRec"></div><div id="assistOut"></div></section>`;
      q('assistForm').elements.prospect_id.onchange = async (e) => { const v = e.target.value; q('assistRec').innerHTML = v ? '<p class="muted">Loading recommendation…</p>' : ''; if (v) try { q('assistRec').innerHTML = recHtml(await call(`/api/prospects/${v}/recommendation`)); } catch (er) { q('assistRec').innerHTML = `<p class="notice">${E(er.message)}</p>`; } };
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
      q('supForm').onsubmit = async (e) => { e.preventDefault(); try { await call('/api/suppressions', 'POST', Object.fromEntries(new FormData(e.target))); notify('Added'); autopilot(); } catch (er) { notify(er.message); } };
    }
  }

  const STRAT = [['balanced', 'Balanced: spread searches across active offers'], ['immediate_cash', 'Immediate cash: favour short one-off projects with stated budgets'], ['long_term', 'Long-term contracts: favour retainers and ongoing work']];
  function pickerHtml(od) {
    const act = od.offers.filter((o) => o.status === 'active');
    if (!od.offers.length) return `<p class="notice">No offers yet, so discovery uses the services list in your business profile. Create offers in the <b>Offers</b> tab for per-offer searches.</p>`;
    if (!act.length) return `<p class="notice">All offers are paused. Activate at least one in the Offers tab.</p>`;
    return `<div class="field"><label for="discStrategy">Goal for this run</label><select id="discStrategy">${STRAT.map(([v, l]) => `<option value="${v}" ${v === od.strategy ? 'selected' : ''}>${E(l)}</option>`).join('')}</select></div>
      <div id="offerPick">${act.map((o) => `<label class="radio"><input type="checkbox" data-offer="${o.id}" checked> <b>${E(o.name)}</b> ${pill(({ one_off: 'one-off', retainer: 'retainer', either: 'either' })[o.dealType])}
        <span style="float:right"><label><input type="checkbox" data-prio="${o.id}"> Prioritise</label></span><br><small>${E(o.searchPhrases.slice(0, 3).join(', '))}</small></label>`).join('')}</div>`;
  }
  const pickValues = () => ({
    offer_ids: [...document.querySelectorAll('[data-offer]:checked')].map((x) => Number(x.dataset.offer)),
    prioritize_ids: [...document.querySelectorAll('[data-prio]:checked')].map((x) => Number(x.dataset.prio)),
    strategy: q('discStrategy')?.value,
  });

  function prospectCard(p) {
    const b = p.score_breakdown || {};
    const dis = ['replied', 'declined', 'bounced', 'unsubscribed', 'duplicate', 'rejected', 'won', 'lost'].includes(p.status);
    return `<article class="lead"><div class="sectionhead"><h3>${E(p.company)}</h3>${pill(p.status, dis)} ${pill(p.score + '/100')}</div>
      <div class="scorebar"><i style="width:${p.score}%"></i></div>
      <p class="tag">${p.offer_name ? 'Offer: <b>' + E(p.offer_name) + '</b> · ' : ''}${E(p.segment || 'segment unknown')} · ${E(p.country || 'country unknown')} · availability: ${E((p.availability || '').replace('_', ' '))} · dated ${E(p.published_at || 'unknown')}${p.priority_score !== p.score ? ' · priority ' + p.priority_score : ''}</p>
      ${(p.offer_match || []).length > 1 ? `<p class="tag">Also matches: ${p.offer_match.filter((m) => m.name !== p.offer_name).map((m) => E(m.name) + ' (' + m.score + ')').join(', ')}</p>` : ''}
      <p>${E((p.evidence || '').slice(0, 260))}</p>
      <p><a href="${E(p.source_url)}" target="_blank" rel="noopener noreferrer">Original source ↗</a> ${p.contact_email ? `· contact <b>${E(p.contact_email)}</b> (<a href="${E(p.contact_source_url)}" target="_blank" rel="noopener noreferrer">where found ↗</a>)` : '· no verified contact yet'}</p>
      <details><summary>Verified facts, assumptions and score</summary>
        <p><b>Verified from source</b></p>${(p.facts || []).map((f) => `<div class="listrow">${E(f.claim)} <a href="${E(f.source)}" target="_blank" rel="noopener noreferrer">↗</a></div>`).join('')}
        <p><b>Assumptions (not verified)</b></p>${(p.assumptions || []).map((f) => `<div class="listrow">${E(f.claim)} <small>${E(f.basis)}</small></div>`).join('')}
        <p><b>Score</b></p>${Object.entries(b).map(([k, v]) => `<div class="listrow">${E(k)}: ${v.points}/${v.max} <small>${E(v.why)}</small></div>`).join('')}
        ${p.review_note ? `<p class="notice">${E(p.review_note)}</p>` : ''}${p.analysis ? `<p><b>Assistant view</b> (${E(p.analysis.by)}): ${E((p.analysis.problems || []).join('; '))}. Offer: ${E(p.analysis.offer)}</p>` : ''}</details>
      <div id="rec${p.id}"></div>
      <div class="actions">${btn('Sales recommendation', 'recommend', p.id)}${dis ? '' : btn('Research contact', 'research', p.id) + (p.contact_email ? btn('Draft outreach', 'draft', p.id, 'primary') : '') + btn('Reject', 'reject', p.id)}</div></article>`;
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-ap]'); if (!el) return;
    const a = el.dataset.ap, id = el.dataset.id;
    try {
      if (a === 'sub') { sub = id; return autopilot(); }
      if (a === 'pause') { await call('/api/control/pause', 'POST', { paused: id === '1' }); return autopilot(); }
      if (a === 'runnow') { notify('Running…'); const r = await call('/api/control/run-now', 'POST', {}); notify(`Sent ${r.report.sent}, blocked ${r.report.blocked}${r.report.syncError ? '. Sync failed: ' + r.report.syncError : ''}`); return autopilot(); }
      if (a === 'discover') {
        busy = 'disc'; q('discOut').innerHTML = '<p class="muted">Searching…</p>';
        try {
          const r = await call('/api/discovery/run', 'POST', pickValues());
          q('discOut').innerHTML = `<div class="listrow">Used ${r.creditsUsed} credits (${r.creditsToday}/${r.creditLimit} today). ${r.resultsSeen} results, ${r.created} new prospects, ${r.merged} merged into existing businesses. ${r.stoppedEarly ? '<b>' + E(r.stoppedEarly) + '</b>' : ''}<br>
            ${r.offers.map((o) => `<small><b>${E(o.name)}</b>: ${o.credits} searches${o.prioritized ? ' (prioritised)' : ''}, ${o.created} new prospects</small>`).join('<br>')}
            <br><small>Skipped: ${E(Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none')}</small></div>`;
        }
        finally { busy = ''; }
        return;
      }
      if (a === 'planPreview') {
        const r = await call('/api/discovery/preview', 'POST', pickValues());
        q('discOut').innerHTML = !r.usingOffers ? `<p class="notice">${E(r.note)}</p>` : `<div class="listrow"><b>Planned: ${r.credits} search(es), no credits used yet.</b><br>${r.offers.map((o) => `<small><b>${E(o.name)}</b> (${o.credits}${o.prioritized ? ', prioritised' : ''}): ${o.queries.map(E).join(' | ')}</small>`).join('<br>')}</div>`; return;
      }
      if (a === 'recommend') { const box = q('rec' + id); if (box.innerHTML) { box.innerHTML = ''; return; } box.innerHTML = '<p class="muted">Loading…</p>'; box.innerHTML = recHtml(await call(`/api/prospects/${id}/recommendation`)); return; }
      if (a === 'researchBatch') { const ps = (await call('/api/prospects?status=discovered')).prospects.slice(0, 4); let n = 0; for (const p of ps) { try { await call(`/api/prospects/${p.id}/research`, 'POST', {}); n++; } catch (er) { notify(er.message); } } notify(`Researched ${n} prospects`); sub = 'Prospects'; return autopilot(); }
      if (a === 'approveCampaign') { await call('/api/control/approve-campaign', 'POST', { confirm: q('campConfirm').value }); notify('Live sending enabled'); return autopilot(); }
      if (a === 'disableSending') { await call('/api/control/disable-sending', 'POST', {}); return autopilot(); }
      if (a === 'research') { notify('Researching…'); const r = await call(`/api/prospects/${id}/research`, 'POST', {}); notify(r.notes.join(' ') || 'Updated'); return autopilot(); }
      if (a === 'draft') { await call(`/api/prospects/${id}/draft`, 'POST', { step: 'initial' }); notify('Draft added to the Outreach approval queue'); return go('Outreach'); }
      if (a === 'reject') { await call(`/api/prospects/${id}`, 'PATCH', { status: 'rejected' }); return autopilot(); }
      if (a === 'addProspect') return addProspectDialog();
      if (a === 'unsuppress') { if (!confirm('Remove this contact from the do-not-contact list?')) return; try { await call('/api/suppressions?value=' + encodeURIComponent(id), 'DELETE'); } catch (er) { if (/confirm=REMOVE/.test(er.message) && confirm('This contact asked not to be contacted or bounced. Remove anyway?')) await call('/api/suppressions?confirm=REMOVE&value=' + encodeURIComponent(id), 'DELETE'); else throw er; } return autopilot(); }
    } catch (er) { if (er.message !== 'Signed out') notify(er.message); }
  });

  document.addEventListener('submit', async (e) => {
    const f = e.target;
    if (f.dataset?.sale) { e.preventDefault(); try { await call(`/api/prospects/${f.dataset.sale}/sales`, 'POST', Object.fromEntries(new FormData(f))); notify('Recorded'); autopilot(); } catch (er) { notify(er.message); } }
  });

  function addProspectDialog() {
    const o = {};
    for (const [k, l] of [['company', 'Company'], ['source_url', 'Original source URL'], ['evidence', 'Evidence of the need (quote from the source)'], ['contact_email', 'Public business email (optional)'], ['contact_source_url', 'Public page where you found that email'], ['contact_name', 'Contact name (optional)'], ['contact_role', 'Role (optional)']]) o[k] = (prompt(l) || '').trim();
    if (!o.company || !o.source_url || !o.evidence) return notify('Company, source and evidence are required');
    call('/api/prospects', 'POST', o).then(() => { notify('Added'); autopilot(); }).catch((er) => notify(er.message));
  }

  const lo = document.getElementById('logout'); if (lo) lo.onclick = async () => { await call('/api/auth/logout', 'POST', {}); location.href = '/login'; };
  return { autopilot, loadWorkspace, queueSave, h: { q, E, call, fmt, pill, ok, mkbtn, go, recHtml } };
})();
