'use strict';
/* Outreach tab: approval queue, scheduled messages, sent emails, items needing attention, follow-ups and the sending calendar. */
(() => {
  const { q, E, call, fmt, pill, mkbtn, go } = window.Platform.h;
  const btn = mkbtn('ou');
  const subs = ['Approval queue', 'Scheduled', 'Sent', 'Needs attention', 'Follow-ups', 'Calendar'];
  let sub = 'Approval queue', dash = null;
  const dest = (m) => ({ 'initial': 'First email', 'followup': 'Follow-up ' + (m.sequence_no || ''), 'reply': 'Reply' }[m.kind] || m.kind);
  const src = (m) => m.drafted_by === 'ai' ? 'AI draft' : m.drafted_by === 'human' ? 'Written or edited by you' : 'Rule-based template';

  async function outreach() {
    q('view').innerHTML = `<section class="panel"><h2>Outreach</h2><p class="muted">Loading…</p></section>`;
    try {
      dash = await call('/api/dashboard');
      const c = dash.control, mc = dash.messages, n = (k) => mc[k] || 0;
      const tabs = { 'Approval queue': n('pending_approval'), Scheduled: n('scheduled'), Sent: n('sent'), 'Needs attention': n('blocked') + n('failed') + n('uncertain') };
      q('view').innerHTML = `<section class="panel"><div class="sectionhead"><h2>Outreach</h2>${c.paused ? pill('PAUSED', true) : c.sendEnabled ? pill('LIVE SENDING ON') : pill('Live sending OFF: nothing will be sent', true)}</div>
        <p class="muted">Mode: <b>${E({ manual: 'Manual approval', batch: 'Semi-automatic (batch approval)', autopilot: 'Bounded autopilot' }[c.mode])}</b> · Initial emails today ${dash.sentToday.initial}/${c.initialLimit} · Follow-ups today ${dash.sentToday.followup}/${c.followupLimit}. Change these under Integrations > Outreach automation.</p>
        <div class="actions">${btn(c.paused ? 'Resume campaign' : 'Pause campaign', 'pause', c.paused ? '0' : '1', c.paused ? 'primary' : 'secondary')}${btn('Run scheduler now', 'runNow')}</div></section>
        <div class="actions" style="margin:12px 0">${subs.map((s) => btn(s + (tabs[s] !== undefined ? ` (${tabs[s]})` : ''), 'sub', s, s === sub ? 'primary' : 'secondary')).join('')}</div><div id="ouBody"></div>`;
      await body();
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Outreach</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  async function body() {
    const el = q('ouBody'), c = dash.control, tz = c.tz;
    if (sub === 'Approval queue') {
      const r = await call('/api/messages?status=pending_approval');
      el.innerHTML = `<section class="panel"><div class="sectionhead"><h2>Approval queue</h2>${c.mode !== 'manual' ? btn('Approve selected', 'approveSelected', '', 'primary') : ''}</div>
        <p class="muted">Nothing here is sent until you approve it. Edit freely. Approved messages are scheduled into the recipient's local business hours${c.sendEnabled ? '' : ', and stay scheduled while live sending is off'}.${c.mode === 'manual' ? ' Manual mode: one at a time.' : ''}</p>
        ${r.messages.map(card).join('') || '<div class="empty">No drafts waiting. Draft outreach from a qualified prospect in Autopilot > Prospects.</div>'}</section>`;
    } else if (sub === 'Scheduled') {
      const r = await call('/api/messages?status=scheduled');
      el.innerHTML = `<section class="panel"><h2>Approved and scheduled</h2><p class="muted">Times are in your zone (${E(tz)}) with the recipient's zone shown. ${c.sendEnabled ? '' : '<b>Live sending is off, so none of these will go out yet.</b>'}</p>
        ${r.messages.map((m) => `<article class="lead"><div class="sectionhead"><h3>${E(m.company)} · ${E(dest(m))}</h3>${pill(fmt(m.scheduled_at, tz))}</div><p class="tag">${m.offer_name ? 'Offer: <b>' + E(m.offer_name) + '</b> · ' : ''}To ${E(m.to_email)} · recipient zone ${E(m.timezone)} · approved by ${E(m.approved_by || 'owner')} · ${E(src(m))}</p><p><b>${E(m.subject)}</b></p><pre class="msg">${E(m.body)}</pre><div class="actions">${btn('Cancel', 'cancel', m.id)}</div></article>`).join('') || '<div class="empty">Nothing scheduled.</div>'}</section>`;
    } else if (sub === 'Sent') {
      const r = await call('/api/messages?status=sent');
      el.innerHTML = `<section class="panel"><h2>Sent emails</h2><p class="muted">Sent through Zoho from ${E(dash.zoho.sender)}. Copies are in your Zoho Sent folder.</p>
        ${r.messages.map((m) => `<article class="lead"><div class="sectionhead"><h3>${E(m.company)} · ${E(dest(m))}</h3>${pill(fmt(m.sent_at, tz))}</div><p class="tag">To ${E(m.to_email)} · ${m.threaded ? 'sent inside the original thread' : 'new thread'} · Zoho id ${E(m.zoho_message_id)}</p><p><b>${E(m.subject)}</b></p><details><summary>Show message</summary><pre class="msg">${E(m.body)}</pre></details><div class="actions">${btn('Open conversation', 'convo', m.prospect_id)}</div></article>`).join('') || '<div class="empty">Nothing sent yet.</div>'}</section>`;
    } else if (sub === 'Needs attention') {
      const all = (await Promise.all(['blocked', 'failed', 'uncertain'].map((s) => call('/api/messages?status=' + s)))).flatMap((r) => r.messages).sort((a, b) => b.updated_at - a.updated_at);
      el.innerHTML = `<section class="panel"><h2>Needs attention</h2><p class="muted">Blocked messages failed a safety check, failed ones were rejected by Zoho, and uncertain ones may or may not have left. Nothing here is ever retried automatically.</p>
        ${all.map((m) => `<article class="lead"><div class="sectionhead"><h3>${E(m.company)} · ${E(dest(m))}</h3>${pill(m.status, true)}</div><p class="tag">To ${E(m.to_email)} · ${E(fmt(m.updated_at, tz))}</p><p class="notice">${E(m.error || 'No detail recorded')}</p><p><b>${E(m.subject)}</b></p>
          <div class="actions">${m.status === 'uncertain' ? `<small>Check your Zoho Sent folder first.</small>${btn('It was sent', 'resolve', m.id + ':sent')}${btn('It was NOT sent', 'resolve', m.id + ':not_sent')}` : m.kind === 'reply' ? btn('Open conversation', 'convo', m.prospect_id) : btn('Draft again', 'redraft', m.prospect_id + ':' + (m.kind === 'initial' ? 'initial' : 'followup' + (m.sequence_no || 1)))}</div></article>`).join('') || '<div class="empty">Nothing needs attention.</div>'}</section>`;
    } else if (sub === 'Follow-ups') {
      const r = await call('/api/followups');
      el.innerHTML = `<section class="panel"><h2>Scheduled follow-ups</h2><p class="muted">At most ${r.maxFollowups} follow-up(s) per prospect, ${r.gapDays} days apart. The scheduler drafts the next one for your approval when it is due. Before any follow-up is sent the mailbox is synced; if that fails the follow-up is blocked. A reply, decline, bounce or opt-out stops the sequence immediately.</p>
        ${r.items.map((i) => `<article class="lead"><div class="sectionhead"><h3>${E(i.company)}</h3>${pill(i.state, /stopped/.test(i.state))}</div><p class="tag">${E(i.contact_email)} · first contacted ${E(fmt(i.last_sent - (i.sent_fu || 0) * r.gapDays * 86400, tz))} · last message ${E(fmt(i.last_sent, tz))} · follow-ups sent ${i.sent_fu || 0}/${r.maxFollowups} · next eligible ${E(i.state.startsWith('stopped') || i.state === 'sequence complete' ? 'not applicable' : fmt(i.next_due, tz))}</p>
          <div class="actions">${i.state.startsWith('due') ? btn('Draft follow-up', 'draftFu', i.id + ':' + ((i.sent_fu || 0) === 0 ? 'followup1' : 'followup2'), 'primary') : ''}${btn('Open conversation', 'convo', i.id)}</div></article>`).join('') || '<div class="empty">No contacted prospects yet.</div>'}</section>`;
    } else if (sub === 'Calendar') {
      const r = await call('/api/calendar');
      el.innerHTML = `<section class="panel"><h2>Sending calendar</h2><p class="muted">Times in ${E(r.tz)}. Window ${r.window.startHour}:00 to ${r.window.endHour}:00 Monday to Friday in each recipient's time zone. Initial limit ${r.initialLimit} per day. Sent today: ${r.today.initial} initial, ${r.today.followup} follow-up.</p>
        <h3 style="margin:14px 0 6px">Scheduled</h3>${r.scheduled.map((x) => `<div class="listrow"><b>${E(fmt(x.scheduled_at, r.tz))}</b> · ${E(x.company)} · ${E(x.kind)} ${x.sequence_no || ''} · ${E(x.subject)} ${btn('Cancel', 'cancel', x.id)}</div>`).join('') || '<div class="empty">Nothing scheduled.</div>'}
        <h3 style="margin:14px 0 6px">Sent in the last 14 days</h3>${r.sent.map((x) => `<div class="listrow">${E(fmt(x.sent_at, r.tz))} · ${E(x.company)} · ${E(x.kind)} · ${E(x.subject)}</div>`).join('') || '<div class="empty">Nothing sent yet.</div>'}</section>`;
    }
  }

  function card(m) {
    return `<article class="lead"><div class="sectionhead"><h3>${E(m.company)} · ${E(dest(m))}</h3>${pill(src(m), m.drafted_by === 'rules')}${m.requires_human ? pill('needs your confirmation', true) : ''}</div>
      <p class="tag">${m.offer_name ? 'Offer: <b>' + E(m.offer_name) + '</b> · ' : ''}To ${E(m.to_email)} · recipient time zone ${E(m.timezone)} · score ${m.score}</p>${m.requires_human ? `<p class="notice">Review needed: ${E(m.human_reason)}. Tick the box to approve.</p>` : ''}
      <form data-edit="${m.id}"><div class="field"><label>Subject</label><input name="subject" value="${E(m.subject)}"></div><div class="field"><label>Message</label><textarea name="body" rows="9">${E(m.body)}</textarea></div>
      <div class="actions"><label><input type="checkbox" data-sel="${m.id}"> Select</label>${m.requires_human ? `<label><input type="checkbox" data-sens="${m.id}"> I reviewed this message</label>` : ''}<button class="secondary" type="submit">Save edits</button>${btn('Approve and schedule', 'approve', m.id, 'primary')}${btn('Discard', 'cancel', m.id)}</div></form></article>`;
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-ou]'); if (!el) return;
    const a = el.dataset.ou, id = el.dataset.id;
    try {
      if (a === 'sub') { sub = id.replace(/ \(\d+\)$/, ''); return outreach(); }
      if (a === 'pause') { await call('/api/control/pause', 'POST', { paused: id === '1' }); return outreach(); }
      if (a === 'runNow') { notify('Running…'); const r = await call('/api/control/run-now', 'POST', {}); notify(`Sent ${r.report.sent}, blocked ${r.report.blocked}${r.report.syncError ? '. Sync failed: ' + r.report.syncError : ''}`); return outreach(); }
      if (a === 'approve') {
        const f = document.querySelector(`[data-edit="${id}"]`), box = document.querySelector(`[data-sens="${id}"]`);
        await call(`/api/messages/${id}`, 'PATCH', Object.fromEntries(new FormData(f)));
        const r = await call('/api/messages/approve', 'POST', { ids: [Number(id)], confirm_sensitive: !!box?.checked });
        if (!r.results[0].ok) throw Error(r.results[0].error);
        notify('Scheduled for ' + fmt(r.results[0].scheduled_at)); return outreach();
      }
      if (a === 'approveSelected') {
        const ids = [...document.querySelectorAll('[data-sel]:checked')].map((x) => Number(x.dataset.sel)); if (!ids.length) return notify('Select messages first');
        const sens = ids.some((i) => document.querySelector(`[data-sens="${i}"]`)?.checked);
        const r = await call('/api/messages/approve', 'POST', { ids, confirm_sensitive: sens }); const bad = r.results.find((x) => !x.ok);
        notify(`${r.results.filter((x) => x.ok).length} scheduled, ${r.results.filter((x) => !x.ok).length} not approved${bad ? ': ' + bad.error : ''}`); return outreach();
      }
      if (a === 'cancel') { await call(`/api/messages/${id}/cancel`, 'POST', {}); return outreach(); }
      if (a === 'resolve') { const [mid, outcome] = id.split(':'); if (!confirm(outcome === 'sent' ? 'Confirm you saw this email in your Zoho Sent folder?' : 'Confirm it is NOT in your Zoho Sent folder?')) return; await call(`/api/messages/${mid}/resolve`, 'POST', { outcome }); return outreach(); }
      if (a === 'redraft') { const [pid, step] = id.split(':'); await call(`/api/prospects/${pid}/draft`, 'POST', { step }); notify('New draft added to the approval queue'); sub = 'Approval queue'; return outreach(); }
      if (a === 'draftFu') { const [pid, step] = id.split(':'); await call(`/api/prospects/${pid}/draft`, 'POST', { step }); notify('Follow-up draft added to the approval queue'); sub = 'Approval queue'; return outreach(); }
      if (a === 'convo') { window.Platform.openConversation(Number(id)); return; }
    } catch (er) { if (er.message !== 'Signed out') notify(er.message); }
  });
  document.addEventListener('submit', async (e) => {
    const f = e.target; if (!f.dataset?.edit) return;
    e.preventDefault(); try { await call(`/api/messages/${f.dataset.edit}`, 'PATCH', Object.fromEntries(new FormData(f))); notify('Saved'); } catch (er) { notify(er.message); }
  });
  window.Platform.outreach = outreach;
})();
