'use strict';
/* Conversations tab: every prospect you have written to or heard from, with the full thread, reply drafting and approval. */
(() => {
  const { q, E, call, fmt, pill, mkbtn, go, recHtml } = window.Platform.h;
  const btn = mkbtn('cv');
  let selected = 0, dash = null;
  const classLabel = { reply: 'Reply', decline: 'Declined', unsubscribe: 'Unsubscribed', bounce: 'Bounced', auto_reply: 'Auto reply', question: 'Question', price: 'Asked about price', interested: 'Interested', objection: 'Objection', other: 'Reply' };

  async function conversations() {
    q('view').innerHTML = `<section class="panel"><h2>Conversations</h2><p class="muted">Loading…</p></section>`;
    try {
      const [d, r, un] = await Promise.all([call('/api/dashboard'), call('/api/conversations'), call('/api/mail/unmatched')]);
      dash = d; const tz = d.control.tz;
      q('view').innerHTML = `<section class="panel"><div class="sectionhead"><h2>Conversations</h2>${btn('Sync Inbox and Sent now', 'sync', '', 'primary')}</div>
        <p class="muted">Sent emails and incoming replies from your Zoho mailbox, grouped by prospect. Last sync: ${E(fmt(d.sync.lastOkAt, tz))}${d.sync.lastError ? ' · <b>sync error:</b> ' + E(d.sync.lastError.slice(0, 120)) : ''}. A reply, decline, bounce or unsubscribe stops automated messages to that contact. ${d.sync.coverageComplete ? 'Mailbox coverage confirmed.' : 'Mailbox coverage incomplete: sending is blocked.'}</p></section>
        <div class="layout" style="margin-top:16px"><section class="panel"><h3>Prospects</h3>${r.conversations.map((c) => `<div class="listrow convo ${c.id === selected ? 'sel' : ''}" data-cv="open" data-id="${c.id}" role="button" tabindex="0"><b>${E(c.company)}</b> ${c.inbound ? pill(c.inbound + ' incoming', true) : ''} ${c.last_class ? pill(classLabel[c.last_class] || c.last_class, ['bounce', 'unsubscribe', 'decline'].includes(c.last_class)) : ''}<br><small>${E(c.status)} · ${E(fmt(c.last_activity, tz))}</small>${c.last_snippet ? `<br><small>${E(c.last_snippet.slice(0, 90))}</small>` : ''}</div>`).join('') || '<div class="empty">No conversations yet. They appear after you send an email or a reply arrives.</div>'}
          ${un.events.length ? `<details style="margin-top:12px"><summary>Other inbox mail not linked to a prospect (${un.events.length})</summary>${un.events.map((e) => `<div class="listrow"><b>${E(e.from_addr)}</b> · ${E(e.subject)}<br><small>${E(fmt(e.occurred_at, tz))} · ${E(e.snippet.slice(0, 100))}</small></div>`).join('')}</details>` : ''}</section>
        <section class="panel" id="cvThread"><div class="empty">Select a conversation.</div></section></div>`;
      if (selected) await open(selected);
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Conversations</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  async function open(id) {
    selected = id;
    document.querySelectorAll('.convo').forEach((x) => x.classList.toggle('sel', Number(x.dataset.id) === id));
    const box = q('cvThread'); if (!box) return;
    box.innerHTML = '<p class="muted">Loading…</p>';
    try {
      const r = await call('/api/prospects/' + id), p = r.prospect, tz = dash.control.tz;
      const items = [
        ...r.messages.filter((m) => m.status === 'sent').map((m) => ({ at: m.sent_at, dir: 'out', title: `Sent: ${m.subject}`, text: m.body, tag: m.kind + (m.threaded ? ' · in thread' : '') })),
        ...r.events.filter(e=>e.folder==='sent' && !r.messages.some(m=>m.zoho_message_id===e.zoho_message_id)).map(e=>({at:e.occurred_at,dir:'out',title:`Sent: ${e.subject}`,text:e.snippet,tag:'Zoho Sent'})),
        ...r.events.filter((e) => e.folder === 'inbox').map((e) => ({ at: e.occurred_at, dir: 'in', from:e.from_addr, title: `Received: ${e.subject}`, text: e.snippet, tag: classLabel[e.classification] || e.classification || 'incoming', warn: ['bounce', 'unsubscribe', 'decline'].includes(e.classification) })),
      ].sort((a, b) => a.at - b.at);
      const pending = r.messages.filter((m) => ['pending_approval', 'scheduled'].includes(m.status) && m.kind === 'reply');
      const lastIn = [...r.events].reverse().find((e) => e.folder === 'inbox');
      const stopped = ['declined', 'bounced', 'unsubscribed'].includes(p.status);
      box.innerHTML = `<div class="sectionhead"><h2>${E(p.company)}</h2>${pill(p.status, stopped)}</div>
        <details id="cvRec"><summary>Sales recommendation for this prospect</summary><p class="muted">Loading…</p></details>
        <p class="tag">${E(p.contact_email)} · score ${p.score} · <a href="${E(p.source_url)}" target="_blank" rel="noopener noreferrer">original source ↗</a></p>
        ${items.map((i) => `<div class="bubble ${i.dir}"><small>${i.dir === 'out' ? 'You' : E(i.from || p.contact_email)} · ${E(fmt(i.at, tz))} · ${E(i.tag)}</small><br><b>${E(i.title)}</b><pre class="msg">${E(i.text)}</pre>${i.warn ? '<small>Contact suppressed automatically.</small>' : ''}</div>`).join('') || '<div class="empty">No sent or received mail yet.</div>'}
        <p class="muted">Incoming text is the preview Zoho provides. Open the full email in Zoho for attachments and long messages.</p>
        ${pending.map((m) => `<div class="bubble out pend"><small>${E(m.status === 'scheduled' ? 'Approved, scheduled to send' : 'Waiting for your approval')}</small><br><b>${E(m.subject)}</b><pre class="msg">${E(m.body)}</pre><div class="actions">${m.status === 'pending_approval' ? `<label><input type="checkbox" id="cvOk${m.id}"> I reviewed this reply</label>${btn('Approve reply', 'approveReply', m.id, 'primary')}` : ''}${btn('Discard', 'cancel', m.id)}</div></div>`).join('')}
        ${stopped ? `<p class="notice">This contact is ${E(p.status)}. No messages can be sent to them.</p>` : `<hr><h3>Reply</h3>
          <form id="replyForm" data-pid="${p.id}"><div class="field"><label>Subject</label><input name="subject" value="${E('Re: ' + (items.filter((x) => x.dir === 'out')[0]?.title.replace(/^Sent: /, '').replace(/^Re: /, '') || p.company))}"></div>
          <div class="field"><label>Message</label><textarea name="body" rows="8" placeholder="Write your reply, or use the assistant."></textarea></div>
          <div class="actions"><select id="cvKind">${[['reply', 'Reply to a customer'], ['objection', 'Handle an objection'], ['negotiation', 'Negotiation'], ['quotation', 'Quotation'], ['followup', 'Follow-up'], ['payment', 'Payment reminder'], ['repeat', 'Repeat purchase']].map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>${btn('Draft with assistant', 'assist', p.id)}<button class="primary" type="submit">Save reply for approval</button></div>
          <p class="muted" id="cvNote">${E(dash.ai.label)}. Replies always need your approval and send only when live sending is on. Fill in any [bracketed] price or terms yourself.</p></form>`}
        <hr><h3>Deal</h3><div class="actions">${['in_conversation', 'quote_sent', 'won', 'lost'].map((s) => btn('Mark ' + s.replace('_', ' '), 'status', p.id + ':' + s, p.status === s ? 'primary' : 'secondary')).join('')}${btn('Do not contact again', 'suppress', p.contact_email)}</div>
        <p class="muted">Record quotes and cleared payments under Autopilot > Sales.</p>`;
      box.dataset.last = lastIn ? lastIn.snippet : '';
      call('/api/prospects/' + id + '/recommendation').then((rec) => { const d = q('cvRec'); if (d) d.innerHTML = '<summary>Sales recommendation for this prospect</summary>' + recHtml(rec); }).catch(() => {});
      const f = q('replyForm'); if (f) f.onsubmit = async (e) => {
        e.preventDefault(); const o = Object.fromEntries(new FormData(f));
        try { await call(`/api/prospects/${p.id}/reply`, 'POST', o); notify('Reply saved. Review and approve it above.'); open(p.id); } catch (er) { notify(er.message); }
      };
    } catch (e) { box.innerHTML = `<p class="notice">${E(e.message)}</p>`; }
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-cv]'); if (!el) return;
    const a = el.dataset.cv, id = el.dataset.id;
    try {
      if (a === 'open') return open(Number(id));
      if (a === 'sync') { notify('Syncing…'); const r = await call('/api/mail/sync', 'POST', {}); notify(`Synced ${r.inbox} inbox and ${r.sent} sent messages; ${r.replies} replies handled`); return conversations(); }
      if (a === 'assist') {
        const f = q('replyForm'), note = q('cvNote'); note.textContent = 'Drafting…';
        const r = await call('/api/assist', 'POST', { kind: q('cvKind').value, prospect_id: Number(id), inbound: q('cvThread').dataset.last || '' });
        if (!r.text) { note.textContent = r.notes.join(' '); return; }
        f.elements.body.value = r.text; note.textContent = (r.by === 'ai' ? 'AI draft. ' : 'Rule-based template. ') + r.notes.join(' ') + (r.reasons.length ? ' Review needed: ' + r.reasons.join('; ') + '.' : ''); return;
      }
      if (a === 'approveReply') {
        const box = q('cvOk' + id); const r = await call('/api/messages/approve', 'POST', { ids: [Number(id)], confirm_sensitive: !!box?.checked });
        if (!r.results[0].ok) throw Error(r.results[0].error); notify('Reply approved. It sends on the next scheduler run (within 10 minutes) when live sending is on.'); return open(selected);
      }
      if (a === 'cancel') { await call(`/api/messages/${id}/cancel`, 'POST', {}); return open(selected); }
      if (a === 'status') { const [pid, st] = id.split(':'); await call(`/api/prospects/${pid}`, 'PATCH', { status: st }); notify('Updated'); return conversations(); }
      if (a === 'suppress') { if (!confirm('Never contact ' + id + ' again?')) return; await call('/api/suppressions', 'POST', { value: id }); notify('Added to the do-not-contact list'); return conversations(); }
    } catch (er) { if (er.message !== 'Signed out') notify(er.message); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.matches?.('.convo')) open(Number(e.target.dataset.id)); });

  window.Platform.conversations = conversations;
  window.Platform.openConversation = (id) => { selected = id; tab = 'Conversations'; render(); };
})();
