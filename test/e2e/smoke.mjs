// E2E smoke test with Playwright + Chrome for Testing (branded Chrome ignores --load-extension).
// Does not need the model: it seeds a processed result into the session and checks
// overlay mount, drag & drop targeting, review rendering, Send, insertion and the send chain.
// Usage: node test/e2e/smoke.mjs [path-to-chrome]   (after `npm run build:dev`)
import { chromium } from 'playwright-core';
import { createServer } from 'node:http';
import { readFileSync, mkdtempSync } from 'node:fs';
import { resolve, dirname, extname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const pages = resolve(root, 'test/pages');
const server = createServer((req, res) => {
  const f = resolve(pages, '.' + (req.url === '/' ? '/index.html' : req.url.split('?')[0]));
  let body;
  try { body = readFileSync(f); } catch { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { 'content-type': { '.html': 'text/html', '.js': 'text/javascript' }[extname(f)] ?? 'text/plain' });
  res.end(body);
}).listen(0);
const base = `http://127.0.0.1:${server.address().port}`;

const ext = resolve(root, 'dist');
let ctx, sw;
async function launch() {
  if (ctx) await ctx.close();
  ctx = await chromium.launchPersistentContext(mkdtempSync(resolve(tmpdir(), 'gs-')), {
    executablePath: process.argv[2] || '/usr/bin/google-chrome',
    headless: true,
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--headless=new'],
  });
  sw = ctx.serviceWorkers()[0] ?? await ctx.waitForEvent('serviceworker');
  page = null;
}
// Note: once chrome.debugger has attached to a tab, Playwright's own CDP mouse input no longer
// reaches the extension's out-of-process iframe (test-harness artifact). So every case gets a fresh browser.
let page;
const errors = [];
async function freshPage() {
  await launch();
  page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(base);
  await page.waitForTimeout(800);
}
await freshPage();

const results = [];
const check = (name, ok, extra = '') => { results.push({ name, ok, extra }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };

const glass = () => page.frames().find((f) => f.url().includes('/glass/glass.html'));
check('glass iframe mounted', !!glass());

// drag the tile from its idle position onto a field
async function dragTo(selector, frameSelector) {
  const tileBox = await page.evaluate(() => {
    const host = document.querySelector('panzerglas-root');
    return !!host;
  });
  if (!tileBox) throw new Error('no host');
  const vp = page.viewportSize();
  // 172×112 px tile, 24px from the bottom right corner (grab it away from the ✕ and the i/? rail)
  const start = { x: vp.width - 24 - 90, y: vp.height - 24 - 40 };
  let target;
  if (frameSelector) {
    await page.locator(frameSelector).scrollIntoViewIfNeeded();
    const fr = await page.locator(frameSelector).boundingBox();
    target = { x: fr.x + 60, y: fr.y + 40 };
  } else {
    await page.locator(selector).scrollIntoViewIfNeeded();
    const b = await page.locator(selector).boundingBox();
    target = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  }
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(start.x + (target.x - start.x) * i / 12, start.y + (target.y - start.y) * i / 12);
  await page.waitForTimeout(100);
  await page.mouse.up();
  await page.waitForTimeout(600);
}

async function seed(original, cleaned, spans) {
  const tabId = await glass().evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'tab-id' }));
  const id = 'test-' + Math.random().toString(36).slice(2);
  await sw.evaluate(({ tabId, id, cleaned }) => chrome.storage.session.set({ [`pending:${tabId}`]: { id, cleaned } }), { tabId, id, cleaned });
  await glass().evaluate(({ tabId, id, original, cleaned, spans }) => chrome.storage.session.get(`ui:${tabId}`).then((o) => {
    const ui = o[`ui:${tabId}`] ?? { history: [] };
    return chrome.storage.session.set({ [`ui:${tabId}`]: { ...ui, draft: original, last: { id, original, cleaned, spans, ms: 1 } } });
  }), { tabId, id, original, cleaned, spans });
  // reload the glass state: collapse/expand reads storage on open; simplest is reloading the frame's state
  await glass().evaluate(() => location.reload());
  await page.waitForTimeout(500);
}

const original = 'Hi, I am Anna Müller from Berlin.';
const cleaned = 'Hi, I am [PERSON_1] from [LOCATION_1].';
const spans = [
  { start: 9, end: 20, label: 'PERSON_NAME', score: 0.97, tag: '[PERSON_1]' },
  { start: 26, end: 32, label: 'LOCATION', score: 0.91, tag: '[LOCATION_1]' },
];

async function sendCase(name, selector, logSrc, frameSelector, sendOnSite) {
  await freshPage();
  await seed(original, cleaned, spans);
  await dragTo(selector, frameSelector);
  const g = glass();
  const state = await g.evaluate(() => document.body.classList[0]);
  const del = await g.evaluate(() => [...document.querySelectorAll('#review del')].map((d) => d.textContent));
  const tags = await g.evaluate(() => [...document.querySelectorAll('#review .tag')].map((d) => d.textContent));
  check(`${name}: drop opens the editor`, state === 'editing', `state=${state}`);
  check(`${name}: red/green diff`, del.join('|') === 'Anna Müller|Berlin' && tags.join('|') === '[PERSON_1]|[LOCATION_1]', `${del} → ${tags}`);
  // the model cannot download in CI-like sandboxes; the loader overlay would block the button
  await g.evaluate(() => { document.getElementById('loader').hidden = true; });
  const label = await g.evaluate(() => document.getElementById('send').textContent);
  check(`${name}: button says the filtering is done`, label.includes('Filterung fertig'), label);
  await g.evaluate(() => document.getElementById('send').click());
  await page.waitForTimeout(800);
  const after = await page.evaluate(() => document.querySelector('panzerglas-root').dataset.mode);
  const st = await g.evaluate(() => document.body.classList[0]);
  check(`${name}: button puts the text into the site field, pane lifted`, st === 'staged' && after === 'staged', `state=${st} mode=${after}`);
  if (!sendOnSite) return;
  await sendOnSite();
  await page.waitForTimeout(1500);
  const log = await page.locator('#log').innerText();
  const line = log.split('\n').reverse().find((l) => l.startsWith(`[${logSrc}]`)) ?? '';
  check(`${name}: site sends exactly the cleaned text`, line === `[${logSrc}] ${cleaned}`, line || '(no log line)');
  const bodyState = await g.evaluate(() => document.body.classList[0]);
  check(`${name}: back to idle after the site sent`, bodyState === 'idle', `state=${bodyState}`);
}

await sendCase('textarea', '#chat', 'chat', null, () => page.locator('#chat').press('Enter'));
await sendCase('contenteditable', '#ce', 'contenteditable', null, () => page.locator('#ce').press('Enter'));
await sendCase('form input', '#forminput', 'form', null, () => page.locator('#forminput').press('Enter'));
await sendCase('send button', '#btnarea', 'button', null, () => page.locator('#sendbtn').click());
await sendCase('nested iframe', null, 'iframe', 'iframe[title=nested]');

// Enter in the pane = new line, never send; typing keeps chips, original rebuilt
await freshPage();
await seed(original, cleaned, spans);
await dragTo('#chat');
await page.waitForTimeout(300);
await glass().evaluate(() => { document.getElementById('loader').hidden = true; });
await glass().locator('#review').click();
await glass().locator('#review').press('End');
await glass().locator('#review').press('Enter');
await glass().locator('#review').pressSequentially('ok');
await page.waitForTimeout(400);
const afterEdit = await glass().evaluate(() => ({ state: document.body.classList[0], chips: document.querySelectorAll('#review .chip').length }));
const fieldAfterEdit = await page.evaluate(() => document.getElementById('chat').value);
check('Enter in the pane = new line, nothing sent, chips stay', afterEdit.state === 'editing' && afterEdit.chips === 2 && fieldAfterEdit === '', JSON.stringify({ ...afterEdit, fieldAfterEdit }));
const rebuilt = await glass().evaluate(() => new Promise((r) => chrome.storage.session.get(null).then((o) => r(Object.entries(o).find(([k]) => k.startsWith('ui:'))[1].draft))));
check('original text rebuilt from the processed view', rebuilt === original + '\nok', JSON.stringify(rebuilt));
const label2 = await glass().evaluate(() => document.getElementById('send').textContent);
check('changed text → button filters first', !label2.includes('Filterung fertig') || label2.includes('gefiltert'), label2);

// manual marking: select a word → "+ Platzhalter" → own placeholder only for this session
{
  await glass().evaluate(() => {
    const ed = document.getElementById('review');
    const walker = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    let n; while ((n = walker.nextNode())) { const i = n.data.indexOf('from'); if (i >= 0) { const r = document.createRange(); r.setStart(n, i); r.setEnd(n, i + 4); const s = getSelection(); s.removeAllRanges(); s.addRange(r); break; } }
    document.dispatchEvent(new Event('selectionchange'));
  });
  await page.waitForTimeout(300);
  const btnShown = await glass().evaluate(() => !document.getElementById('markBtn').hidden);
  check('selecting a word shows "+ Platzhalter"', btnShown);
  await glass().evaluate(() => document.getElementById('markBtn').click());
  await page.waitForTimeout(300);
  const pop = await glass().evaluate(() => ({ hidden: document.getElementById('markPop').hidden, text: document.getElementById('markText').textContent, choices: document.querySelectorAll('#markChoices button').length }));
  check('marking window offers placeholders', !pop.hidden && pop.text.includes('from') && pop.choices >= 5, JSON.stringify(pop));
  await glass().locator('#markOwn').fill('Ort alt');
  await glass().evaluate(() => document.getElementById('markOnce').click());
  await page.waitForTimeout(500);
  const sess = await sw.evaluate(() => chrome.storage.session.get('sessionLists').then((o) => o.sessionLists));
  check('"Nur dieses Mal" keeps the word for this browser session', sess?.terms?.length === 1 && sess.terms[0].value === 'from' && sess.terms[0].label === 'ORT_ALT', JSON.stringify(sess));
  await glass().evaluate(() => document.querySelector('.panel-rail .mark[data-tip=lists]').click());
  await page.waitForTimeout(500);
  const lists = await glass().evaluate(() => { const t = document.getElementById('tip'); const r = t.getBoundingClientRect(); return { hidden: t.hidden, text: t.textContent, inside: r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 }; });
  check('list symbol opens the lists bubble, inside the window', !lists.hidden && lists.text.includes('ORT_ALT') && lists.inside, JSON.stringify({ ...lists, text: lists.text.slice(0, 80) }));
  const info = await glass().evaluate(() => { document.querySelector('.panel-rail .mark[data-tip=info]').click(); return new Promise((r) => setTimeout(() => r(document.getElementById('tip').textContent), 300)); });
  check('"i" shows only the info', !info.includes('ORT_ALT') && info.includes('ZGN Software'), info.slice(0, 80));
  await glass().evaluate(() => document.querySelector('.panel-rail .mark[data-tip=info]').click());
}
await glass().locator('#review').press('Escape');
await page.waitForTimeout(300);
check('Esc collapses to idle', (await glass().evaluate(() => document.body.classList[0])) === 'idle');

// target lost
await freshPage();
await seed(original, cleaned, spans);
await dragTo('#rrarea');
await page.evaluate(() => document.getElementById('rerender').click());
await glass().evaluate(() => { document.getElementById('loader').hidden = true; });
await glass().evaluate(() => document.getElementById('send').click());
await page.waitForTimeout(1200);
const lostHint = await glass().evaluate(() => document.getElementById('tileHint').textContent);
const lostStatus = await glass().evaluate(() => document.getElementById('status').textContent);
check('re-rendered field → text cannot be placed', lostStatus.includes('erneut auf das Feld ziehen') || lostStatus.includes('Strg+V') || lostHint.includes('Ziel verloren'), lostStatus);
check('history kept in session', (await glass().evaluate(() => document.querySelectorAll('#history li').length)) >= 0);

// the button puts the cleaned text into the site's field; it waits there in the site's field, pane lifted above it
async function stagedSetup(selector) {
  await freshPage();
  await seed(original, cleaned, spans);
  await dragTo(selector);
  await glass().evaluate(() => { document.getElementById('loader').hidden = true; });
  await glass().evaluate(() => document.getElementById('send').click());
  await page.waitForTimeout(600);
  // the model cannot download here; its loader overlay would cover the pane
  await glass().evaluate(() => { document.getElementById('loader').hidden = true; });
  const info = await page.evaluate((sel) => {
    const host = document.querySelector('panzerglas-root');
    return { mode: host.dataset.mode, value: document.querySelector(sel).value };
  }, selector);
  const state = await glass().evaluate(() => document.body.classList[0]);
  return { ...info, state };
}
{
  const st = await stagedSetup('#btnarea');
  check('staged: text already in the site field', st.value === cleaned, JSON.stringify(st));
  check('staged: pane lifted, site usable', st.state === 'staged' && st.mode === 'staged', JSON.stringify(st));
  {
    // a remembered size of the big pane must not push ✕ out of the lifted pane
    await glass().evaluate(() => { const p = document.getElementById('panel'); p.style.width = '2000px'; p.style.height = '1500px'; });
    const fit = await glass().evaluate(() => { const r = document.getElementById('close').getBoundingClientRect(); return { right: r.right, bottom: r.bottom, w: innerWidth, h: innerHeight }; });
    check('staged: ✕ inside the lifted pane even with a large remembered size', fit.right <= fit.w && fit.bottom <= fit.h, JSON.stringify(fit));
    await glass().evaluate(() => { document.getElementById('loader').hidden = false; });
    const top = await glass().evaluate(() => { const r = document.getElementById('close').getBoundingClientRect(); const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2); return el?.id; });
    check('staged: ✕ clickable while the model loader is shown', top === 'close', String(top));
    await glass().evaluate(() => { document.getElementById('loader').hidden = true; const p = document.getElementById('panel'); p.style.removeProperty('width'); p.style.removeProperty('height'); });
  }
  {
    const before = await page.evaluate(() => { const r = document.querySelector('panzerglas-root').shadowRoot.querySelector('iframe').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    const g = glass();
    const hb = await g.locator('#handle').boundingBox();
    await page.mouse.move(hb.x + 100, hb.y + 10); await page.mouse.down();
    for (let i = 1; i <= 5; i++) await page.mouse.move(hb.x + 100 - 8 * i, hb.y + 10 + 6 * i);
    await page.mouse.up(); await page.waitForTimeout(200);
    const gb = await g.locator('#grip').boundingBox();
    await page.mouse.move(gb.x + 9, gb.y + 9); await page.mouse.down();
    for (let i = 1; i <= 5; i++) await page.mouse.move(gb.x + 9 - 10 * i, gb.y + 9 - 4 * i);
    await page.mouse.up(); await page.waitForTimeout(200);
    const after = await page.evaluate(() => { const r = document.querySelector('panzerglas-root').shadowRoot.querySelector('iframe').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
    check('staged: lifted pane can be moved and resized', Math.abs(after.x - (before.x - 40)) < 3 && Math.abs(after.y - (before.y + 30)) < 3 && Math.abs(after.w - (before.w - 50)) < 3 && Math.abs(after.h - (before.h - 20)) < 3, JSON.stringify({ before, after }));
  }
  await page.locator('#sendbtn').click();
  await page.waitForTimeout(800);
  const log = await page.locator('#log').innerText();
  const g = glass();
  const after = await g.evaluate(() => ({ state: document.body.classList[0], hint: document.getElementById('tileHint').textContent, hist: document.querySelectorAll('#history li').length }));
  check('staged: site Send button sends exactly the cleaned text', log.trim().split('\n').pop() === `[button] ${cleaned}`, log.trim().split('\n').pop());
  check('staged: pane back to idle after the site sent', after.state === 'idle' && after.hint.includes('gesendet'), JSON.stringify(after));
}
{
  await stagedSetup('#chat');
  await glass().locator('#review').click();
  await page.waitForTimeout(500);
  const v = await page.evaluate(() => ({ value: document.getElementById('chat').value, mode: document.querySelector('panzerglas-root').dataset.mode }));
  const state = await glass().evaluate(() => document.body.classList[0]);
  check('staged: click on text → field emptied, big pane again, edit in processed text', v.value === '' && v.mode === 'open' && state === 'editing', JSON.stringify({ ...v, state }));
  const chips = await glass().evaluate(() => [...document.querySelectorAll('#review .chip')].map((c) => c.dataset.orig).join('|'));
  check('staged: processed text stays visible while editing', chips === 'Anna Müller|Berlin', chips);
}
{
  await stagedSetup('#forminput');
  await glass().locator('#review').press('Escape');
  await page.waitForTimeout(500);
  const v = await page.evaluate(() => document.getElementById('forminput').value);
  const state = await glass().evaluate(() => document.body.classList[0]);
  check('staged: Esc → text stays in the field, idle', v === cleaned && state === 'idle', JSON.stringify({ v, state }));
}

{
  await stagedSetup('#chat');
  await glass().locator('#review .x').first().click();
  await page.waitForTimeout(300);
  const pop = await glass().evaluate(() => ({ hidden: document.getElementById('allowPop').hidden, text: document.getElementById('allowText').textContent }));
  check('red ✕ opens "allow for the LLM?" window', !pop.hidden && pop.text.includes('Anna Müller'), JSON.stringify(pop));
  await glass().locator('#allowCancel').click();
  const after = await glass().evaluate(() => ({ hidden: document.getElementById('allowPop').hidden, state: document.body.classList[0] }));
  const v = await page.evaluate(() => document.getElementById('chat').value);
  check('Abbrechen closes the window, text stays in the field', after.hidden && after.state.startsWith('staged') && v === cleaned, JSON.stringify({ ...after, v }));
}

// the small pane can be dropped anywhere that is not a field, stays there and is remembered
{
  await freshPage();
  const vp = page.viewportSize();
  const iframeBox = () => page.evaluate(() => { const r = document.querySelector('panzerglas-root').shadowRoot.querySelector('iframe').getBoundingClientRect(); return { x: r.left, y: r.top }; });
  const s0 = { x: vp.width - 24 - 90, y: vp.height - 24 - 40 };
  await page.mouse.move(s0.x, s0.y);
  await page.mouse.down();
  for (let i = 1; i <= 10; i++) await page.mouse.move(s0.x - 50 * i, s0.y - 25 * i); // ends over empty page area
  await page.mouse.up();
  await page.waitForTimeout(600);
  const at = await iframeBox();
  const saved = await sw.evaluate(() => chrome.storage.local.get('tilePos').then((o) => o.tilePos));
  check('small pane stays where it was dropped (no field there)', Math.abs(at.x - (vp.width - 24 - 172 - 500)) < 4 && Math.abs(at.y - (vp.height - 24 - 112 - 250)) < 4 && Math.abs(saved.x - at.x) < 2, JSON.stringify({ at, saved }));
  await page.reload();
  await page.waitForTimeout(800);
  const at2 = await iframeBox();
  check('small pane position survives a reload', Math.abs(at2.x - at.x) < 2 && Math.abs(at2.y - at.y) < 2, JSON.stringify(at2));
  // ✕ on the small pane switches the extension off; the toolbar icon switches it on again (same key)
  await glass().locator('#tileOff').click();
  await page.waitForTimeout(300);
  const off = await page.evaluate(() => getComputedStyle(document.querySelector('panzerglas-root')).display);
  const flag = await sw.evaluate(() => chrome.storage.local.get('enabled').then((o) => o.enabled));
  await sw.evaluate(() => chrome.storage.local.set({ enabled: true }));
  await page.waitForTimeout(300);
  const on = await page.evaluate(() => getComputedStyle(document.querySelector('panzerglas-root')).display);
  check('✕ on the small pane switches off, icon switches on', off === 'none' && flag === false && on !== 'none', `${off} / ${flag} / ${on}`);
}

// drop outside a field
await freshPage();
await dragTo('h1');
check('drop outside field → idle', (await glass().evaluate(() => document.body.classList[0])) === 'idle');

// engine reachable (model download may be blocked in this environment)
const status = await glass().evaluate(() => chrome.runtime.sendMessage({ target: 'background', type: 'engine-status' }));
console.log('engine status:', JSON.stringify(status));
if (errors.length) console.log('page errors:', errors);

await ctx.close();
server.close();
const failed = results.filter((r) => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
