// Hold real ACKs at the receiver's ctrl send boundary, without changing the app.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { until } from './chat-harness.mjs';

export const langKey = (lang) => lang.startsWith('en') ? 'en' : 'zh-CN';
export const getLang = (page) => page.evaluate(() => window.VDonzI18n.getLanguage());
export function labelFor(lang, state, readers, total) {
  const en = langKey(lang) === 'en';
  if (state === 'read') return `✓✓ ${en ? 'Read' : '已读'} ${readers}/${total}`;
  if (state === 'delivered') return en ? '✓✓ Delivered' : '✓✓ 已送达';
  return en ? '✓ Sent' : '✓ 已发送';
}

// Drop only the named pair's direct ICE. The third participant must carry
// real ctrl traffic; neither the signaling relay nor bridge legs are blocked.
export async function blockReceiptPair(left, right, existingIds) {
  const [leftId, rightId] = existingIds ?? [randomUUID(), randomUUID()];
  for (const [peer, self, other] of [[left, leftId, rightId], [right, rightId, leftId]]) {
    await peer.context.addInitScript(([id, remote]) => {
      if (!location.hash) return;
      if (id) localStorage.setItem('v_donz_si_identity_uuid_v1', id);
      const proto = RTCPeerConnection.prototype;
      const set = proto.setRemoteDescription, add = proto.addIceCandidate;
      const blocked = (pc) => !pc._bridgeVia && pc._remotePeerId === remote;
      proto.setRemoteDescription = function (desc) {
        if (!blocked(this)) return set.call(this, desc);
        return set.call(this, { type: desc.type, sdp: desc.sdp.replace(/^a=(?:candidate:.*|end-of-candidates)\r?\n/gm, '') });
      };
      proto.addIceCandidate = function (...args) {
        return blocked(this) ? Promise.resolve() : add.apply(this, args);
      };
    }, [existingIds ? null : self, other]);
  }
}

export const installWireTap = (context, options) => context.addInitScript(({ hold, roomToken }) => {
  if (!location.hash.includes(roomToken)) return;
  window.__wireSent = [];
  window.__receiptGate = [];
  // A bridge also sends ctrl frames on behalf of other readers. Only endpoint
  // PCs have a logical _remotePeerId; do not capture or hold forwarded ACKs.
  const owners = new WeakMap();
  const pcProto = RTCPeerConnection.prototype;
  const create = pcProto.createDataChannel;
  pcProto.createDataChannel = function (...args) {
    const dc = create.apply(this, args);
    owners.set(dc, this);
    return dc;
  };
  window.RTCPeerConnection = new Proxy(RTCPeerConnection, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget);
      pc.addEventListener('datachannel', ({ channel }) => owners.set(channel, pc));
      return pc;
    },
  });
  const proto = RTCDataChannel.prototype;
  const send = proto.send;
  proto.send = function (data) {
    if (this.label === 'ctrl' && typeof data === 'string' && owners.get(this)?._remotePeerId) {
      let msg;
      try { msg = JSON.parse(data); } catch {}
      if (msg?.type?.startsWith('chat-')) window.__wireSent.push({ raw: data, m: msg });
      if (hold && ['chat-read-ack', 'chat-delivery-ack'].includes(msg?.type)) {
        window.__receiptGate.push({ ...msg, data, released: false, send: () => send.call(this, data) });
        return;
      }
    }
    return send.call(this, data);
  };
}, options);
export const wireFrames = (page) => page.evaluate(() => window.__wireSent);
export const gateState = (page, id) => page.evaluate((target) => window.__receiptGate
  .filter((item) => item.id === target).map(({ send, ...ack }) => ack), id);
export const waitHeldAcks = (page, id, label) => until(async () => {
  const frames = await gateState(page, id);
  const delivery = frames.filter((ack) => ack.type === 'chat-delivery-ack' && !ack.released);
  const read = frames.filter((ack) => ack.type === 'chat-read-ack' && !ack.released);
  return delivery.length && read.length && { delivery, read };
}, label);
export async function releaseGate(page, id, types, label) {
  const count = await page.evaluate(([target, kinds]) => {
    const held = window.__receiptGate.filter((ack) => ack.id === target && kinds.includes(ack.type) && !ack.released);
    for (const ack of held) { ack.send(); ack.released = true; }
    return held.length;
  }, [id, types]);
  assert(count > 0, `${label}: missing held ACK`);
}
export async function replayReadAck(page, id) {
  await page.evaluate((target) => window.__receiptGate.find((ack) => ack.id === target && ack.type === 'chat-read-ack').send(), id);
}

export async function closeRoomDetails(page) {
  const panel = page.locator('#roomDetailsPanel');
  if (!await panel.isVisible()) return;
  await page.click('#roomDetailsCloseBtn');
  await panel.waitFor({ state: 'hidden', timeout: 10000 });
}
export const waitMemberNames = (page, names, label) => until(() => page.evaluate((wanted) => {
  const text = document.querySelector('#roomMemberList').textContent;
  return wanted.every((n) => text.includes(n));
}, names), label);
export const bubbleByText = (page, text) => page.evaluate((target) => {
  const msg = Array.from(document.querySelectorAll('#chatList .chat-msg')).find((m) => m.querySelector('.chat-text').textContent === target);
  if (!msg) return null;
  const r = msg.querySelector('.chat-receipt');
  return {
    id: msg.dataset.chatId, self: msg.classList.contains('chat-self'),
    receipt: r && { state: r.dataset.state, text: r.innerText, tag: r.localName, disabled: r.disabled,
      visible: !!r.getClientRects().length && getComputedStyle(r).visibility !== 'hidden',
      ariaHaspopup: r.getAttribute('aria-haspopup') },
    tickGlyphs: (msg.innerText.replace(r?.innerText || '', '').match(/[✓✔]/g) || []).length,
  };
}, text);
export const waitReceipt = (page, text, state, expected, label, timeout = 15000) => until(async () => {
  const msg = await bubbleByText(page, text);
  return msg?.receipt?.state === state && msg.receipt.text === expected && msg;
}, label, timeout);
export function assertExactReceipt(bubble, state, text, enabled, label) {
  const receipt = bubble?.receipt;
  assert(bubble?.self && receipt?.visible, `${label}: no visible receipt on own bubble`);
  assert.equal(receipt.tag, 'button', label);
  assert.equal(receipt.state, state, label);
  assert.equal(receipt.text, text, label);
  assert.equal(receipt.disabled, !enabled, label);
  if (enabled) assert.equal(receipt.ariaHaspopup, 'dialog', label);
}
export async function openReceiptDetails(page, text) {
  await page.locator(`#chatList .chat-msg:has(.chat-text:text-is("${text}")) button.chat-receipt`).click();
  const dialog = page.locator('dialog#chatReceiptDetails[open]');
  await dialog.waitFor({ state: 'visible' });
  return dialog.locator('li:visible').allInnerTexts();
}
export async function closeReceiptDetails(page) {
  await page.keyboard.press('Escape');
  await page.locator('#chatReceiptDetails').waitFor({ state: 'hidden' });
}
export function assertDetails(rows, readers, absent, label) {
  assert.equal(rows.length, readers.length, label);
  for (const reader of readers) {
    assert(rows.some((row) => row.includes(reader.name) && row.includes(reader.short)), `${label}: missing ${reader.name} in ${JSON.stringify(rows)}`);
  }
  for (const reader of absent) {
    assert(!rows.some((row) => row.includes(reader.name) || row.includes(reader.short)), `${label}: unexpected ${reader.name}`);
  }
}
