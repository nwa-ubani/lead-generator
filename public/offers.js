'use strict';
/* Offers tab: business-level profile plus any number of independent products or services.
   Every field is saved to the server and used by discovery queries, matching, scoring, drafting and recommendations. */
(() => {
  const { q, E, call, fmt, pill, mkbtn } = window.Platform.h;
  const btn = mkbtn('of');
  const CUR = ['USD', 'NGN', 'GBP', 'EUR', 'GHS', 'KES', 'ZAR', 'CAD', 'AUD'];
  const CH = ['Email', 'LinkedIn', 'WhatsApp', 'Public thread', 'Marketplace', 'Other'];
  const DEAL = [['either', 'Either one-off or retainer'], ['one_off', 'One-off project'], ['retainer', 'Retainer or long-term contract']];
  const STRAT = [['balanced', 'Balanced'], ['immediate_cash', 'Immediate cash (short, one-off projects first)'], ['long_term', 'Long-term contracts (retainers first)']];
  let editing = null; // null = closed, 0 = new, id = existing
  let data = { offers: [], strategy: 'balanced' };

  const lines = (a) => (a || []).join('\n');
  const field = (label, name, value = '', type = 'text', extra = '', help = '') => `<div class="field"><label for="of_${name}">${E(label)}</label><input id="of_${name}" name="${name}" type="${type}" value="${E(value)}" ${extra}>${help ? `<small>${E(help)}</small>` : ''}</div>`;
  const area = (label, name, value = '', rows = 3, help = '') => `<div class="field"><label for="of_${name}">${E(label)}</label><textarea id="of_${name}" name="${name}" rows="${rows}">${E(value)}</textarea>${help ? `<small>${E(help)}</small>` : ''}</div>`;
  const select = (label, name, opts, value) => `<div class="field"><label for="of_${name}">${E(label)}</label><select id="of_${name}" name="${name}">${opts.map(([v, l]) => `<option value="${E(v)}" ${v === value ? 'selected' : ''}>${E(l)}</option>`).join('')}</select></div>`;

  async function offers() {
    q('view').innerHTML = `<section class="panel"><h2>Offers</h2><p class="muted">Loading…</p></section>`;
    try {
      const [o, prof] = await Promise.all([call('/api/offers'), call('/api/profile')]);
      data = o; const act = o.offers.filter((x) => x.status === 'active').length;
      q('view').innerHTML = `
      <section class="panel"><div class="sectionhead"><h2>Your offers</h2><span>${pill(act + ' active', act === 0)} ${pill(o.offers.length - act + ' paused')}</span></div>
        <p class="muted">Each offer is searched for, matched, scored, drafted and priced on its own. Paused offers are ignored by discovery and matching. Nothing here is sent anywhere: it feeds the discovery engine, scoring, outreach drafts and the sales assistant.</p>
        <div class="actions">${btn('+ New offer', 'new', '', 'primary')}${btn('Load GrowNowNow starter offers', 'seed')}</div>
        <div id="ofEditor"></div>
        ${o.offers.map(card).join('') || '<div class="empty">No offers yet. Create one, or load the six GrowNowNow starter offers and then review and complete them.</div>'}</section>
      <section class="panel" style="margin-top:16px"><h2>Discovery plan preview</h2>
        <p class="muted">Shows exactly which searches discovery would run for your active offers, and how the credits are split, without spending any credits. The goal decides which offers get more searches.</p>
        <div class="two"><div class="field"><label for="of_strategy">Goal for the next run</label><select id="of_strategy">${STRAT.map(([v, l]) => `<option value="${v}" ${v === o.strategy ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
        <div class="actions">${btn('Preview searches', 'preview', '', 'primary')}</div><div id="ofPlan"></div>
        <p class="muted">Run discovery from Autopilot > Overview, where you can also choose which offers to include and which to prioritise.</p></section>
      <section class="panel" style="margin-top:16px"><h2>Business profile</h2>
        <p class="muted">Shared by every offer. Your original seller profile under "Offer & settings" is unchanged.</p>
        <form id="profForm">
          <div class="two">${field('Business name', 'business', prof.business)}${field('Business website', 'website', prof.website, 'url')}</div>
          <div class="two">${field('Business location', 'location', prof.location, 'text', '', 'City and country, for example Lagos, Nigeria')}${area('Markets served (one per line)', 'markets', lines(prof.markets), 3, 'Used in search queries, for example Nigeria, United Kingdom, International')}</div>
          ${area('Portfolio URLs (one per line)', 'portfolioUrls', lines(prof.portfolioUrls), 3, 'Offered as examples of your work in drafts when an offer has no links of its own.')}
          ${area('Competitors (names or domains, one per line)', 'competitors', lines(prof.competitors), 3, 'Competitor domains are never searched for prospects and are excluded from results.')}
          ${area('Brand voice', 'brandVoice', prof.brandVoice, 3, 'For example: warm, plain English, short sentences, never salesy. Guides tone in AI drafts and template greetings.')}
          ${area('Business credentials and verified results (one per line)', 'credentials', prof.credentials, 5, 'Only facts you can prove. Drafts may quote lines that contain no prices or percentages. The assistant never invents testimonials, clients or results.')}
          <details><summary>Search rules from your original profile</summary>
          ${area('Services list (fallback used only when no offers exist)', 'services', lines(prof.services), 3)}${area('Target customers (fallback)', 'audiences', lines(prof.audiences), 2)}${area('Other locations (fallback)', 'locations', lines(prof.locations), 2)}
          ${area('Excluded sites (never searched, never prospected)', 'excludeDomains', lines(prof.excludeDomains), 2)}${area('Excluded wording (unpaid, volunteer and similar)', 'excludeTerms', lines(prof.excludeTerms), 3)}</details>
          <div class="actions"><button class="primary" type="submit">Save business profile</button></div></form></section>`;
      q('profForm').onsubmit = async (e) => {
        e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
        for (const k of ['markets', 'portfolioUrls', 'competitors', 'services', 'audiences', 'locations', 'excludeDomains', 'excludeTerms']) f[k] = f[k].split(/\n+/).map((x) => x.trim()).filter(Boolean);
        try { await call('/api/profile', 'PUT', f); notify('Business profile saved'); } catch (er) { notify(er.message); }
      };
      if (editing !== null) openEditor(editing);
    } catch (e) { if (e.message !== 'Signed out') q('view').innerHTML = `<section class="panel"><h2>Offers</h2><p class="notice">${E(e.message)}</p></section>`; }
  }

  function card(o) {
    const price = o.priceFrom > 0 ? `from ${o.priceFrom.toLocaleString('en')} ${o.currency}${o.minDeal > 0 ? ', minimum ' + o.minDeal.toLocaleString('en') : ''}` : 'no price set';
    return `<article class="lead"><div class="sectionhead"><h3>${E(o.name)}</h3><span>${o.status === 'active' ? pill('Active') : pill('Paused', true)} ${pill(({ one_off: 'One-off', retainer: 'Retainer', either: 'Either' })[o.dealType])}</span></div>
      <p>${E(o.description.slice(0, 220))}</p>
      <p class="tag">${E(price)} · deposit ${o.depositPct}% · delivery ${E(o.deliveryTime || 'not set')} · capacity ${E(o.weeklyCapacity || 'not set')} · channel ${E(o.channel)}</p>
      <p class="tag">Searches for: ${o.searchPhrases.map((s) => `<span class="chip sm">${E(s)}</span>`).join(' ') || '<b>nothing yet</b>'}</p>
      <p class="tag">Plain-language problems: ${(o.problemPhrases || []).map((s) => `<span class="chip sm">${E(s)}</span>`).join(' ') || 'none (the written customer problem is used)'}</p>
      <p class="tag">Prospects ${o.stats.prospects} · engaged ${o.stats.engaged} · won ${o.stats.won} · cash received ${o.stats.paid.toLocaleString('en')}</p>
      ${o.readiness.length ? `<details><summary>${o.readiness.length} thing(s) to complete</summary>${o.readiness.map((w) => `<div class="listrow">${E(w)}</div>`).join('')}</details>` : '<p class="tag">✅ Profile complete</p>'}
      <div class="actions">${btn('Edit', 'edit', o.id)}${btn(o.status === 'active' ? 'Pause' : 'Activate', 'toggle', o.id + ':' + (o.status === 'active' ? 'paused' : 'active'), o.status === 'active' ? 'secondary' : 'primary')}${btn('Delete', 'delete', o.id)}</div></article>`;
  }

  function openEditor(id) {
    editing = id; const o = id ? data.offers.find((x) => x.id === id) : null; const v = o || { name: '', status: 'active', description: '', problem: '', outcome: '', icp: '', industries: [], decisionMakers: [], buyingSignals: [], searchPhrases: [], problemPhrases: [], negativeKeywords: [], priceFrom: '', minDeal: '', currency: 'USD', depositPct: 50, deliveryTime: '', weeklyCapacity: '', proof: '', proofUrls: [], channel: 'Email', exclusions: [], dealType: 'either' };
    const box = q('ofEditor'); if (!box) return;
    box.innerHTML = `<form id="ofForm" class="lead" style="border-color:#77a959"><h3>${o ? 'Edit offer' : 'New offer'}</h3>
      ${field('Product or service name', 'name', v.name, 'text', 'required maxlength="120"')}
      ${area('Description', 'description', v.description, 3)}
      <div class="two">${area('Customer problem', 'problem', v.problem, 3, 'Used to frame outreach and recommendations.')}${area('Desired customer outcome', 'outcome', v.outcome, 3)}</div>
      ${area('Ideal customer profile', 'icp', v.icp, 2)}
      <div class="two">${area('Target industries (one per line)', 'industries', lines(v.industries), 4, 'Used in search queries and to score a segment match.')}${area('Target decision-makers (one per line)', 'decisionMakers', lines(v.decisionMakers), 4, 'A contact with a matching role scores higher for authority.')}</div>
      <div class="two">${area('Buying signals (one per line)', 'buyingSignals', lines(v.buyingSignals), 4, 'Phrases that show someone wants to buy this. They count as buying intent and raise the match score.')}${area('Search phrases (one per line)', 'searchPhrases', lines(v.searchPhrases), 4, 'The core of discovery: each phrase becomes live searches. Required for an active offer.')}</div>
      ${area('Customer problems in plain language (one per line)', 'problemPhrases', lines(v.problemPhrases), 4, 'How customers describe the pain without naming your service, for example "our email open rates are low". Problem-based discovery searches public discussions for these.')}
      <div class="two">${area('Negative search keywords (one per line)', 'negativeKeywords', lines(v.negativeKeywords), 3, 'A result containing any of these is discarded for this offer.')}${area('Offer-specific exclusions (one per line)', 'exclusions', lines(v.exclusions), 3, 'Work you will not do for this offer.')}</div>
      <div class="two">${field('Starting price', 'priceFrom', v.priceFrom, 'number', 'min="0" step="0.01"', 'Shown in recommendations. Never invented: leave empty if unsure.')}${field('Minimum viable deal', 'minDeal', v.minDeal, 'number', 'min="0" step="0.01"', 'Stated budgets below this are flagged and score lower.')}
        ${select('Currency', 'currency', CUR.map((c) => [c, c]), v.currency)}${field('Deposit percentage', 'depositPct', v.depositPct, 'number', 'min="0" max="100"')}
        ${field('Delivery time', 'deliveryTime', v.deliveryTime, 'text', '', 'For example 5 days, 2 weeks. Short delivery favours the immediate cash goal.')}${field('Weekly capacity', 'weeklyCapacity', v.weeklyCapacity, 'text', '', 'For example 3 projects per week')}
        ${select('Preferred deal type', 'dealType', DEAL, v.dealType)}${select('Preferred outreach channel', 'channel', CH.map((c) => [c, c]), v.channel)}</div>
      ${area('Relevant portfolio and proof (one per line)', 'proof', v.proof, 4, 'Real results or experience you can prove. Lines without prices or percentages may be quoted in drafts.')}
      ${area('Portfolio and proof links (one per line)', 'proofUrls', lines(v.proofUrls), 3)}
      ${select('Status', 'status', [['active', 'Active: searched and matched'], ['paused', 'Paused: ignored by discovery']], v.status)}
      <p class="notice" id="ofErr" role="alert" hidden></p>
      <div class="actions"><button class="primary" type="submit">${o ? 'Save changes' : 'Create offer'}</button>${btn('Cancel', 'cancel')}</div></form>`;
    q('ofForm').onsubmit = async (e) => {
      e.preventDefault(); const f = Object.fromEntries(new FormData(e.target));
      try { if (o) await call('/api/offers/' + o.id, 'PUT', f); else await call('/api/offers', 'POST', f); editing = null; notify(o ? 'Offer saved' : 'Offer created'); offers(); }
      catch (er) { const p = q('ofErr'); p.hidden = false; p.textContent = er.message; p.scrollIntoView({ block: 'center' }); }
    };
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  document.addEventListener('click', async (e) => {
    const el = e.target.closest('[data-of]'); if (!el) return;
    const a = el.dataset.of, id = el.dataset.id;
    try {
      if (a === 'new') return openEditor(0);
      if (a === 'edit') return openEditor(Number(id));
      if (a === 'cancel') { editing = null; q('ofEditor').innerHTML = ''; return; }
      if (a === 'seed') { const r = await call('/api/offers/seed-grownownow', 'POST', {}); notify(r.added ? `${r.added} starter offers added. Review them and add your prices and proof.` : 'All six starter offers already exist.'); return offers(); }
      if (a === 'toggle') { const [oid, st] = id.split(':'); await call(`/api/offers/${oid}/status`, 'POST', { status: st }); notify(st === 'active' ? 'Offer activated' : 'Offer paused'); return offers(); }
      if (a === 'delete') { if (!confirm('Delete this offer? Offers linked to prospects or messages cannot be deleted; pause them instead.')) return; await call('/api/offers/' + id, 'DELETE'); notify('Deleted'); return offers(); }
      if (a === 'preview') {
        const strategy = q('of_strategy').value; q('ofPlan').innerHTML = '<p class="muted">Planning…</p>';
        const r = await call('/api/discovery/preview', 'POST', { strategy });
        q('ofPlan').innerHTML = !r.usingOffers ? `<p class="notice">${E(r.note)}</p>` : `<p class="muted">Goal: <b>${E(STRAT.find((s) => s[0] === r.strategy)[1])}</b>. ${r.credits} search credit(s) of today's remaining budget (${r.budget}).</p>` + (r.offers.map((x) => `<div class="listrow"><b>${E(x.name)}</b> ${pill(x.credits + ' credit(s)')}<br><small>${x.queries.map(E).join('<br>')}</small></div>`).join('') || '<div class="empty">No active offer can produce searches. Activate an offer with search phrases.</div>');
      }
    } catch (er) { if (er.message !== 'Signed out') notify(er.message); }
  });
  window.Platform.offers = offers;
})();
