// tests/ui.e2e.mjs — UI/accessibility regressions (local-only signaling/media):
//
//   1. Stage placeholder title stays readable on the fixed dark stage in BOTH
//      themes (light theme used to paint theme ink on #110F0C).
//   2. English chat composer controls wrap inside the central chat column
//      at desktop and mobile widths without clipping or body overflow;
//      clear-history lives in room details, not the composer row, while
//      the voice controls stay accessible under the composer.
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
//   14. Conversation-first navigation (shell parent): left session list +
//      title on desktop, single-pane reachability on mobile; the saved-room
//      list persists room IDs only (validated on load), survives reload,
//      opens with its saved signaling method, and switching the visible
//      room never leaves another joined room (data-live stays true).
//  15. Room details drawer: closed by default, auto-opens for manual rooms,
//      toggles via the header button and its close button, stays a sidebar
//      beside the visible chat on desktop, and holds invite links/members.
//  16. Media stage + controls toggle via #roomMediaBtn in file/view modes;
//      the stage is opened before placeholder contrast is measured.
//  17. Landing primary action is "Start chatting" on the existing file
//      route; meeting and viewer stay secondary.
//   18. Same-room mode switch (file -> push -> view, embed engine) keeps one
//      session and swaps the media controls; locale switches re-label the
//      conversation chrome.
//  19. Sending always jumps to the latest message; a re-render (locale
//      switch) while scrolled away keeps the reading position, and the
//      required #chatJumpLatestBtn exists, is labelled, and clicking it
//      returns to the newest message. (Remote-unread visibility itself is
//      exercised by the peer chat suites.)
//  20. File-mode chat invitation resolves to the same #file room through
//      its actual read-only link input.
//  21. Same shell push page resized 375 -> 720 -> 721 -> 768x1024 -> 930 ->
//      1440x900 and back: floating back never overlaps the details title,
//      no unnecessary tablet inset, desktop actions/voice + composer stay
//      wholly in frame/page, nickname save updates the own row immediately.
//  22. Telegram-like shell behaviour: sidebar search filters rows by the
//      full (hidden-suffix) room id and clearing restores them without
//      switching visible room; the visible frame's latest text previews in
//      the parent .conversation-item-sub and vanishes on delete; multiline
//      composer grows and resets on send.
//  23. Room-local behaviour in the real shell: a multiline draft marks its
//      sidebar row, survives switching (other room's input differs), and
//      clears on send; in-room search (#chatSearch*) highlights 2 hits,
//      next/prev/Enter/Shift+Enter/Escape, no-results = 0 highlights, and
//      highlights follow deletes.
//  24. New chat controls in the real shell: [data-pin-room-id] pin persists
//      + pinned-first reorder and unpin restores order; right-click /
//      long-press / Escape #chatContextMenu (reply|copy|delete); reply via
//      [data-chat-reply] + #chatReplyBar/#chatReplyCancel, .chat-quote
//      survives reload and goes missing after source deletion;
//      .chat-date-divider separates days, .chat-unread-divider marks return.
//
// Local only: 127.0.0.1 static server, offsite requests blocked. R08 intercepts
// Nostr WebSockets locally; other rooms use manual signaling.
// Run from tests/: node ui.e2e.mjs
//
// The file-chooser test needs native <input type=file> activation, which this
// markup now provides (the hidden input sits OUTSIDE the button).

import { chromium } from 'playwright';
import { startStaticServer } from './static-assets.mjs';

const assert = (condition, message) => { if (!condition) throw new Error(message); };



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

async function openPage({ viewport = { width: 1280, height: 900 }, hash = '', lang = 'zh-CN', theme = 'day', permissions = [], touch = false } = {}) {
  const context = await browser.newContext({
    viewport,
    permissions,
    ...(touch ? { hasTouch: true, isMobile: true } : {}),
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

// Multi-room shell: engine-in-page tests drive the embedded engine route
// directly (?embed=1, top-level = plain fully-visible engine page) so
// in-room behaviour is unchanged; shell tests below stay on the parent.
const ROOM_HASH = `?embed=1#file=${encodeURIComponent('ui-test-room')}&signal=manual`;

// ---- Conversation-first navigation hooks (agreed redesign contract) ----
// Panels may toggle via `hidden`, a class, or a native <dialog>; visibility
// is judged by computed style + geometry, never by a specific mechanism.
async function isPanelOpen(page, sel) {
  return page.evaluate((s) => {
    const el = document.querySelector(s);
    if (!el) return false;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    return !el.classList.contains('hidden') && cs.display !== 'none' &&
      cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
  }, sel);
}

async function waitPanelState(page, sel, open) {
  await page.waitForFunction(({ s, want }) => {
    const el = document.querySelector(s);
    if (!el) return !want;
    const cs = getComputedStyle(el);
    const r = el.getBoundingClientRect();
    const isOpen = !el.classList.contains('hidden') && cs.display !== 'none' &&
      cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
    return isOpen === want;
  }, { s: sel, want: open }, { timeout: 5000 });
}

async function ensureMediaOpen(page) {
  if (await isPanelOpen(page, '#roomMediaPanel')) return;
  await page.click('#roomMediaBtn');
  await waitPanelState(page, '#roomMediaPanel', true);
}

async function ensureDetailsOpen(page) {
  if (await isPanelOpen(page, '#roomDetailsPanel')) return;
  await page.click('#roomDetailsBtn');
  await waitPanelState(page, '#roomDetailsPanel', true);
}

async function closeDetails(page) {
  if (!(await isPanelOpen(page, '#roomDetailsPanel'))) return;
  const closeBtn = page.locator('#roomDetailsCloseBtn');
  if (await closeBtn.isVisible().catch(() => false)) {
    await closeBtn.click();
  } else {
    await page.click('#roomDetailsBtn');
  }
  await waitPanelState(page, '#roomDetailsPanel', false);
}

// On narrow single-pane layouts the conversation may start behind the
// session list; selecting the current session is the consumer path to it.
// Inert/focus/modal state is judged by real hit-testing: an open details
// overlay (manual rooms auto-open it) covers the composer even though the
// composer still has geometry, so close it before claiming visibility.
async function ensureConversationVisible(page) {
  if (await isPanelOpen(page, '#roomDetailsPanel')) await closeDetails(page);
  if (await isPanelOpen(page, '#chatInput')) return;
  const item = page.locator('#conversationList > *').first();
  if (await item.count()) {
    await item.click();
    await page.waitForFunction(() => {
      const el = document.getElementById('chatInput');
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
    }, null, { timeout: 5000 });
  }
}

async function testStagePlaceholderContrast(contrast) {
  for (const theme of ['day', 'night']) {
    const { context, page } = await openPage({ hash: ROOM_HASH, theme });
    await ensureMediaOpen(page);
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
    await ensureConversationVisible(page);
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
        clearInComposer: !!row.querySelector('#chatClearBtn'),
        clearInChatActions: !!document.getElementById('chatActionsDetails')?.contains(document.getElementById('chatClearBtn')),
        clearInDetails: !!document.getElementById('roomDetailsPanel')?.contains(document.getElementById('chatClearBtn')),
        voiceInChat: !!document.getElementById('chatCard')?.contains(document.getElementById('btnVoiceJoin')),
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
    assert(iAttach < iSend, `composer order changed: ${info.order.join(',')}`);
    assert(!info.clearInComposer, 'clear-history must not sit in the composer row');
    assert(info.clearInDetails, 'clear-history must live in room details');
    assert(!info.clearInChatActions, 'clear-history unexpectedly left in chat actions');
    assert(info.voiceInChat, 'voice controls left the chat column (they stay under the composer)');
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
  // The drop zone now lives in the room details panel.
  await ensureDetailsOpen(page);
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
      if (el.labels && el.labels.length) return Array.from(el.labels, (l) => l.textContent.trim()).join(' ');
      return el.tagName === 'BUTTON' ? (el.textContent || '').trim() : '';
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
      detailsBtn: acc(document.getElementById('roomDetailsBtn')),
      mediaBtn: acc(document.getElementById('roomMediaBtn')),
    };
  });
  const zh = await names();
  for (const [k, v] of Object.entries(zh)) assert(v && v.trim(), `[zh-CN] ${k} has no accessible name`);
  await setLanguage(page, 'en');
  const en = await names();
  for (const [k, v] of Object.entries(en)) assert(v && v.trim(), `[en] ${k} has no accessible name`);
  assert(en.room !== zh.room && en.chat !== zh.chat, 'names did not localize');
  assert(en.theme.includes('day') && en.theme.includes('night'), `theme name not descriptive: ${en.theme}`);
  assert(en.detailsBtn !== zh.detailsBtn || en.mediaBtn !== zh.mediaBtn,
    'details/media button names did not localize');
  await context.close();
}

async function testTouchTargets() {
  const { context, page } = await openPage({ hash: ROOM_HASH, lang: 'en' });
  await ensureConversationVisible(page);
  await ensureDetailsOpen(page);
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
  // (ROOM_HASH carries ?embed=1; mobile single-pane nav is an engine/embed
  // surface — the shell parent's mobile behaviour is covered by
  // testConversationNavigation on the parent route.)
  await tpage.waitForFunction(() => window.VDonzI18n);
  await ensureConversationVisible(tpage);
  await ensureDetailsOpen(tpage);
  const coarse = await tpage.evaluate(() => ({
    coarse: matchMedia('(pointer: coarse)').matches,
    sizes: Object.fromEntries(['#chatAttachBtn', '#chatClearBtn', '#chatSendBtn', '#copyObsUrlBtn', '#themeToggleBtn', '#chatInput']
      .map((sel) => {
        const r = document.querySelector(sel).getBoundingClientRect();
        return [sel, { w: Math.round(r.width), h: Math.round(r.height) }];
      })),
    overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    clearInDetails: !!document.getElementById('roomDetailsPanel')?.contains(document.getElementById('chatClearBtn')),
  }));
  assert(coarse.clearInDetails, 'clear-history left room details (mobile)');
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
  // Wait for the 0.2s fade to actually reach visible opacity, not a fixed sample.
  await page.bringToFront();
  await page.waitForFunction(() =>
    Number.parseFloat(getComputedStyle(document.querySelector('.stage-hud')).opacity) > 0.5,
    null, { timeout: 5000 }).catch(() => {});
  const opacity = await page.evaluate(() => getComputedStyle(document.querySelector('.stage-hud')).opacity);
  assert(Number.parseFloat(opacity) > 0.5, `OBS HUD stayed hidden on focus (opacity ${opacity})`);

  // Tile actions: build a real tile through the local camera path, then focus it.
  const room = await openPage({ hash: '?embed=1#push=ui-tile-room&signal=manual', permissions: ['camera', 'microphone'] });
  await ensureMediaOpen(room.page);
  await room.page.click('#btnStartCam');
  await room.page.waitForFunction(() => document.querySelector('.video-tile .tile-btn'), null, { timeout: 15000 });
  // Manual rooms auto-open details; on any width an open drawer can
  // intercept interaction and change which element actually holds focus.
  await closeDetails(room.page);
  // The preceding OBS-clean page stays open; bring this page to the
  // foreground so Chromium paints the focus-within reveal (background
  // tabs can hold focus without updating rendered styles).
  await room.page.bringToFront();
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
  // Hidden HUD takes no pointer hits (--hud-chip pointer-events:none in
  // obs-clean); park outside, assert invisibility + fall-through, hover to reveal.
  await page.mouse.move(-1, -1);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.stage-hud')).opacity === '0');
  const hiddenHit = await page.evaluate(() => {
    const exit = document.getElementById('exitCleanBtn');
    const r = exit.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) !== exit;
  });
  assert(hiddenHit, 'hidden exit still hit-tests');
  await page.locator('#videoStage').hover();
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

// R08: dismissing OBS layout keeps the direct engine, but going home or
// entering a shell room must retire it. Intercept real WebSockets locally;
// one live relay and one pending retry exercise both teardown obligations.
async function testR08StandaloneExit() {
  const endpoints = ['ws://127.0.0.1:22908/r08-live', 'ws://127.0.0.1:22908/r08-retry'];
  for (const route of ['clean-home-manual', 'clean-direct-manual', 'shell-home-manual']) {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    try {
      const unexpected = [];
      let retrySocket;
      await context.routeWebSocket(/.*/, (socket) => {
        if (!endpoints.includes(socket.url())) {
          unexpected.push(socket.url());
          socket.close();
          return;
        }
        if (socket.url() === endpoints[1]) retrySocket = socket;
        socket.onMessage((raw) => {
          const message = JSON.parse(String(raw));
          if (message[0] === 'REQ') socket.send(JSON.stringify(['EOSE', message[1]]));
        });
      });
      await context.route('**/*', (request) => request.request().url().startsWith(`http://127.0.0.1:${server.port}`)
        ? request.continue() : request.abort());
      await context.addInitScript((relays) => {
        localStorage.setItem('v_donz_si_lang_v1', 'en');
        localStorage.setItem('v_donz_si_nostr_v1', JSON.stringify(relays));
        window.__r08Document = crypto.randomUUID();
        window.__r08Sockets = [];
        const NativeWS = window.WebSocket;
        window.WebSocket = class extends NativeWS {
          constructor(...args) {
            super(...args);
            this.closeCalls = 0;
            window.__r08Sockets.push(this);
          }
          close(...args) {
            this.closeCalls++;
            return super.close(...args);
          }
        };
      }, endpoints);
      const page = await context.newPage();
      await page.clock.install();
      const registered = route === 'shell-home-manual';
      const roomA = `ui-r08-${route}-a`;
      const roomB = `ui-r08-${route}-b`;
      await page.goto(`http://127.0.0.1:${server.port}/index.html#view=${roomA}&signal=nostr${registered ? '' : '&clean=1'}`);
      const frameOf = async (room) => {
        await page.waitForFunction((id) => document.querySelector(`.conversation-row[data-room-id="${id}"]`)?.dataset.live === 'true', room);
        const element = await page.locator(`iframe[data-room-frame][data-room-id="${room}"]`).elementHandle();
        return element.contentFrame();
      };
      const engine = registered ? await frameOf(roomA) : page;
      await engine.waitForFunction(() => window.__r08Sockets?.length === 2
        && window.__r08Sockets.every((socket) => socket.readyState === WebSocket.OPEN)
        && document.querySelectorAll('#nostrStatusList .badge.ok').length === 2);
      const engineDocument = await engine.evaluate(() => window.__r08Document);
      const topDocument = await page.evaluate(() => window.__r08Document);

      if (route === 'clean-home-manual') {
        // Keyboard activation does not depend on the fading HUD's pointer hits.
        await page.focus('#exitCleanBtn');
        await page.press('#exitCleanBtn', 'Enter');
        await page.waitForFunction(() => !document.body.classList.contains('obs-clean'));
        assert(await page.evaluate(() => window.__r08Sockets.every((socket) => socket.readyState === WebSocket.OPEN && socket.closeCalls === 0)),
          'R08 layout-only exit closed the watching session');
        assert(await page.locator('iframe[data-room-frame]').count() === 0, 'R08 layout-only exit replaced the direct engine');
      }

      // Freeze before disconnecting so UI navigation cannot race the first
      // 2–3 second retry. Later advance beyond even the capped 22.5s delay.
      await page.clock.pauseAt(new Date((await page.evaluate(() => Date.now())) + 1000));
      assert(retrySocket, `${route}: missing retry relay`);
      retrySocket.close();
      await engine.waitForFunction(() => document.querySelectorAll('#nostrStatusList .badge.retry').length === 1);
      if (route !== 'clean-direct-manual') {
        await page.click('#brandHomeBtn');
        await waitPanelState(page, '#landingView', true);
        if (!registered) {
          await page.waitForFunction(() => window.__r08Sockets.every((socket) => socket.readyState === WebSocket.CLOSED));
          assert(await page.evaluate(() => window.__r08Sockets[0].closeCalls > 0), 'R08 home did not close the live top-level WebSocket');
        } else {
          assert(await engine.evaluate(() => window.__r08Sockets[0].readyState === WebSocket.OPEN && window.__r08Sockets[0].closeCalls === 0),
            'R08 home closed a registered background room');
          assert(await page.locator(`iframe[data-room-id="${roomA}"]`).getAttribute('aria-hidden') === 'true',
            'R08 registered room was not hidden on home');
        }
        await page.fill('#roomInput', roomB);
        await page.selectOption('#signalSelect', 'manual');
        await page.click('#startFileBtn');
      } else {
        await page.evaluate((id) => { location.hash = `#file=${id}&signal=manual`; }, roomB);
      }
      const next = await frameOf(roomB);
      await next.waitForFunction((id) => document.getElementById('chatUrlInput').value.includes(`#file=${id}`)
        && !document.getElementById('chatInput').disabled, roomB);
      assert(await page.locator(`iframe[data-room-id="${roomB}"]`).getAttribute('aria-hidden') === 'false', `${route}: manual B not visible`);
      assert(await next.evaluate(() => window.__r08Sockets.length === 0), `${route}: manual B unexpectedly opened signaling`);
      if (!registered) {
        await page.waitForFunction(() => window.__r08Sockets.every((socket) => socket.readyState === WebSocket.CLOSED));
        assert(await page.evaluate(() => window.__r08Sockets[0].closeCalls > 0), `${route}: live top-level socket was not closed`);
        assert(!await page.evaluate(() => document.body.classList.contains('obs-clean')), `${route}: clean layout survived the room switch`);
      }
      await page.clock.fastForward(25000);
      // Let WebSocket callbacks from the advanced timers settle in real time.
      if (registered) {
        await engine.waitForFunction(() => window.__r08Sockets.length === 3 && window.__r08Sockets[2].readyState === WebSocket.OPEN);
        assert(await engine.evaluate(() => window.__r08Sockets[0].readyState === WebSocket.OPEN && window.__r08Sockets[0].closeCalls === 0),
          'R08 ordinary shell transition interrupted the background live socket');
        assert(await engine.evaluate(() => window.__r08Document) === engineDocument, 'R08 background engine was replaced');
        assert(await page.locator(`.conversation-row[data-room-id="${roomA}"]`).getAttribute('data-live') === 'true',
          'R08 background room lost its registered live state');
        assert(await page.evaluate(() => window.__r08Sockets.length) === 0, 'R08 ordinary shell started a top-level socket');
      } else {
        const sockets = await page.evaluate(() => window.__r08Sockets.map((socket) => ({ closed: socket.readyState === WebSocket.CLOSED, closes: socket.closeCalls })));
        assert(sockets.length === 2 && sockets.every((socket) => socket.closed),
          `${route}: old top-level signaling reopened after the retry window: ${JSON.stringify(sockets)}`);
        assert(await page.locator('iframe[data-room-frame]').count() === 1, `${route}: orphaned room frames remain`);
      }
      assert(await page.evaluate(() => window.__r08Document) === topDocument, `${route}: test navigated away from the top-level document`);
      assert(unexpected.length === 0, `${route}: unexpected WebSockets: ${unexpected.join(', ')}`);
    } finally {
      await context.close();
    }
  }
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
    await ensureConversationVisible(page);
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
    const before = pill.querySelector('.dot').getBoundingClientRect();
    // Constrain the pill so the flex row must squeeze its children.
    pill.style.maxWidth = '140px';
    document.getElementById('globalStatusText').textContent = 'x'.repeat(120);
    const after = pill.querySelector('.dot').getBoundingClientRect();
    return { before: { w: before.width, h: before.height }, after: { w: after.width, h: after.height } };
  });
  assert(dot.after.w === dot.before.w && dot.after.h === dot.before.h,
    `.pill .dot shrank from ${dot.before.w}x${dot.before.h} to ${dot.after.w}x${dot.after.h}`);
  await context.close();
}

async function testContrastAA(contrast) {
  for (const theme of ['day', 'night']) {
    const { context, page } = await openPage({ hash: ROOM_HASH, theme });
    await ensureConversationVisible(page);
    await ensureDetailsOpen(page);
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
      window.__contrastDel = msg.querySelector('.chat-del');
      return out;
    });
    // Actions intentionally hide at rest on a fine pointer; the opacity
    // transition must finish before measuring, and the same element is
    // checked both after keyboard focus and after hover.
    const delOpacity = () => page.evaluate(() => {
      const del = window.__contrastDel;
      const msg = del.closest('.chat-msg');
      return { opacity: getComputedStyle(del).opacity, color: getComputedStyle(del).color, bg: getComputedStyle(msg).backgroundColor };
    });
    const waitForOpacity = async (pred, how) => {
      await page.waitForFunction((p) => {
        const o = Number.parseFloat(getComputedStyle(window.__contrastDel).opacity);
        return p === 'zero' ? o === 0 : o >= 1;
      }, pred, { timeout: 5000 });
      const m = await delOpacity();
      assert(pred === 'zero' ? Number.parseFloat(m.opacity) === 0 : Number.parseFloat(m.opacity) >= 1,
        `chat delete opacity wrong after ${how} (${m.opacity})`);
      return m;
    };
    await page.locator('#chatList .chat-del').focus();
    const focused = await waitForOpacity('one', 'keyboard focus');
    const rFocus = contrast.ratio(focused.color, focused.bg);
    assert(rFocus >= 4.5, `chat delete contrast ${rFocus.toFixed(2)} in ${theme} (focus)`);
    // Focus masks hover: on a fine hover-capable pointer, park the pointer
    // and blur first, wait for the hidden state, then hover anew.
    const fineHover = await page.evaluate(() => matchMedia('(hover: hover) and (pointer: fine)').matches);
    if (fineHover) {
      await page.mouse.move(0, 0);
      await page.evaluate(() => window.__contrastDel.blur());
      await waitForOpacity('zero', 'blur with pointer away');
    }
    await page.locator('#chatList .chat-msg').last().hover();
    const hovered = await waitForOpacity('one', 'hover');
    const rHover = contrast.ratio(hovered.color, hovered.bg);
    assert(rHover >= 4.5, `chat delete contrast ${rHover.toFixed(2)} in ${theme} (hover)`);
    for (const st of ['wait', 'retry']) {
      const r = contrast.ratio(pairs.badges[st], pairs.badgeBg);
      assert(r >= 4.5, `badge.${st} contrast ${r.toFixed(2)} in ${theme}`);
    }
    await context.close();
  }
  // Touch (coarse pointer): actions have no hiding rule, so they are fully
  // opaque and AA at rest, without focus or hover.
  const touchCtx = await browser.newContext({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true });
  await touchCtx.addInitScript((theme) => { try { localStorage.setItem('v_donz_si_theme_v1', theme); localStorage.setItem('v_donz_si_lang_v1', 'en'); } catch {} }, 'day');
  await touchCtx.route('**/*', (route) => {
    const u = route.request().url();
    return u.startsWith(`http://127.0.0.1:${server.port}`) ? route.continue() : route.abort();
  });
  const tpage = await touchCtx.newPage();
  await tpage.goto(`http://127.0.0.1:${server.port}/index.html${ROOM_HASH}`, { waitUntil: 'load' });
  await tpage.waitForFunction(() => window.VDonzI18n);
  const touch = await tpage.evaluate(() => {
    const msg = document.createElement('div');
    msg.className = 'chat-msg';
    msg.innerHTML = '<div class="chat-head"><span class="chat-name">n</span><button class="chat-del" type="button">×</button></div>';
    document.getElementById('chatList').appendChild(msg);
    const del = msg.querySelector('.chat-del');
    return { coarse: matchMedia('(pointer: coarse)').matches, opacity: getComputedStyle(del).opacity, color: getComputedStyle(del).color, bg: getComputedStyle(msg).backgroundColor };
  });
  assert(touch.coarse, 'touch context is not a coarse pointer');
  assert(Number.parseFloat(touch.opacity) >= 1, `chat delete hidden on touch at rest (${touch.opacity})`);
  const rTouch = contrast.ratio(touch.color, touch.bg);
  assert(rTouch >= 4.5, `chat delete contrast ${rTouch.toFixed(2)} on touch`);
  await touchCtx.close();
}

async function testLandingPrimaryAction() {
  for (const [lang, primary] of [['zh-CN', '开始聊天'], ['en', 'Start chatting']]) {
    const { context, page } = await openPage({ lang });
    const labels = await page.evaluate(() => ({
      primary: document.getElementById('startFileBtn')?.textContent.trim(),
      push: document.getElementById('startPushBtn')?.textContent.trim(),
      view: document.getElementById('startViewBtn')?.textContent.trim(),
      fileBtnVisible: !!document.getElementById('startFileBtn')?.getClientRects().length,
      pushVisible: !!document.getElementById('startPushBtn')?.getClientRects().length,
      viewVisible: !!document.getElementById('startViewBtn')?.getClientRects().length,
    }));
    assert(labels.primary === primary, `[${lang}] primary file-route action is "${labels.primary}", expected "${primary}"`);
    assert(labels.push && labels.view && labels.push !== labels.primary && labels.view !== labels.primary,
      `[${lang}] secondary meeting/viewer actions missing or duplicated`);
    assert(labels.fileBtnVisible && labels.pushVisible && labels.viewVisible, `[${lang}] landing actions not visible`);
    await context.close();
  }
  // The primary action reuses the existing file route (shell): no camera,
  // and the composer is reachable inside the joined room's frame.
  const { context, page } = await openPage({ lang: 'en' });
  await page.click('#startFileBtn');
  await page.waitForFunction(() => window.location.hash.startsWith('#file='));
  await page.waitForFunction(() => !document.getElementById('studioView').classList.contains('hidden'));
  const joined = await page.evaluate(() => ({
    hash: decodeURIComponent(window.location.hash),
    frame: !!document.querySelector('iframe[data-room-frame]'),
  }));
  assert(joined.frame, `primary entry did not join a shell room frame: ${joined.hash}`);
  const roomId = decodeURIComponent(joined.hash).split('=')[1].split('&')[0];
  const frame = await roomFrameOf(page, roomId);
  const draft = 'primary-entry-draft';
  await frame.locator('#chatInput').fill(draft);
  assert(await frame.locator('#chatInput').inputValue() === draft,
    'chat composer not usable after primary entry');
  await context.close();
}

// Shell-parent navigation: the sidebar/title live in the parent, the room
// itself (chat composer included) renders in the visible room's iframe.
// Engine-surface helpers (ensureConversationVisible/closeDetails) target
// the embed route; below they are applied to the room frame instead.
async function roomFrameOf(page, room) {
  const frame = page.frameLocator(`iframe[data-room-frame][data-room-id="${room}"]`);
  // Before CSS/app init the unstyled frame briefly exposes #chatInput while
  // #studioView is still .hidden; wait for the initialized embed document.
  await frame.locator('body.embed-framed #studioView:not(.hidden) #chatInput').waitFor({ state: 'visible', timeout: 30000 });
  return frame;
}

async function testConversationNavigation() {
  const SHELL_HASH = `#file=${encodeURIComponent('ui-test-room')}&signal=manual`;
  // Desktop: session list on the left, conversation (frame host) to its right.
  const { context, page } = await openPage({ hash: SHELL_HASH });
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
  await roomFrameOf(page, 'ui-test-room');
  const layout = await page.evaluate(() => {
    const rect = (el) => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width, height: r.height }; };
    return {
      nav: rect(document.getElementById('conversationNav')),
      host: rect(document.getElementById('roomFrameHost')),
      listCount: document.querySelectorAll('#conversationList .conversation-row').length,
      title: document.getElementById('conversationTitle')?.textContent.trim(),
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert(layout.listCount >= 1, `desktop session list empty (${layout.listCount})`);
  assert(layout.title, 'desktop conversation title is empty');
  assert(layout.nav.right <= layout.host.left + 2,
    `desktop conversation not right of session list (nav right ${layout.nav.right}, host left ${layout.host.left})`);
  assert(layout.overflow <= 0, `desktop page overflows by ${layout.overflow}px`);
  await context.close();

  // Mobile + tablet: chat reachable in one pane, no body overflow. The
  // parent sidebar is the mobile root pane; selecting the current row
  // returns to the visible room frame.
  for (const viewport of [{ width: 375, height: 812 }, { width: 768, height: 1024 }]) {
    const c = await openPage({ hash: SHELL_HASH, viewport });
    await c.page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
    const frame = await roomFrameOf(c.page, 'ui-test-room');
    const info = await c.page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }));
    assert(await frame.locator('#chatInput').isVisible(), `chat not reachable at ${viewport.width}x${viewport.height}`);
    assert(info.overflow <= 0, `${viewport.width}x${viewport.height} page overflows by ${info.overflow}px`);
    // Back affordance is optional ("if needed"): exercise it only when shown.
    const back = c.page.locator('#conversationBackBtn');
    if (await back.isVisible().catch(() => false)) {
      await back.click();
      await waitPanelState(c.page, '#conversationList', true);
      await c.page.locator('#conversationList .conversation-item').first().click();
      await c.page.waitForFunction(() => !document.getElementById('conversationNav').offsetParent || getComputedStyle(document.getElementById('conversationNav')).display === 'none');
      assert(await frame.locator('#chatInput').isVisible(), 'chat not reachable again after back navigation');
    }
    await c.context.close();
  }

  // ---- Conversation context menu: pin/unpin, read, mute, delete ----
  {
    const c = await openPage({ hash: SHELL_HASH, lang: 'en' });
    const p = c.page;
    const row = p.locator('#conversationList .conversation-row').first();
    await row.waitFor({ state: 'visible', timeout: 15000 });
    const roomId = await row.getAttribute('data-room-id');
    const menu = p.locator('#conversationContextMenu');
    const itemLabels = () => p.evaluate(() => Array.from(document.querySelectorAll('#conversationContextMenu [data-conversation-action]'))
      .filter((el) => !el.classList.contains('hidden'))
      .map((el) => `${el.dataset.conversationAction}:${(el.textContent || '').trim()}`));
    // Desktop right-click opens the menu with the correct state labels.
    await row.locator('.conversation-item').click({ button: 'right' });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    let labels = await itemLabels();
    for (const act of ['pin', 'read', 'mute', 'delete']) {
      assert(labels.some((l) => l.startsWith(act + ':')), `menu missing ${act}: ${labels.join(',')}`);
    }
    assert(labels.some((l) => l.startsWith('pin:Pin')), `pin should read Pin when unpinned: ${labels.join(',')}`);
    assert(labels.some((l) => l.startsWith('mute:Mute')), `mute should read Mute when unmuted: ${labels.join(',')}`);
    // Menu stays inside the viewport.
    const menuBox = await menu.boundingBox();
    assert(menuBox && menuBox.x >= 0 && menuBox.y >= 0 && menuBox.x + menuBox.width <= 1280 && menuBox.y + menuBox.height <= 900,
      `menu outside the viewport: ${JSON.stringify(menuBox)}`);
    await p.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden', timeout: 15000 });

    // Mute: toggles row icon + aria and persists after reload.
    await row.locator('.conversation-item').click({ button: 'right' });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    await p.locator('#conversationContextMenu [data-conversation-action="mute"]').click();
    await p.waitForFunction((r) => {
      const rowEl = document.querySelector(`.conversation-row[data-room-id="${r}"]`);
      const btn = rowEl?.querySelector('.conversation-mute-btn');
      return rowEl?.getAttribute('data-muted') === 'true' && btn?.getAttribute('aria-pressed') === 'true';
    }, roomId, { timeout: 15000 });
    await p.reload({ waitUntil: 'load' });
    await p.waitForFunction((r) => document.querySelector(`.conversation-row[data-room-id="${r}"]`)?.getAttribute('data-muted') === 'true',
      roomId, { timeout: 15000 });
    // Menu now offers Unmute (state label toggled).
    await p.locator(`.conversation-row[data-room-id="${roomId}"] .conversation-item`).click({ button: 'right' });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    labels = await itemLabels();
    assert(labels.some((l) => l.startsWith('mute:Unmute')), `mute should read Unmute when muted: ${labels.join(',')}`);
    // Unpin/mute updates via the menu (pin first).
    await p.locator('#conversationContextMenu [data-conversation-action="pin"]').click();
    await p.waitForFunction((r) => {
      const rowEl = document.querySelector(`.conversation-row[data-room-id="${r}"]`);
      return rowEl?.getAttribute('data-pinned') === 'true'
        && rowEl?.querySelector('[data-pin-room-id]')?.getAttribute('aria-pressed') === 'true';
    }, roomId, { timeout: 15000 });
    await p.locator(`.conversation-row[data-room-id="${roomId}"] .conversation-item`).click({ button: 'right' });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    labels = await itemLabels();
    assert(labels.some((l) => l.startsWith('pin:Unpin')), `pin should read Unpin when pinned: ${labels.join(',')}`);
    // Keyboard: Shift+F10 on the focused row opens the menu, Escape closes
    // it and restores focus to the row item.
    await p.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden', timeout: 15000 });
    await p.locator(`.conversation-row[data-room-id="${roomId}"] .conversation-item`).focus();
    await p.keyboard.press('Shift+F10');
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    assert((await itemLabels()).length > 0, 'Shift+F10 opened an empty menu');
    await p.keyboard.press('Escape');
    await menu.waitFor({ state: 'hidden', timeout: 15000 });
    assert(await p.evaluate(() => document.activeElement?.classList.contains('conversation-item')),
      'Escape did not restore focus to the row item');
    // Existing row rail actions are still there.
    assert(await p.locator(`.conversation-row[data-room-id="${roomId}"] [data-pin-room-id]`).count() === 1,
      'row pin rail button lost');
    // Deleting the last live room here must also leave it, not just hide
    // its row while the engine keeps running or refresh rejoins the room.
    const activeFrame = p.locator(`iframe[data-room-frame][data-room-id="${roomId}"]`);
    await activeFrame.waitFor({ state: 'visible', timeout: 15000 });
    p.on('dialog', (dlg) => dlg.accept());
    await p.locator(`.conversation-row[data-room-id="${roomId}"] .conversation-item`).click({ button: 'right' });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    await p.locator('#conversationContextMenu [data-conversation-action="delete"]').click();
    await p.waitForFunction((r) => !document.querySelector(`.conversation-row[data-room-id="${r}"]`), roomId, { timeout: 15000 });
    await activeFrame.waitFor({ state: 'detached', timeout: 15000 });
    assert(!new URL(p.url()).hash, 'deleting the last room left a rejoin hash');
    assert(await p.evaluate((id) => !JSON.parse(localStorage.getItem('v_donz_si_saved_rooms_v1') || '[]')
      .some((entry) => entry.roomId === id), roomId), 'deleted room still saved after leaving');
    await c.context.close();
  }

  // ---- Mobile (real touch context): open the nav pane via the back button,
  // long-press a row to open the menu, an outside tap closes it ----
  {
    const c = await openPage({ hash: SHELL_HASH, lang: 'en', viewport: { width: 375, height: 812 }, touch: true });
    const p = c.page;
    await p.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
    // Neighbouring tests: the nav pane is the mobile root; the back button
    // returns to the session list before touching a row.
    const back = p.locator('#conversationBackBtn');
    if (await back.isVisible().catch(() => false)) {
      await back.tap();
      await waitPanelState(p, '#conversationList', true);
    }
    const row = p.locator('#conversationList .conversation-row').first();
    await row.waitFor({ state: 'visible', timeout: 15000 });
    const menu = p.locator('#conversationContextMenu');
    const box = await row.boundingBox();
    const cdp = await c.context.newCDPSession(p);
    // Long-press the row's text body (controls keep their native tap).
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x + box.width / 2, y: box.y + box.height / 2 }] });
    await new Promise((r) => setTimeout(r, 700));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await menu.waitFor({ state: 'visible', timeout: 15000 });
    const geom = await p.evaluate(() => {
      const m = document.getElementById('conversationContextMenu').getBoundingClientRect();
      const items = Array.from(document.querySelectorAll('#conversationContextMenu .conversation-context-item'))
        .map((el) => Math.round(el.getBoundingClientRect().height));
      return { m: { left: m.left, right: m.right, top: m.top, bottom: m.bottom }, items, overflow: document.documentElement.scrollWidth - innerWidth };
    });
    assert(geom.m.left >= 0 && geom.m.right <= 375 && geom.m.top >= 0 && geom.m.bottom <= 812,
      `mobile menu outside the viewport: ${JSON.stringify(geom)}`);
    assert(geom.items.every((h) => h >= 36), `mobile menu items below 36px: ${JSON.stringify(geom.items)}`);
    assert(geom.overflow <= 0, `mobile menu causes ${geom.overflow}px horizontal overflow`);
    // Real touch outside the menu (a point in the nav list, away from the
    // menu rectangle): closes it.
    const outside = await p.evaluate(() => ({ x: Math.round(innerWidth / 2), y: Math.round(innerHeight - 24) }));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [outside] });
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await menu.waitFor({ state: 'hidden', timeout: 15000 });
    await c.context.close();
  }
}

async function testSavedRoomsPersistReopenSwitch() {
  const KEY = 'v_donz_si_saved_rooms_v1';
  const { context, page } = await openPage({ hash: '#file=ui-nav-a-room&signal=manual' });
  await page.waitForFunction(() => document.querySelectorAll('#conversationList > *').length >= 1);
  const afterA = await page.locator('#conversationList > *').count();
  await page.evaluate(() => { window.location.hash = '#file=ui-nav-b-room&signal=manual'; });
  await page.waitForFunction((n) => document.querySelectorAll('#conversationList > *').length > n, afterA, { timeout: 5000 });
  // Entering rooms saves them: only room ID + route metadata, never content.
  const stored = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]'), KEY);
  assert(stored.length === 2, `expected 2 saved rooms, got ${stored.length}`);
  assert(stored.every((r) => Object.keys(r).sort().join(',') === 'mode,roomId,signal,ts'),
    `saved entries carry unexpected fields: ${JSON.stringify(stored)}`);
  assert(stored[0].roomId === 'ui-nav-b-room' && stored[0].mode === 'file' && stored[0].signal === 'manual',
    `newest room not first/normalized: ${JSON.stringify(stored[0])}`);

  // Shell semantics: clicking a live row only switches the visible room —
  // it must NOT leave/disconnect. Both rooms stay joined (data-live=true);
  // the hash now names the visible room (B, first row after save order),
  // and this tab still owns exactly one page with two live frames.
  await page.locator('#conversationList .conversation-row[data-room-id="ui-nav-b-room"] .conversation-item').click();
  await page.waitForFunction(() => !document.getElementById('studioView').classList.contains('hidden'));
  await page.waitForFunction(() => document.querySelector('.conversation-row[data-room-id="ui-nav-b-room"]')?.getAttribute('data-live') === 'true');
  const switched = await page.evaluate(() => ({
    hash: decodeURIComponent(window.location.hash),
    live: Array.from(document.querySelectorAll('#conversationList .conversation-row')).map((el) => `${el.getAttribute('data-room-id')}:${el.getAttribute('data-live')}`),
    current: document.querySelectorAll('#conversationList [aria-current="true"]').length,
  }));
  assert(switched.hash.includes('ui-nav-b-room'), `visible-room switch did not rewrite outer hash: ${switched.hash}`);
  assert(switched.current === 1, `expected exactly one visible room, got ${switched.current}`);
  assert(switched.live.includes('ui-nav-b-room:true'), `switched-to room not live: ${switched.live.join(',')}`);

  // Reopen the page: the saved list survives and a room can be entered from
  // the landing list, preserving the entry's signaling method.
  await page.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length === 2);
  const rows = await page.evaluate(() => Array.from(document.querySelectorAll('#savedRoomList .saved-room'))
    .map((el) => el.getAttribute('data-room-id')));
  assert(rows.includes('ui-nav-a-room') && rows.includes('ui-nav-b-room'),
    `saved rooms missing after reload: ${rows.join(',')}`);
  await page.locator('#savedRoomList .saved-room[data-room-id="ui-nav-a-room"] .saved-room-open').click();
  await page.waitForFunction(() => !document.getElementById('studioView').classList.contains('hidden'));
  const active = await page.evaluate(() => ({
    hash: decodeURIComponent(window.location.hash),
    studio: !document.getElementById('studioView').classList.contains('hidden'),
  }));
  assert(active.hash.includes('ui-nav-a-room') && active.hash.includes('signal=manual'),
    `saved-room open did not preserve room/signal: ${active.hash}`);
  assert(active.studio, 'saved-room open did not enter the studio');
  // Shell: hash navigation to another saved room joins/switches WITHOUT
  // leaving the previous one — both rows live, exactly one visible.
  await page.evaluate(() => { window.location.hash = '#file=ui-nav-b-room&signal=manual'; });
  await page.waitForFunction(() => decodeURIComponent(window.location.hash).includes('ui-nav-b-room')
    && document.querySelector('.conversation-row[data-room-id="ui-nav-b-room"]')?.getAttribute('data-live') === 'true'
    && document.querySelector('.conversation-row[data-room-id="ui-nav-a-room"]')?.getAttribute('data-live') === 'true');
  const single = await page.evaluate(() => ({
    sessions: document.querySelectorAll('#conversationList .conversation-row').length,
    active: document.querySelectorAll('#conversationList [aria-current="true"]').length,
    live: Array.from(document.querySelectorAll('#conversationList .conversation-row'))
      .filter((el) => el.getAttribute('data-live') === 'true').length,
  }));
  assert(single.sessions === 2 && single.active === 1 && single.live === 2,
    `shell switch semantics wrong (sessions ${single.sessions}, visible ${single.active}, live ${single.live})`);

  // Remove is local and persists across reloads.
  await page.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length === 2);
  await page.locator('#savedRoomList .saved-room[data-room-id="ui-nav-a-room"] .saved-room-remove').click();
  await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length === 1);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length === 1);
  const left = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]').map((r) => r.roomId), KEY);
  assert(left.length === 1 && left[0] === 'ui-nav-b-room', `remove did not persist: ${left.join(',')}`);

  // Tampered entries are normalized or dropped on load. Startup must NOT
  // write a cleaned list back (that would race another tab's additions), so
  // storage keeps the raw value until a real mutation re-reads and commits.
  const TAMPERED = JSON.stringify([
    { roomId: 'UI-Nav C_Room', mode: 'bogus', signal: 'bogus', ts: 'x', extra: 'secret' },
    { roomId: '', mode: 'file' },
  ]);
  await page.evaluate(([k, v]) => localStorage.setItem(k, v), [KEY, TAMPERED]);
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length === 1);
  assert(await page.evaluate((k) => localStorage.getItem(k), KEY) === TAMPERED,
    'startup rewrote the saved-room list (must be read-only until a mutation)');
  // The next mutation re-reads storage, sanitizes it and commits: the invalid
  // entry is gone, the normalized one is kept and gains no extra fields.
  await page.fill('#roomInput', 'ui-nav-d-room');
  await page.click('#saveRoomBtn');
  await page.waitForFunction((k) => (JSON.parse(localStorage.getItem(k) || '[]'))
    .some((r) => r.roomId === 'ui-nav-d-room'), KEY);
  const cleaned = await page.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]'), KEY);
  assert(cleaned.length === 2 && cleaned[0].roomId === 'ui-nav-d-room'
    && cleaned[1].roomId === 'ui-nav-c-room' && cleaned[1].mode === 'file'
    && cleaned[1].signal === 'tracker' && cleaned[1].ts === 0 && !('extra' in cleaned[1]),
    `tampered saved room not sanitized on mutation: ${JSON.stringify(cleaned)}`);

  // Simultaneous rooms in ONE tab (shell): the lobby ↗ still opens a saved
  // room in a new tab, but in-room conversation rows no longer carry ↗ —
  // joining a second room here is a sidebar click, and the first room
  // stays live behind it (no signaling needed to prove liveness flags).
  await page.evaluate((k) => localStorage.setItem(k, JSON.stringify([
    { roomId: 'ui-tab-a-room', mode: 'file', signal: 'manual', ts: 1 },
    { roomId: 'ui-tab-b-room', mode: 'file', signal: 'manual', ts: 2 },
  ])), KEY);
  await page.goto(`http://127.0.0.1:${server.port}/index.html#file=ui-tab-a-room&signal=manual`, { waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length === 2
    && document.querySelector('.conversation-row[data-room-id="ui-tab-a-room"]')?.getAttribute('data-live') === 'true');
  assert(await page.locator('#conversationList .conversation-row [data-newtab-room-id]').count() === 0,
    'in-room conversation rows still carry a new-tab action');
  // Join B from the sidebar in THIS tab: both rooms live, one visible.
  await page.locator('#conversationList .conversation-row[data-room-id="ui-tab-b-room"] .conversation-item').click();
  await page.waitForFunction(() => document.querySelector('.conversation-row[data-room-id="ui-tab-b-room"]')?.getAttribute('data-live') === 'true');
  const bothLive = await page.evaluate(() => ({
    hash: decodeURIComponent(window.location.hash),
    frames: Array.from(document.querySelectorAll('iframe[data-room-frame]')).map((el) => el.getAttribute('data-room-id')),
    live: Array.from(document.querySelectorAll('#conversationList .conversation-row'))
      .filter((el) => el.getAttribute('data-live') === 'true').map((el) => el.getAttribute('data-room-id')),
    current: document.querySelectorAll('#conversationList [aria-current="true"]').length,
  }));
  assert(bothLive.frames.includes('ui-tab-a-room') && bothLive.frames.includes('ui-tab-b-room'),
    `expected live frames for both rooms: ${JSON.stringify(bothLive.frames)}`);
  assert(bothLive.live.includes('ui-tab-a-room') && bothLive.live.includes('ui-tab-b-room'),
    `expected both rows live: ${bothLive.live.join(',')}`);
  assert(bothLive.current === 1 && bothLive.hash.includes('ui-tab-b-room'),
    `visible room not uniquely B: ${JSON.stringify(bothLive)}`);
  // Lobby ↗ (saved-room list, parent lobby page) still opens a new tab.
  await page.evaluate(() => { window.location.hash = ''; });
  await page.waitForFunction(() => !document.getElementById('landingView').classList.contains('hidden'));
  const popupPromise = context.waitForEvent('page');
  await page.locator('#savedRoomList .saved-room[data-room-id="ui-tab-a-room"] .saved-room-newtab').click();
  const popup = await popupPromise;
  await popup.waitForLoadState('load');
  await popup.waitForFunction(() => !document.getElementById('studioView').classList.contains('hidden'));
  assert(context.pages().length === 2, `expected 2 pages (main + lobby-newtab room), got ${context.pages().length}`);

  // Cross-tab removal: removing a room in the lobby tab syncs to the other
  // tab's lists but never ends its ACTIVE session (no leave, same hash).
  const roomTab = context.pages()[1];
  const before = await roomTab.evaluate(() => ({
    hash: window.location.hash,
    identity: document.getElementById('roomIdentityValue').textContent,
    rows: document.querySelectorAll('#conversationList .conversation-row').length,
  }));
  await page.locator('#savedRoomList .saved-room[data-room-id="ui-tab-b-room"] .saved-room-remove').click();
  await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length === 1);
  const removedRoom = 'ui-tab-b-room'; // the lobby removal below targets B
  await roomTab.waitForFunction((room) => !Array.from(document.querySelectorAll('#conversationList .conversation-row'))
    .some((el) => el.getAttribute('data-room-id') === room), removedRoom, { timeout: 5000 });
  const after = await roomTab.evaluate(() => ({
    hash: window.location.hash,
    identity: document.getElementById('roomIdentityValue').textContent,
    studio: !document.getElementById('studioView').classList.contains('hidden'),
    rows: document.querySelectorAll('#conversationList .conversation-row').length,
  }));
  assert(after.hash === before.hash && after.identity === before.identity,
    `cross-tab removal changed the active room: ${JSON.stringify({ before, after })}`);
  assert(after.studio, 'cross-tab removal ended the active room session');
  assert(after.rows === before.rows - 1, `cross-tab removal not synced (${before.rows} -> ${after.rows})`);
  // A mutation after the removal must not resurrect it: the removed entry
  // stays gone even when this tab enters another room.
  await roomTab.evaluate(() => { window.location.hash = '#file=ui-tab-c-room&signal=manual'; });
  await roomTab.waitForFunction(() => decodeURIComponent(window.location.hash).includes('ui-tab-c-room'));
  const resurrect = await roomTab.evaluate((k) => JSON.parse(localStorage.getItem(k) || '[]').map((r) => r.roomId), KEY);
  assert(!resurrect.includes('ui-tab-b-room') && resurrect.includes('ui-tab-a-room') && resurrect.includes('ui-tab-c-room'),
    `removed room restored or new room lost: ${resurrect.join(',')}`);
  await context.close();
}

async function testD01RuntimeRoomSurvivesCrossTabDelete() {
  const key = 'v_donz_si_saved_rooms_v1';
  const a = 'd01-runtime-a';
  const b = 'd01-runtime-b';
  const { context, page } = await openPage({ hash: `#file=${a}&signal=manual`, lang: 'en' });
  await page.waitForFunction((room) => document.querySelector(`.conversation-row[data-room-id="${room}"]`)?.getAttribute('data-live') === 'true', a);
  await page.evaluate((room) => { window.location.hash = `#file=${room}&signal=manual`; }, b);
  await page.waitForFunction((room) => document.querySelector(`.conversation-row[data-room-id="${room}"]`)?.getAttribute('data-live') === 'true', b);
  const frameIdentity = await page.evaluate((room) => {
    const frame = document.querySelector(`iframe[data-room-frame][data-room-id="${room}"]`);
    if (!frame) return '';
    frame.dataset.d01Identity = Math.random().toString(36);
    return frame.dataset.d01Identity;
  }, a);
  assert(frameIdentity, 'D01 could not capture A iframe identity');

  const other = await context.newPage();
  await other.goto(`http://127.0.0.1:${server.port}/index.html`, { waitUntil: 'load' });
  await other.waitForFunction((room) => !!document.querySelector(`.saved-room[data-room-id="${room}"]`), a);
  await other.locator(`.saved-room[data-room-id="${a}"] .saved-room-remove`).click();
  await other.waitForFunction((room) => !document.querySelector(`.saved-room[data-room-id="${room}"]`), a);
  await page.waitForFunction((room) => !!document.querySelector(`.conversation-row[data-room-id="${room}"]`), a);
  assert(!(await page.evaluate(([k, room]) => (JSON.parse(localStorage.getItem(k) || '[]')).some((r) => r.roomId === room), [key, a])),
    'D01 deletion was silently re-saved in the active tab');
  // A preference-only signal edit in the other tab must not reconfigure the
  // already-running B frame when B is selected again.
  await other.evaluate(([k, room]) => {
    const list = JSON.parse(localStorage.getItem(k) || '[]');
    const next = list.map((entry) => entry.roomId === room ? { ...entry, signal: 'nostr' } : entry);
    localStorage.setItem(k, JSON.stringify(next));
  }, [key, b]);
  await page.waitForFunction((room) => document.querySelector(`.conversation-row[data-room-id="${room}"]`)?.dataset.signal === 'nostr', b);
  await page.locator(`.conversation-row[data-room-id="${a}"] .conversation-item`).click();
  await page.locator(`.conversation-row[data-room-id="${b}"] .conversation-item`).click();
  await page.waitForFunction((room) => decodeURIComponent(window.location.hash).includes(`#file=${room}`), b);
  assert(decodeURIComponent(await page.evaluate(() => window.location.hash)).includes('signal=manual'),
    'D01 preference-only signal edit changed the running B route');
  await page.locator(`.conversation-row[data-room-id="${a}"] .conversation-item`).click();
  await page.waitForFunction((room) => document.querySelector(`.conversation-row[data-room-id="${room}"] .conversation-item`)?.getAttribute('aria-current') === 'true', a);
  const afterSwitch = await page.evaluate((room) => ({
    hash: decodeURIComponent(window.location.hash),
    identity: document.querySelector(`iframe[data-room-frame][data-room-id="${room}"]`)?.dataset.d01Identity || '',
  }), a);
  assert(afterSwitch.hash.includes(`#file=${a}`) && afterSwitch.hash.includes('signal=manual'),
    `D01 runtime room hash lost after B→A: ${afterSwitch.hash}`);
  assert(afterSwitch.identity === frameIdentity, 'D01 B→A replaced the running A iframe');
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction((room) => document.querySelector(`.conversation-row[data-room-id="${room}"]`)?.getAttribute('data-live') === 'true', a);
  assert(decodeURIComponent(await page.evaluate(() => window.location.hash)).includes(`#file=${a}`),
    'D01 refresh did not restore the active A room');
  await other.close();
  await context.close();
}

async function testRoomDetailsPanel() {
  // Non-manual room: details starts closed on every screen size.
  const { context, page } = await openPage({ hash: '?embed=1#file=ui-details-room', lang: 'en' });
  assert(!(await isPanelOpen(page, '#roomDetailsPanel')), 'details open by default for a non-manual room');
  await page.click('#roomDetailsBtn');
  await waitPanelState(page, '#roomDetailsPanel', true);
  const inside = await page.evaluate(() => {
    const panel = document.getElementById('roomDetailsPanel');
    const active = document.activeElement;
    return {
      hasInviteLink: !!panel.querySelector('#viewUrlInput, #obsUrlInput, input[readonly]'),
      hasChatLink: !!panel.querySelector('#chatUrlInput'),
      hasMembers: !!panel.querySelector('#roomMemberList'),
      hasVoiceSummary: !!panel.querySelector('#roomVoiceSummary'),
      hasClear: !!panel.contains(document.getElementById('chatClearBtn')),
      voiceInChat: !!document.getElementById('chatCard')?.contains(document.getElementById('btnVoiceJoin')),
    };
  });
  assert(inside.hasInviteLink, 'room details holds no invite link surface');
  assert(inside.hasChatLink, 'room details holds no chat invitation link (#chatUrlInput)');
  assert(inside.hasMembers && inside.hasVoiceSummary, 'room details holds no member/voice surface');
  assert(inside.hasClear, 'clear-history is not in room details');
  assert(inside.voiceInChat, 'voice controls left the chat column (they stay under the composer)');
  // Desktop: details is a sidebar; the chat composer stays visible beside it.
  const geo = await page.evaluate(() => {
    const p = document.getElementById('roomDetailsPanel').getBoundingClientRect();
    const c = document.getElementById('chatInput').getBoundingClientRect();
    return { panelLeft: p.left, chatRight: c.right, expanded: document.getElementById('roomDetailsBtn').getAttribute('aria-expanded') };
  });
  assert(geo.chatRight <= geo.panelLeft + 2, `desktop details covers the composer (chat right ${geo.chatRight}, panel left ${geo.panelLeft})`);
  assert(geo.expanded === 'true', 'details button aria-expanded not true while open');
  await closeDetails(page);
  assert(!(await isPanelOpen(page, '#roomDetailsPanel')), 'details still open after close');
  const collapsed = await page.evaluate(() => document.getElementById('roomDetailsBtn').getAttribute('aria-expanded'));
  assert(collapsed === 'false', 'details button aria-expanded not false after close');
  await context.close();
}

async function testPinnedSavedRoomCapacity() {
  const KEY = 'v_donz_si_saved_rooms_v1';
  const pinned = (prefix, n) => Array.from({ length: n }, (_, i) => ({
    roomId: `${prefix}-${i + 1}`,
    mode: 'file', signal: 'manual', ts: i + 1, pinned: true,
  }));
  const seed = async (page, entries) => {
    await page.evaluate(([key, value]) => localStorage.setItem(key, JSON.stringify(value)), [KEY, entries]);
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelectorAll('#savedRoomList .saved-room').length >= 1);
  };
  const storedIds = (page) => page.evaluate((key) => JSON.parse(localStorage.getItem(key) || '[]').map((r) => r.roomId), KEY);

  // Seven pinned entries leave one real slot: the new room survives the cap,
  // while the older unpinned entry is the only one evicted.
  const seven = await openPage({ lang: 'en' });
  await seed(seven.page, [...pinned('r06-seven-pin', 7),
    { roomId: 'r06-seven-old', mode: 'file', signal: 'manual', ts: 99 }]);
  await seven.page.selectOption('#signalSelect', 'manual');
  await seven.page.fill('#roomInput', 'r06-seven-new');
  await seven.page.click('#saveRoomBtn');
  await seven.page.waitForFunction((key) => JSON.parse(localStorage.getItem(key) || '[]')
    .some((r) => r.roomId === 'r06-seven-new'), KEY);
  const sevenIds = await storedIds(seven.page);
  assert(sevenIds.length === 8 && sevenIds.includes('r06-seven-new')
    && !sevenIds.includes('r06-seven-old')
    && pinned('r06-seven-pin', 7).every((r) => sevenIds.includes(r.roomId)),
  `seven-pinned cap changed the wrong entries: ${sevenIds.join(',')}`);
  assert(await seven.page.locator('.toast.ok').count() > 0, 'successful seventh-pinned save had no success toast');
  await seven.page.click('#startFileBtn');
  await seven.page.waitForFunction(() => document.querySelector('.conversation-row[data-room-id="r06-seven-new"]')?.dataset.live === 'true');
  await seven.context.close();

  // Eight pinned entries cannot be silently displaced. The failed save is
  // explicit, but the same key remains joinable as a temporary room from a
  // direct link and from the landing action.
  for (const [lang, expectedWarning] of [
    ['en', 'All 8 saved-room slots are pinned; unpin a room to save another, or join temporarily without saving'],
    ['zh-CN', '最多可保存 8 个房间，且当前均已置顶；请先取消一个房间的置顶，或直接临时加入而不保存'],
  ]) {
    const eight = await openPage({ lang });
    await seed(eight.page, pinned('r06-eight-pin', 8));
    const beforeSave = await eight.page.evaluate((key) => localStorage.getItem(key), KEY);
    await eight.page.selectOption('#signalSelect', 'manual');
    await eight.page.fill('#roomInput', 'r06-eight-new');
    await eight.page.click('#saveRoomBtn');
    await eight.page.waitForSelector('.toast.warn', { timeout: 5000 });
    const eightAfterSave = await storedIds(eight.page);
    assert(eightAfterSave.length === 8 && !eightAfterSave.includes('r06-eight-new')
      && pinned('r06-eight-pin', 8).every((r) => eightAfterSave.includes(r.roomId)),
    `eight-pinned save displaced an original entry: ${eightAfterSave.join(',')}`);
    const warning = await eight.page.locator('.toast.warn').last().innerText();
    assert(warning === expectedWarning, `${lang} saved capacity warning confused saved and live limits: ${warning}`);
    assert(await eight.page.evaluate((key) => localStorage.getItem(key), KEY) === beforeSave,
      `${lang} failed save changed saved metadata or order`);
    assert(await eight.page.locator('iframe[data-room-frame]').count() === 0
      && await eight.page.locator('#startFileBtn').isVisible(),
    `${lang} failed save hid the landing action or joined a room`);

    await eight.page.goto(`http://127.0.0.1:${server.port}/index.html#file=r06-eight-new&signal=manual`, { waitUntil: 'load' });
    await eight.page.waitForFunction(() => document.querySelector('.conversation-row[data-room-id="r06-eight-new"]')?.dataset.live === 'true');
    const direct = await eight.page.evaluate(() => ({
      hash: decodeURIComponent(window.location.hash),
      frames: document.querySelectorAll('iframe[data-room-frame]').length,
    }));
    assert(direct.hash.includes('r06-eight-new') && direct.frames === 1,
      `direct unsaved route failed: ${JSON.stringify(direct)}`);
    const temporaryFrame = await eight.page.locator('iframe[data-room-frame]').elementHandle();
    await eight.page.click('#brandHomeBtn');
    await eight.page.waitForFunction(() => !document.getElementById('landingView').classList.contains('hidden'));
    await eight.page.fill('#roomInput', 'r06-eight-new');
    await eight.page.click('#startFileBtn');
    await eight.page.waitForFunction(() => document.querySelector('iframe[data-room-id="r06-eight-new"]')?.getAttribute('aria-hidden') === 'false');
    assert(await temporaryFrame.evaluate((el) => el === document.querySelector('iframe[data-room-frame]')),
      're-entering a temporary room replaced its running frame');
    assert((await eight.page.locator('#savedRoomList .saved-room[data-room-id="r06-eight-new"]').count()) === 0,
      'temporary room was presented as a persisted saved row');
    assert(await eight.page.evaluate((key) => localStorage.getItem(key), KEY) === beforeSave,
      'temporary joins changed the eight pinned saved entries');
    await eight.context.close();
  }

  // Four live frames are a separate limit: a fifth route is rejected without
  // hiding the usable shell or dropping any existing frame.
  const full = await openPage({ lang: 'en' });
  const four = Array.from({ length: 4 }, (_, i) => ({
    roomId: `r06-live-${i + 1}`, mode: 'file', signal: 'manual', ts: i + 1,
  }));
  await seed(full.page, four);
  for (const room of four) {
    await full.page.evaluate((id) => { window.location.hash = `#file=${id}&signal=manual`; }, room.roomId);
    await full.page.waitForFunction((id) => document.querySelector(`.conversation-row[data-room-id="${id}"]`)?.dataset.live === 'true', room.roomId);
  }
  const runningFrames = await full.page.locator('iframe[data-room-frame]').elementHandles();
  const currentEngine = await runningFrames[3].contentFrame();
  await currentEngine.locator('#chatInput').fill('r06-running-draft');
  const shellSnapshot = () => full.page.evaluate((key) => ({
    saved: localStorage.getItem(key),
    hash: window.location.hash,
    landing: document.getElementById('landingView').className,
    studio: document.getElementById('studioView').className,
    frames: Array.from(document.querySelectorAll('iframe[data-room-frame]'), (el) => ({
      id: el.dataset.roomId, src: el.src, hidden: el.getAttribute('aria-hidden'),
    })),
    rows: Array.from(document.querySelectorAll('#conversationList .conversation-row'), (el) => ({
      id: el.dataset.roomId, live: el.dataset.live,
    })),
  }), KEY);
  for (const fromHome of [false, true]) {
    if (fromHome) {
      await full.page.click('#brandHomeBtn');
      await full.page.waitForFunction(() => !document.getElementById('landingView').classList.contains('hidden'));
      await full.page.fill('#roomInput', 'r06-live-fifth');
      await full.page.selectOption('#signalSelect', 'manual');
    }
    const beforeRefusal = await shellSnapshot();
    if (fromHome) await full.page.click('#startFileBtn');
    else await full.page.evaluate(() => { window.location.hash = '#file=r06-live-fifth&signal=manual'; });
    // Wait for the attempted route to be rejected, not a frame count that was
    // already four before the hashchange handler had a chance to run.
    await full.page.waitForFunction((hash) => window.location.hash === hash
      && Array.from(document.querySelectorAll('.toast.warn')).some((el) =>
        el.textContent === 'At most 4 rooms can be live at once; leave one first'), beforeRefusal.hash);
    const afterRefusal = await shellSnapshot();
    assert(JSON.stringify(afterRefusal) === JSON.stringify(beforeRefusal),
      `fifth from ${fromHome ? 'home' : 'active room'} changed saved list, route, view or running rooms: ${JSON.stringify(afterRefusal)}`);
    assert(afterRefusal.rows.length === 4 && afterRefusal.rows.every((row) => row.live === 'true'),
      'refusing the fifth room disconnected an existing session');
    for (const frame of runningFrames) {
      assert(await frame.evaluate((el) => el.isConnected && el === document.querySelector(`iframe[data-room-frame][data-room-id="${el.dataset.roomId}"]`)),
        'refusing the fifth room replaced a running iframe');
    }
    assert(await currentEngine.locator('#chatInput').inputValue() === 'r06-running-draft',
      'refusing the fifth room lost a running room draft');
    if (fromHome) {
      assert(await full.page.locator('#startFileBtn').isVisible() && await full.page.locator('#startFileBtn').isEnabled(),
        'fifth-from-home refusal left no usable landing action');
      await full.page.fill('#roomInput', four[3].roomId);
      await full.page.click('#startFileBtn');
    } else {
      // Selecting another existing room at capacity must still be allowed.
      await full.page.locator(`.conversation-row[data-room-id="${four[0].roomId}"] .conversation-item`).click();
    }
    const reentered = fromHome ? four[3].roomId : four[0].roomId;
    await full.page.waitForFunction((id) => document.querySelector(`iframe[data-room-frame][data-room-id="${id}"]`)?.getAttribute('aria-hidden') === 'false'
      && decodeURIComponent(window.location.hash).includes(`#file=${id}`), reentered);
    assert(await full.page.locator('iframe[data-room-frame]').count() === 4
      && await full.page.locator('#studioView').isVisible(), 're-entering an existing room at capacity failed');
    assert((await shellSnapshot()).saved === beforeRefusal.saved, 're-entering an existing room rewrote saved preferences');
  }
  await full.context.close();
}

async function testSameRoomModeSwitchAndLocale() {
  const room = 'ui-mode-switch-room';
  const { context, page } = await openPage({ hash: `?embed=1#file=${room}&signal=manual`, lang: 'zh-CN' });
  await ensureConversationVisible(page);
  const snapshot = () => page.evaluate(() => ({
    studio: !document.getElementById('studioView').classList.contains('hidden'),
    pushControls: (() => { const el = document.getElementById('pushControlsWrap'); return !!el && !el.classList.contains('hidden'); })(),
    viewControls: (() => { const el = document.getElementById('viewControlsWrap'); return !!el && !el.classList.contains('hidden'); })(),
    navLabels: Array.from(document.querySelectorAll('#roomHeader button, #conversationTitle, #roomDetailsBtn, #roomMediaBtn'))
      .map((el) => (el.textContent || el.title || el.getAttribute('aria-label') || '').trim()).filter(Boolean),
    sessions: document.querySelectorAll('#conversationList > *').length,
  }));
  const fileSnap = await snapshot();
  assert(fileSnap.studio, 'file mode did not enter the studio');
  // Media panel may start closed; open it before judging which controls show.
  await ensureMediaOpen(page).catch(() => {});
  const mediaSnap = await snapshot();
  assert(mediaSnap.pushControls && !mediaSnap.viewControls, 'file mode media did not show push-style controls');
  await page.evaluate((r) => { window.location.hash = `#push=${r}&signal=manual`; }, room);
  await page.waitForFunction(() => {
    const v = document.getElementById('viewControlsWrap');
    const p = document.getElementById('pushControlsWrap');
    return p && !p.classList.contains('hidden') && v.classList.contains('hidden');
  });
  await ensureMediaOpen(page).catch(() => {});
  assert((await snapshot()).studio, 'same-room switch to push left the studio');
  await page.evaluate((r) => { window.location.hash = `#view=${r}&signal=manual`; }, room);
  await page.waitForFunction(() => {
    const v = document.getElementById('viewControlsWrap');
    return v && !v.classList.contains('hidden') && document.getElementById('pushControlsWrap').classList.contains('hidden');
  });
  await ensureMediaOpen(page).catch(() => {});
  const viewSnap = await snapshot();
  assert(viewSnap.studio && viewSnap.viewControls, 'same-room switch to view lost the studio/view controls');
  assert(viewSnap.sessions >= 1, 'same-room mode switch dropped the session from the list');
  // Locale switch re-labels conversation chrome (user-visible, not exact copy).
  // On the embed engine the visible chrome is the room header actions +
  // title inside the engine page (top-level embed: fully visible).
  await setLanguage(page, 'en');
  const enSnap = await snapshot();
  assert(enSnap.navLabels.join('|') !== viewSnap.navLabels.join('|'),
    `conversation chrome labels did not change on locale switch: ${viewSnap.navLabels.join(',')} -> ${enSnap.navLabels.join(',')}`);
  assert(enSnap.studio, 'locale switch left the room');
  await context.close();
}

async function testScrollPositionPreserved() {
  const { context, page } = await openPage({ hash: ROOM_HASH, lang: 'en' });
  await ensureConversationVisible(page);
  const sendAndWait = async (text) => {
    await page.fill('#chatInput', text);
    await page.click('#chatSendBtn');
    await page.waitForFunction((t) =>
      Array.from(document.querySelectorAll('#chatList .chat-msg'))
        .some((el) => (el.textContent || '').includes(t)), text, { timeout: 5000 }).catch(() => null);
  };
  for (let i = 0; i < 24; i++) await sendAndWait(`ui-scroll-fill-${String(i).padStart(2, '0')}`);
  const probe = await page.evaluate(() => {
    const list = document.getElementById('chatList');
    return { appended: document.querySelectorAll('#chatList .chat-msg').length, scrollable: list.scrollHeight > list.clientHeight + 8 };
  });
  assert(probe.appended >= 24, `local sends did not append messages (${probe.appended})`);
  assert(probe.scrollable, 'chat list not scrollable after fills; raise the fill count');
  await page.evaluate(() => { document.getElementById('chatList').scrollTop = 0; });
  await page.waitForTimeout(50);
  const before = await page.evaluate(() => document.getElementById('chatList').scrollTop);
  // Edge: scroll up (real scrollTop) with no incoming message -> return
  // button WITHOUT a count badge, transient date pill showing the same date
  // as the inline divider, stable list height, and a real click returns.
  const jumpBtn = page.locator('#chatJumpLatestBtn');
  const dateText = page.evaluate(() => document.querySelector('#chatList .chat-date-divider')?.textContent || '');
  const midScroll = await page.evaluate(() => {
    const l = document.getElementById('chatList');
    l.scrollTop = Math.max(1, Math.min(100, Math.floor((l.scrollHeight - l.clientHeight) / 2)));
    return l.scrollTop;
  });
  assert(midScroll > 0, 'could not scroll the timeline up');
  await jumpBtn.waitFor({ state: 'visible', timeout: 5000 });
  assert(await page.locator('#chatJumpCount').isHidden(), 'count badge shown with no unread');
  await page.waitForFunction((want) => {
    const date = document.getElementById('chatScrollDate');
    return date && !date.classList.contains('hidden') && (date.textContent || '').trim() === want;
  }, (await dateText).trim(), { timeout: 5000 });
  const geometry = await page.evaluate(() => {
    const btn = document.getElementById('chatJumpLatestBtn');
    const list = document.getElementById('chatList');
    const br = btn.getBoundingClientRect();
    const lr = list.getBoundingClientRect();
    return {
      clientHeight: list.clientHeight,
      btn: { w: Math.round(br.width), h: Math.round(br.height), right: br.right, bottom: br.bottom },
      list: { right: lr.right, bottom: lr.bottom },
      pointer: getComputedStyle(document.getElementById('chatScrollDate')).pointerEvents,
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    };
  });
  assert(geometry.pointer === 'none', 'date pill takes pointer events');
  assert(geometry.btn.w >= 40 && geometry.btn.h >= 40, `jump button ${geometry.btn.w}x${geometry.btn.h} < 40`);
  assert(geometry.btn.right <= geometry.list.right + 1 && geometry.btn.bottom <= geometry.list.bottom + 1,
    `jump button escapes the list viewport: ${JSON.stringify(geometry)}`);
  assert(geometry.overflow <= 0, `page overflows horizontally: ${geometry.overflow}px`);
  await jumpBtn.click();
  await page.waitForFunction(() => {
    const l = document.getElementById('chatList');
    return Math.abs(l.scrollHeight - l.clientHeight - l.scrollTop) <= 4
      && document.getElementById('chatJumpLatestBtn').classList.contains('hidden')
      && document.getElementById('chatScrollDate').classList.contains('hidden');
  }, null, { timeout: 5000 });
  const heightAfter = await page.evaluate(() => document.getElementById('chatList').clientHeight);
  assert(Math.abs(heightAfter - geometry.clientHeight) <= 1, `list height shifted ${geometry.clientHeight} -> ${heightAfter}`);
  // Restore the original reading position before the locale retention check.
  await page.evaluate(() => { document.getElementById('chatList').scrollTop = 0; });
  await page.waitForFunction(() => document.getElementById('chatList').scrollTop === 0, null, { timeout: 5000 });
  // Retention across a full re-render (locale switch re-renders the
  // timeline anchored by distance-from-bottom, not a jump to the end).
  await setLanguage(page, 'zh-CN');
  await page.waitForTimeout(150);
  const retained = await page.evaluate(() => document.getElementById('chatList').scrollTop);
  assert(Math.abs(retained - before) <= 8,
    `re-render moved the reading position ${before}px -> ${retained}px`);
  await setLanguage(page, 'en');
  await page.evaluate(() => { document.getElementById('chatList').scrollTop = 0; });
  // Sending always returns the sender to the latest message by design.
  await sendAndWait('ui-scroll-newest-marker');
  const after = await page.evaluate(() => {
    const list = document.getElementById('chatList');
    return { top: list.scrollTop, bottom: list.scrollHeight - list.clientHeight, jumpHidden: document.getElementById('chatJumpLatestBtn').classList.contains('hidden') };
  });
  assert(Math.abs(after.bottom - after.top) <= 4,
    `local send did not jump to latest (top ${after.top}px, bottom ${after.bottom}px)`);
  assert(after.jumpHidden, 'jump-to-latest shown after a local send (it tracks remote unread only)');
  // Required hook: #chatJumpLatestBtn exists with an accessible name, and
  // its click handler lands at the newest message. Remote-unread
  // visibility needs a second peer (covered by the chat suites' receipt
  // path); the handler itself is the shared scrollChatToLatest path.
  const jump = await page.evaluate(() => {
    const btn = document.getElementById('chatJumpLatestBtn');
    return { exists: !!btn, label: btn?.getAttribute('aria-label') || '' };
  });
  assert(jump.exists, 'required #chatJumpLatestBtn hook missing');
  assert(jump.label, 'jump-to-latest button has no accessible label');
  await page.evaluate(() => { document.getElementById('chatList').scrollTop = 0; });
  await page.evaluate(() => document.getElementById('chatJumpLatestBtn').click());
  await page.waitForFunction(() => {
    const l = document.getElementById('chatList');
    return Math.abs(l.scrollHeight - l.clientHeight - l.scrollTop) <= 4;
  }, null, { timeout: 5000 });
  await context.close();
}

async function testFileChatInvitation() {
  const room = 'ui-file-invite-room';
  const { context, page } = await openPage({ hash: `?embed=1#file=${room}&signal=manual`, lang: 'en' });
  await ensureDetailsOpen(page);
  const invite = await page.evaluate((r) => {
    const hit = document.getElementById('chatUrlInput');
    const copy = document.getElementById('copyChatUrlBtn');
    if (!hit || !(hit.value || '').includes(`#file=${encodeURIComponent(r)}`)) return null;
    return { id: hit.id, value: hit.value, readOnly: hit.readOnly, hasCopy: !!copy };
  }, room);
  assert(invite, 'no read-only #file invitation link for the active room');
  assert(invite.readOnly, `#${invite.id} invitation input is not read-only`);
  assert(invite.hasCopy, 'chat invitation has no copy button (#copyChatUrlBtn)');
  const frag = invite.value.slice(invite.value.indexOf('#'));
  await page.evaluate((f) => { window.location.hash = f; }, frag);
  await page.waitForFunction(() => !document.getElementById('studioView').classList.contains('hidden'));
  await ensureConversationVisible(page);
  await context.close();
}

async function testShellResizeRegression() {
  const room = 'ui-shell-resize-room';
  const { context, page } = await openPage({
    viewport: { width: 375, height: 812 },
    hash: `#push=${encodeURIComponent(room)}&signal=manual`,
  });
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
  await roomFrameOf(page, room); // wait for frame chat input
  // FrameLocator has no evaluate(); resolve the real Frame for evaluate calls.
  const iframeHandle = await page.locator(`iframe[data-room-frame][data-room-id="${room}"]`).elementHandle();
  const frame = iframeHandle ? await iframeHandle.contentFrame() : null;
  assert(frame, 'shell push frame has no content frame');
  await frame.locator('#roomDetailsPanel').waitFor({ state: 'visible', timeout: 15000 }); // manual auto-open
  const settled = () => page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  const overlaps = (a, b) => a && b && a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  const box = async (loc) => { await settled(); return loc.boundingBox(); }; // global incl. iframe offset
  // Mobile (<=720): floating parent back must not overlap the actual details
  // title (#roomDetailsTitle, h2 in index.html) — head padding is allowed.
  for (const vp of [{ width: 375, height: 812 }, { width: 720, height: 900 }]) {
    await page.setViewportSize(vp);
    const back = await box(page.locator('#conversationBackBtn'));
    const title = await box(frame.locator('#roomDetailsTitle'));
    assert(back, `mobile back has no box at ${vp.width}`);
    assert(await frame.locator('#roomDetailsTitle').isVisible(), `details title hidden at ${vp.width}`);
    assert(title && !overlaps(back, title), `floating back overlaps details title at ${vp.width}: back=${JSON.stringify(back)} title=${JSON.stringify(title)}`);
  }
  // Tablet (>720): no unnecessary left inset — #roomHeader left padding must
  // match its own right padding and be <=24px (not the <=720 back clearance).
  for (const vp of [{ width: 721, height: 900 }, { width: 768, height: 1024 }, { width: 930, height: 900 }]) {
    await page.setViewportSize(vp);
    await settled();
    const pad = await frame.evaluate(() => {
      const cs = getComputedStyle(document.getElementById('roomHeader'));
      return { left: parseFloat(cs.paddingLeft), right: parseFloat(cs.paddingRight) };
    });
    assert(pad.left <= 24 && Math.abs(pad.left - pad.right) <= 1, `tablet inset at ${vp.width}: left=${pad.left} right=${pad.right}`);
    assert(!(await page.locator('#conversationBackBtn').isVisible()), `shell back visible above 720 at ${vp.width}`);
  }
  // Desktop 1440: close drawer first (overlay/sidebar must not cover/hide
  // voice), media open, actions expanded; voice/actions + composer in frame/page.
  await page.setViewportSize({ width: 1440, height: 900 });
  await frame.locator('#roomDetailsCloseBtn').click();
  await frame.locator('#roomDetailsPanel').waitFor({ state: 'hidden', timeout: 5000 });
  await frame.locator('#roomMediaPanel').waitFor({ state: 'visible', timeout: 15000 });
  await frame.evaluate(() => {
    const d = document.getElementById('chatActionsDetails');
    if (d && !d.open) d.querySelector('summary').click();
  });
  assert(await frame.evaluate(() => document.getElementById('chatActionsDetails').open), 'desktop chat actions not expanded');
  const host = await box(page.locator('iframe[data-room-frame].is-visible'));
  for (const sel of ['#btnVoiceJoin', '#chatActionsDetails', '#chatInput', '#chatSendBtn']) {
    const b = await box(frame.locator(sel));
    assert(b, `desktop ${sel} has no box at 1440`);
    assert(b.x >= host.x - 1 && b.y >= host.y - 1 && b.x + b.width <= host.x + host.width + 1 && b.y + b.height <= host.y + host.height + 1,
      `desktop ${sel} escapes frame: ${JSON.stringify(b)} host=${JSON.stringify(host)}`);
    assert(b.x >= 0 && b.y >= 0 && b.x + b.width <= 1440 && b.y + b.height <= 900,
      `desktop ${sel} escapes page: ${JSON.stringify(b)}`);
  }
  // Expanded media must yield space to chat controls on short landscape screens.
  for (const viewport of [{ width: 812, height: 375 }, { width: 667, height: 375 }]) {
    await page.setViewportSize(viewport);
    for (const searchOpen of [false, true]) {
      if (searchOpen) await frame.locator('#chatSearchBtn').click();
      await settled();
      const frameBox = await box(page.locator('iframe[data-room-frame].is-visible'));
      for (const selector of ['#chatInput', '#chatSendBtn', '#btnVoiceJoin']) {
        const control = await box(frame.locator(selector));
        assert(control && control.y >= frameBox.y && control.y + control.height <= frameBox.y + frameBox.height + 1,
          `landscape ${selector} clipped at ${viewport.width}, search=${searchOpen}: ${JSON.stringify(control)} frame=${JSON.stringify(frameBox)}`);
      }
      if (searchOpen) await frame.locator('#chatSearchClose').click();
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  // Reopen drawer for nickname: save updates own member row immediately.
  await frame.locator('#roomDetailsBtn').click();
  await frame.locator('#roomDetailsPanel').waitFor({ state: 'visible', timeout: 5000 });
  const nick = 'ResizeNick42';
  await frame.locator('#displayNameInput').fill(nick);
  await frame.locator('#displayNameSaveBtn').click();
  await frame.locator('#roomMemberList .room-member-name').first().waitFor({ state: 'visible', timeout: 5000 });
  const ownRow = await frame.evaluate(() => document.querySelector('#roomMemberList .room-member .room-member-name')?.textContent.trim() || '');
  assert(ownRow === nick, `own member row not updated immediately: "${ownRow}", expected "${nick}"`);
  // Back through every stop: tablet inset stays normal above 720, back only <=720.
  for (const [vp, mobile] of [[{ width: 930, height: 900 }, false], [{ width: 768, height: 1024 }, false],
    [{ width: 721, height: 900 }, false], [{ width: 720, height: 900 }, true], [{ width: 375, height: 812 }, true]]) {
    await page.setViewportSize(vp);
    await settled();
    const backVisible = await page.locator('#conversationBackBtn').isVisible();
    assert(backVisible === mobile, `shell back mismatch at ${vp.width}: visible=${backVisible}`);
    if (!mobile) {
      const pad = await frame.evaluate(() => {
        const cs = getComputedStyle(document.getElementById('roomHeader'));
        return { left: parseFloat(cs.paddingLeft), right: parseFloat(cs.paddingRight) };
      });
      assert(pad.left <= 24 && Math.abs(pad.left - pad.right) <= 1, `inset mismatch at ${vp.width}: left=${pad.left} right=${pad.right}`);
    }
  }
  await context.close();
}


async function testShellSearchPreviewComposer() {
  const roomPush = 'ui-beh-push-aa-hiddenneedle';
  const roomFile = 'ui-beh-file-bb-otherroom';
  const { context, page } = await openPage({
    hash: `#push=${encodeURIComponent(roomPush)}&signal=manual`,
  });
  page.on('dialog', (d) => d.accept());
  const frameOf = async (room) => {
    await roomFrameOf(page, room);
    const handle = await page.locator(`iframe[data-room-frame][data-room-id="${room}"]`).elementHandle();
    const frame = handle ? await handle.contentFrame() : null;
    assert(frame, `no content frame for ${room}`);
    return frame;
  };
  const switchTo = async (room) => {
    await page.locator(`.conversation-row[data-room-id="${room}"] .conversation-item`).click();
    await page.waitForFunction((r) => document.querySelector('.conversation-item[aria-current="true"]')?.getAttribute('data-room-id') === r, room, { timeout: 15000 });
  };
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
  const push = await frameOf(roomPush);
  // Join file while it is visible, then switch back before any interaction.
  await page.evaluate((h) => { location.hash = h; }, `#file=${encodeURIComponent(roomFile)}&signal=manual`);
  const file = await frameOf(roomFile);
  await switchTo(roomPush);

  // Search: hidden suffix still matches; filtering never switches visible.
  const search = page.locator('.conversation-nav input[type="search"]').first();
  await search.waitFor({ state: 'visible', timeout: 15000 });
  await search.fill('hiddenneedle');
  await page.waitForFunction((r) => {
    const rows = Array.from(document.querySelectorAll('#conversationList .conversation-row'));
    return rows.length === 1 && rows[0].getAttribute('data-room-id') === r
      && document.querySelector('.conversation-item[aria-current="true"]')?.getAttribute('data-room-id') === r;
  }, roomPush, { timeout: 15000 });
  await search.fill('');
  await page.waitForFunction((rs) => rs.every((r) => !!document.querySelector(`.conversation-row[data-room-id="${r}"]`))
    && document.querySelector('.conversation-item[aria-current="true"]')?.getAttribute('data-room-id') === rs[0],
    [roomPush, roomFile], { timeout: 15000 });

  // Room filters combine with search; reset restores all rows.
  const filterPressed = async (value) =>
    page.locator(`[data-room-filter="${value}"]`).getAttribute('aria-pressed');
  const rowsNow = () => page.evaluate(() =>
    Array.from(document.querySelectorAll('#conversationList .conversation-row')).map((el) => el.getAttribute('data-room-id')));
  for (const f of ['all', 'unread', 'pinned', 'drafts'])
    assert(await filterPressed(f) !== null, `missing room filter ${f}`);
  assert(await filterPressed('all') === 'true', 'all filter should start pressed');
  await page.locator('[data-room-filter="pinned"]').click();
  await page.waitForFunction(() => document.querySelector('[data-room-filter="pinned"]')?.getAttribute('aria-pressed') === 'true'
    && document.querySelector('[data-room-filter="all"]')?.getAttribute('aria-pressed') === 'false', null, { timeout: 15000 });
  assert(!(await rowsNow()).includes(roomPush), 'pinned filter kept unpinned push row');
  await page.locator('[data-room-filter="unread"]').click();
  await page.waitForFunction(() => document.querySelector('[data-room-filter="unread"]')?.getAttribute('aria-pressed') === 'true', null, { timeout: 15000 });
  assert(!(await rowsNow()).includes(roomPush), 'unread filter kept read push row');
  // Search narrows within the active filter; clearing search keeps the filter.
  await page.locator('[data-room-filter="all"]').click();
  await search.fill('hiddenneedle');
  await page.waitForFunction((r) => {
    const rows = Array.from(document.querySelectorAll('#conversationList .conversation-row'));
    return rows.length === 1 && rows[0].getAttribute('data-room-id') === r;
  }, roomPush, { timeout: 15000 });
  await page.locator('[data-room-filter="pinned"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length === 0, null, { timeout: 15000 });
  // Reset independently: search clear alone keeps the pinned filter...
  await page.locator('#conversationSearchClearBtn').click();
  await page.waitForFunction(() => document.querySelector('[data-room-filter="pinned"]')?.getAttribute('aria-pressed') === 'true'
    && !(document.getElementById('conversationSearchInput')?.value), null, { timeout: 15000 });
  // ...and [data-room-filter=all] alone restores every row.
  await page.locator('[data-room-filter="all"]').click();
  await page.waitForFunction((rs) => rs.every((r) => !!document.querySelector(`.conversation-row[data-room-id="${r}"]`))
    && document.querySelector('[data-room-filter="all"]')?.getAttribute('aria-pressed') === 'true',
    [roomPush, roomFile], { timeout: 15000 });
  // Nonempty pinned filter: pin push, filter shows exactly it.
  await page.locator(`[data-pin-room-id="${roomPush}"]`).click();
  await page.waitForFunction((r) => document.querySelector(`[data-pin-room-id="${r}"]`)?.getAttribute('aria-pressed') === 'true', roomPush, { timeout: 15000 });
  await page.locator('[data-room-filter="pinned"]').click();
  await page.waitForFunction((r) => {
    const rows = Array.from(document.querySelectorAll('#conversationList .conversation-row'));
    return rows.length === 1 && rows[0].getAttribute('data-room-id') === r
      && document.querySelector('[data-room-filter="pinned"]')?.getAttribute('aria-pressed') === 'true';
  }, roomPush, { timeout: 15000 });
  await page.locator('[data-room-filter="all"]').click();

  // Preview: send in the visible push frame; parent sub shows latest text.
  const msg = 'beh-preview-unique-42';
  await push.locator('#chatInput').fill(msg);
  await push.locator('#chatSendBtn').click();
  await page.waitForFunction(({ r, t }) => {
    const sub = document.querySelector(`.conversation-row[data-room-id="${r}"] .conversation-item-sub`);
    return !!sub && (sub.textContent || '').includes(t);
  }, { r: roomPush, t: msg }, { timeout: 15000 });

  // Multiline composer: switch to file first, then it grows and resets on send.
  await switchTo(roomFile);
  const input = file.locator('#chatInput');
  const baseH = (await input.boundingBox()).height;
  await input.fill('beh-line-one\nbeh-line-two\nbeh-line-three');
  await file.waitForFunction((h0) => document.getElementById('chatInput').getBoundingClientRect().height > h0 + 8,
    baseH, { timeout: 15000 });
  await file.locator('#chatSendBtn').click();
  await file.waitForFunction(() => {
    const ta = document.getElementById('chatInput');
    return ta.value === '' && ta.getBoundingClientRect().height <= 60
      && Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '').includes('beh-line-three'));
  }, null, { timeout: 15000 });

  // Back to push: deleting its only message removes the preview.
  await switchTo(roomPush);
  await push.locator('[data-chat-del]').first().click();
  await push.waitForFunction((t) =>
    !Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '').includes(t)),
    msg, { timeout: 15000 });
  await page.waitForFunction((t) =>
    !Array.from(document.querySelectorAll('.conversation-item-sub')).some((el) => (el.textContent || '').includes(t)),
    msg, { timeout: 15000 });
  await context.close();
}


async function testShellDraftAndRoomSearch() {
  const roomPush = 'ui-draft-push-aa-roomone';
  const roomFile = 'ui-draft-file-bb-roomtwo';
  const { context, page } = await openPage({
    hash: `#push=${encodeURIComponent(roomPush)}&signal=manual`,
  });
  page.on('dialog', (d) => d.accept());
  const frameOf = async (room) => {
    await roomFrameOf(page, room);
    const handle = await page.locator(`iframe[data-room-frame][data-room-id="${room}"]`).elementHandle();
    const frame = handle ? await handle.contentFrame() : null;
    assert(frame, `no content frame for ${room}`);
    return frame;
  };
  const switchTo = async (room) => {
    await page.locator(`.conversation-row[data-room-id="${room}"] .conversation-item`).click();
    await page.waitForFunction((r) => document.querySelector('.conversation-item[aria-current="true"]')?.getAttribute('data-room-id') === r, room, { timeout: 15000 });
  };
  const draftActive = (room, want) => page.waitForFunction(({ r, w }) => {
    const row = document.querySelector(`.conversation-row[data-room-id="${r}"]`);
    return !!row && row.dataset.draft === String(w)
      && !!row.querySelector('.conversation-item-sub .conversation-draft') === w;
  }, { r: room, w: want }, { timeout: 15000 });
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
  const push = await frameOf(roomPush);
  await page.evaluate((h) => { location.hash = h; }, `#file=${encodeURIComponent(roomFile)}&signal=manual`);
  const file = await frameOf(roomFile);
  await switchTo(roomPush);

  // Draft: fill multiline in push, marker on push row; file input differs.
  const draft = 'draft-line-one\ndraft-line-two';
  await push.locator('#chatInput').fill(draft);
  await draftActive(roomPush, true);
  await switchTo(roomFile);
  // Drafts filter keeps only the draft row; reset to all restores both.
  await page.locator('[data-room-filter="drafts"]').click();
  await page.waitForFunction((r) => {
    const rows = Array.from(document.querySelectorAll('#conversationList .conversation-row'));
    return document.querySelector('[data-room-filter="drafts"]')?.getAttribute('aria-pressed') === 'true'
      && rows.length === 1 && rows[0].getAttribute('data-room-id') === r;
  }, roomPush, { timeout: 15000 });
  await page.locator('[data-room-filter="all"]').click();
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 2, null, { timeout: 15000 });
  assert((await file.locator('#chatInput').inputValue()) !== draft, 'draft leaked into the other room input');
  await draftActive(roomPush, true);
  await switchTo(roomPush);
  assert((await push.locator('#chatInput').inputValue()) === draft, 'draft did not survive switching back');
  await push.locator('#chatSendBtn').click();
  await push.waitForFunction((t) =>
    Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '').includes(t)),
    'draft-line-two', { timeout: 15000 });
  await draftActive(roomPush, false);

  // Room search: two hits, next/prev + Enter/Shift+Enter cycle, Escape closes.
  const needle = 'roomsearchmark';
  const send = async (text) => {
    await push.locator('#chatInput').fill(text);
    await push.locator('#chatSendBtn').click();
    await push.waitForFunction((t) =>
      Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '').includes(t)),
      text, { timeout: 15000 });
  };
  await send(`${needle} first`);
  await send(`${needle} second`);
  const hits = () => push.evaluate(() =>
    Array.from(document.querySelectorAll('#chatList .chat-msg.search-current')).map((el) => el.querySelector('.chat-text')?.textContent || ''));
  const currentIdx = () => push.evaluate(() => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    return msgs.findIndex((el) => el.classList.contains('search-current'));
  });
  const searchInput = push.locator('#chatSearchInput');
  await push.locator('#chatSearchBtn').click();
  await searchInput.waitFor({ state: 'visible', timeout: 15000 });
  await searchInput.fill(needle);
  await push.waitForFunction(() => document.querySelectorAll('#chatList .chat-msg.search-current').length === 1, null, { timeout: 15000 });
  assert((await push.locator('#chatSearchCount').innerText()).includes('2'), 'search count does not show 2 hits');
  const firstHit = await currentIdx();
  assert(firstHit >= 0, 'no current search hit after query');
  await push.locator('#chatSearchNext').click();
  await push.waitForFunction((i) => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    return msgs.findIndex((el) => el.classList.contains('search-current')) !== i;
  }, firstHit, { timeout: 15000 });
  const secondHit = await currentIdx();
  await push.locator('#chatSearchPrev').click();
  await push.waitForFunction((i) => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    return msgs.findIndex((el) => el.classList.contains('search-current')) === i;
  }, firstHit, { timeout: 15000 });
  await searchInput.press('Enter');
  await push.waitForFunction((i) => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    return msgs.findIndex((el) => el.classList.contains('search-current')) === i;
  }, secondHit, { timeout: 15000 });
  await searchInput.press('Shift+Enter');
  await push.waitForFunction((i) => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    return msgs.findIndex((el) => el.classList.contains('search-current')) === i;
  }, firstHit, { timeout: 15000 });
  await searchInput.press('Escape');
  await searchInput.waitFor({ state: 'hidden', timeout: 15000 });
  assert((await hits()).length === 0, 'Escape did not clear search highlights');

  // No results: zero highlighted items (locale-independent).
  await push.locator('#chatSearchBtn').click();
  await searchInput.waitFor({ state: 'visible', timeout: 15000 });
  await searchInput.fill('roomsearch-absent-zzz');
  await push.waitForFunction(() => document.querySelectorAll('#chatList .chat-msg.search-current').length === 0, null, { timeout: 15000 });
  await searchInput.press('Escape');
  await searchInput.waitFor({ state: 'hidden', timeout: 15000 });

  // Delete a hit: highlights/count follow without stale current.
  await push.locator('#chatSearchBtn').click();
  await searchInput.waitFor({ state: 'visible', timeout: 15000 });
  await searchInput.fill(needle);
  await push.waitForFunction(() => document.querySelectorAll('#chatList .chat-msg.search-current').length === 1, null, { timeout: 15000 });
  await push.locator('#chatList .chat-msg').filter({ hasText: `${needle} first` }).locator('[data-chat-del]').click();
  await push.waitForFunction((t) =>
    !Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '').includes(t)),
    `${needle} first`, { timeout: 15000 });
  await push.waitForFunction(() => document.querySelectorAll('#chatList .chat-msg.search-current').length === 1, null, { timeout: 15000 });

  // Results overlay: newest first with marked snippets, a specific
  // non-current row selects its original and collapses the list, Escape is
  // two-stage, no hits disables the toggle, and deletes leave no stale row.
  const edge = 'searchresmark';
  await send(`${edge} older one`);
  await send(`plain middle line`);
  await send(`${edge} newer two`);
  await searchInput.fill(edge);
  const resultsBtn = push.locator('#chatSearchResultsBtn');
  await resultsBtn.waitFor({ state: 'visible', timeout: 15000 });
  assert(!(await resultsBtn.isDisabled()), 'results toggle disabled with hits');
  const hBefore = await push.evaluate(() => document.getElementById('chatList').clientHeight);
  await resultsBtn.click();
  const results = push.locator('#chatSearchResults');
  await results.waitFor({ state: 'visible', timeout: 15000 });
  // Snippet rows keep their <mark> elements.
  const rows = await push.evaluate(() => Array.from(document.querySelectorAll('#chatSearchResults .chat-search-result')).map((r) => ({
    text: r.querySelector('.chat-search-result-snippet')?.textContent || '',
    marks: Array.from(r.querySelectorAll('.chat-search-result-snippet mark')).map((m) => m.textContent),
    head: !!r.querySelector('.chat-search-result-head .chat-search-result-sender')
      && !!r.querySelector('.chat-search-result-head .chat-search-result-time'),
    current: r.getAttribute('aria-current') === 'true',
  })));
  assert(rows.length === 2, `expected 2 result rows, got ${rows.length}`);
  assert(rows.every((r) => r.head), 'result rows lack a head (sender/time)');
  assert(rows.every((r) => r.marks.length > 0 && r.marks.every((m) => m === edge)),
    `snippet marks are not exactly the query: ${JSON.stringify(rows)}`);
  assert(rows[0].text.includes('newer two') && rows[1].text.includes('older one'),
    `results are not newest first: ${JSON.stringify(rows.map((r) => r.text))}`);
  assert(rows.filter((r) => r.current).length === 1, `expected exactly one aria-current row: ${JSON.stringify(rows)}`);
  // Inline highlighting is only the CURRENT original via CSS.highlights,
  // so exactly one range is registered (never one per match).
  const hlSupported = await push.evaluate(() => typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined');
  if (hlSupported) {
    await push.waitForFunction(() => {
      const hl = CSS.highlights.get('chat-search-match');
      return hl && hl.size === 1;
    }, null, { timeout: 15000 });
    const ranges = await push.evaluate(() => Array.from(CSS.highlights.get('chat-search-match')).map((rg) => rg.toString()));
    assert(ranges.length === 1 && ranges[0] === edge, `inline highlight is not exactly the current query: ${JSON.stringify(ranges)}`);
  }
  // Which row is current depends on the app's cycle direction: pick the other.
  const currentRow = rows.findIndex((r) => r.current);
  const targetIdx = currentRow === 0 ? 1 : 0;
  const targetText = rows[targetIdx].text;
  // The overlay leaves the list height untouched.
  const hAfter = await push.evaluate(() => document.getElementById('chatList').clientHeight);
  assert(Math.abs(hAfter - hBefore) <= 1, `results overlay changed the list height ${hBefore} -> ${hAfter}`);
  // Click the specific non-current row -> that original becomes current and the list collapses.
  await push.locator('#chatSearchResults .chat-search-result').nth(targetIdx).click();
  await push.waitForFunction((want) => {
    const res = document.getElementById('chatSearchResults');
    const cur = document.querySelector('#chatList .chat-msg.search-current .chat-text');
    return res.classList.contains('hidden') && cur && (cur.textContent || '') === want;
  }, targetText, { timeout: 15000 });
  // Two-stage Escape: while results are open, first Escape hides them and
  // keeps the query; the second closes the search.
  await resultsBtn.click();
  await results.waitFor({ state: 'visible', timeout: 15000 });
  await searchInput.press('Escape');
  await results.waitFor({ state: 'hidden', timeout: 15000 });
  assert((await searchInput.inputValue()) === edge, 'first Escape cleared the query');
  assert(await searchInput.isVisible(), 'first Escape closed the search instead of only the results list');
  await searchInput.press('Escape');
  await searchInput.waitFor({ state: 'hidden', timeout: 15000 });
  if (hlSupported) {
    await push.waitForFunction(() => {
      const hl = CSS.highlights.get('chat-search-match');
      return !hl || hl.size === 0;
    }, null, { timeout: 15000 });
  }
  // No hits: toggle exists but is disabled.
  await push.locator('#chatSearchBtn').click();
  await searchInput.waitFor({ state: 'visible', timeout: 15000 });
  await searchInput.fill('searchres-absent-zzz');
  await push.waitForFunction(() => {
    const btn = document.getElementById('chatSearchResultsBtn');
    return btn && btn.disabled && btn.getAttribute('aria-expanded') === 'false';
  }, null, { timeout: 15000 });
  await searchInput.press('Escape');
  await searchInput.waitFor({ state: 'hidden', timeout: 15000 });
  // Deletion: no stale result row survives.
  await push.locator('#chatSearchBtn').click();
  await searchInput.waitFor({ state: 'visible', timeout: 15000 });
  await searchInput.fill(edge);
  await resultsBtn.click();
  await push.waitForFunction(() => document.querySelectorAll('#chatSearchResults .chat-search-result').length === 2, null, { timeout: 15000 });
  // The overlay covers the timeline: close it before using the bubble UI.
  await searchInput.press('Escape');
  await results.waitFor({ state: 'hidden', timeout: 15000 });
  await push.locator(`#chatList .chat-msg:has(.chat-text:text-is("${edge} older one"))`).locator("[data-chat-del]").click();
  await push.waitForFunction((t) => !Array.from(document.querySelectorAll('#chatList .chat-text'))
    .some((el) => (el.textContent || '').includes(t)), `${edge} older one`, { timeout: 15000 });
  // Reopen: no stale result row survives.
  await resultsBtn.click();
  await results.waitFor({ state: 'visible', timeout: 15000 });
  await push.waitForFunction(() => document.querySelectorAll('#chatSearchResults .chat-search-result').length === 1, null, { timeout: 15000 });
  const rowsLeft = await push.locator('#chatSearchResults .chat-search-result').count();
  assert(rowsLeft === 1, `stale result rows after delete: ${rowsLeft}`);
  await context.close();
}


async function testShellPinContextReplyDividers() {
  const roomA = 'ui-ctl-push-aa-firstroom';
  const roomB = 'ui-ctl-file-bb-secondroom';
  const { context, page } = await openPage({
    hash: `#file=${encodeURIComponent(roomA)}&signal=manual`,
  });
  context.on('dialog', (d) => d.accept()); // delete confirms fire inside room frames
  const stubClip = (view) => view.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (t) => { window.__clip = String(t); },
      readText: async () => window.__clip || '',
    } });
  });
  const frameOf = async (room) => {
    await roomFrameOf(page, room);
    const handle = await page.locator(`iframe[data-room-frame][data-room-id="${room}"]`).elementHandle();
    const frame = handle ? await handle.contentFrame() : null;
    assert(frame, `no content frame for ${room}`);
    return frame;
  };
  const switchTo = async (room) => {
    await page.locator(`.conversation-row[data-room-id="${room}"] .conversation-item`).click();
    await page.waitForFunction((r) => document.querySelector('.conversation-item[aria-current="true"]')?.getAttribute('data-room-id') === r, room, { timeout: 15000 });
  };
  const rowOrder = () => page.evaluate(() =>
    Array.from(document.querySelectorAll('#conversationList .conversation-row')).map((el) => el.getAttribute('data-room-id')));
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 1);
  await frameOf(roomA);
  await page.evaluate((h) => { location.hash = h; }, `#push=${encodeURIComponent(roomB)}&signal=manual`);
  await page.waitForFunction((r) => !!document.querySelector(`.conversation-row[data-room-id="${r}"]`), roomB, { timeout: 15000 });
  await frameOf(roomB);
  await switchTo(roomA);

  // Pin: pin B (non-first) -> pinned-first, aria-pressed, persists reload;
  // unpin -> stored (time) order restored, still no switch of visible room.
  const beforeOrder = await rowOrder();
  assert(beforeOrder.includes(roomA) && beforeOrder[beforeOrder.length - 1] === roomA,
    `setup: roomA should start last (pin target): ${beforeOrder.join(',')}`);
  await page.locator(`[data-pin-room-id="${roomA}"]`).click();
  await page.waitForFunction((r) => {
    const rows = Array.from(document.querySelectorAll('#conversationList .conversation-row'));
    return rows[0]?.getAttribute('data-room-id') === r
      && document.querySelector(`[data-pin-room-id="${r}"]`)?.getAttribute('aria-pressed') === 'true';
  }, roomA, { timeout: 15000 });
  await page.reload({ waitUntil: 'load' });
  await page.waitForFunction(() => document.querySelectorAll('#conversationList .conversation-row').length >= 2);
  await page.waitForFunction((r) => document.querySelector(`[data-pin-room-id="${r}"]`)?.getAttribute('aria-pressed') === 'true', roomA, { timeout: 15000 });
  const pinnedFirst = await page.evaluate(() =>
    Array.from(document.querySelectorAll('#conversationList .conversation-row')).map((el) => el.getAttribute('data-room-id')));
  assert(pinnedFirst[0] === roomA, `pinned room not first after reload: ${pinnedFirst.join(',')}`);
  await page.locator(`[data-pin-room-id="${roomA}"]`).click();
  await page.waitForFunction((r) => document.querySelector(`[data-pin-room-id="${r}"]`)?.getAttribute('aria-pressed') === 'false', roomA, { timeout: 15000 });
  assert((await rowOrder())[0] === roomB, 'unpin did not restore stored order');
  const viewA2 = await frameOf(roomA);
  await stubClip(viewA2);
  await switchTo(roomA);

  // Seed messages in A (visible), then exercise menu/reply/quote/dividers there.
  const sendA = async (text) => {
    await viewA2.locator('#chatInput').fill(text);
    await viewA2.locator('#chatSendBtn').click();
    await viewA2.waitForFunction((t) =>
      Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '') === t),
      text, { timeout: 15000 });
  };
  await sendA('ctl-original-one');
  await sendA('ctl-second-msg');
  // Consecutive same-author messages group: second carries .chat-grouped.
  await viewA2.waitForFunction(() => {
    const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
    const second = msgs.find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-second-msg');
    const first = msgs.find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-original-one');
    return !!first && !!second && second.classList.contains('chat-grouped') && !first.classList.contains('chat-grouped');
  }, null, { timeout: 15000 });
  // Swipe on bubble body opens reply; vertical movement does not.
  const swipeOn = async (dx, dy) => viewA2.evaluate(({ dx, dy }) => {
    const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-second-msg');
    msg.scrollIntoView({ block: 'center' });
    const body = msg.querySelector('.chat-text') || msg;
    const r = body.getBoundingClientRect();
    const mk = (x, y) => ({ identifier: 7, target: body, clientX: x, clientY: y });
    const fire = (type, t) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      ev.touches = t; ev.targetTouches = t; ev.changedTouches = t;
      body.dispatchEvent(ev);
    };
    const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
    fire('touchstart', [mk(x0, y0)]);
    fire('touchmove', [mk(x0 + dx, y0 + dy)]);
    fire('touchend', []);
  }, { dx, dy });
  await swipeOn(0, 140);
  assert(await viewA2.locator('#chatReplyBar').isHidden(), 'vertical swipe opened reply bar');
  await swipeOn(-140, 0);
  await viewA2.locator('#chatReplyBar').waitFor({ state: 'visible', timeout: 15000 });
  assert((await viewA2.locator('#chatReplyExcerpt').innerText()).includes('ctl-second-msg'), 'swipe reply bar excerpt mismatch');
  await viewA2.locator('#chatReplyCancel').click();
  await viewA2.locator('#chatReplyBar').waitFor({ state: 'hidden', timeout: 15000 });
  await viewA2.waitForSelector('.chat-date-divider', { timeout: 15000 });
  const msgOf = (text) => viewA2.locator('#chatList .chat-msg').filter({ hasText: text });

  // Right-click menu: copy writes the message text; Escape closes.
  await msgOf('ctl-original-one').click({ button: 'right' });
  await viewA2.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  await viewA2.locator('#chatContextMenu [data-chat-action="copy"]').click();
  await viewA2.waitForFunction(() => window.__clip === 'ctl-original-one', null, { timeout: 15000 });
  const clipboard = await viewA2.evaluate(() => window.__clip || '');
  assert(clipboard === 'ctl-original-one', `copy did not write message text: "${clipboard}"`);
  await msgOf('ctl-original-one').click({ button: 'right' });
  await viewA2.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  await page.keyboard.press('Escape');
  await viewA2.locator('#chatContextMenu').waitFor({ state: 'hidden', timeout: 15000 });

  // Reply via menu, cancel via bar, then reply again and send: quote shown.
  await msgOf('ctl-original-one').click({ button: 'right' });
  await viewA2.locator('#chatContextMenu [data-chat-action="reply"]').click();
  await viewA2.locator('#chatReplyBar').waitFor({ state: 'visible', timeout: 15000 });
  assert((await viewA2.locator('#chatReplyExcerpt').innerText()).includes('ctl-original-one'), 'reply bar excerpt missing original');
  await viewA2.locator('#chatReplyCancel').click();
  await viewA2.locator('#chatReplyBar').waitFor({ state: 'hidden', timeout: 15000 });
  await msgOf('ctl-original-one').locator('[data-chat-reply]').click();
  await viewA2.locator('#chatReplyBar').waitFor({ state: 'visible', timeout: 15000 });
  await viewA2.locator('#chatInput').fill('ctl-reply-body');
  await viewA2.locator('#chatSendBtn').click();
  await viewA2.waitForFunction(() => {
    const reply = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-reply-body');
    return !!reply && !!reply.querySelector('.chat-quote')
      && (reply.querySelector('.chat-quote-excerpt')?.textContent || '').includes('ctl-original-one');
  }, null, { timeout: 15000 });
  await viewA2.locator('#chatReplyBar').waitFor({ state: 'hidden', timeout: 15000 });

  // Touch long-press: dispatched touchstart held past the 500ms timer. The
  // listener only reads touches[0].clientX/Y + target.closest, so a plain
  // bubbling Event with assigned touches works (Touch ctor/createTouch gone).
  await viewA2.evaluate(() => {
    const msg = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-second-msg');
    msg.scrollIntoView({ block: 'center' });
    const r = msg.getBoundingClientRect();
    const touch = { identifier: 1, target: msg, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const fire = (type, touches) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      ev.touches = touches; ev.targetTouches = touches; ev.changedTouches = touches;
      msg.dispatchEvent(ev);
    };
    fire('touchstart', [touch]);
    window.__ctlTouch = { msg, touch, fire };
  });
  await viewA2.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  await viewA2.evaluate(() => { window.__ctlTouch.fire('touchend', []); });
  await viewA2.locator('#chatContextMenu [data-chat-action="copy"]').click();
  await viewA2.waitForFunction(() => window.__clip === 'ctl-second-msg', null, { timeout: 15000 });

  // Quote persists reload; deleting the source flips it to missing.
  await page.reload({ waitUntil: 'load' });
  const viewA3 = await frameOf(roomA);
  await stubClip(viewA3);
  await viewA3.waitForFunction(() => {
    const reply = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-reply-body');
    return !!reply && !!reply.querySelector('.chat-quote:not(.is-missing)')
      && (reply.querySelector('.chat-quote-excerpt')?.textContent || '').includes('ctl-original-one');
  }, null, { timeout: 15000 });
  await viewA3.locator('#chatList .chat-msg').filter({ has: viewA3.locator('.chat-text', { hasText: /^ctl-original-one$/ }) }).locator('[data-chat-del]').click();
  await viewA3.waitForFunction(() => {
    const reply = Array.from(document.querySelectorAll('#chatList .chat-msg'))
      .find((el) => (el.querySelector('.chat-text')?.textContent || '') === 'ctl-reply-body');
    return !!reply && !!reply.querySelector('.chat-quote.is-missing');
  }, null, { timeout: 15000 });
  await viewA3.waitForSelector('.chat-date-divider', { timeout: 15000 });

  // Hidden self-send must NOT mark an unread divider on return (peer traffic
  // is the positive case, covered in multiroom). After reload only the
  // outer-URL room (A) auto-joins; B joins on row click.
  await page.waitForFunction((r) => !!document.querySelector(`.conversation-row[data-room-id="${r}"]`), roomB, { timeout: 15000 });
  await switchTo(roomB);
  const viewB3 = await frameOf(roomB);
  await viewB3.locator('#chatInput').fill('ctl-bg-seed-b');
  await viewB3.locator('#chatSendBtn').click();
  await viewB3.waitForFunction(() =>
    Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '') === 'ctl-bg-seed-b'),
    null, { timeout: 15000 });
  await switchTo(roomA);
  await page.waitForFunction((r) =>
    document.querySelector(`iframe[data-room-frame][data-room-id="${r}"]`)?.getAttribute('aria-hidden') === 'true',
    roomB, { timeout: 15000 });
  // Background traffic into B's hidden frame (own send still appends there).
  await viewB3.evaluate(() => {
    const ta = document.getElementById('chatInput');
    ta.value = 'ctl-bg-for-b';
    ta.dispatchEvent(new Event('input', { bubbles: true }));
    document.getElementById('chatSendBtn').click();
  });
  await viewB3.waitForFunction(() =>
  Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '') === 'ctl-bg-for-b'),
    null, { timeout: 15000 });
  await switchTo(roomB);
  // Message is present and the frame is the visible one before asserting absence.
  await viewB3.waitForFunction(() =>
    Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '') === 'ctl-bg-for-b'),
    null, { timeout: 15000 });
  await page.waitForFunction((r) =>
    document.querySelector(`iframe[data-room-frame][data-room-id="${r}"]`)?.getAttribute('aria-hidden') === 'false'
    && document.querySelector('.conversation-item[aria-current="true"]')?.getAttribute('data-room-id') === r,
    roomB, { timeout: 15000 });
  assert(await viewB3.locator('.chat-unread-divider').count() === 0, 'hidden self-send caused an unread divider on return to B');
  await switchTo(roomA);
  // Menu delete: right-click -> delete removes the message.
  await viewA3.locator('#chatList .chat-msg').filter({ hasText: 'ctl-second-msg' }).click({ button: 'right' });
  await viewA3.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  await viewA3.locator('#chatContextMenu [data-chat-action="delete"]').click();
  await viewA3.waitForFunction(() =>
    !Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text')).some((el) => (el.textContent || '') === 'ctl-second-msg'),
    null, { timeout: 15000 });
  await context.close();
}

async function testMeetingViewport() {
  for (const [mode, width, height] of [['push', 1440, 900], ['view', 375, 812], ['push', 812, 375]]) {
    const { context, page } = await openPage({
      hash: `?embed=1#${mode}=ui-stage-room&signal=manual`, viewport: { width, height }, touch: width < 900,
    });
    await ensureConversationVisible(page);
    await closeDetails(page);
    await ensureMediaOpen(page);
    const geometry = await page.evaluate((mode) => {
      const bounds = (sel) => document.querySelector(sel).getBoundingClientRect();
      const panel = bounds('#roomMediaPanel');
      const stage = bounds('#videoStage');
      const action = bounds(mode === 'push' ? '#btnStartCam' : '#btnUnmuteView');
      const controls = bounds('#controlsCard');
      return {
        stage: stage.height > 0 && stage.top >= panel.top && stage.bottom <= panel.bottom + 1,
        action: action.height > 0 && action.top >= controls.top && action.bottom <= Math.min(controls.bottom, panel.bottom) + 1,
        chat: bounds('#chatSendBtn').bottom <= innerHeight + 1,
      };
    }, mode);
    assert(Object.values(geometry).every(Boolean), `${mode} ${width} clipped: ${JSON.stringify(geometry)}`);
    await page.click('#stageFullscreenBtn');
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('#videoStage'));
    await page.click('#stageFullscreenBtn');
    await page.waitForFunction(() => !document.fullscreenElement);
    await context.close();
  }
}

async function testRoomMediaToggle() {
  for (const [hash, defaultOpen] of [[ROOM_HASH, false], ['?embed=1#view=ui-media-room&signal=manual', true]]) {
    const { context, page } = await openPage({ hash });
    const panel = await page.evaluate(() => {
      const p = document.getElementById('roomMediaPanel');
      return {
        hasStage: !!p?.contains(document.getElementById('videoStage')),
        hasControls: !!p?.contains(document.getElementById('controlsCard')),
      };
    });
    assert(panel.hasStage, `media panel holds no video stage (${hash})`);
    assert(panel.hasControls, `media panel holds no controls card (${hash})`);
    const before = await isPanelOpen(page, '#roomMediaPanel');
    assert(before === defaultOpen, `media default state wrong for ${hash}: open=${before}, expected ${defaultOpen}`);
    await page.click('#roomMediaBtn');
    await waitPanelState(page, '#roomMediaPanel', !before);
    await page.click('#roomMediaBtn');
    await waitPanelState(page, '#roomMediaPanel', before);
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
    ['R08 standalone exit + background ownership', () => testR08StandaloneExit()],
    ['touch geometry', () => testTouchGeometry()],
    ['mode grid orphan', () => testModeGridNoOrphan()],
    ['heading structure + title', () => testHeadingStructureAndTitle()],
    ['i18n own-property guard', () => testI18nOwnPropertyGuard()],
    ['pill dot shrink', () => testPillDotShrink()],
    ['landing primary action', () => testLandingPrimaryAction()],
    ['conversation navigation', () => testConversationNavigation()],
    ['saved rooms persist/reopen/switch', () => testSavedRoomsPersistReopenSwitch()],
    ['D01 runtime room survives cross-tab delete', () => testD01RuntimeRoomSurvivesCrossTabDelete()],
    ['pinned saved-room capacity', () => testPinnedSavedRoomCapacity()],
    ['room details panel', () => testRoomDetailsPanel()],
    ['shell resize regression', () => testShellResizeRegression()],
    ['shell search/preview/composer', () => testShellSearchPreviewComposer()],
    ['shell draft + room search', () => testShellDraftAndRoomSearch()],
    ['shell pin/context/reply/dividers', () => testShellPinContextReplyDividers()],
    ['room media toggle', () => testRoomMediaToggle()],
    ['meeting viewport', () => testMeetingViewport()],
    ['same-room mode switch + locale', () => testSameRoomModeSwitchAndLocale()],
    ['scroll position preserved', () => testScrollPositionPreserved()],
    ['file chat invitation', () => testFileChatInvitation()],
  ];
  const selectedTests = process.env.VDS_UI_FILTER
    ? tests.filter(([name]) => name.includes(process.env.VDS_UI_FILTER)) : tests;
  assert(selectedTests.length > 0, `No UI regressions match ${process.env.VDS_UI_FILTER}`);
  let failed = 0;
  for (const [name, fn] of selectedTests) {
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
