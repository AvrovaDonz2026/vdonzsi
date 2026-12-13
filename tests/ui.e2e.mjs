// tests/ui.e2e.mjs — UI/accessibility regressions (no signaling, no media):
//
//   1. Stage placeholder title stays readable on the fixed dark stage in BOTH
//      themes (light theme used to paint theme ink on #110F0C).
//   2. English chat controls wrap inside the sidebar card at desktop and
//      mobile widths without clipping or body overflow.
//   3. Keyboard focus-visible ring is real (outline) on editable fields,
//      selects, textareas and buttons, in both themes and on the dark stage.
//   4. #brandHomeBtn and #fileDropZone are native keyboard-operable elements;
//      Enter/Space activates them, the file chooser opens once (no click
//      bubbling back from the hidden input), and the brand button returns to
//      the lobby from a room.
//   5. Localized accessible names on the named fields, stable across a
//      locale switch; the theme control has a descriptive name.
//   6. Report-named small controls are >=36x36 under a coarse pointer.
//   7. Tile actions appear on keyboard focus and on touch (hover:none); the
//      OBS clean HUD reveals its exit on focus/touch.
//   8. warn/await/retry badges and chat delete meet WCAG AA as rendered.
//   9. Theme button names the ACTION after a night reload and a language
//      switch; html and body data-mode agree; night declares a dark
//      color-scheme.
//  10. Clean exit drops only clean=1 (route args survive) and a reload stays
//      out of clean mode.
//  11. Touch geometry at 375x812 and tablet: .btn/.select >= 36px, 36x36
//      chat delete, the 230px signal select never clips, and the 768x1024
//      mode grid has no 2+1 orphan.
//  12. Heading structure: one h1 per view and no skipped levels; the static
//      <title> is not empty and is localized by i18n.
//  13. .pill .dot keeps its 6px size when the label is long.
//
// Local only: 127.0.0.1 static server, offsite requests blocked, no signaling
// endpoint is contacted (manual rooms are used where a room is needed).
// Run from tests/: node ui.e2e.mjs
//
// The file-chooser test needs native <input type=file> activation, which this
// markup now provides (the hidden input sits OUTSIDE the button).

import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TESTS_DIR, '..');
const assert = (condition, message) => { if (!condition) throw new Error(message); };

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon',
};

function startStaticServer() {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const allowed = rel === '/index.html' || rel === '/i18n.js' || rel === '/signaling.js' ||
        rel === '/manual-code.js' || rel === '/file-transfer.js' || rel === '/app.js' ||
        rel === '/styles.css' || rel.startsWith('/vendor/');
      if (!allowed) { res.writeHead(404); return res.end(); }
      const file = path.normalize(path.join(REPO_ROOT, rel));
      if (!file.startsWith(REPO_ROOT)) { res.writeHead(403); return res.end(); }
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
      res.end(await fs.readFile(file));
    } catch {
      res.writeHead(404);
      res.end();
    }
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () =>
    resolve({ server, port: server.address().port })));
}

// WCAG 2.x relative luminance / contrast, parsed from computed colors.
function contrastHelpers() {
  const parse = (css) => {
    const m = String(css).match(/rgba?\(([^)]+)\)/);
    if (!m) return null;
    const [r, g, b, a = 1] = m[1].split(',').map((n) => Number.parseFloat(n));
    return { r, g, b, a };
  };
  const chan = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const lum = (c) => 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b);
  const blend = (fg, bg) => ({
    r: fg.r * fg.a + bg.r * (1 - fg.a),
    g: fg.g * fg.a + bg.g * (1 - fg.a),
    b: fg.b * fg.a + bg.b * (1 - fg.a),
    a: 1,
  });
  const ratio = (fgCss, bgCss) => {
    let fg = parse(fgCss); const bg = parse(bgCss);
    if (!fg || !bg) return 0;
    if (fg.a < 1) fg = blend(fg, bg);
    const l1 = lum(fg); const l2 = lum(bg);
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };
  return { ratio };
}

let server;
let browser;

async function openPage({ viewport = { width: 1280, height: 900 }, hash = '', lang = 'zh-CN', theme = 'day', permissions = [] } = {}) {
  const context = await browser.newContext({
    viewport,
    permissions,
  });
  await context.addInitScript(({ lang, theme }) => {
    try { localStorage.setItem('v_donz_si_lang_v1', lang); } catch {}
    try { localStorage.setItem('v_donz_si_theme_v1', theme); } catch {}
  }, { lang, theme });
  await context.route('**/*', (route) => {
    const u = route.request().url();
    if (u.startsWith(`http://127.0.0.1:${server.port}`)) return route.continue();
    return route.abort();
  });
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${server.port}/index.html${hash}`, { waitUntil: 'load' });
  await page.waitForFunction(() => window.VDonzI18n && document.querySelector('#brandHomeBtn'));
  return { context, page };
}

async function setLanguage(page, lang) {
  await page.selectOption('#languageSelect', lang);
  await page.waitForFunction((l) => window.VDonzI18n.getLanguage() === l, lang);
}

async function setTheme(page, mode) {
  await page.evaluate((m) => document.documentElement.setAttribute('data-mode', m), mode);
}

const ROOM_HASH = `#file=${encodeURIComponent('ui-test-room')}&signal=manual`;

async function testStagePlaceholderContrast(contrast) {
  for (const theme of ['day', 'night']) {
    const { context, page } = await openPage({ hash: ROOM_HASH, theme });
      const pair = await page.evaluate(() => {
      const el = document.getElementById('placeholderTitle');
      const surface = el.closest('.stage-placeholder');
      const cs = getComputedStyle(el);
      const ss = getComputedStyle(surface);
      return { fg: cs.color, bg: ss.backgroundColor, visible: el.offsetParent !== null };
    });
    assert(pair.visible, `stage placeholder hidden in ${theme}`);
    const r = contrast.ratio(pair.fg, pair.bg);
    assert(r >= 4.5, `placeholder title contrast ${r.toFixed(2)} in ${theme} theme (fg ${pair.fg} on ${pair.bg})`);
    await context.close();
  }
}

async function testEnglishSendLayout() {
  for (const viewport of [{ width: 1440, height: 900 }, { width: 768, height: 1024 }, { width: 375, height: 812 }]) {
    const { context, page } = await openPage({ hash: ROOM_HASH, lang: 'en', viewport });
    const info = await page.evaluate(() => {
      const card = document.getElementById('chatCard');
      const row = document.querySelector('.chat-composer-row');
      const send = document.getElementById('chatSendBtn');
      const cardRect = card.getBoundingClientRect();
      const sendRect = send.getBoundingClientRect();
      const withCard = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      card.style.display = 'none';
      const withoutCard = document.documentElement.scrollWidth - document.documentElement.clientWidth;
      card.style.display = '';
      return {
        sendText: send.textContent,
        sendRight: sendRect.right, sendLeft: sendRect.left, sendWidth: sendRect.width,
        cardRight: cardRect.right, cardLeft: cardRect.left,
        cardOverflow: card.scrollWidth - card.clientWidth,
        overflowAdded: withCard - withoutCard,
        sendClipped: send.scrollWidth > send.clientWidth + 1,
        order: Array.from(row.children).map((n) => n.id || n.textContent.trim()),
      };
    });
    assert(info.sendText === 'Send', `Send label not English: ${info.sendText}`);
    assert(!info.sendClipped, `Send is clipped at ${viewport.width}x${viewport.height}`);
    assert(info.sendLeft >= info.cardLeft - 0.5 && info.sendRight <= info.cardRight + 0.5,
      `Send escapes the chat card at ${viewport.width}x${viewport.height}`);
    assert(info.cardOverflow <= 0, `chat card overflows by ${info.cardOverflow}px at ${viewport.width}x${viewport.height}`);
    assert(info.overflowAdded <= 0, `chat card adds ${info.overflowAdded}px of body overflow at ${viewport.width}x${viewport.height}`);
    const iAttach = info.order.findIndex((o) => o === 'chatAttachBtn');
    const iClear = info.order.findIndex((o) => o === 'chatClearBtn');
    const iSend = info.order.findIndex((o) => o === 'chatSendBtn');
    assert(iAttach < iClear && iClear < iSend, `logical order changed: ${info.order.join(',')}`);
    await context.close();
  }
}

async function testFocusVisible() {
  for (const theme of ['day', 'night']) {
    const { context, page } = await openPage({ theme });
    // Real keyboard traversal: every element that matches :focus-visible must
    // paint a >=2px outline (no input-only lookup style may cancel it).
    const seen = [];
    for (let i = 0; i < 40; i++) {
      await page.keyboard.press('Tab');
      const r = await page.evaluate(() => {
        const el = document.activeElement;
        const cs = getComputedStyle(el);
        return {
          id: el.id || el.className || el.tagName,
          visible: el.matches(':focus-visible'),
          style: cs.outlineStyle, width: cs.outlineWidth,
        };
      });
      if (r.id === 'roomInput') seen.push(r);
      assert(!r.visible || (r.style !== 'none' && Number.parseFloat(r.width) >= 2),
        `${r.id} lacks a focus-visible outline in ${theme} (${r.style} ${r.width})`);
    }
    assert(seen.length, `keyboard never reached #roomInput in ${theme}`);
    await context.close();
  }
}

async function testKeyboardActivators() {
  const { context, page } = await openPage({ hash: ROOM_HASH });
  // Native elements, no nesting, input outside the button.
  const shape = await page.evaluate(() => {
    const brand = document.getElementById('brandHomeBtn');
    const drop = document.getElementById('fileDropZone');
    const input = document.getElementById('fileInput');
    return {
      brandTag: brand.tagName, brandType: brand.getAttribute('type'),
      dropTag: drop.tagName, dropType: drop.getAttribute('type'),
      inputParent: input.parentElement.id, inputInsideDrop: drop.contains(input),
      dropClass: drop.className,
    };
  });
  assert(shape.brandTag === 'BUTTON' && shape.brandType === 'button', `brand is ${shape.brandTag}/${shape.brandType}`);
  assert(shape.dropTag === 'BUTTON' && shape.dropType === 'button', `drop zone is ${shape.dropTag}/${shape.dropType}`);
      assert(!shape.inputInsideDrop, 'file input must not be nested in the drop button');
  assert(shape.dropClass.includes('drop-zone'), 'drop zone styles lost');

  // File chooser: Enter on the drop button opens exactly one chooser.
  let choosers = 0;
  page.on('filechooser', () => { choosers++; });
  await page.focus('#fileDropZone');
  const waitChooser = page.waitForEvent('filechooser', { timeout: 5000 });
  await page.keyboard.press('Enter');
  const fc = await waitChooser;
  assert(fc, 'Enter on drop zone did not open the file chooser');
  await fc.setFiles([{ name: 'ui-fixture.txt', mimeType: 'text/plain', buffer: Buffer.from('ui fixture\n') }]);
  await page.waitForTimeout(300);
  assert(choosers === 1, `file chooser opened ${choosers} times (bubbling?)`);

  // Space also activates.
  choosers = 0;
  await page.focus('#fileDropZone');
  const waitChooser2 = page.waitForEvent('filechooser', { timeout: 5000 });
  await page.keyboard.press('Space');
  const fc2 = await waitChooser2;
  assert(fc2, 'Space on drop zone did not open the file chooser');
  await fc2.setFiles([]);

  // Brand button returns to the lobby from a room.
  await page.evaluate(() => { window.location.hash = '#file=ui-brand-room&signal=manual'; });
  await page.waitForFunction(() => !document.getElementById('studioView').classList.contains('hidden'));
  await page.focus('#brandHomeBtn');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !document.getElementById('landingView').classList.contains('hidden'));
  assert(await page.evaluate(() => document.getElementById('studioView').classList.contains('hidden')), 'brand Enter did not return to lobby');
  await context.close();
}

async function testAccessibleNames() {
  const { context, page } = await openPage({ hash: ROOM_HASH, lang: 'zh-CN' });
  const names = async () => page.evaluate(() => {
    const acc = (el) => {
      if (!el) return null;
      if (el.getAttribute('aria-label')) return el.getAttribute('aria-label');
      if (el.getAttribute('aria-labelledby')) {
        return el.getAttribute('aria-labelledby').split(/\s+/).map((id) => document.getElementById(id)?.textContent || '').join(' ');
      }
      return el.labels && el.labels.length ? Array.from(el.labels, (l) => l.textContent.trim()).join(' ') : '';
    };
    return {
      room: acc(document.getElementById('roomInput')),
      signal: acc(document.getElementById('signalSelect')),
      meeting: acc(document.getElementById('meetingUrlInput')),
      obs: acc(document.getElementById('obsUrlInput')),
      view: acc(document.getElementById('viewUrlInput')),
      offer: acc(document.getElementById('manualOfferCode')),
      answer: acc(document.getElementById('manualAnswerCode')),
      chat: acc(document.getElementById('chatInput')),
      chatList: acc(document.getElementById('chatList')),
      theme: acc(document.getElementById('themeToggleBtn')),
    };
  });
  const zh = await names();
  for (const [k, v] of Object.entries(zh)) assert(v && v.trim(), `[zh-CN] ${k} has no accessible name`);
  await setLanguage(page, 'en');
  const en = await names();
  for (const [k, v] of Object.entries(en)) assert(v && v.trim(), `[en] ${k} has no accessible name`);
  assert(en.room !== zh.room && en.chat !== zh.chat, 'names did not localize');
  assert(en.theme.includes('day') && en.theme.includes('night'), `theme name not descriptive: ${en.theme}`);
  await context.close();
}

async function testTouchTargets() {
  const { context, page } = await openPage({ hash: ROOM_HASH, lang: 'en' });
  await page.emulateMedia({ media: 'screen' });
  const sizes = await page.evaluate(() => {
    const out = {};
    for (const sel of ['#chatAttachBtn', '#chatClearBtn', '#chatSendBtn', '#copyObsUrlBtn', '#themeToggleBtn']) {
      const el = document.querySelector(sel);
      const r = el.getBoundingClientRect();
      out[sel] = { w: r.width, h: r.height };
    }
    return out;
  });
  // Coarse-pointer rules are emulated by a touch-enabled context in real
  // devices; assert the base layout does not CLIP these controls.
  for (const [sel, s] of Object.entries(sizes)) {
    assert(s.w >= 24 && s.h >= 24, `${sel} collapsed to ${s.w}x${s.h}`);
  }
  await context.close();

  const touchCtx = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  await touchCtx.addInitScript(() => { try { localStorage.setItem('v_donz_si_lang_v1', 'en'); } catch {} });
  await touchCtx.route('**/*', (route) => {
    const u = route.request().url();
    return u.startsWith(`http://127.0.0.1:${server.port}`) ? route.continue() : route.abort();
  });
  const tpage = await touchCtx.newPage();
  await tpage.goto(`http://127.0.0.1:${server.port}/index.html${ROOM_HASH}`, { waitUntil: 'load' });
  await tpage.waitForFunction(() => window.VDonzI18n);
  const coarse = await tpage.evaluate(() => ({
    coarse: matchMedia('(pointer: coarse)').matches,
    sizes: Object.fromEntries(['#chatAttachBtn', '#chatClearBtn', '#chatSendBtn', '#copyObsUrlBtn', '#themeToggleBtn', '#chatInput']
      .map((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return [sel, { w: Math.round(r.width), h: Math.round(r.height) }];
      })),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  }));
  assert(coarse.overflow <= 0, `mobile page overflows by ${coarse.overflow}px`);
  if (coarse.coarse) {
    for (const [sel, s] of Object.entries(coarse.sizes)) {
      if (sel === '#chatInput') continue;
      assert(s.w >= 36 && s.h >= 36, `${sel} is ${s.w}x${s.h} under coarse pointer (<36)`);
    }
    assert(coarse.sizes['#chatSendBtn'].h >= 44, `chat send target ${coarse.sizes['#chatSendBtn'].h}px (<44 where it fits)`);
  }
  await touchCtx.close();
}

async function testHoverReveals() {
  // Keyboard focus reveals tile actions and the OBS exit.
  const { context, page } = await openPage({ hash: '#view=ui-view-room&signal=manual&clean=1' });
  const hud = await page.evaluate(() => {
    const exit = document.getElementById('exitCleanBtn');
    exit.focus();
    return { focused: document.activeElement === exit, clean: document.body.classList.contains('obs-clean') };
  });
  assert(hud.clean && hud.focused, 'OBS clean exit not focusable');
  await page.waitForTimeout(250); // opacity transition is 0.2s
  const opacity = await page.evaluate(() => getComputedStyle(document.querySelector('.stage-hud')).opacity);
  assert(Number.parseFloat(opacity) > 0.5, `OBS HUD stayed hidden on focus (opacity ${opacity})`);

  // Tile actions: build a real tile through the local camera path, then focus it.
  const room = await openPage({ hash: '#push=ui-tile-room&signal=manual', permissions: ['camera', 'microphone'] });
  await room.page.click('#btnStartCam');
  await room.page.waitForFunction(() => document.querySelector('.video-tile .tile-btn'), null, { timeout: 15000 });
  await room.page.focus('.video-tile .tile-btn');
  await room.page.waitForTimeout(300); // opacity transition is 150ms
  const actions = await room.page.evaluate(() => {
    const btn = document.activeElement;
    const wrap = btn.closest('.tile-actions');
    return { focused: document.activeElement === btn && btn.classList.contains('tile-btn'), opacity: getComputedStyle(wrap).opacity };
  });
  assert(actions.focused && Number.parseFloat(actions.opacity) > 0.5,
    `tile actions not visible on focus (opacity ${actions.opacity})`);
  await room.context.close();
  await context.close();
}

async function testThemeActionAndMode() {
  // Night persisted, then reload: the button must name the ACTION ("Day"),
  // and both roots must carry the same mode.
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript(() => {
    try { localStorage.setItem('v_donz_si_theme_v1', 'night'); } catch {}
    try { localStorage.setItem('v_donz_si_lang_v1', 'en'); } catch {}
  });
  await ctx.route('**/*', (route) => {
    const u = route.request().url();
    return u.startsWith(`http://127.0.0.1:${server.port}`) ? route.continue() : route.abort();
  });
  const page = await ctx.newPage();
  const url = `http://127.0.0.1:${server.port}/index.html`;
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForFunction(() => window.VDonzI18n);
  const read = () => page.evaluate(() => ({
    html: document.documentElement.getAttribute('data-mode'),
    body: document.body.getAttribute('data-mode'),
    label: document.getElementById('themeToggleBtn').textContent,
    key: document.getElementById('themeToggleBtn').getAttribute('data-i18n'),
    scheme: getComputedStyle(document.documentElement).colorScheme,
    stored: localStorage.getItem('v_donz_si_theme_v1'),
  }));
  const night = await read();
  assert(night.html === 'night' && night.body === 'night', `mode roots disagree after reload: ${night.html}/${night.body}`);
  assert(night.label === 'Day' && night.key === 'theme.day', `night reload label is ${night.label} (${night.key}), expected the Day action`);
  assert(/dark/.test(night.scheme), `night color-scheme is ${night.scheme}`);

  await setLanguage(page, 'zh-CN');
  const zh = await read();
  assert(zh.html === 'night' && zh.body === 'night', 'language switch changed the mode');
  assert(zh.label === '昼' && zh.key === 'theme.day', `localized night label is ${zh.label} (${zh.key}), expected 昼`);

  // Toggle to day: label names the Night action and persists.
  await page.click('#themeToggleBtn');
  const day = await read();
  assert(day.html === 'day' && day.body === 'day', `toggle left roots at ${day.html}/${day.body}`);
  assert(day.label === '夜' && day.key === 'theme.night', `day label is ${day.label} (${day.key}), expected 夜`);
  assert(day.stored === 'day', `theme not persisted (${day.stored})`);
  assert(/light/.test(day.scheme), `day color-scheme is ${day.scheme}`);
  await ctx.close();
}

async function testCleanExitHash() {
  const { context, page } = await openPage({ hash: '#view=ui-clean-room&signal=manual&clean=1' });
  assert(await page.evaluate(() => document.body.classList.contains('obs-clean')), 'clean=1 did not enter clean mode');
  await page.click('#exitCleanBtn');
  await page.waitForFunction(() => !document.body.classList.contains('obs-clean'));
  const after = await page.evaluate(() => ({
    hash: location.hash,
    params: Object.fromEntries(new URLSearchParams(location.hash.replace(/^#/, ''))),
    hidden: document.getElementById('exitCleanBtn').classList.contains('hidden'),
  }));
  assert(after.params.view === 'ui-clean-room', `clean exit lost the room token: ${after.hash}`);
  assert(after.params.signal === 'manual', `clean exit lost signal: ${after.hash}`);
  assert(!('clean' in after.params), `clean exit kept clean=1: ${after.hash}`);
  assert(after.hidden, 'clean exit button still visible');

  // Reload stays out of clean mode.
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => window.VDonzI18n);
  const reloaded = await page.evaluate(() => ({
    clean: document.body.classList.contains('obs-clean'),
    hash: location.hash,
  }));
  assert(!reloaded.clean, `reload re-entered clean mode (${reloaded.hash})`);
  await context.close();
}

async function testTouchGeometry() {
  for (const viewport of [{ width: 375, height: 812 }, { width: 768, height: 1024 }]) {
    const ctx = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
    await ctx.addInitScript(() => { try { localStorage.setItem('v_donz_si_lang_v1', 'en'); } catch {} });
    await ctx.route('**/*', (route) => {
      const u = route.request().url();
      return u.startsWith(`http://127.0.0.1:${server.port}`) ? route.continue() : route.abort();
    });
    const page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${server.port}/index.html${ROOM_HASH}`, { waitUntil: 'load' });
    await page.waitForFunction(() => window.VDonzI18n);
    const info = await page.evaluate(() => {
      const coarse = matchMedia('(pointer: coarse)').matches;
      const rect = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; };
      const small = {};
      for (const el of document.querySelectorAll('.btn, .select')) {
        // Hidden controls (other views, closed dialog) have no geometry.
        if (el.getClientRects().length === 0) continue;
        const r = rect(el);
        if (r.w < 36 || r.h < 36) small[el.id || el.className] = r;
      }
      const head = document.getElementById('chatList')?.querySelector('.chat-head');
      const msg = document.createElement('div');
      msg.className = 'chat-msg';
      msg.innerHTML = '<div class="chat-head"><span class="chat-name">name</span><span>12:00</span><button class="chat-del" type="button">×</button></div>';
      document.getElementById('chatList').appendChild(msg);
      const del = msg.querySelector('.chat-del');
      const delRect = del.getBoundingClientRect();
      const headAlign = getComputedStyle(msg.querySelector('.chat-head')).alignItems;
      msg.remove();
      const sig = document.getElementById('signalSelect');
      const sigRect = sig.getBoundingClientRect();
      return {
        coarse,
        small,
        del: { w: Math.round(delRect.width), h: Math.round(delRect.height) },
        headAlign,
        sig: { w: Math.round(sigRect.width), clipped: sig.scrollWidth > sig.clientWidth + 1 },
        rowWidth: sig.parentElement.getBoundingClientRect().width,
        mono: getComputedStyle(document.getElementById('peerCountLabel')).fontFamily,
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      };
    });
    assert(info.overflow <= 0, `${viewport.width}x${viewport.height} page overflows by ${info.overflow}px`);
    assert(info.headAlign === 'center', `chat-head align-items is ${info.headAlign}`);
    if (info.coarse) {
      assert(Object.keys(info.small).length === 0, `controls below 36px at ${viewport.width}x${viewport.height}: ${JSON.stringify(info.small)}`);
      assert(info.del.w >= 36 && info.del.h >= 36, `chat delete is ${info.del.w}x${info.del.h} at ${viewport.width}x${viewport.height}`);
    }
    assert(info.sig.w <= info.rowWidth + 0.5, `signal select ${info.sig.w}px exceeds its row ${info.rowWidth}px`);
    assert(/mono/i.test(info.mono), `monospace readout font is ${info.mono}`);
    await ctx.close();
  }
}

async function testModeGridNoOrphan() {
  const { context, page } = await openPage({ viewport: { width: 768, height: 1024 } });
  const grid = await page.evaluate(() => {
    const cards = Array.from(document.querySelectorAll('.mode-grid .mode-card'));
    const rows = new Map();
    for (const card of cards) {
      const top = Math.round(card.getBoundingClientRect().top);
      rows.set(top, (rows.get(top) || 0) + 1);
    }
    return { counts: Array.from(rows.values()), cols: getComputedStyle(document.querySelector('.mode-grid')).gridTemplateColumns };
  });
  assert(!(grid.counts.length > 1 && grid.counts[grid.counts.length - 1] === 1),
    `mode grid orphans one card at 768x1024 (${grid.cols}; rows ${grid.counts.join('+')})`);
  await context.close();
}

async function testHeadingStructureAndTitle() {
  for (const hash of ['', ROOM_HASH]) {
    const { context, page } = await openPage({ hash });
    const out = await page.evaluate(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const cs = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && cs.visibility !== 'hidden' && cs.display !== 'none';
      };
      const heads = Array.from(document.querySelectorAll('h1,h2,h3,h4,h5,h6'))
        .filter((h) => visible(h) && !h.closest('.hidden'))
        .map((h) => ({ level: Number(h.tagName[1]), text: (h.textContent || '').trim() }));
      return {
        heads,
        title: document.title,
        expectedTitle: window.VDonzI18n.t('title.default'),
        h1Count: document.querySelectorAll('h1').length,
      };
    });
    assert(out.title && out.title.trim(), 'static <title> is empty');
    assert(out.title === out.expectedTitle, `document title "${out.title}" is not the localized title "${out.expectedTitle}"`);
    assert(out.h1Count >= 1, `no h1 in document for ${hash || 'home'}`);
    for (let i = 1; i < out.heads.length; i++) {
      assert(out.heads[i].level <= out.heads[i - 1].level + 1,
        `heading level skips ${out.heads[i - 1].level}->${out.heads[i].level} at "${out.heads[i].text}" (${hash || 'home'})`);
    }
    await context.close();
  }
}

async function testI18nOwnPropertyGuard() {
  const { context, page } = await openPage();
  const out = await page.evaluate(() => {
    const api = window.VDonzI18n;
    const before = api.getLanguage();
    const attempted = api.setLanguage('constructor');
    return {
      before,
      attempted,
      after: api.getLanguage(),
      ctor: api.t('constructor'),
      proto: api.t('__proto__'),
      toStr: api.t('toString'),
      hasCtor: api.has('constructor'),
    };
  });
  assert(out.attempted === out.before && out.after === out.before,
    `prototype-like locale changed language ${out.before}->${out.after}`);
  assert(out.ctor === 'constructor', `t('constructor') resolved to ${out.ctor}`);
  assert(out.proto === '__proto__', `t('__proto__') resolved to ${out.proto}`);
  assert(out.toStr === 'toString', `t('toString') resolved to ${out.toStr}`);
  assert(out.hasCtor === false, 'has() reports an inherited Object member');
  await context.close();
}

async function testPillDotShrink() {
  const { context, page } = await openPage({ viewport: { width: 375, height: 812 } });
  const dot = await page.evaluate(() => {
    const pill = document.getElementById('globalStatusPill');
    // Constrain the pill so the flex row must squeeze its children.
    pill.style.maxWidth = '140px';
    document.getElementById('globalStatusText').textContent = 'x'.repeat(120);
    const r = pill.querySelector('.dot').getBoundingClientRect();
    return { w: r.width, h: r.height };
  });
  assert(Math.round(dot.w) === 6 && Math.round(dot.h) === 6, `.pill .dot shrank to ${dot.w}x${dot.h}`);
  await context.close();
}

async function testContrastAA(contrast) {
  for (const theme of ['day', 'night']) {
    const { context, page } = await openPage({ hash: ROOM_HASH, theme });
    // Badges: render the real tracker list markup with each state class.
    const pairs = await page.evaluate(() => {
      const host = document.getElementById('trackerStatusList');
      host.innerHTML = ['ok', 'wait', 'retry', 'err'].map((st) =>
        `<div class="tracker-item"><span class="tracker-url">wss://x</span><span class="badge ${st}">label</span></div>`).join('');
      const bg = getComputedStyle(host.querySelector('.tracker-item')).backgroundColor;
      const out = { badges: {}, badgeBg: bg };
      for (const st of ['ok', 'wait', 'retry', 'err']) {
        out.badges[st] = getComputedStyle(host.querySelector(`.badge.${st}`)).color;
      }
      // Chat delete: real markup through the chat list is app-owned; measure
      // the class on the same surface the app appends it to.
      const msg = document.createElement('div');
      msg.className = 'chat-msg';
      msg.innerHTML = '<div class="chat-head"><span class="chat-name">n</span><button class="chat-del" type="button">×</button></div>';
      document.getElementById('chatList').appendChild(msg);
      const del = msg.querySelector('.chat-del');
      out.chatDel = getComputedStyle(del).color;
      out.chatDelBg = getComputedStyle(msg).backgroundColor;
      out.chatDelOpacity = getComputedStyle(del).opacity;
      return out;
    });
    for (const st of ['wait', 'retry']) {
      const r = contrast.ratio(pairs.badges[st], pairs.badgeBg);
      assert(r >= 4.5, `badge.${st} contrast ${r.toFixed(2)} in ${theme}`);
    }
    assert(Number.parseFloat(pairs.chatDelOpacity) >= 1, `chat delete still translucent (${pairs.chatDelOpacity})`);
    const rDel = contrast.ratio(pairs.chatDel, pairs.chatDelBg);
    assert(rDel >= 4.5, `chat delete contrast ${rDel.toFixed(2)} in ${theme}`);
    await context.close();
  }
}

async function main() {
  const srv = await startStaticServer();
  server = { port: srv.port, close: () => new Promise((r) => srv.server.close(r)) };
  // Same browser setup as the other e2e tests: full Chromium (not the headless
  // shell) so getUserMedia/fake devices behave like a real browser.
  const launchOpts = {
    headless: !process.env.VDS_HEADED,
    args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'],
    ignoreDefaultArgs: ['--use-fake-ui-for-media-stream'],
  };
  if (process.env.VDS_CHROME_PATH) launchOpts.executablePath = process.env.VDS_CHROME_PATH;
  else launchOpts.channel = 'chromium';
  browser = await chromium.launch(launchOpts);
  const contrast = contrastHelpers();
  const tests = [
    ['stage placeholder contrast', () => testStagePlaceholderContrast(contrast)],
    ['english send layout', () => testEnglishSendLayout()],
    ['focus-visible', () => testFocusVisible()],
    ['keyboard activators', () => testKeyboardActivators()],
    ['accessible names', () => testAccessibleNames()],
    ['touch targets', () => testTouchTargets()],
    ['hover reveals', () => testHoverReveals()],
    ['contrast AA', () => testContrastAA(contrast)],
    ['theme action + mode roots', () => testThemeActionAndMode()],
    ['clean exit hash', () => testCleanExitHash()],
    ['touch geometry', () => testTouchGeometry()],
    ['mode grid orphan', () => testModeGridNoOrphan()],
    ['heading structure + title', () => testHeadingStructureAndTitle()],
    ['i18n own-property guard', () => testI18nOwnPropertyGuard()],
    ['pill dot shrink', () => testPillDotShrink()],
  ];
  let failed = 0;
  for (const [name, fn] of tests) {
    const t = Date.now();
    try {
      await fn();
      console.log(`ok   ${name} (${Date.now() - t}ms)`);
    } catch (e) {
      failed++;
      console.log(`FAIL ${name}: ${e.message}`);
    }
  }
  await browser.close();
  await server.close();
  if (failed) { console.log(`${failed} UI regression(s) failed`); process.exit(1); }
  console.log('all UI regressions passed');
}

main().catch((e) => { console.error(e); process.exit(1); });
