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
  const subs = ['Overview', 'Source radar', 'Source pipeline', 'Funnel', 'Prospects', 'Raw results', 'Recovery', 'Assistant', 'Sales', 'Suppression'];
  let pf = 'all'; // prospect filter
  let rawF = '';
  const QUEUE_Q = { research: '?queue=research', qualified: '?queue=qualified', contactable: '?queue=contactable', outreach_ready: '?queue=outreach_ready', rejected: '?queue=rejected' };

  async function autopilot() {
    q('view').innerHTML = `<section class="panel"><h2>Autopilot</h2><p class="muted">Loading…</p></section>`;
    try {
      const d = await call('/api/dashboard');
      window.Platform.dash = d;
      q('view').innerHTML = banner(d) + `<div class="actions" style="margin:12px 0">${subs.filter(s => !['Source radar','Source pipeline'].includes(s)||d.staging).map((s) => btn(s, 'sub', s, s === sub ? 'primary' : 'secondary')).join('')}</div><div id="apBody"></div>`;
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
      <div class="stat"><small>Mailbox sync</small><b style="font-size:18px">${d.sync.lastOkAt ? fmt(d.sync.lastOkAt, c.tz) : 'never'}</b><small>${d.sync.lastError ? E(d.sync.lastError.slice(0, 90)) : d.zoho.connected ? (d.sync.coverageComplete ? 'History coverage confirmed' : 'History coverage not confirmed; sending blocked') : 'Zoho not connected'}</small></div>
    </div>
    <p class="muted">${E(d.ai.label)} · Sender ${E(d.zoho.sender)} · ${d.zoho.connected ? 'Zoho connected' : 'Zoho not connected. Open the Integrations tab.'}</p>
    <div class="actions">${btn(c.paused ? 'Resume everything' : 'PAUSE ALL SENDING', 'pause', c.paused ? '0' : '1', c.paused ? 'primary' : 'secondary')}${btn('Run scheduler now', 'runnow')}</div>
    <p class="muted">Messages with pricing, discounts, contract terms or sensitive replies always wait for you. Follow-ups stop when someone replies or opts out. All email sends require fresh mailbox coverage. Change modes and limits under Integrations > Outreach automation.</p></section>`;
  }

  async function renderSub(d) {
    const body = q('apBody'); if (!body) return;
    const c = d.control;
    if (sub === 'Overview') {
      const od = await call('/api/offers'); const offerPicker = pickerHtml(od);
      const rd = await call('/api/discovery/readiness'); const modeInfo = rd.modeInfo; const selectedModes = rd.modes;
      const p = d.prospects, m = d.messages, n = (o, k) => o[k] || 0;
      body.innerHTML = `<section class="panel"><h2>Where things stand</h2>${d.staging ? `<p class="notice">Staging: ${d.excludedTestProspects || 0} test prospect(s) excluded from these business totals. Test records remain available for review.</p>` : ''}<div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
        ${[['Discovered', n(p, 'discovered')], ['Qualified', n(p, 'qualified')], ['Needs contact', n(p, 'needs_contact')], ['Awaiting approval', n(m, 'pending_approval')], ['Scheduled', n(m, 'scheduled')], ['Contacted', n(p, 'contacted')], ['Replied', n(p, 'replied')], ['Won', n(p, 'won')]].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${v}</b></div>`).join('')}</div></section>
        <section class="panel" style="margin-top:16px"><h2>Find new opportunities</h2><p class="muted">Six ways to find prospects. <b>Explicit requests</b> and <b>inferred needs</b> are qualified and scored separately: an inferred need is never counted as buying intent and is never auto-approved. Web modes use basic Tavily searches (1 credit each, daily cap ${d.search.limit}). Opportunity recovery reads your own mailbox and uses no credits. Nothing is contacted by discovery.</p>
        <div id="modePick">${modePickerHtml(modeInfo, selectedModes)}</div>
        <div id="readiness"></div>
        ${offerPicker}
        <div class="actions">${btn('Preview searches', 'planPreview')}<button type="button" class="primary" id="runDisc" data-ap="discover">Run discovery</button>${btn('Research next 4 prospects', 'researchBatch')}</div><div id="discOut"></div></section>
        <section class="panel" style="margin-top:16px"><h2>Live sending</h2>${c.sendEnabled
          ? `<p>Live sending is <b>enabled</b>. Pilot limit: ${c.initialLimit} approved initial emails per day.</p>${btn('Disable live sending', 'disableSending')}`
          : `<p class="notice">Live sending is <b>off</b>. Nothing leaves your mailbox. Review a few drafts first, then approve the first campaign. This switch is yours alone.</p>
             <div class="field"><label for="campConfirm">Type APPROVE FIRST CAMPAIGN to enable live sending</label><input id="campConfirm" autocomplete="off"></div>${btn('Approve first campaign', 'approveCampaign', '', 'primary')}`}</section>`;
      refreshReadiness();
    } else if (sub === 'Source radar') {
      const r = await call('/api/source-intake'), st=r.stats;
      const activeOffers=(await call('/api/offers')).offers.filter(o=>o.status==='active');
      const card=(x)=>`<article class="panel" style="margin:12px 0"><div class="sectionhead"><h3>${E(x.buyer)} · ${E(x.title)}</h3>${pill(x.status.replace(/_/g,' '), x.status!=='review_ready')}</div><p><b>${E(x.type.replace(/_/g,' '))}</b> · ${E(x.sourceFamily)} · Reviewed ${E(x.checkedOn)} · Published ${E(x.publishedOn||'unknown')} · Due ${E(x.deadline||'unknown')}</p><p>${E(x.evidence)}</p><p class="muted"><b>Offer:</b> ${E(x.offer||'Not matched')} · ${E(x.fit)}<br>${E(x.fitNotes)}<br><b>Eligibility:</b> ${E(x.eligibility)} · ${E(x.eligibilityNotes)}<br><b>Budget:</b> ${E(x.budget||'Not published')}<br><b>Response route:</b> ${E(x.route.replace(/_/g,' '))} · ${E(x.contact||'None')}<br>${E(x.contactEvidence)}</p><p class="notice">${E(x.reason)} ${E(x.notes)}</p><a href="${E(x.url)}" target="_blank" rel="noopener noreferrer">Review original source ↗</a> <button type="button" class="secondary" data-source-edit="${E(x.id)}">Edit evidence</button></article>`;
      const example={url:'https://buyer.example/rfp',reference:'RFP-123',buyer:'Example buyer',title:'Marketing contract',type:'procurement',source:'original',checkedOn:new Date().toISOString().slice(0,10),publishedOn:'',deadline:'',availability:'unknown',evidence:'Evidence from the original source',offer:'',fit:'unknown',fitNotes:'',eligibility:'unknown',eligibilityNotes:'',route:'none',contact:'',contactEvidence:'',budget:'',sourceFamily:'Buyer procurement page',notes:''};
      const fields=`<div class="two">${[['Buyer','buyer'],['Opportunity title','title'],['Reference (optional)','reference'],['Original public HTTPS URL','url'],['Review date','checkedOn','date'],['Publication date (for undated direct posts)','publishedOn','date'],['Deadline (date)','deadline','date'],['Offer','offer'],['Budget as published','budget'],['Source family','sourceFamily'],['Published email, form or invited DM link','contact']].map(([label,name,type])=>`<div class="field"><label>${label}</label><input name="${name}" ${name==='offer'?'list="sourceOffers"':''} type="${type||'text'}" ${['buyer','title','url','checkedOn'].includes(name)?'required':''} ${name==='checkedOn'?'value="'+example.checkedOn+'"':''}></div>`).join('')}${[['Request type','type',['procurement','buyer_request','agency_contract','staff_job','other','problem_signal','warm_conversation']],['Source type','source',['original','authorized_repost','aggregator','unknown']],['Availability','availability',['unknown','open','closed']],['Scope fit','fit',['unknown','confirmed','partial','none']],['Eligibility','eligibility',['unknown','confirmed','excluded']],['Response route','route',['none','published_email','public_form','published_dm','paid_marketplace']]].map(([label,name,opts])=>`<div class="field"><label>${label}</label><select name="${name}">${opts.map(v=>`<option value="${v}">${v.replace(/_/g,' ')}</option>`).join('')}</select></div>`).join('')}</div>${[['Evidence (public source or concise owner-confirmed conversation summary)','evidence'],['Scope proof / gaps','fitNotes'],['Eligibility proof / gaps','eligibilityNotes'],['Contact route evidence','contactEvidence'],['Notes / blockers','notes']].map(([label,name])=>`<div class="field"><label>${label}</label><textarea name="${name}" rows="2" ${name==='evidence'?'required':''}></textarea></div>`).join('')}`;
      body.innerHTML = `<section class="panel"><h2>Direct-source radar</h2><p class="notice">Staging only · 0 Tavily credits · Original evidence is reviewed here. Matching, eligible and current requests with a permitted response route automatically appear in Source pipeline if one active offer matches exactly. Nothing is sent or added to live outreach. ${btn('Open source pipeline','sub','Source pipeline')}</p><div class="stats">${[['All reviewed records',st.reviewed],['Problem signals',st.problemSignals||0],['Warm conversations',st.warmConversations||0],['Distinct buyers',st.uniqueBuyers],['Open source evidence',st.open],['Open + public route (all)',st.reachable],['Potential, not qualified',st.potential],['Ready for manual review',st.reviewReady],['Rejected / blocked',st.rejected+st.blocked]].map(([k,v])=>`<div class="stat"><small>${E(k)}</small><b>${v}</b></div>`).join('')}</div><h3>Yield by source</h3>${r.bySource.map(x=>`<div class="listrow">${E(x.name)} · ${x.reviewed} reviewed · ${x.open} open · ${x.reviewReady} review-ready</div>`).join('')||'<p class="muted">No reviewed sources yet.</p>'}</section><section class="panel" style="margin:16px 0"><h3>Add or update a request, problem signal or warm conversation</h3><form id="sourceSingle">${fields}<datalist id="sourceOffers">${activeOffers.map(o=>'<option value="'+E(o.name)+'"></option>').join('')}</datalist><button class="primary">Save review evidence</button></form><details style="margin-top:16px"><summary>Import 1–30 reviewed records (JSON)</summary><form id="sourceBatch"><p class="muted">Paste reviewer-checked evidence; matching URL and reference updates the existing record. No searches, enrichment or sending.</p><textarea name="records" rows="8" placeholder="${E(JSON.stringify([example],null,2))}" required></textarea><button class="secondary">Import reviewed records</button></form></details></section>${r.records.map(card).join('')||'<div class="empty">Add a buyer request from its original site to begin.</div>'}`;
      const save=async(records)=>{try{const o=await call('/api/source-intake','POST',{records});notify('Saved '+o.imported+' unique source review(s). No credits used.');autopilot()}catch(e){notify(e.message)}};
      q('sourceSingle').onsubmit=e=>{e.preventDefault(); save([Object.fromEntries(new FormData(e.target))]);};
      body.querySelectorAll('[data-source-edit]').forEach(b=>b.onclick=()=>{const x=r.records.find(v=>v.id===b.dataset.sourceEdit);if(!x)return;const form=q('sourceSingle');for(const el of form.elements){if(el.name)el.value=x[el.name]??'';}form.scrollIntoView({behavior:'smooth'});});
      q('sourceBatch').onsubmit=e=>{e.preventDefault();try{save(JSON.parse(new FormData(e.target).get('records')))}catch(e){notify('Invalid JSON: '+e.message)}};
    } else if (sub === 'Source pipeline') {
      await renderSourcePipeline(body);
    } else if (sub === 'Prospects') {
      const q2 = QUEUE_Q[pf] || { all: '', explicit: '?track=explicit', partnership: '?mode=partnership', inferred: '?track=inferred', recovery: '?track=recovery' }[pf] || '';
      const r = await call('/api/prospects' + q2);
      const FILTERS = [['all', 'All'], ['research', 'Research queue'], ['qualified', 'Qualified'], ['contactable', 'Contactable'], ['outreach_ready', 'Outreach ready'], ['rejected', 'Rejected'], ['explicit', 'Explicit buying intent'], ['partnership', 'Partnerships'], ['inferred', 'Inferred needs'], ['recovery', 'Recovered conversations']];
      body.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Prospects</h2>${btn('+ Add manually', 'addProspect')}</div>
        <div class="actions" style="margin:0 0 10px">${btn('Re-check all with the new rules', 'requalify', '', 'secondary')}${btn('Research next candidates', 'researchRun', '', 'secondary')}${pf === 'rejected' ? btn('Restore selected', 'bulkRestore') : btn('Reject selected', 'bulkReject')}</div><div id="qOut"></div>
        <div class="actions" style="margin:0 0 10px">${FILTERS.map(([v, l]) => btn(l, 'pfilter', v, v === pf ? 'primary' : 'secondary')).join('')}</div>
        <p class="muted">${{ research: 'Promising results where the buying business, contact route or eligibility is not confirmed yet. Not ready for outreach.', qualified: 'Eligible and researched, but there is no published business email. Use the recommended channel instead.', contactable: 'Eligible, researched, and a published business email exists.', outreach_ready: 'Strongest evidence and a published email. You still approve every message.', rejected: 'Not eligible or not a buyer. Each has a reason, and the original evidence is kept. You can restore any of them.', all: 'Explicit buying intent is listed first, then inferred needs. Scores mean different things: an explicit score measures a real request; an inferred score measures how strong the evidence of a need is. Open the dossier for the full picture.', explicit: 'Real requests: someone asked for a product, service, freelancer, agency or quote.', partnership: 'Agencies and providers looking for contractors, subcontractors or extra capacity.', inferred: 'Needs the app inferred from public problems, website gaps and company events. These people have NOT asked to buy. Outreach is always approved by you, one at a time.', recovery: 'Conversations from your own mailbox worth reviving.' }[pf]}</p>
        ${r.prospects.map(prospectCard).join('') || '<div class="empty">Nothing here yet. Run discovery from the Overview section.</div>'}</section>`;
    } else if (sub === 'Funnel') {
      const f = await call('/api/qualification/funnel'); const st = await call('/api/settings');
      const max = Math.max(1, ...f.stages.map((x) => x.n));
      body.innerHTML = `<section class="panel"><h2>From search result to sale</h2><p class="muted">Discovery-only funnel: counts unique logged source URLs and prospects created from them, not imported or manually added prospects. ${f.excluded?.manualOrRecovered || 0} manual/recovered and ${f.excluded?.test || 0} test records are excluded. Original evidence and test conversations remain available.</p>
        ${f.stages.map((x) => `<div class="listrow"><b>${E(x.label)}</b> <span class="pill">${x.n}</span><div class="scorebar"><i style="width:${Math.round((x.n / max) * 100)}%"></i></div><small>${E(x.note)}</small></div>`).join('')}</section>
        <section class="panel" style="margin-top:16px"><h2>How you can reach buyers</h2><p class="muted">A public email is evidence of a published address, not proof that the mailbox accepts mail. Applications, forms and professional profiles are manual next steps, not verified email contacts.</p>
        <div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">${[['Published email', (f.contactRoutes||[]).find(x=>x.route==='published_email')?.n||0], ['Manual routes',f.manualRoutes||0], ['No evidenced route',(f.contactRoutes||[]).filter(x=>['none','guessed_email',''].includes(x.route)).reduce((n,x)=>n+x.n,0)]].map(([k,v])=>`<div class="stat"><small>${E(k)}</small><b>${v}</b></div>`).join('')}</div></section>
        <section class="panel" style="margin-top:16px"><h2>Search credits</h2><div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
          ${[['Used today', `${f.credits.used} / ${f.credits.limit}`], ['Remaining today', f.credits.remaining], ['Discovery used', `${f.credits.discoveryUsed} of ${f.credits.discoveryCap}`], ['Research used', f.credits.researchUsed], ['Kept for research', f.credits.reserve]].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${E(v)}</b></div>`).join('')}</div>
          <p class="muted">Discovery and research share one daily allowance. Part of it is held back so promising candidates can be researched.</p>
          <form id="qSet" class="two"><div class="field"><label>Credits held back for research</label><input name="research_reserve" type="number" min="0" max="20" value="${E(st.research_reserve)}"></div><div class="field"><label>Minimum deal value in USD (0 = none)</label><input name="min_deal_value_usd" type="number" min="0" value="${E(st.min_deal_value_usd)}"></div><div><button class="primary" type="submit">Save</button></div></form></section>
        <section class="panel" style="margin-top:16px"><h2>Discovery efficiency</h2><div class="stats" style="grid-template-columns:repeat(auto-fit,minmax(150px,1fr))">
          ${[['Credits used (all time)', f.efficiency.creditsAllTime], ['Raw results', f.efficiency.rawResults], ['Actionable discovery prospects', f.efficiency.actionable], ['Credits per actionable', f.efficiency.creditsPerActionable ?? 'n/a'], ['Keep rate', f.efficiency.keepRate + '%']].map(([k, v]) => `<div class="stat"><small>${k}</small><b>${E(v)}</b></div>`).join('')}</div></section>
        <section class="panel" style="margin-top:16px"><h2>Why results were rejected</h2>
          <h4>Search results kept out of your pipeline</h4>${f.rejectedByClass.map((r) => `<div class="listrow">${E(r.label)} <span class="pill">${r.n}</span></div>`).join('') || '<p class="muted">None yet.</p>'}
          <h4>Prospects rejected after checking</h4>${f.rejectedByReason.map((r) => `<div class="listrow">${E(r.reason)} <small>(${E(r.stage)})</small> <span class="pill">${r.n}</span></div>`).join('') || '<p class="muted">None yet.</p>'}</section>`;
      q('qSet').onsubmit = async (e) => { e.preventDefault(); try { await call('/api/settings', 'PUT', Object.fromEntries(new FormData(e.target))); notify('Saved'); autopilot(); } catch (er) { notify(er.message); } };
    } else if (sub === 'Raw results') {
      const r = await call('/api/qualification/raw' + (rawF ? '?decision=' + rawF : ''));
      body.innerHTML = `<section class="panel"><h2>Raw search results</h2><p class="muted">Unique source URLs returned per run, including what was not turned into a prospect, with the reason. Articles and directories may still serve as research sources.</p>
        <div class="actions">${[['', 'All'], ['prospect', 'Became prospects'], ['merged', 'Merged duplicates'], ['source', 'Kept as sources'], ['rejected', 'Rejected']].map(([v, l]) => btn(l, 'rawf', v, v === rawF ? 'primary' : 'secondary')).join('')}</div>
        ${r.results.map((x) => `<div class="listrow"><b>${E(x.title || x.url)}</b> ${pill(x.decision, x.decision === 'rejected')} ${pill(x.result_class.replace(/_/g, ' '))}<br><small>${E(x.host)} · ${E(x.reason)}</small><br><a href="${E(x.url)}" target="_blank" rel="noopener noreferrer">Open ↗</a></div>`).join('') || '<div class="empty">No results logged yet. Run discovery.</div>'}</section>`;
    } else if (sub === 'Recovery') {
      const r = await call('/api/recovery');
      body.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Recover opportunities</h2>${btn('Scan Zoho history', 'recoveryScan', '', 'primary')}</div>
        <p class="muted">Reads older Inbox and Sent mail in your Zoho mailbox (a limited number of messages per scan, continuing where the last scan stopped) and finds: unanswered enquiries, unfinished negotiations, interested prospects who went quiet, and sent emails with no reply. People who declined, unsubscribed or bounced are protected automatically. No Tavily credits are used and nothing is sent.</p>
        <p class="tag">${r.lastRun ? 'Last scan ' + E(fmt(r.lastRun.at)) + ': ' + r.lastRun.candidates + ' opportunities, ' + r.lastRun.created + ' new prospects.' : 'No scan yet.'} History position: Inbox ${r.cursor.inbox}, Sent ${r.cursor.sent} (1 means the start or fully scanned).</p>
        <div id="recOut"></div>
        ${r.items.map((i) => `<article class="lead"><div class="sectionhead"><h3>${E(i.company)} · ${E(i.email)}</h3>${pill(i.recovery ? i.recovery.categoryLabel || i.recovery.label : 'Recovered', i.recovery && i.recovery.category === 'unanswered_enquiry')} ${pill(i.score + '/100')}</div>
          <p class="tag">${i.recovery ? E(i.recovery.reason) + ' Idle ' + i.recovery.daysIdle + ' day(s).' : ''}</p>
          ${(i.recovery?.evidence || []).slice(-2).map((e) => `<div class="listrow"><small>${E(e.dir === 'in' ? 'They wrote' : 'You wrote')} · ${E(fmt(e.at))}</small><br>${E(e.text)}</div>`).join('')}
          <div id="rec${i.id}"></div>
          <div class="actions">${btn('Dossier', 'dossier', i.id)}${['declined', 'unsubscribed', 'bounced'].includes(i.status) ? '' : btn('Draft follow-up', 'recoveryDraft', i.id, 'primary')}${btn('Open conversation', 'openConvo', i.id)}</div></article>`).join('') || '<div class="empty">No recovered opportunities yet. Click Scan Zoho history.</div>'}</section>`;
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

  const modePickerHtml = (info, selected) => `<div class="field"><label>Discovery modes</label></div>${info.map((m) => `<label class="radio"><input type="checkbox" data-mode="${m.id}" ${selected.includes(m.id) ? 'checked' : ''}> <b>${E(m.label)}</b> ${pill(m.track === 'explicit' ? 'explicit intent' : m.track === 'inferred' ? 'inferred need' : 'your mailbox', m.track !== 'explicit')} ${m.tavily ? pill('uses credits') : pill('free')}<br><small>${E(m.blurb)}</small>${m.caution ? `<br><small><i>${E(m.caution)}</i></small>` : ''}</label>`).join('')}`;
  const chosenModes = () => [...document.querySelectorAll('[data-mode]:checked')].map((x) => x.dataset.mode);
  async function refreshReadiness() {
    const box = q('readiness'), run = q('runDisc'); if (!box) return;
    try {
      const r = await call('/api/discovery/readiness?modes=' + encodeURIComponent(chosenModes().join(',')));
      box.innerHTML = (r.blockers.length ? `<div class="notice" role="alert"><b>Run discovery is disabled:</b>${r.blockers.map((b) => `<br>• ${E(b.message)} <i>${E(b.fix)}</i>`).join('')}</div>` : `<p class="tag">Ready. ${r.credits.remaining} of ${r.credits.limit} credits left today; up to ${Math.min(r.credits.perRun, r.credits.remaining)} will be used per run.</p>`)
        + (r.warnings.length ? `<div class="notice">${r.warnings.map((b) => `• ${E(b.message)} <i>${E(b.fix)}</i>`).join('<br>')}</div>` : '');
      if (run) { run.disabled = !r.canRun; run.title = r.canRun ? '' : r.blockers.map((b) => b.message).join(' '); }
    } catch (er) { box.innerHTML = `<p class="notice">Could not check readiness: ${E(er.message)}</p>`; }
  }
  document.addEventListener('change', (e) => { if (e.target.matches?.('[data-mode]')) refreshReadiness(); });
  const li = (arr, f) => arr.map((x) => `<li>${f(x)}</li>`).join('') || '<li class="muted">None</li>';
  const dossierHtml = (d) => `<div class="rec dossier">
    <div class="sectionhead"><h3>Dossier: ${E(d.prospect.company)}</h3><span>${pill(d.prospect.mode.label)} ${pill(d.prospect.scoreLabel, d.prospect.track !== 'explicit')}</span></div>
    <p class="muted">${E(d.scores.note)}</p>
    <h4>Source</h4><p>${E(d.source.kind)}${d.source.url ? ` · <a href="${E(d.source.url)}" target="_blank" rel="noopener noreferrer">original source ↗</a>` : ' · ' + E(d.source.ref)} · published ${E(d.source.published || 'date unknown')} · ${E(d.freshness.label)} · availability ${E((d.freshness.availability || '').replace('_', ' '))}</p>
    <h4>Evidence</h4><p>${E(d.evidence.summary)}</p><ul>${li(d.evidence.quotes, E)}</ul>
    <h4>Business and product</h4><p>${E(d.business.name)}${d.business.website ? ` · <a href="${E(d.business.website)}" target="_blank" rel="noopener noreferrer">${E(d.business.domain)} ↗</a>` : ''} · ${E(d.business.segment)} · ${E(d.business.country)}${d.business.summary ? '<br>' + E(d.business.summary) : ''}${d.business.headline ? '<br><i>' + E(d.business.headline) + '</i>' : ''}</p>
    <h4>Target customer and decision-maker</h4><p>${E(d.targetCustomer)}<br>${d.decisionMaker.verified ? 'Contact: ' + E([d.decisionMaker.verified.name, d.decisionMaker.verified.role].filter(Boolean).join(', ')) : 'Likely roles: ' + E(d.decisionMaker.likelyRoles.join(', ') || 'unknown')}<br><small>${E(d.decisionMaker.note)}</small></p>
    <h4>Contact channel</h4><p>${d.contact.email ? `<b>${E(d.contact.email)}</b> ${d.contact.verified ? pill('source evidenced') : pill('unverified', true)}` : 'No verified contact yet.'}${d.contact.foundAt && /^http/.test(d.contact.foundAt) ? ` <a href="${E(d.contact.foundAt)}" target="_blank" rel="noopener noreferrer">where found ↗</a>` : ''}${d.contact.channels.length ? '<br>Other public channels: ' + d.contact.channels.map((c) => /^http/.test(c) ? `<a href="${E(c)}" target="_blank" rel="noopener noreferrer">${E(c)}</a>` : E(c)).join(', ') : ''}<br><small>${E(d.contact.note)}</small>${d.contact.mailDomain ? '<br><small>Mail domain: '+E(d.contact.mailDomain.reason)+'</small>' : ''}</p>
    ${recHtml(d.offer)}
    <h4>Budget evidence</h4><p>${d.budget.stated ? 'Stated: <b>' + E(d.budget.stated) + '</b>. ' : ''}${E(d.budget.note)}</p>
    <h4>Why this prospect is relevant</h4><p>${E(d.relevance.join(' · ') || 'Matched on the offer text.')}</p>
    <h4>Recommended outreach approach</h4><p>${E(d.approach.text)}<br><small>${E(d.approach.channel)}</small></p>
    <h4>Suggested next action</h4><ol>${li(d.nextActions, E)}</ol>
    <h4>Previous outreach</h4><p>${pill(d.previousOutreach.status)} ${d.previousOutreach.messages.map((m) => E(m.kind + ' ' + m.status)).join(', ')}${d.previousOutreach.suppressed ? ' · suppressed: ' + E(d.previousOutreach.suppressed) : ''}</p>
    <div class="two"><div><h4>✅ Verified facts</h4><ul class="facts">${li(d.verifiedFacts, (f) => `${E(f.claim)} ${/^http/.test(f.source) ? `<a href="${E(f.source)}" target="_blank" rel="noopener noreferrer">↗</a>` : '<small>(' + E(f.source) + ')</small>'}`)}</ul></div>
      <div><h4>🔎 Inferred, not verified</h4><ul class="infer">${li(d.inferredOpportunities, (f) => `${E(f.claim)} <small>${E(f.basis)}</small>`)}</ul></div></div>
    <p class="muted"><small>${E(d.separation)}</small></p></div>`;

  function prospectCard(p) {
    const b = p.score_breakdown || {};
    const dis = ['replied', 'declined', 'bounced', 'unsubscribed', 'duplicate', 'rejected', 'won', 'lost'].includes(p.status);
    const trackLabel = p.track === 'inferred' ? `Inferred need ${p.inferred_score}/100` : p.track === 'recovery' ? `Recovered ${p.score}/100` : `Explicit intent ${p.intent_score}/100`;
    const modeLabel = { explicit: 'Explicit request', problem: 'Problem-based', opportunity: 'Business opportunity', partnership: 'Partnership', trigger: 'Business trigger', recovery: 'Recovered' }[p.discovery_mode] || p.discovery_mode;
    return `<article class="lead"><div class="sectionhead"><h3><input type="checkbox" class="sel" data-sel="${p.id}" aria-label="Select ${E(p.company)}"> ${E(p.company)}</h3><span>${pill(modeLabel, p.track !== 'explicit')} ${pill(p.status, dis)} ${pill(trackLabel, p.track !== 'explicit')}</span></div>
      <div class="scorebar"><i style="width:${p.score}%"></i></div>
      <p class="tag">${p.offer_name ? 'Offer: <b>' + E(p.offer_name) + '</b> · ' : ''}${E(p.segment || 'segment unknown')} · ${E(p.country || 'country unknown')} · availability: ${E((p.availability || '').replace('_', ' '))} · dated ${E(p.published_at || 'unknown')}${p.priority_score !== p.score ? ' · priority ' + p.priority_score : ''}</p>
      ${(p.offer_match || []).length > 1 ? `<p class="tag">Also matches: ${p.offer_match.filter((m) => m.name !== p.offer_name).map((m) => E(m.name) + ' (' + m.score + ')').join(', ')}</p>` : ''}
      ${p.queue ? `<p class="tag"><b>${E(({ rejected: 'Rejected', research: 'Research queue', qualified: 'Qualified', contactable: 'Contactable', outreach_ready: 'Outreach ready' })[p.queue] || p.queue)}</b>${p.result_class ? ' · ' + E(p.result_class.replace(/_/g, ' ')) : ''} · relevance ${p.dim_relevance} · intent ${p.dim_intent} · commercial readiness ${p.dim_commercial} · evidence confidence ${p.dim_confidence}</p>` : ''}
      ${p.queue === 'rejected' ? `<p class="notice"><b>Why rejected:</b> ${E(p.reject_reason || p.review_note)}</p>` : p.next_action ? `<p class="tag"><b>Next:</b> ${E(p.next_action)}</p>` : ''}
      ${p.identity_name ? `<p class="tag">Buyer: <b>${E(p.identity_name)}</b> (${E(p.identity_confidence)} confidence: ${E(p.identity_basis)})${p.employment ? ' · ' + E(p.employment.replace('_', ' ')) : ''}${p.geo_status ? ' · location: ' + E(p.geo_status.replace('_', ' ')) + (p.geo_detail ? ' (' + E(p.geo_detail) + ')' : '') : ''}</p>` : ''}
      ${p.contact_route && p.contact_route !== 'none' ? `<p class="tag">Contact route: <b>${E(({ published_email: 'Published business email', application_form: 'Application form', contact_page: 'Contact page', professional_profile: 'Professional profile', apply_via_source: 'Apply through the listing', guessed_email: 'Guessed email (not verified)' })[p.contact_route] || p.contact_route)}</b>${p.contact_detail && p.contact_route !== 'published_email' ? ' ' + (/^https?:/.test(p.contact_detail) ? `<a href="${E(p.contact_detail)}" target="_blank" rel="noopener noreferrer">open ↗</a>` : E(p.contact_detail)) : ''}</p>` : ''}
      ${(p.dup_sources || []).length ? `<p class="tag">Also listed on: ${p.dup_sources.map((u) => `<a href="${E(u)}" target="_blank" rel="noopener noreferrer">${E(u.replace(/^https?:\/\/(www\.)?/, '').split('/')[0])} ↗</a>`).join(', ')}</p>` : ''}
      <p>${E((p.evidence || '').slice(0, 260))}</p>
      <p>${/^https?:/.test(p.source_url) ? `<a href="${E(p.source_url)}" target="_blank" rel="noopener noreferrer">Original source ↗</a>` : '<span>Source: ' + E(p.source_url) + '</span>'} ${p.contact_email ? `· contact <b>${E(p.contact_email)}</b> (<a href="${E(p.contact_source_url)}" target="_blank" rel="noopener noreferrer">where found ↗</a>)` : '· no verified contact yet'}</p>
      <details><summary>Verified facts, assumptions and score</summary>
        <p><b>Verified from source</b></p>${(p.facts || []).map((f) => `<div class="listrow">${E(f.claim)} <a href="${E(f.source)}" target="_blank" rel="noopener noreferrer">↗</a></div>`).join('')}
        <p><b>Assumptions (not verified)</b></p>${(p.assumptions || []).map((f) => `<div class="listrow">${E(f.claim)} <small>${E(f.basis)}</small></div>`).join('')}
        <p><b>Score</b></p>${Object.entries(b).map(([k, v]) => `<div class="listrow">${E(k)}: ${v.points}/${v.max} <small>${E(v.why)}</small></div>`).join('')}
        ${p.review_note ? `<p class="notice">${E(p.review_note)}</p>` : ''}${p.analysis ? `<p><b>Assistant view</b> (${E(p.analysis.by)}): ${E((p.analysis.problems || []).join('; '))}. Offer: ${E(p.analysis.offer)}</p>` : ''}</details>
      <div id="rec${p.id}"></div>
      <div class="actions">${btn('Dossier', 'dossier', p.id, 'primary')}${btn('Sales recommendation', 'recommend', p.id)}${dis ? '' : btn('Research contact', 'research', p.id) + (p.contact_email && ['published','verified'].includes(p.email_kind) && p.contact_route === 'published_email' && p.queue !== 'rejected' ? btn('Draft outreach', 'draft', p.id, 'primary') : '') + btn('Reject', 'reject', p.id)}</div></article>`;
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-ap]'); if (!el) return;
    const a = el.dataset.ap, id = el.dataset.id;
    try {
      if (a === 'sub') { sub = id; return autopilot(); }
      if (a === 'pause') { await call('/api/control/pause', 'POST', { paused: id === '1' }); return autopilot(); }
      if (a === 'runnow') { notify('Running…'); const r = await call('/api/control/run-now', 'POST', {}); notify(`Sent ${r.report.sent}, blocked ${r.report.blocked}${r.report.syncError ? '. Sync failed: ' + r.report.syncError : ''}`); return autopilot(); }
      if (a === 'pfilter') { pf = id; return autopilot(); }
      if (a === 'rawf') { rawF = id; return autopilot(); }
      if (a === 'requalify') { if (!confirm('Re-check every prospect that has not been contacted? Nothing is deleted. Rejected ones keep their evidence and can be restored.')) return; q('qOut').innerHTML = '<p class="muted">Checking…</p>'; const r = await call('/api/qualification/requalify', 'POST', {}); q('qOut').innerHTML = `<div class="listrow"><b>Checked ${r.checked}:</b> ${r.rejected} rejected, ${r.merged} merged duplicates, ${r.research} to research, ${r.qualified} qualified, ${r.contactable + r.outreach_ready} contactable.<br><small>${E(Object.entries(r.byReason).map(([k, v]) => `${k}: ${v}`).join('; '))}</small></div>`; setTimeout(autopilot, 2500); return; }
      if (a === 'researchRun') { q('qOut').innerHTML = '<p class="muted">Researching the best candidates…</p>'; const r = await call('/api/research/run', 'POST', { max: 3 }); q('qOut').innerHTML = `<div class="listrow">Researched ${r.researched}, used ${r.credits} credit(s), ${r.remaining} still waiting.${r.results.map((x) => `<br><small>#${x.id} ${E(x.company || '')} ${x.error ? E(x.error) : E(x.queue || x.skipped || '')}</small>`).join('')}</div>`; setTimeout(autopilot, 2500); return; }
      if (a === 'bulkReject' || a === 'bulkRestore') { const ids = [...document.querySelectorAll('.sel:checked')].map((x) => Number(x.dataset.sel)); if (!ids.length) { notify('Tick at least one prospect first.'); return; } const r = await call('/api/qualification/bulk', 'POST', { ids, action: a === 'bulkReject' ? 'reject' : 'restore', reason: 'Rejected by you in bulk' }); notify(`${r.changed} updated`); return autopilot(); }
      if (a === 'dossier') { const box = q('rec' + id); if (box.innerHTML) { box.innerHTML = ''; return; } box.innerHTML = '<p class="muted">Loading…</p>'; box.innerHTML = dossierHtml(await call(`/api/prospects/${id}/dossier`)); return; }
      if (a === 'openConvo') return window.Platform.openConversation(Number(id));
      if (a === 'recoveryScan') {
        q('recOut').innerHTML = '<p class="muted">Scanning your Zoho history…</p>';
        try { const r = await call('/api/recovery/run', 'POST', {}); q('recOut').innerHTML = `<div class="listrow">Scanned ${r.scanned.inbox} Inbox and ${r.scanned.sent} Sent messages (${r.analysed} analysed, back to ${E(r.oldestSeen || 'n/a')}). ${r.candidates.length} opportunities, ${r.created} new prospects, ${r.updated} existing updated, ${r.stopped} contacts protected.<br><small>Skipped: ${E(Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none')}. ${r.complete.inbox && r.complete.sent ? 'Reached the start of your mailbox.' : 'Scan again to go further back.'}</small></div>`; setTimeout(autopilot, 1200); }
        catch (er) { q('recOut').innerHTML = `<p class="notice" role="alert">${E(er.message)}</p>`; }
        return;
      }
      if (a === 'recoveryDraft') { await call(`/api/prospects/${id}/recovery-draft`, 'POST', {}); notify('Follow-up saved for your approval in Conversations. Nothing was sent.'); return window.Platform.openConversation(Number(id)); }
      if (a === 'discover') {
        const modes = chosenModes(); if (!modes.length) { q('discOut').innerHTML = '<p class="notice" role="alert">No discovery mode is selected. Tick at least one mode above.</p>'; return; }
        busy = 'disc'; q('discOut').innerHTML = '<p class="muted">Working…</p>';
        try {
          const web = modes.filter((m) => m !== 'recovery'); let html = '';
          if (web.length) {
            const r = await call('/api/discovery/run', 'POST', { ...pickValues(), modes: modes });
            html += `<div class="listrow"><b>Web discovery:</b> used ${r.creditsUsed} credits (${r.creditsToday}/${r.creditLimit} today). ${r.resultsSeen} results, ${r.created} new prospects, ${r.rejected} results rejected or kept only as sources, ${r.merged} merged into existing businesses${r.upgraded ? ', ' + r.upgraded + ' upgraded to explicit intent' : ''}.
              ${r.error ? `<div class="notice" role="alert"><b>${E(r.error.message)}</b><br>${E(r.error.fix)}</div>` : ''}
              ${r.modes.map((m) => `<br><small><b>${E(m.label)}</b> (${E(m.track)}): ${m.credits} searches, ${m.created} new prospects</small>`).join('')}
              <br><small>Skipped: ${E(Object.entries(r.skipped).map(([k, v]) => `${k} ${v}`).join(', ') || 'none')}</small></div>`;
          }
          if (web.length) {
            html += '<div class="listrow" id="autoRes"><small>Researching the most promising candidates…</small></div>'; q('discOut').innerHTML = html;
            try { let tot = 0, cr = 0, left = 0; for (let i = 0; i < 3; i++) { const rr = await call('/api/research/run', 'POST', { max: 3 }); tot += rr.researched; cr += rr.credits; left = rr.remaining; if (!rr.researched || !rr.remaining) break; } html = html.replace(/<div class="listrow" id="autoRes">.*?<\/div>/, `<div class="listrow"><b>Research:</b> ${tot} candidate(s) researched, ${cr} credit(s) used, ${left} still in the research queue. Nothing was contacted.</div>`); }
            catch (er) { html = html.replace(/<div class="listrow" id="autoRes">.*?<\/div>/, `<div class="notice">Research paused: ${E(er.message)}</div>`); }
          }
          if (modes.includes('recovery')) {
            try { const r = await call('/api/recovery/run', 'POST', {}); html += `<div class="listrow"><b>Opportunity recovery:</b> ${r.candidates.length} opportunities found in ${r.analysed} messages, ${r.created} new prospects. No credits used.</div>`; }
            catch (er) { html += `<div class="notice" role="alert"><b>Opportunity recovery could not run:</b> ${E(er.message)}</div>`; }
          }
          q('discOut').innerHTML = html;
        } catch (er) { q('discOut').innerHTML = `<div class="notice" role="alert"><b>Discovery did not run:</b> ${E(er.message)}</div>`; }
        finally { busy = ''; refreshReadiness(); }
        return;
      }
      if (a === 'planPreview') {
        const r = await call('/api/discovery/preview', 'POST', { ...pickValues(), modes: chosenModes().filter((m) => m !== 'recovery') });
        q('discOut').innerHTML = !r.usingOffers || !r.modes.length ? `<p class="notice">${E(r.note || 'Nothing to plan.')}</p>` : `<div class="listrow"><b>Planned: ${r.credits} search(es), no credits used yet.</b>${r.modes.map((m) => `<br><b>${E(m.label)}</b> (${m.credits})${m.offers.map((o) => `<br><small><b>${E(o.name)}</b>${o.prioritized ? ' (prioritised)' : ''}${o.discussions ? ' (buyer posts / discussions)' : ''}${m.mode === 'trigger' ? ' (news)' : ''}: ${(o.searchDetails||o.queries.map(query=>({query}))).map(j=>E(j.query)+(j.timeRange?' ['+E(j.timeRange)+']':'')+(j.domains?.length?' • '+j.domains.map(E).join(', '):'')).join(' | ')}</small>`).join('')}`).join('')}</div>`; return;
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

  // A source-backed pre-contact pipeline, also embedded on the main deal board.
  // Recalculated from canonical radar: stale/blocked evidence cannot stay ready.
  async function renderSourcePipeline(host) {
    if(!host)return;
    host.innerHTML='<section class="panel"><p class="muted">Loading reviewed requests…</p></section>';
    try {
      const r=await call('/api/source-intake/pipeline');
      const textBrief=x=>[
        'BUYER: '+x.buyer,'REQUEST: '+x.title,'ACTIVE OFFER: '+x.offer,
        'SOURCE: '+x.url,'DEADLINE: '+x.brief.deadline,'BUDGET (as published): '+x.brief.budget,
        'BUYER EVIDENCE: '+x.evidence,'SCOPE PROOF: '+x.fitNotes,'ELIGIBILITY: '+x.eligibilityNotes,
        'RESPONSE ROUTE: '+x.route.replace(/_/g,' ')+' '+x.contact,'ROUTE PROOF: '+x.contactEvidence,
        'NOTES: '+(x.notes||'None'),'NEXT: '+x.next,
        'Review actual source and contact history before responding. No outreach approved, price agreed, or payment received.'
      ].join('\n');
      const ready=r.ready.map(x=>'<article class="lead"><div class="sectionhead"><h3>'+E(x.buyer)+' · '+E(x.title)+'</h3>'+pill('Review pitch')+'</div><p><b>Offer:</b> '+E(x.offer)+'<br><b>Deadline:</b> '+E(x.brief.deadline)+'<br><b>Buyer budget:</b> '+E(x.brief.budget)+'</p><p>'+E(x.evidence)+'</p><p><b>Fit:</b> '+E(x.fitNotes)+'<br><b>Eligibility:</b> '+E(x.eligibilityNotes)+'<br><b>Response:</b> '+E(x.contact)+' ('+E(x.route.replace(/_/g,' '))+')</p><p class="notice">'+E(x.next)+'</p><a href="'+E(x.url)+'" target="_blank" rel="noopener noreferrer">Original request ↗</a><div class="field"><label>Pitch preparation brief (not a message or quote)</label><textarea readonly rows="8">'+E(textBrief(x))+'</textarea></div></article>').join('');
      const reviewCard=x=>'<article class="lead"><div class="sectionhead"><h3>'+E(x.buyer)+' · '+E(x.title)+'</h3>'+pill(x.status.replace(/_/g,' '),true)+'</div><p>'+E(x.evidence)+'</p><p><b>Potential offer:</b> '+E(x.offer||'Not yet matched')+'<br><b>Fit:</b> '+E(x.fitNotes||'Needs review')+'<br><b>Budget:</b> '+E(x.budget||'Unknown')+'<br><b>Last reviewed:</b> '+E(x.checkedOn)+'</p><p class="notice">'+E(x.reason)+'</p><p>'+E(x.notes||'')+'</p><a href="'+E(x.url)+'" target="_blank" rel="noopener noreferrer">Review source ↗</a></article>';
      const reviewLane=(title,rows,empty)=>'<section class="panel" style="margin-top:16px"><div class="sectionhead"><h2>'+E(title)+'</h2><span class="pill">'+rows.length+' records</span></div><p class="notice">Research only. Not qualified, not sent to AI Office, and never auto-contacted.</p>'+(rows.map(reviewCard).join('')||'<div class="empty">'+E(empty)+'</div>')+'</section>';
      const held=r.held.map(x=>'<div class="listrow"><b>'+E(x.buyer)+' · '+E(x.title)+'</b><br>'+E(x.reason)+' <a href="'+E(x.url)+'" target="_blank" rel="noopener noreferrer">Source ↗</a></div>').join('');
      host.innerHTML='<section class="panel"><div class="sectionhead"><h2>Active buyer requests · Qualified for review</h2><span class="pill">'+r.stats.ready+' ready</span></div><p class="notice">Staging only. Source reviews become visible here automatically when evidence, active offer, eligibility, freshness and response route pass. One buyer at a time. This is the pre-contact lane, not a sent message, accepted deal or paid sale; no credits are used.</p><div class="stats">'+[['Requests reviewed',r.stats.reviewed],['Ready for pitch review',r.stats.ready],['Held after qualification',r.stats.held],['Problem-aware',r.stats.problems||0],['Warm conversations',r.stats.warm||0]].map(([label,n])=>'<div class="stat"><small>'+E(label)+'</small><b>'+n+'</b></div>').join('')+'</div>'+(ready||'<div class="empty">No fully qualified source requests yet. Keep reviewing original buyer evidence; the first matching request will appear here automatically.</div>')+(held?'<h3>Held for further review</h3>'+held:'')+'<p class="muted">Proposals, reply history and actual payments are tracked separately after a real, approved contact.</p></section>'+reviewLane('Problem-aware prospects',r.problems||[],'No problem signals reviewed yet.')+reviewLane('Warm conversations',r.warm||[],'No existing conversations recorded yet.');
    }catch(e){host.innerHTML='<section class="panel"><p class="notice">'+E(e.message)+'</p></section>';}
  }

  function addProspectDialog() {
    const o = {};
    for (const [k, l] of [['company', 'Company'], ['source_url', 'Original source URL'], ['evidence', 'Evidence of the need (quote from the source)'], ['contact_email', 'Public business email (optional)'], ['contact_source_url', 'Public page where you found that email'], ['contact_name', 'Contact name (optional)'], ['contact_role', 'Role (optional)']]) o[k] = (prompt(l) || '').trim();
    if (!o.company || !o.source_url || !o.evidence) return notify('Company, source and evidence are required');
    call('/api/prospects', 'POST', o).then(() => { notify('Added'); autopilot(); }).catch((er) => notify(er.message));
  }

  const lo = document.getElementById('logout'); if (lo) lo.onclick = async () => { await call('/api/auth/logout', 'POST', {}); location.href = '/login'; };
  return { autopilot, loadWorkspace, queueSave, renderSourcePipeline, h: { q, E, call, fmt, pill, ok, mkbtn, go, recHtml } };
})();
