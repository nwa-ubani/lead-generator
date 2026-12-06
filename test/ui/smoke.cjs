// Browser smoke test: sign in, open every tab, make sure nothing throws. Needs the Worker on :8799 (see docs/TESTING.md).
const { chromium } = require('playwright');
(async () => {
  const base = process.env.BASE || 'http://127.0.0.1:8799';
  const b = await chromium.launch(); const page = await b.newPage({ viewport: { width: 1280, height: 900 } });
  const errors = []; page.on('pageerror', (e) => errors.push('pageerror: ' + e.message)); page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.goto(base + '/'); if (!page.url().endsWith('/login')) throw new Error('expected redirect to login, got ' + page.url());
  await page.fill('#email', 'owner@grownownow.com'); await page.fill('#password', 'correct horse battery staple 42'); await page.click('#go');
  await page.waitForURL(base + '/'); await page.waitForSelector('#tabs button');
  const tabs = await page.$$eval('#tabs button', (els) => els.map((e) => e.textContent));
  const seen = [];
  for (const t of tabs) {
    await page.click(`#tabs button[data-tab="${t}"]`); await page.waitForTimeout(700);
    const txt = (await page.textContent('#view')).trim(); if (txt.length < 20) throw new Error('empty tab ' + t); seen.push(t);
    if (t === 'Autopilot') for (const s of ['Prospects', 'Approval queue', 'Calendar', 'Mailbox', 'Assistant', 'Sales', 'Suppression', 'Activity']) { await page.click(`[data-ap="sub"][data-id="${s}"]`); await page.waitForTimeout(500); if ((await page.textContent('#apBody')).length < 10) throw new Error('empty sub ' + s); }
  }
  await page.click('#tabs button[data-tab="Integrations"]'); await page.waitForSelector('#zohoForm');
  await page.screenshot({ path: process.env.SHOT || 'test/.tmp/integrations.png', fullPage: false });
  const html = await page.content(); for (const x of ['client-secret-xyz', 'tvly-test-key-0000']) if (html.includes(x)) throw new Error('secret in DOM');
  console.log('tabs ok:', seen.join(', ')); if (errors.length) { console.log('ERRORS\n' + errors.join('\n')); process.exitCode = 1; } else console.log('no browser errors');
  await b.close();
})().catch((e) => { console.error(e); process.exit(1); });
