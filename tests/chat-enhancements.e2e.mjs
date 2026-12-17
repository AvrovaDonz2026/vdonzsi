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
import { createChatHarness, enter, openRoomDetails, send, waitText, until, sleep } from './chat-harness.mjs';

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
  // `until` awaits the probe, so return the evaluate promise itself.
  const waitOnePeer = (page, label) => until(() => page.evaluate(() =>
    Number((document.querySelector('#peerCountLabel')?.textContent || '').match(/\d+/)?.[0]) === 1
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
  await until(() => a.page.inputValue('#chatInput').then((v) => v === draft),
    'cancel edit restores the previous draft');
  // Real clipboard (no stub): granted permission + readText().
  await a.context.grantPermissions(['clipboard-read', 'clipboard-write']);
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

  // ---- Multi-select basics: select enters with the TARGET already selected,
  // deselecting the last one EXITS, Escape keeps the composer draft ----
  const selList = '#chatList.chat-selecting';
  const selBar = '#chatSelectionBar';
  const editedBubble = () => a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${edited}"))`);
  await a.page.fill('#chatInput', `draft-${TOK}`);
  await editedBubble().click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="select"]').click();
  await a.page.locator(selList).waitFor({ state: 'attached', timeout: 15000 });
  await a.page.locator(selBar).waitFor({ state: 'visible', timeout: 15000 });
  await a.page.locator('#chatComposer').waitFor({ state: 'hidden', timeout: 15000 });
  // The target is selected on entry, count = 1, and geometry is unchanged.
  await editedBubble().locator('xpath=ancestor-or-self::*[contains(concat(" ", normalize-space(@class), " "), " chat-selected ")]').first()
    .waitFor({ state: 'attached', timeout: 15000 });
  const boxBefore = await editedBubble().boundingBox();
  await until(() => a.page.evaluate(() =>
    document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 1
      && /\b1\b/.test(document.getElementById('chatSelectionCount')?.textContent || '')), 'target selected with count 1');
  const bubbleBox = async () => editedBubble().boundingBox();
  const boxAfter = await bubbleBox();
  assert(Math.abs(boxAfter.width - boxBefore.width) < 1 && Math.abs(boxAfter.height - boxBefore.height) < 1,
    `selecting shifted the bubble: ${JSON.stringify({ boxBefore, boxAfter })}`);
  // Deselecting the LAST selected message exits selection mode.
  await editedBubble().click();
  await until(() => a.page.evaluate(() => !document.querySelector('#chatList.chat-selecting')), 'deselecting the last message exits');
  await a.page.locator('#chatComposer').waitFor({ state: 'visible', timeout: 15000 });
  assert(await a.page.inputValue('#chatInput') === `draft-${TOK}`, 'exit lost the composer draft');
  // Re-enter and Escape: cancels and keeps the draft.
  await editedBubble().click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="select"]').click();
  await a.page.locator(selList).waitFor({ state: 'attached', timeout: 15000 });
  await a.page.keyboard.press('Escape');
  await until(() => a.page.evaluate(() => !document.querySelector('#chatList.chat-selecting')), 'selection cancelled by Escape');
  await a.page.locator('#chatComposer').waitFor({ state: 'visible', timeout: 15000 });
  assert(await a.page.inputValue('#chatInput') === `draft-${TOK}`, 'Escape lost the composer draft');
  await a.page.fill('#chatInput', '');

  // ---- Multi-select: copy selected messages in TIMELINE order, newline
  // separated. Select newest first, then an older one. ----
  const msgA1 = `sel-a1-${TOK}`, msgA2 = `sel-a2-${TOK}`, msgA3 = `sel-a3-${TOK}`;
  await send(a.page, msgA1); await send(a.page, msgA2); await send(a.page, msgA3);
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${msgA3}"))`).click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="select"]').click();
  await a.page.locator(selList).waitFor({ state: 'attached', timeout: 15000 });
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${msgA1}"))`).click();
  await a.page.locator('#chatSelectionCopy').click();
  // Reverse selection order must still copy in TIMELINE order. The granted
  // clipboard API reads whatever the app wrote, including its execCommand
  // fallback.
  const expectedClip = `${msgA1}\n${msgA3}`;
  const copied = await until(() => a.page.evaluate((want) =>
    navigator.clipboard.readText().then((v) => (v === want ? v : ''))
      .catch(() => ''), expectedClip),
  'clipboard holds oldest-first copy');
  assert(copied === `${msgA1}\n${msgA3}`, `copy not in timeline order: ${JSON.stringify(copied)}`);
  await a.page.keyboard.press('Escape');
  await until(() => a.page.evaluate(() => !document.querySelector('#chatList.chat-selecting')), 'selection cancelled after copy');

  // ---- Multi-select: batch delete is LOCAL only, honours the native
  // confirmation (cancel keeps, accept deletes), and never resurrects on
  // reload. B keeps its copy throughout. ----
  const msgA4 = `sel-a4-${TOK}`, msgA5 = `sel-a5-${TOK}`;
  await send(a.page, msgA4); await send(a.page, msgA5);
  await waitText(b.page, msgA5, 'B receives selectable messages');
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${msgA5}"))`).click({ button: 'right' });
  await a.page.locator('#chatContextMenu [data-chat-action="select"]').click();
  await a.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${msgA4}"))`).click();
  const dialogSeen = new Promise((resolve) => a.page.once('dialog', (dlg) => { dlg.dismiss(); resolve(dlg.type()); }));
  await a.page.locator('#chatSelectionDelete').click();
  await dialogSeen;
  // Cancel keeps BOTH selected messages and stays in selection mode.
  await until(() => a.page.evaluate(([x, y]) => {
    const texts = Array.from(document.querySelectorAll('#chatList .chat-text')).map((el) => el.textContent);
    return texts.includes(x) && texts.includes(y)
      && document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 2;
  }, [msgA4, msgA5]), 'cancel keeps both selected');
  const acceptSeen = new Promise((resolve) => a.page.once('dialog', (dlg) => { dlg.accept(); resolve(dlg.type()); }));
  await a.page.locator('#chatSelectionDelete').click();
  await acceptSeen;
  await until(() => a.page.evaluate(([x, y]) => !Array.from(document.querySelectorAll('#chatList .chat-text')).some((el) => el.textContent === x || el.textContent === y), [msgA4, msgA5]), 'selected messages deleted on A');
  assert(await b.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${msgA5}"))`).count() === 1, 'B affected by A local delete');

  // ---- Real chat attachment: on B's received card, while selecting a
  // DIFFERENT bubble, pressing its download control only toggles selection
  // (no download), and copying yields the filename. ----
  const attachName = `attach-${TOK}.txt`;
  await a.page.setInputFiles('#chatFileInput', { name: attachName, mimeType: 'text/plain', buffer: Buffer.from(`bytes-${TOK}`) });
  // The file name lives in .chat-file-meta, not .chat-text: wait for the real card.
  await b.page.locator(`#chatList .chat-msg .chat-file-meta:has-text("${attachName}")`).waitFor({ state: 'attached', timeout: 30000 });
  const bCard = b.page.locator(`#chatList .chat-msg:has(.chat-file-meta:has-text("${attachName}"))`).first();
  const bDl = bCard.locator('[data-chat-dl]');
  // Available download control on the received card.
  await until(() => bDl.evaluate((el) => !el.classList.contains('hidden') && el.getBoundingClientRect().width > 0), 'B attachment download available');
  let downloads = 0;
  b.page.on('download', () => { downloads++; });
  // Enter selection on a DIFFERENT bubble (B's incoming copy of msgA5).
  await b.context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const otherBubble = b.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${msgA5}"))`).first();
  await otherBubble.click({ button: 'right' });
  await b.page.locator('#chatContextMenu [data-chat-action="select"]').click();
  await b.page.locator(selList).waitFor({ state: 'attached', timeout: 15000 });
  // Press the card's download control by coordinates (pointer lands on it).
  await bDl.scrollIntoViewIfNeeded();
  const dlBox = await bDl.boundingBox();
  await b.page.mouse.click(dlBox.x + dlBox.width / 2, dlBox.y + dlBox.height / 2);
  await b.page.locator('#chatList .chat-msg.chat-selected:has(.chat-file-meta:has-text("' + attachName + '"))').waitFor({ state: 'attached', timeout: 15000 });
  assert(downloads === 0, `download control started a download during selection (${downloads})`);
  await b.page.locator('#chatSelectionCopy').click();
  const copiedFile = await until(() => b.page.evaluate((n) =>
    navigator.clipboard.readText().then((v) => (v || '').includes(n) ? v : '').catch(() => ''), attachName),
  'filename copied from selection');
  assert(copiedFile.includes(attachName), `filename missing from clipboard: ${JSON.stringify(copiedFile)}`);
  await b.page.keyboard.press('Escape');
  await until(() => b.page.evaluate(() => !document.querySelector('#chatList.chat-selecting')), 'selection cancelled after attachment');

  // ---- Reload on A (single reload): pin survives, then unpin clears it;
  // the batch-deleted messages must not resurrect while the edited marker
  // still loads from history ----
  await a.page.reload({ waitUntil: 'load' });
  await a.page.locator('#chatInput').waitFor({ state: 'visible', timeout: 30000 });
  await waitBubble(a.page, edited, (x) => x.edited, 'edited marker survives reload', 30000);
  const resurrected = await a.page.evaluate(([x, y]) => Array.from(document.querySelectorAll('#chatList .chat-text')).filter((el) => el.textContent === x || el.textContent === y).length, [msgA4, msgA5]);
  assert(resurrected === 0, `deleted messages resurrected on reload: ${resurrected}`);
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
  await touch.page.keyboard.press('Escape');

  // ---- Mobile NIGHT touch: multi-select via real long-press, keyboard
  // toggles, tap; geometry stays in frame ----
  // Real theme toggle (button click), not a direct attribute write.
  await touch.page.locator('#themeToggleBtn').tap();
  await until(() => touch.page.evaluate(() => document.documentElement.getAttribute('data-mode') === 'night'), 'night theme applied by button');
  // Second message sent BEFORE entering selection (composer is hidden then).
  const touchSecond = `${touchMarker}-second`;
  await send(touch.page, touchSecond);
  // Real long-press through CDP touch events (the app's own 500ms timer),
  // not a synthetic contextmenu event.
  const cdp = await touch.context.newCDPSession(touch.page);
  // The emoji picker (opened above) is a fixed overlay; Escape closes it.
  await touch.page.locator('.chat-emoji-picker').waitFor({ state: 'hidden', timeout: 15000 });
  // Long-press arms only on the message body, never on header controls, so
  // target .chat-text (the app ignores touches on buttons/downloads).
  const target = touch.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${touchMarker}")) .chat-text`);
  await target.scrollIntoViewIfNeeded();
  const tBox = await target.boundingBox();
  const tx = tBox.x + tBox.width / 2, ty = tBox.y + tBox.height / 2;
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tx, y: ty }] });
  await sleep(700);
  await touch.page.locator('#chatContextMenu').waitFor({ state: 'visible', timeout: 15000 });
  // Real gesture only: CDP touchStart, hold until the menu is visible, then
  // touchEnd, then a normal tap on the menu item (no synthetic contextmenu
  // or right-click). The menu must survive the lift.
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.page.locator('#chatContextMenu [data-chat-action="select"]').tap();
  await touch.page.locator(selList).waitFor({ state: 'attached', timeout: 15000 });
  // Keyboard: Space and Enter both toggle the focused bubble.
  const secondBubble = touch.page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${touchSecond}"))`);
  await secondBubble.focus();
  await touch.page.keyboard.press('Space');
  await until(() => touch.page.evaluate(() => document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 2), 'Space selects');
  await touch.page.keyboard.press('Space');
  await until(() => touch.page.evaluate(() => document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 1), 'Space deselects');
  await touch.page.keyboard.press('Enter');
  await until(() => touch.page.evaluate(() => document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 2), 'Enter selects');
  // Tap toggles too (keep both selected for geometry).
  await secondBubble.tap();
  await until(() => touch.page.evaluate(() => document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 1), 'tap deselects');
  await secondBubble.tap();
  await until(() => touch.page.evaluate(() =>
    document.querySelectorAll('#chatList .chat-msg.chat-selected').length === 2
      && document.querySelector('#chatList.chat-selecting')), 'two messages selected on touch');
  const selGeom = await touch.page.evaluate(() => {
    const bar = document.getElementById('chatSelectionBar');
    const br = bar.getBoundingClientRect();
    const btns = ['chatSelectionCopy', 'chatSelectionDelete', 'chatSelectionCancel'].map((id) => {
      const r = document.getElementById(id).getBoundingClientRect();
      return { id, w: Math.round(r.width), h: Math.round(r.height) };
    });
    const msg = document.querySelector('#chatList .chat-msg.chat-selected');
    const mr = msg.getBoundingClientRect();
    const list = document.getElementById('chatList');
    const lr = list.getBoundingClientRect();
    const head = msg.querySelector('.chat-head');
    const mark = getComputedStyle(head, '::before');
    // The check is anchored at the head's right edge (right:0, 16x16, vertically centred).
    const hr = head.getBoundingClientRect();
    const dr = { left: hr.right - 16, right: hr.right, top: hr.top + hr.height / 2 - 8, bottom: hr.top + hr.height / 2 + 8 };
    const overlaps = Array.from(msg.querySelectorAll('.chat-name, .chat-time, .chat-receipt, .chat-text'))
      .map((el) => el.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0 && !(r.right <= dr.left || r.left >= dr.right || r.bottom <= dr.top || r.top >= dr.bottom))
      .length;
    return {
      mode: document.documentElement.getAttribute('data-mode'),
      bar: { left: br.left, right: br.right, top: br.top, bottom: br.bottom },
      viewport: { w: innerWidth, h: innerHeight },
      overflow: document.documentElement.scrollWidth - innerWidth,
      listOverflow: list.scrollWidth - list.clientWidth,
      buttons: btns,
      bubbleInside: mr.left >= 0 && mr.right <= innerWidth,
      // The check circle is painted over the hidden action slot at top-right.
      check: { content: mark.content, visible: mark.visibility, right: mark.right, width: mark.width },
      checkSlot: { left: dr.left, right: dr.right, top: dr.top, bottom: dr.bottom },
      overlaps,
      list: { left: lr.left, right: lr.right },
      bubble: { left: mr.left, right: mr.right, self: msg.classList.contains('chat-self') },
    };
  });
  assert(selGeom.mode === 'night', 'night mode did not apply on mobile');
  assert(selGeom.bar.left >= 0 && selGeom.bar.right <= selGeom.viewport.w
    && selGeom.bar.top >= 0 && selGeom.bar.bottom <= selGeom.viewport.h,
    `selection bar outside the viewport: ${JSON.stringify(selGeom)}`);
  assert(selGeom.overflow <= 0, `selection overflows horizontally by ${selGeom.overflow}px`);
  for (const btn of selGeom.buttons) assert(btn.w >= 36 && btn.h >= 36, `${btn.id} is ${btn.w}x${btn.h} under coarse pointer (<36)`);
  assert(selGeom.bubbleInside, 'selected bubble escapes the viewport horizontally');
  assert(selGeom.listOverflow <= 0, `chat list overflows horizontally during selection by ${selGeom.listOverflow}px`);
  // The check is painted (visible) and overlaps no name/time/receipt/text.
  assert(selGeom.check.content !== 'none' && selGeom.check.visible === 'visible',
    `check circle missing / not painted: ${JSON.stringify(selGeom.check)}`);
  assert(selGeom.overlaps === 0,
    `check circle overlaps ${selGeom.overlaps} header/content element(s): ${JSON.stringify(selGeom)}`);
  assert(selGeom.checkSlot.right <= selGeom.bubble.right && selGeom.checkSlot.left >= selGeom.bubble.left,
    `check slot escapes the bubble: ${JSON.stringify({ checkSlot: selGeom.checkSlot, bubble: selGeom.bubble })}`);
  await touch.page.locator('#chatSelectionCancel').tap();
  await until(() => touch.page.evaluate(() => !document.querySelector('#chatList.chat-selecting')), 'mobile selection cancelled by tap');
  await touch.context.close();

  log('result', 'PASS reactions sync, edit sync + marker, local pin survives reload then unpins, typing appears/hides, edit only on own; multi-select enter/toggle/Escape+draft, timeline-order copy, confirm cancel/accept local delete without resurrection, attachment toggles without download and copies its name; mobile picker in viewport with 36px options, night selection geometry');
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
