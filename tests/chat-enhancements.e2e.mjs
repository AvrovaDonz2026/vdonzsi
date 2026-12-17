// tests/chat-enhancements.e2e.mjs — reactions, edit, pin and typing on chat
// messages. Two real Chromium peers over the shared chat harness
// (tests/chat-harness.mjs). All assertions use ONLY the public DOM contract:
//   .chat-msg .chat-reactions > button.chat-reaction[data-emoji][data-count] (.mine)
//   .chat-head button.chat-react-btn[data-chat-react]
//   .chat-emoji-picker > button.chat-emoji-option[data-emoji]
//   .chat-msg .chat-edited[data-i18n-title]
//   #chatPinnedBanner(.hidden) .chat-pinned-text / #chatUnpinBtn, .chat-msg.chat-pinned
//   #chatTypingIndicator(.hidden)
//   #chatContextMenu [data-chat-action]
// No app internals are called; no synthetic MessageEvents are dispatched.

import { randomBytes } from 'node:crypto';
import { createChatHarness, enter, openRoomDetails, send, waitText, until } from './chat-harness.mjs';

const TOK = randomBytes(3).toString('hex');
const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(1);
const assert = (c, m) => { if (!c) throw new Error(m); };
const log = (stage, msg) => console.log(`[${stage} +${elapsed()}s] ${msg}`);
const harness = createChatHarness(log);

// Public-DOM snapshot of one bubble identified by its current text.
const bubbleByText = (page, text) => page.evaluate((t) => {
  const msgs = Array.from(document.querySelectorAll('#chatList .chat-msg'));
  const msg = msgs.find((m) => (m.querySelector('.chat-text')?.textContent || '') === t);
  if (!msg) return null;
  const menu = document.getElementById('chatContextMenu');
  const menuActions = menu && !menu.classList.contains('hidden')
    ? Array.from(menu.querySelectorAll('[data-chat-action]')).map((e) => e.dataset.chatAction) : null;
  return {
    id: msg.dataset.chatId || null,
    self: msg.classList.contains('chat-self'),
    pinned: msg.classList.contains('chat-pinned'),
    edited: !!msg.querySelector('.chat-edited'),
    editedKey: msg.querySelector('.chat-edited')?.getAttribute('data-i18n-title') || null,
    reactionsHost: !!msg.querySelector('.chat-reactions'),
    reactionsHostHidden: msg.querySelector('.chat-reactions')?.hidden ?? null,
    reactions: Array.from(msg.querySelectorAll('.chat-reactions .chat-reaction')).map((r) => ({
      emoji: r.dataset.emoji || null,
      count: r.dataset.count || null,
      mine: r.classList.contains('mine'),
    })),
    menuActions,
  };
}, text);
const waitBubble = (page, text, pred, label, timeout = 30000) => until(async () => {
  const bubble = await bubbleByText(page, text);
  return bubble && pred(bubble) ? bubble : null;
}, label, timeout);
const waitReaction = (page, text, emoji, count, mine, label, timeout = 30000) =>
  waitBubble(page, text, (b) => b.reactions.some((r) => r.emoji === emoji && Number(r.count) === count && r.mine === mine), label, timeout);

let ok = false;
let a = null, b = null;
try {
  const { relayUrl, baseUrl } = await harness.setup();
  const room = `enhance-${TOK}`;
  const url = (mode) => `${baseUrl}?embed=1#${mode}=${encodeURIComponent(room)}&signal=nostr`;

  a = await harness.createPage(relayUrl);
  b = await harness.createPage(relayUrl);
  log('launch', 'two peers up');

  await enter(a.page, url('push'), `A-${TOK}`);
  await enter(b.page, url('view'), `B-${TOK}`);
  const waitOnePeer = (page, label) => until(() => page.evaluate(() =>
    (Number((document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/)?.[0]) === 1) ? true : null
  ), label, 30000);
  await waitOnePeer(a.page, 'A sees B');
  await waitOnePeer(b.page, 'B sees A');

  const marker = `enhance-${TOK}`;
  await send(a.page, marker);
  await waitText(b.page, marker, 'B receives A message');

  // ---- Reactions: A reacts, B sees it, A removes, B sees it gone ----
  await until(() => a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${marker}")) [data-chat-react]`).count()
    .then((n) => n > 0), 'A has a react button on the bubble');
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${marker}")) [data-chat-react]`).click();
  await a.page.locator('.chat-emoji-picker').waitFor({ state: 'visible', timeout: 15000 });
  await a.page.locator('.chat-emoji-picker .chat-emoji-option[data-emoji="👍"]').click();
  const reactA = await waitReaction(a.page, marker, '👍', 1, true, 'A sees own reaction');
  assert(reactA.reactionsHost && reactA.reactionsHostHidden === false, `reactions host not shown: ${JSON.stringify(reactA)}`);
  const reactB = await waitReaction(b.page, marker, '👍', 1, false, 'B sees A reaction (not mine)');
  assert(reactB.reactions.every((r) => r.emoji === '👍'), 'B has unexpected reactions');
  // Toggle off from A (click the reaction chip).
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${marker}")) .chat-reaction[data-emoji="👍"]`).click();
  await waitBubble(a.page, marker, (x) => !x.reactions.some((r) => r.emoji === '👍'), 'A reaction removed');
  await waitBubble(b.page, marker, (x) => !x.reactions.some((r) => r.emoji === '👍'), 'B sees reaction removed');
  const emptyHost = await bubbleByText(a.page, marker);
  assert(emptyHost.reactionsHostHidden === true, `empty reactions host not hidden: ${JSON.stringify(emptyHost)}`);
  // One more reaction that stays: it must survive A's reload with .mine and
  // count=1, and still be removable afterwards.
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${marker}")) [data-chat-react]`).click();
  await a.page.locator('.chat-emoji-picker').waitFor({ state: 'visible', timeout: 15000 });
  await a.page.locator('.chat-emoji-picker .chat-emoji-option[data-emoji="❤️"]').click();
  await waitReaction(a.page, marker, '❤️', 1, true, 'A sees kept reaction');
  await waitReaction(b.page, marker, '❤️', 1, false, 'B sees kept reaction (not mine)');

  // ---- Incoming bubble (B's view of A's message, still connected) offers
  // no edit action: only VISIBLE menu items count ----
  const visibleActions = (page) => page.locator('#chatContextMenu [data-chat-action]:visible')
    .evaluateAll((els) => els.map((e) => e.dataset.chatAction));
  await b.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${marker}"))`).click({ button: 'right' });
  await b.page.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  const incomingActions = await visibleActions(b.page);
  assert(incomingActions.length > 0, 'incoming context menu has no visible actions');
  assert(!incomingActions.includes('edit'), `incoming bubble offers edit: ${incomingActions.join(',')}`);
  await b.page.keyboard.press('Escape');

  // ---- Edit: cancelling restores the previous draft; then A edits for real ----
  const bubble = a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${marker}"))`);
  const draft = `draft-${TOK}`;
  await a.page.fill('#chatInput', draft);
  await bubble.click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="edit"]').click();
  const editPrefill = await a.page.inputValue('#chatInput');
  assert(editPrefill === marker, `edit did not prefill the original text: "${editPrefill}"`);
  await a.page.locator('#chatReplyCancel').click();
  await until(() => a.page.inputValue('#chatInput').then((v) => v === draft ? true : null),
    'cancel edit restores the previous draft');
  const edited = `${marker}-edited`;
  await bubble.click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="edit"]').click();
  await a.page.fill('#chatInput', edited);
  await a.page.click('#chatSendBtn');
  await waitText(b.page, edited, 'B receives edited text');
  await waitBubble(b.page, edited, (x) => x.edited, 'B shows edited marker');
  const editedA = await waitBubble(a.page, edited, (x) => x.edited, 'A shows edited marker');
  assert(editedA.editedKey === 'chat.edited', `edited marker i18n key wrong: ${editedA.editedKey}`);
  // Old text must be gone on both sides.
  await until(() => b.page.evaluate((t) => !Array.from(document.querySelectorAll('#chatList .chat-msg .chat-text'))
    .some((el) => (el.textContent || '') === t), marker), 'B no longer shows the old text');

  // ---- Pin (local only) while B is connected: banner + unpin ----
  const pinnedBanner = a.page.locator('#chatPinnedBanner');
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${edited}"))`).click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="pin"]').click();
  await pinnedBanner.waitFor({ state: 'visible', timeout: 15000 });
  const pinText = (await a.page.locator('#chatPinnedBanner .chat-pinned-text').innerText()).trim();
  assert(pinText.includes(edited), `pin banner text does not reference the pinned message: "${pinText}"`);
  const pinned = await bubbleByText(a.page, edited);
  assert(pinned.pinned, 'pinned message lacks .chat-pinned');
  assert(await b.page.locator('#chatPinnedBanner').isHidden(), 'pin leaked to B (banner must be local)');

  // ---- Typing indicator while B is connected: appears, hides ----
  const typingA = a.page.locator('#chatTypingIndicator');
  await typingA.waitFor({ state: 'hidden', timeout: 15000 });
  await b.page.locator('#chatInput').click();
  await b.page.locator('#chatInput').type('typing draft', { delay: 40 });
  await typingA.waitFor({ state: 'visible', timeout: 15000 });
  await b.page.locator('#chatInput').fill('');
  await typingA.waitFor({ state: 'hidden', timeout: 20000 });

  // ---- Reload on A: pin survives, then unpin clears it ----
  await a.page.reload({ waitUntil: 'load' });
  await a.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitBubble(a.page, edited, (x) => x.edited, 'edited marker survives reload', 30000);
  await pinnedBanner.waitFor({ state: 'visible', timeout: 30000 });
  const pinnedAfterReload = await bubbleByText(a.page, edited);
  assert(pinnedAfterReload && pinnedAfterReload.pinned, 'pin lost on reload');
  // The kept reaction survived with .mine and count=1, and can be removed.
  const reactionAfterReload = await waitReaction(a.page, edited, '❤️', 1, true, 'kept reaction survives reload', 30000);
  assert(reactionAfterReload.reactions.every((r) => r.emoji !== '👍'), 'removed reaction came back after reload');
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${edited}")) .chat-reaction[data-emoji="❤️"]`).click();
  await waitBubble(a.page, edited, (x) => !x.reactions.some((r) => r.emoji === '❤️'), 'kept reaction removed after reload');
  await a.page.locator('#chatUnpinBtn').click();
  await pinnedBanner.waitFor({ state: 'hidden', timeout: 15000 });
  const unpinned = await bubbleByText(a.page, edited);
  assert(!unpinned.pinned, '.chat-pinned not removed after unpin');

  // ---- Own bubble offers the new actions (visible items only) ----
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${edited}"))`).click({ button: 'right' });
  await a.page.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  const ownActions = await visibleActions(a.page);
  for (const act of ['edit', 'pin', 'react']) assert(ownActions.includes(act), `own menu missing ${act}: ${ownActions.join(',')}`);
  await a.page.keyboard.press('Escape');

  // ---- Mobile touch client (375x812, coarse pointer): picker fits the
  // viewport and its options stay 36x36 ----
  const touch = await harness.createTouchPage(relayUrl);
  await enter(touch.page, url('view'), `T-${TOK}`);
  // Setting a name auto-opens details on a manual room; close it so the
  // chat/composer is reachable in the single-pane layout.
  await openRoomDetails(touch.page);
  await touch.page.locator('#roomDetailsCloseBtn').click();
  await touch.page.locator('#roomDetailsPanel').waitFor({ state: 'hidden', timeout: 15000 });
  const touchMarker = `touch-${TOK}`;
  await send(touch.page, touchMarker);
  await touch.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${touchMarker}")) [data-chat-react]`).click();
  const picker = touch.page.locator('.chat-emoji-picker');
  await picker.waitFor({ state: 'visible', timeout: 15000 });
  const geom = await touch.page.evaluate(() => {
    const p = document.querySelector('.chat-emoji-picker');
    const pr = p.getBoundingClientRect();
    const opts = Array.from(p.querySelectorAll('.chat-emoji-option')).map((o) => {
      const r = o.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height) };
    });
    return {
      coarse: matchMedia('(pointer: coarse)').matches,
      picker: { left: pr.left, right: pr.right, top: pr.top, bottom: pr.bottom, w: pr.width },
      viewport: { w: innerWidth, h: innerHeight },
      optionCount: opts.length,
      options: opts,
    };
  });
  assert(geom.coarse, 'touch page is not a coarse pointer');
  assert(geom.picker.left >= 0 && geom.picker.right <= geom.viewport.w
    && geom.picker.top >= 0 && geom.picker.bottom <= geom.viewport.h,
    `emoji picker outside the viewport: ${JSON.stringify({ picker: geom.picker, viewport: geom.viewport })}`);
  assert(geom.optionCount >= 6, `expected at least six emoji options, got ${geom.optionCount}`);
  for (const o of geom.options) assert(o.w >= 36 && o.h >= 36, `emoji option is ${o.w}x${o.h} under coarse pointer (<36)`);
  await touch.context.close();

  log('result', 'PASS reactions sync, edit sync + marker, local pin survives reload then unpins, typing appears/hides, edit only on own; mobile picker in viewport with 36px options');
  ok = true;
} catch (e) {
  console.error('FAIL', e && (e.stack || e.message || e));
  process.exitCode = 1;
  try {
    const snap = async (label, p) => {
      if (!p || !p.page) return { label, error: 'page unavailable' };
      try {
        return await p.page.evaluate(() => ({
          messages: Array.from(document.querySelectorAll('#chatList .chat-msg')).map((m) => ({
            self: m.classList.contains('chat-self'),
            pinned: m.classList.contains('chat-pinned'),
            text: m.querySelector('.chat-text')?.textContent || '',
            edited: !!m.querySelector('.chat-edited'),
            reactions: Array.from(m.querySelectorAll('.chat-reaction')).map((r) => ({ emoji: r.dataset.emoji, count: r.dataset.count, mine: r.classList.contains('mine') })),
          })),
          pinBanner: !document.getElementById('chatPinnedBanner')?.classList.contains('hidden'),
          typing: !document.getElementById('chatTypingIndicator')?.classList.contains('hidden'),
        }));
      } catch (err) { return { label, error: String(err && err.message || err) }; }
    };
    console.error('ENHANCEMENT-EVIDENCE ' + JSON.stringify({ error: String(e && e.message || e), a: await snap('A', a), b: await snap('B', b) }));
  } catch (diagErr) { console.error('ENHANCEMENT-EVIDENCE-ERROR ' + String(diagErr && diagErr.message || diagErr)); }
} finally {
  await harness.teardown();
}
process.exit(ok ? 0 : 1);
