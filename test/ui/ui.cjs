// Authenticated browser test. Runs against the local Worker with mock providers (started by test/integration/run.ts).
const { chromium } = require('playwright');
const assert = require('node:assert/strict');
const BASE = process.env.BASE, ZP = process.env.ZOHO_PORT;
const state = () => fetch(`http://127.0.0.1:${ZP}/__control/state`).then((r) => r.json());
const SECRETS = ['client-secret-xyz', 'client-id-abc', 'tvly-test-key-0000', 'ai-key-test-1234', 'rt-secret-refresh-token-9999'];
(async () => {
  const b = await chromium.launch();
  const log = (m) => console.log('UI ok:', m);
  const errors = [];
  for (const vp of [{ width: 1280, height: 900 }, { width: 390, height: 800 }]) {
    const ctx = await b.newContext({ viewport: vp }); const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push('pageerror: ' + e.message)); page.on('console', (m) => { if (m.type() === 'error' && !/401|400|favicon/.test(m.text())) errors.push('console: ' + m.text()); });
    page.on('dialog', (d) => d.accept());
    await page.goto(BASE + '/'); await page.fill('#email', 'owner@grownownow.com'); await page.fill('#password', 'correct horse battery staple 42'); await page.click('#go');
    await page.waitForURL(BASE + '/'); await page.waitForSelector('#tabs button');
    const tabs = await page.$$eval('#tabs button', (e) => e.map((x) => x.textContent));
    assert.deepEqual(tabs.slice(-6), ['Offer & settings', 'Offers', 'Integrations', 'Outreach', 'Conversations', 'Autopilot'], 'tab order');
    // every tab button is visible inside the viewport (no horizontal scrolling needed)
    for (const t of tabs) { const box = await page.locator(`#tabs button[data-tab="${t}"]`).boundingBox(); assert.ok(box && box.x >= 0 && box.x + box.width <= vp.width + 1, `${t} visible at ${vp.width}px`); }
    log(`navigation shows all ${tabs.length} tabs at ${vp.width}px`);
    if (vp.width < 500) {
      await page.screenshot({ path: 'test/.tmp/mobile-nav.png' }); await page.click('#tabs button[data-tab="Integrations"]'); await page.waitForSelector('#zohoForm'); await ctx.close(); continue; }

    // Offer & settings links to Integrations
    await page.click('#tabs button[data-tab="Offer & settings"]'); await page.click('button:has-text("Open the Integrations tab")'); await page.waitForSelector('#zohoForm'); log('Offer & settings links to Integrations');

    // ---- Integrations: Zoho ----
    assert.equal(await page.inputValue('#ig_zoho_client_secret'), '', 'secret field empty');
    assert.match(await page.getAttribute('#ig_zoho_client_secret', 'placeholder'), /•+.*saved/); assert.equal(await page.getAttribute('#ig_zoho_client_secret', 'type'), 'password');
    for (const s of SECRETS) assert.ok(!(await page.content()).includes(s), 'secret in DOM: ' + s.slice(0, 6));
    await page.fill('#ig_bcc_address', 'new.bcc@example.org'); await page.click('#zohoForm button[type=submit]'); await page.waitForSelector('#zohoForm'); await page.waitForTimeout(600);
    assert.equal(await page.inputValue('#ig_bcc_address'), 'new.bcc@example.org'); log('Zoho Save credentials persists a changed BCC address');
    await page.fill('#ig_bcc_address', 'faith.personal@example.org'); await page.click('#zohoForm button[type=submit]'); await page.waitForTimeout(800);
    await page.fill('#ig_code', 'ui-code-1234567890ab'); await page.click('#exchangeForm button[type=submit]'); await page.waitForSelector('#zohoOut .listrow'); await page.waitForTimeout(800);
    assert.match(await page.textContent('#zohoOut'), /Token refresh/); log('Exchange code stored a token and ran the connection test');
    await page.click('button[data-ig="testZoho"]'); await page.waitForFunction(() => /Read access/.test(document.getElementById('zohoOut').textContent)); assert.ok(!/❌/.test(await page.textContent('#zohoOut'))); log('Test connection passes every step');
    const before = (await state()).sendCalls.length;
    await page.selectOption('#ig_testTo', 'bcc'); await page.click('button[data-ig="sendTest"]'); await page.waitForFunction(() => /Test email sent/.test(document.getElementById('zohoOut').textContent));
    const after = await state(); assert.equal(after.sendCalls.length, before + 1); assert.equal(after.sendCalls.at(-1).toAddress, 'faith.personal@example.org'); log('Send test email reached the mock Zoho API');
    const txt = await page.textContent('#igZoho'); assert.match(txt, /Inbox sync/); assert.match(txt, /Last successful sync/); log('mailbox, Inbox and Sent status shown');
    await page.click('#igZoho button[data-ig="syncNow"]'); await page.waitForSelector('#igZoho'); await page.waitForTimeout(800);

    // ---- Tavily ----
    const tavTxt = await page.textContent('#igTav'); assert.match(tavTxt, /Credits used today/); assert.match(tavTxt, /this month/); assert.match(tavTxt, /basic depth/);
    await page.click('button[data-ig="testTav"]'); await page.waitForFunction(() => { const t = document.getElementById('tavOut').textContent; return t.length > 20 && !/Running/.test(t); }); log('Tavily usage, limits and test result shown: ' + (await page.textContent('#tavOut')).trim().slice(0, 70));
    // ---- AI ----
    await page.selectOption('#ig_ai_provider', 'openai'); await page.fill('#ig_ai_base_url', `http://127.0.0.1:${process.env.AI_PORT}/v1`); await page.fill('#ig_ai_api_key', 'ai-key-test-1234'); await page.fill('#ig_ai_model', 'test-model');
    await page.click('#aiForm button[type=submit]'); await page.waitForSelector('#aiForm'); await page.waitForTimeout(800);
    await page.click('button[data-ig="loadModels"]'); await page.waitForFunction(() => document.querySelectorAll('#aiModels option').length === 2); log('AI model picker loaded 2 models from the provider');
    await page.click('button[data-ig="testAi"]'); await page.waitForFunction(() => /answered/.test(document.getElementById('aiOut').textContent)); log('AI Test connection succeeded');
    // ---- Outreach automation ----
    await page.click('input[data-id="batch"]'); await page.waitForTimeout(900);
    assert.equal((await fetch(BASE + '/api/dashboard', { headers: { Cookie: (await ctx.cookies()).map((c) => `${c.name}=${c.value}`).join('; ') } }).then((r) => r.json())).control.mode, 'batch'); log('Semi-automatic mode saved');
    await page.click('input[data-id="manual"]'); await page.waitForTimeout(900);
    await page.fill('#ig_daily_followup_limit', '4'); await page.fill('#ig_followup_gap_days', '5'); await page.click('#ruleForm button[type=submit]'); await page.waitForTimeout(900);
    assert.equal(await page.inputValue('#ig_followup_gap_days'), '5'); await page.fill('#ig_followup_gap_days', '4'); await page.fill('#ig_daily_followup_limit', '5'); await page.click('#ruleForm button[type=submit]'); await page.waitForTimeout(800); log('limits and follow-up settings save');
    await page.click('#igOut button[data-ig="pause"]'); await page.waitForTimeout(800); assert.match(await page.textContent('#igOut'), /Resume campaign/); await page.click('#igOut button[data-ig="pause"]'); await page.waitForTimeout(800); assert.match(await page.textContent('#igOut'), /Pause campaign/); log('Pause and resume campaign');
    await page.click('#igOut button[data-ig="runNow"]'); await page.waitForTimeout(1500); assert.match(await page.textContent('#igOut'), /Last run/); log('scheduler status shown after Run scheduler now');
    await page.screenshot({ path: 'test/.tmp/integrations-outreach.png' });
    await page.click('#igOut button[data-ig="logs"][data-id="error"]'); await page.waitForSelector('#logBox .listrow'); log('error log filter works');

    // ---- Outreach ----
    await page.click('#tabs button[data-tab="Outreach"]'); await page.waitForSelector('#ouBody');
    for (const s of ['Approval queue', 'Scheduled', 'Sent', 'Needs attention', 'Follow-ups', 'Calendar']) { await page.click(`button[data-ou="sub"][data-id^="${s}"]`); await page.waitForTimeout(700); assert.ok((await page.textContent('#ouBody')).length > 30, s); }
    log('Outreach: all six sections load');
    await page.click('button[data-ou="sub"][data-id^="Sent"]'); await page.waitForTimeout(600); assert.match(await page.textContent('#ouBody'), /Zoho id/);

    // ---- Conversations ----
    await page.click('#tabs button[data-tab="Conversations"]'); await page.waitForSelector('.convo');
    await page.click('.convo:has-text("aynest")'); await page.waitForSelector('#replyForm'); assert.ok(await page.locator('.bubble').count() >= 2); log('Conversations thread shows sent mail and incoming replies');
    await page.click('button[data-cv="assist"]'); await page.waitForFunction(() => document.querySelector('#replyForm textarea').value.length > 20); log('assistant drafted a reply');
    const body = (await page.inputValue('#replyForm textarea')).replace(/\[[^\]]*\]/g, 'confirmed');
    await page.fill('#replyForm textarea', body.replace(/price|fee|cost/gi, 'scope')); await page.click('#replyForm button[type=submit]'); await page.waitForSelector('.bubble.pend');
    await page.click('.bubble.pend input[type=checkbox]'); await page.click('button[data-cv="approveReply"]'); await page.waitForTimeout(900);
    assert.match(await page.textContent('#cvThread'), /scheduled to send/); log('reply saved, approved and scheduled (sending is off, so nothing was sent)');

    // ---- Offers tab ----
    await page.click('#tabs button[data-tab="Offers"]'); await page.waitForSelector('#ofEditor', { state: 'attached' }); await page.waitForSelector('article.lead');
    const n0 = await page.locator('article.lead').count(); assert.ok(n0 >= 6, 'six GrowNowNow offers listed'); log(`Offers tab lists ${n0} offers`);
    await page.click('button[data-of="new"]'); await page.waitForSelector('#ofForm');
    await page.fill('#of_name', 'UI Test Offer'); await page.click('#ofForm button[type=submit]'); await page.waitForSelector('#ofErr:not([hidden])');
    assert.match(await page.textContent('#ofErr'), /search phrase/i); log('creating an active offer without search phrases is refused with a clear message');
    await page.fill('#of_searchPhrases', 'ui widget phrase\nsecond phrase'); await page.fill('#of_priceFrom', '250'); await page.fill('#of_minDeal', '200'); await page.selectOption('#of_dealType', 'one_off'); await page.fill('#of_negativeKeywords', 'intern'); await page.fill('#of_proof', 'Delivered a widget project');
    await page.click('#ofForm button[type=submit]'); await page.waitForSelector('article.lead:has-text("UI Test Offer")'); log('new offer created through the form');
    await page.click('article.lead:has-text("UI Test Offer") button[data-of="edit"]'); await page.waitForSelector('#ofForm'); assert.equal(await page.inputValue('#of_priceFrom'), '250');
    await page.fill('#of_priceFrom', '300'); await page.click('#ofForm button[type=submit]'); await page.waitForSelector('article.lead:has-text("from 300")'); log('editing an offer saves price changes');
    await page.click('article.lead:has-text("UI Test Offer") button[data-of="toggle"]'); await page.waitForSelector('article.lead:has-text("UI Test Offer"):has-text("Paused")');
    await page.click('article.lead:has-text("UI Test Offer") button[data-of="toggle"]'); await page.waitForSelector('article.lead:has-text("UI Test Offer"):has-text("Active")'); log('pause and activate work');
    await page.selectOption('#of_strategy', 'long_term'); await page.click('button[data-of="preview"]'); await page.waitForFunction(() => /credit/.test(document.getElementById('ofPlan').textContent) && document.querySelectorAll('#ofPlan .listrow').length >= 3);
    assert.match(await page.textContent('#ofPlan'), /Long-term contracts/); log('discovery plan preview lists real queries per active offer');
    await page.fill('#of_markets', 'Kenya\nGhana'); await page.fill('#of_brandVoice', 'Plain and warm'); await page.fill('#of_competitors', 'rivalwriters.example'); await page.click('#profForm button[type=submit]'); await page.waitForTimeout(800);
    await page.click('#tabs button[data-tab="Offer & settings"]'); await page.click('#tabs button[data-tab="Offers"]'); await page.waitForSelector('#profForm');
    assert.match(await page.inputValue('#of_markets'), /Kenya/); assert.equal(await page.inputValue('#of_brandVoice'), 'Plain and warm'); log('extended business profile persists');
    await page.fill('#of_markets', 'Nigeria\nUnited Kingdom'); await page.fill('#of_brandVoice', 'Professional and polite'); await page.click('#profForm button[type=submit]'); await page.waitForTimeout(600);
    await page.click('article.lead:has-text("UI Test Offer") button[data-of="toggle"]'); await page.waitForSelector('article.lead:has-text("UI Test Offer"):has-text("Paused")');

    // ---- Discovery run panel with offer selection ----
    await page.click('#tabs button[data-tab="Autopilot"]'); await page.waitForSelector('#offerPick');
    const boxes = await page.locator('[data-offer]').count(); assert.ok(boxes >= 6, 'offer checkboxes'); assert.ok(!(await page.textContent('#offerPick')).includes('UI Test Offer'), 'paused offers are not offered');
    const firstName = (await page.locator('#offerPick label.radio b').first().textContent()).trim();
    await page.uncheck('[data-offer] >> nth=0'); await page.check('[data-prio] >> nth=1'); await page.selectOption('#discStrategy', 'immediate_cash'); await page.click('button[data-ap="planPreview"]');
    await page.waitForFunction(() => /Planned/.test(document.getElementById('discOut').textContent)); const planTxt = await page.textContent('#discOut');
    assert.ok(!planTxt.includes(firstName), 'the unchecked offer is not in the plan'); assert.match(planTxt, /prioritised/); log('offer selection, goal and prioritisation drive the planned searches');
    await page.click('button[data-ap="sub"][data-id="Prospects"]'); await page.waitForSelector('article.lead');
    assert.ok((await page.locator('article.lead:has-text("Offer:")').count()) > 0, 'prospects show their matched offer');
    await page.click('article.lead:has-text("Offer:") >> button[data-ap="recommend"] >> nth=0'); await page.waitForSelector('.rec'); assert.match(await page.textContent('.rec'), /Pricing/); log('sales recommendation renders offer, pricing, proof and approach');
    await page.click('#tabs button[data-tab="Conversations"]'); await page.waitForSelector('.convo'); await page.click('.convo:has-text("aynest")'); await page.waitForSelector('#cvRec');
    await page.waitForFunction(() => document.getElementById('cvRec').textContent.length > 40); log('Conversations shows the sales recommendation');

    // ---- Six discovery modes ----
    await page.click('#tabs button[data-tab="Autopilot"]'); await page.waitForSelector('button[data-ap="sub"][data-id="Overview"]'); await page.click('button[data-ap="sub"][data-id="Overview"]'); await page.waitForSelector('#modePick');
    assert.equal(await page.locator('[data-mode]').count(), 6, 'six discovery modes are offered'); log('Autopilot lists all six discovery modes');
    await page.waitForFunction(() => document.getElementById('readiness').textContent.length > 10);
    for (const m of await page.$$('[data-mode]:checked')) await m.uncheck();
    await page.waitForFunction(() => document.getElementById('runDisc').disabled);
    assert.match(await page.textContent('#readiness'), /Run discovery is disabled/); assert.match(await page.textContent('#readiness'), /No discovery mode is selected/);
    log('Run discovery is disabled with a visible reason when no mode is selected');
    await page.check('[data-mode="explicit"]'); await page.waitForFunction(() => !document.getElementById('runDisc').disabled); log('selecting a mode re-enables Run discovery');
    await page.check('[data-mode="problem"]'); await page.check('[data-mode="trigger"]'); await page.click('button[data-ap="planPreview"]');
    await page.waitForFunction(() => /Planned/.test(document.getElementById('discOut').textContent)); const plan = await page.textContent('#discOut');
    assert.match(plan, /Explicit buying intent/); assert.match(plan, /Problem-based intent/); assert.match(plan, /public discussions/); assert.match(plan, /\(news\)/); log('preview shows each mode with its own searches (discussions, news)');
    await page.click('button[data-ap="sub"][data-id="Prospects"]'); await page.waitForSelector('button[data-ap="pfilter"]');
    await page.click('button[data-ap="pfilter"][data-id="inferred"]'); await page.waitForSelector('article.lead');
    const labels = await page.$$eval('article.lead', (els) => els.map((e) => e.textContent));
    assert.ok(labels.length > 0 && labels.every((t) => /Inferred need \d+\/100/.test(t) && !/Explicit intent \d+/.test(t)), 'inferred filter shows inferred needs only'); log('prospect filter separates inferred needs from explicit intent');
    await page.click('button[data-ap="pfilter"][data-id="explicit"]'); await page.waitForSelector('article.lead');
    assert.ok(await page.$$eval('article.lead', (els) => els.every((e) => /Explicit intent \d+\/100/.test(e.textContent)))); log('explicit filter shows explicit intent only');
    await page.click('button[data-ap="pfilter"][data-id="inferred"]'); await page.waitForSelector('article.lead'); await page.click('article.lead >> button[data-ap="dossier"] >> nth=0'); await page.waitForSelector('.dossier');
    const dos = await page.textContent('.dossier');
    for (const s of ['Source', 'Evidence', 'Business and product', 'Target customer and decision-maker', 'Contact channel', 'Budget evidence', 'Why this prospect is relevant', 'Recommended outreach approach', 'Suggested next action', 'Previous outreach', 'Verified facts', 'Inferred, not verified']) assert.ok(dos.includes(s), 'dossier section ' + s);
    log('dossier shows every section with verified facts apart from inferences');
    await page.click('button[data-ap="pfilter"][data-id="recovery"]'); await page.waitForSelector('article.lead');
    assert.ok(await page.$$eval('article.lead', (els) => els.every((e) => /Recovered \d+\/100/.test(e.textContent)))); log('recovered conversations have their own filter');
    await page.click('button[data-ap="sub"][data-id="Recovery"]'); await page.waitForSelector('button[data-ap="recoveryScan"]'); await page.click('button[data-ap="recoveryScan"]');
    await page.waitForFunction(() => /Scanned \d+ Inbox/.test(document.getElementById('recOut').textContent)); await page.waitForSelector('button[data-ap="recoveryDraft"]'); log('Recovery scan runs from the UI and lists revivable conversations');
    await page.click('#tabs button[data-tab="Autopilot"]'); await page.click('button[data-ap="sub"][data-id="Funnel"]'); await page.waitForFunction(() => /From search result to sale/.test(document.body.textContent));
    for (const t of ['Raw search results', 'Rejected', 'Research candidates', 'Contactable prospects', 'Outreach ready', 'Credits per actionable', 'Kept for research']) assert.ok((await page.textContent('#apBody')).includes(t), 'funnel shows ' + t);
    log('Funnel shows every stage, rejection reasons, credit split and efficiency');
    await page.click('button[data-ap="sub"][data-id="Raw results"]'); await page.waitForFunction(() => /Everything the searches returned/.test(document.body.textContent)); log('Raw results view loads');
    await page.click('button[data-ap="sub"][data-id="Prospects"]'); await page.waitForSelector('button[data-ap="pfilter"][data-id="rejected"]'); await page.click('button[data-ap="pfilter"][data-id="rejected"]'); await page.waitForSelector('button[data-ap="bulkRestore"]');
    assert.ok(await page.$('button[data-ap="requalify"]'), 'requalify button'); log('Prospects offer queue filters, a requalify button and bulk restore for rejected ones');
    await page.click('#tabs button[data-tab="Offers"]'); await page.click('button[data-of="new"]'); await page.waitForSelector('#of_problemPhrases'); log('offer editor has the plain-language problem phrases field');
  }
  await b.close();
  if (errors.length) { console.log('BROWSER ERRORS\n' + errors.join('\n')); process.exit(1); }
  console.log('no browser errors');
})().catch((e) => { console.error(e); process.exit(1); });
