# v.donz.si 开放 API 与通信协议 v1

[使用说明](./README.md) · [实现架构](./ARCHITECTURE.md) · [协议测试](./tests/ctrl-protocol.test.mjs)

这是静态 WebRTC 应用，没有账号、REST 接口、服务端房间列表或 API Key。**只需邀请别人入会**，生成链接即可。**要自己收发数据**，客户端需要参与信令、持有 `RTCPeerConnection` 并处理 `ctrl`。下文示例使用本仓库的 ES 模块，放在同一目录，用 HTTPS 或 localhost 提供；不要导入会直接启动页面的 `app.js`。

- [生成邀请链接](#生成邀请链接)
- [最小客户端：手动建连并发送文字](#最小客户端手动建连并发送文字)
- [发现与信令](#发现与信令)
- [控制通道与版本](#控制通道与版本)
- [聊天和历史](#聊天和历史)
- [文件与附件](#文件与附件)
- [媒体和语音](#媒体和语音)
- [单跳桥接](#单跳桥接)
- [同源窗口接口](#同源窗口接口)
- [互通检查](#互通检查)

> 房间密钥就是入房凭证。请用高熵随机值，经可信渠道分享。URL 片段不随 HTTP 请求发送，但页面脚本、浏览历史、剪贴板、截图仍可泄露它。成员可能取得其他在线成员保留的历史。UUID、显示名、房间指纹均不证明身份。Tracker 能看到 SDP；MQTT/Nostr 加密信令不隐藏通信时间或 topic。直连时数据经 WebRTC 加密；桥接时中间成员能读取并更改转发内容。没有 TURN，也没有保证送达的离线队列。

## 生成邀请链接

```js
import { buildShareUrls, formatRoomHash, parseRoomHash } from './room-links.js';

const roomId = crypto.randomUUID();
const links = buildShareUrls('https://v.donz.si/', { roomId, signal: 'mqtt' });
const route = parseRoomHash(new URL(links.obs).hash);
// { mode: 'view', roomId, clean: true, signal: 'mqtt' }
console.assert(formatRoomHash(route) === new URL(links.obs).hash);
```

| 返回键 | URL 片段（省略信令） | 用途 |
| --- | --- | --- |
| `chat` | `#file=<roomId>` | 聊天、传文件 |
| `push` | `#push=<roomId>` | 参会、推流 |
| `view` | `#view=<roomId>` | 观看 |
| `obs` | `#view=<roomId>&clean=1` | OBS 纯净观看 |

- [room-links.js](./room-links.js) 导出 `ROOM_MODES` 和 `SIGNAL_METHODS`。模式是页面入口，不是访问权限。`signal` 在 **# 后**，可选 `tracker`、`mqtt`、`nostr`、`manual`、`auto`。首次打开缺省或无效值使用 Tracker；重新打开已保存的 shell 房间时可沿用保存值。需要指定方式就显式传入。
- `parseRoomHash(hash)` 接收片段而非完整 URL。按 `push`、`view`、`file` 优先级取首个匹配键，不识别则 `mode:'home'`。空值返回 `roomId:''`，函数不生成密钥；无有效信令返回 `signal:''`。只有 `view` 识别 `clean=1`。
- `normalizeRoomToken(raw)`（[manual-code.js](./manual-code.js)）：去首尾空白、转小写、空白与下划线换成 `-`、合并连续 `-`、去首尾 `-`。例如 ` Blue__Sky ` → `blue-sky`。解析用 `URLSearchParams`，字面 `+` 需写 `%2B`。不要对归一化后为空的值签发邀请。
- `formatRoomHash({mode,roomId,clean?,signal?})` 返回带 `#` 的编码片段；未知模式返回 `#`。显式 `tracker` 会写入。`buildShareUrls(absoluteBaseUrl,{roomId,signal?})` 为兼容旧邀请省略 `tracker`，移除旧片段及 `embed` 参数，**保留其他查询参数**，请提供不含敏感参数的基址。

## 最小客户端：手动建连并发送文字

下面是只实现实时文字的邀请方。将代码作为浏览器模块运行，在同一页面通过 `client.code` 取得邀请码，把 `client.invite` 和邀请码分别交给另一端。对方打开链接，在手动信令面板粘贴邀请码并生成应答码。调用 `await client.accept(应答码)`，收到 `ctrl` 的 `open` 事件后自动发出一条文字。示例不使用公网信令或 STUN，适合同机或局域网测试；双方网络无法直连时不会成功。

```js
import { buildShareUrls } from './room-links.js';
import { encodeManualCode, decodeManualCode, roomFingerprint } from './manual-code.js';
import { encodeCtrlFrame, decodeCtrlFrame, validSdp, isPeerUuid } from './ctrl-protocol.js';

async function inviteForText() {
  const roomId = crypto.randomUUID();
  const room = await roomFingerprint(roomId);
  const from = crypto.randomUUID();
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789';
  const offerId = Array.from(crypto.getRandomValues(new Uint8Array(20)),
    n => alphabet[n % alphabet.length]).join('');
  const pc = new RTCPeerConnection();
  const ctrl = pc.createDataChannel('ctrl', { ordered: true });
  const send = frame => ctrl.send(encodeCtrlFrame(frame));
  let remote;
  ctrl.onopen = () => {
    send({ type: 'chat-hello' });
    send({ type: 'chat-message', v: 1, kind: 'text', id: crypto.randomUUID(),
      from, name: 'API', text: '你好', ts: Date.now() });
  };
  ctrl.onmessage = ({ data }) => {
    const m = decodeCtrlFrame(data);
    if (m?.type === 'dc-ping') send({ type: 'dc-pong' });
    if (m?.type === 'chat-message' && m.from === remote) console.log(m.text);
    if (m?.type === 'peer-leave') pc.close();
  };
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== 'complete') {
    await new Promise(resolve => {
      pc.onicegatheringstatechange = () => {
        if (pc.iceGatheringState === 'complete') resolve();
      };
    });
  }
  const code = await encodeManualCode({ v: 1, kind: 'offer', room, from,
    offerId, offer: pc.localDescription.toJSON() });
  return {
    invite: buildShareUrls('https://v.donz.si/', { roomId, signal: 'manual' }).chat,
    code,
    async accept(text) {
      const a = await decodeManualCode(text);
      if (pc.signalingState !== 'have-local-offer' || a.kind !== 'answer' ||
          a.room !== room || a.to !== from || a.offerId !== offerId ||
          !isPeerUuid(a.from) || a.from === from || a.answer?.type !== 'answer' ||
          !validSdp(a.answer.sdp)) throw new Error('应答与当前邀请不匹配');
      remote = a.from;
      await pc.setRemoteDescription(a.answer);
    },
    close: () => pc.close(),
  };
}
const client = await inviteForText();
```

`client` 是模块内变量，不会自动出现在 `window`。把 `invite`、`code` 和 `accept` 接到自己的页面控件，结束或放弃邀请时调用 `client.close()`。不要把邀请码、应答或 SDP 写进公共日志。生产客户端还应限制等待时间、处理断连、去重并按下文实现能力协商；不支持的能力不要宣告。

## 发现与信令

### 通用规则

每对成员通常只保留一条主连接。新客户端用稳定的小写 UUID（`8-4-4-4-12` 十六进制）；旧 `-VD0100-` 加 12 位别名在部分旧路径仍可读。`offerId` 是 20 位随机字符串，字符集为示例中的 `alphabet`，不是 UUID。比较身份用字符串字典序，不用本地化排序。按当前房间、对端、`offerId` 和连接实例绑定应答与候选；忽略自身回显、重复、过期、错房或非发给自己的消息。候选不能创建会话。

发起方在 `createOffer()` 前创建可靠有序的 `ctrl`；应答方通过 `datachannel` 接收，不再创建同名通道。要支持音视频，可先建立音频、视频 `sendrecv` 收发器。先设置本地描述再发送；接收方设置远端 offer、创建并设置本地 answer 后回传，发起方设置远端 answer。信令传输成功不代表 WebRTC 成功，**以通道打开为准**。下表 `offer`、`answer` 均为 `{type:'offer'|'answer',sdp:string}`，类型与字段同名。

### 手动码 `manual`

[manual-code.js](./manual-code.js) 的 `roomFingerprint(roomId)`、`encodeManualCode(object)`、`decodeManualCode(text)` 均返回 Promise。`room` 是 `SHA-1(UTF8('v-donz-si-v1:' + 归一化密钥))` 前 4 字节的小写 hex，不是密钥本身。

| `kind` | 必需字段 |
| --- | --- |
| `offer` | `v:1, room, from, offerId, offer` |
| `answer` | `v:1, room, from, to, offerId, answer`；`to` 为邀请方，原样回传 `room` 与 `offerId` |

文本为 `VD1:` 加标准 Base64。解码后依次为 `56 44 01 00`（hex）、4 字节大端 CRC32、压缩负载。负载是 UTF-8 JSON 的 `deflate-raw`，CRC32 对压缩字节计算。压缩和解压上限均为 128 KiB。收集完整 ICE 后再编码，不另发候选。解码失败抛错；即使解码成功也必须核对上表的字段与当前邀请。CRC 只防损坏，**手动码未加密**。`signalQrDataUrl(text)` 可在本地编码最多 2953 个 UTF-8 字节，放不下时直接交换文本。

### 加密信令 `mqtt` / `nostr`

[signaling.js](./signaling.js) 导出 `SIGNAL_ENDPOINTS.{mqtt,nostr}`、`createSignalRoom`、`openSignalSocket` 和 `signalQrDataUrl`。先用 `await createSignalRoom(normalizedRoomId)` 得到 `{topic,seal,open}`。`openSignalSocket(method,{url,topic,onReady,onMessage,onClose})` 返回 `{send,close}`。订阅就绪后 `send(密文字符串)` 返回布尔值，`false` 表示未提交，不排队；断开后的重试由调用者管理。`onMessage` 收到的是密文。

| `type` | `v:1, from` 以外的字段 | 语义 |
| --- | --- | --- |
| `hello` | `sup?:'ti', objectWire?:true` | 广播发现；标准客户端每 25 秒重发。较小 UUID 发起协商，较大者应答。 |
| `offer` | `to, offerId, offer, sup?:'ti'` | 指定对端；未完成的 offer 约 30 秒失效。 |
| `answer` | `to, offerId, answer, sup?:'ti'` | 回给原发起方；必须匹配未决协商。 |
| `ice` | `to, offerId, candidates:RTCIceCandidateInit[], complete:boolean` | 仅 `ti`；累计快照，可重复，按候选去重，远端描述就绪后应用。 |

- **兼容关键点**：`seal(value)` 内部执行一次 JSON 序列化。广播 `hello` 必须用 `await room.seal(JSON.stringify(frame))`。旧式定向帧也这样发送。双方支持 `objectWire:true` 时才对定向交换用 `await room.seal(frame)`，应答、候选保持该次交换的格式。`const value = await room.open(payload)` 后，若是字符串再 `JSON.parse(value)` 一次；对象式广播不接受。解密或解析失败丢弃。
- 双方支持 `sup:'ti'` 才从初始 SDP 去掉候选行，分批发送 `ice`（约 100 ms 合并，最多 64 条，每条候选串 ≤2048，合计预算约 34000 字符）。否则等收集完成，候选随 SDP 发送。`ti` 与 `objectWire` 相互独立。
- 派生：`IKM = SHA-256(UTF8('v-donz-si/room/' + id))`，其中 `id` 已归一化。HKDF-SHA-256，空 salt，分别用 UTF-8 info `v-donz-si/signal-topic/v1` 和 `v-donz-si/signal-key/v1` 取 16 字节。前者转小写 hex 并加 `v-donz-si/` 前缀，后者为 AES-128-GCM 密钥。密文为无填充 Base64URL（12 字节随机 IV + 密文 + 16 字节 tag），上限 49152 字符；实际序列化明文 ≤36836 UTF-8 字节，不能用 SDP 上限代替。
- MQTT 3.1.1 使用 WSS，订阅派生 topic、QoS 0、不保留。Nostr 使用 NIP-01 临时事件 `kind:20000`，`tags:[['t',topic]]`、`content` 为密文，订阅 `#t` 对应 topic、`limit:0`，等待 EOSE。连接临时签名身份不是成员 UUID。优先复用模块做传输、签名校验和长度检查。

### Tracker 与 `auto`

WebTorrent WSS 上发送 JSON：`{action:'announce',info_hash,peer_id,numwant:10,uploaded:0,downloaded:0,left:1,offers:[{offer_id,offer}]}`。`info_hash` 是手动码同一 SHA-1 的全部 20 字节，按每字节一个 JS 字符表示，**不是 hex**。应答为 `{action:'announce',info_hash,peer_id,to_peer_id,offer_id,answer}`。`to_peer_id` 指向原发起方。双方发送带候选的 SDP，不使用 `ti`。多节点重复投递只能消费一次。

`peer_id` 为 `-VD0100-` 加 `alphabet` 中 12 个字符。应用用各字符的 6 位索引拼成 72 位，嵌入 UUID 并加确定性填充。精确转换见 [app.js](./app.js) 中 `uuidFromTrackerDigits`、`trackerPeerIdForUuid` 与 `trackerIdentityFromPeerId`。实现 Tracker 时应从别名生成对应 UUID；任意 UUID 的回退别名不能保证可逆，不能直接把别名当成新版聊天帧的 `from`。

`auto` 是发现策略，不是另一种封包：先用加密路径，约 2 秒没有可用发现证据时可回退 Tracker。**不能向 Tracker 公开 SDP 时，请显式选 `mqtt`、`nostr` 或 `manual`。**

## 控制通道与版本

[ctrl-protocol.js](./ctrl-protocol.js) 导出 `CTRL_VERSION`、`CTRL_TYPES`、`encodeCtrlFrame(frame,options?)`、`decodeCtrlFrame(text,options?)`。每条 `ctrl` 消息是一整个 JSON 对象的文本，不拼行、不发二进制。`type` 必须为已知字符串。下文 `?` 表示可选；数字均指 JSON 数字，不把字符串转换为数字。

| 范围 | 版本规则 |
| --- | --- |
| 加密信令、手动码内层 | 必须为数字 `v:1`。Tracker 沿用 WebTorrent 格式。 |
| 实时 `chat-message`、`chat-edit`、`chat-reaction`、`chat-typing`、`chat-delivery-ack`、`chat-read-ack`、`chat-read-request`、`chat-sync-request`、`chat-sync-pull` | 必须为数字 `v:1`。 |
| 其他已列出的 `ctrl` 帧、窗口消息 | 可省略 `v` 以兼容旧客户端；若有，必须为数字 `1`。 |
| 文件二进制 | 不加 JSON 或版本头；通过文件协商能力扩展。 |

- 不认识的类型、错误的版本（含 `"1"`）、非法 JSON、标量、数组、超限或必需字段错误：解码返回 `null`，不应答。编码不会自动补版本；非法帧抛 `TypeError`，超长文本抛 `RangeError`。使用普通 JSON 数据对象。兼容扩展可添加可选字段，不能重解释原字段；缺失能力视为不支持。
- 单帧最多 262144 个 UTF-16 码元（JS `.length`），SDP 字符串非空、最多 131072。还需遵守实际 SCTP 最大消息字节数。除 `bridge-route-signal` 外，`ctrl` 的 `sdp` 直接是字符串。`options.direct:true` 只供从真实直连收发桥接管理帧时设置；默认为普通业务帧，不能由收到的字段决定。
- 通过解码只表示信封可分派。仍需绑定当前会话、核对身份、能力、协商状态和额度。特别是 `file-meta` 保留合法 `seq` 让业务层明确拒收，而不是直接分配内存。

| `type` | 载荷与行为 |
| --- | --- |
| `dc-ping` / `dc-pong` | 无载荷。标准客户端约每 4 秒发 ping，收到只回一次 pong。 |
| `peer-leave` | 无载荷；清理该会话及其在途传输。 |
| `display-name-request` / `display-name` / `display-name-ack` | 请求无载荷；回复 `name:string, rev?:非负安全整数`；确认 `rev`。名称去控制字符，最多 24 码点。不要让迟到的旧修订覆盖新名称。 |
| `device-info-request` / `device-info` / `device-info-ack` | 请求和确认无载荷。回复 `device:{os?,browser?,app?,ua?,capabilities?}`。`os` 为 windows/macos/linux/android/ios/other，`browser` 为 chrome/edge/firefox/safari/obs/electron/other，`app` 为 browser/obs，`ua` 最多 200 字符。至少给一个有效设备描述。能力数组识别 `viewer-quality-v1`、`chat-v1`、`voice-v1`。不信任自报身份。 |

## 聊天和历史

通道打开后发送 `{"type":"chat-hello"}` 表明支持聊天。可带 `voice:boolean, voiceState:'off'|'live'|'muted', readSync:1, resumed:true`。只在已能处理已读补查时发送 `readSync:1`；恢复时可带 `resumed:true`。不要只根据设备名推断支持聊天或语音。

| `type`（本表均需 `v:1`） | 字段与约束 |
| --- | --- |
| `chat-message` | `kind:'text', id, from, name, text, ts, replyTo?`。`id` 非空、≤80 码元；`name` ≤24、`text` ≤2000 个 Unicode 码点；`ts` 为正安全整数，Unix 毫秒。`replyTo` 引用消息 ID，1–80 位 `[A-Za-z0-9_.:-]`。清洗后为空的正文不作为有效文字。 |
| `chat-edit` | `id, from, text, ts`；仅原作者能改自己的文字，不能改别人的消息。 |
| `chat-reaction` | `id, from, emoji, op:'add'|'remove'`；允许的 Unicode 序列为 `1F44D`、`2764 FE0F`、`1F602`、`1F62E`、`1F622`、`1F389`，发送实际字符。 |
| `chat-typing` | `from, on:boolean`；瞬时状态，发送节流约 1 秒，约 2.5 秒无更新自动清除。 |
| `chat-delivery-ack` / `chat-read-ack` | **只发** `{type,v:1,id}`，不附姓名、读者列表或消息内容。按当前连接判定回执来自谁。 |
| `chat-read-request` | `ids` 为 1–200 个消息 ID 的数组；仅补查原发送方发来的已读文字，不得据此标记未读内容为已读。 |

实时消息的 `from` 必须是连接绑定的远端，不能是自己。按消息身份去重。写入通道、接收端接受、接收端阅读是三件事：接收实时文字后才回送达，文字进入可见会话视口或用户明确标记已读才回已读。只给原发送方回报，重复回执不增加人数。无回执不等于发送失败；附件、回放、编辑、输入提示不产生文字回执。

**已读补查的时机**：`readSync:1` 可能晚于第一条实时文字。首次补查只查此连接建立前欠缺的已读回执，不查刚在本连接发出的文字。同一可靠通道上，已成功提交过已读回执的记录不因重复请求再次回复。新建通道或断线恢复（`resumed:true`）后重新核对欠缺回执，允许补发。普通 `chat-hello` 不重置去重状态。

### 历史拉取

1. 请求方生成 32 字符 `rid`，发 `chat-sync-request {v:1,rid,known,knownAids,wantAids?}`。`known` 为已有或已删除的记录 ID 数组，`knownAids` 为本地可用、正在接收/写入或已排除的附件 ID 数组。仅有卡片不代表持有字节：刷新后按下载所用的持久字节检查构造游标。字节被淘汰、缺失或传输失败且无本地副本时，首次请求和后续 pull 都携带 `wantAids`，覆盖已有记录 ID，复用原卡补字节；删除标记始终优先，不列入补取目标。`wantAids` 不是其他未知历史的白名单。
2. 持有者回 `chat-sync-offer {rid,count}`；`0` 表示没有可供内容。请求方选择一个有内容的成员，向它发 `chat-sync-pull`，字段同请求。标准客户端优先选择合格候选中 ID 最小者。只接受所选会话、当前 `rid` 的回放。
3. 持有者发 `chat-history {rid,batch,done}`。每条记录含 `id,from,name,text,ts,kind`；文件卡片用 `kind:'file', file:{aid,name,size,mime}`。回放可含其他作者的记录，不代表历史作者已通过认证。每批最多 50 条，各记录 JSON 的 UTF-8 字节数合计 ≤12 KiB，每轮最多 200 条。先传卡片，附件再按 `aid` 关联，最后可用 `batch:[],done:true` 结束。
4. 取消用 `chat-sync-cancel {rid}`，对端停止该轮并回 `chat-sync-cancel-ack {rid}`。换提供者时重算游标、使用新 `rid`，忽略迟到批次。标准客户端最多尝试 3 轮。历史来自在线成员的有限保留，不是服务端备份。

## 文件与附件

`ctrl` 打开后，身份字典序**较大**的一方发起独立 `filePc`，创建 `file-0` 到 `file-3` 四条可靠有序通道，接收端设 `binaryType='arraybuffer'`。不同通道之间及与 `ctrl` 之间没有全局顺序。

| `type` | 载荷与行为 |
| --- | --- |
| `file-pc-offer` / `file-pc-answer` | `sdp:string, sup?:'fa1'`。应答方仅在收到并支持 `fa1` 时回显。只接受当前未决 offer 的应答。 |
| `file-pc-ice` | `candidate:RTCIceCandidateInit`。`candidate.candidate` ≤2048 码元，空串可标记候选结束；`sdpMid` ≤64，`sdpMLineIndex` 0–65535，`usernameFragment` ≤256，后三项可空。远端描述前最多排队 64 条。 |
| `file-pc-reinit` | 无载荷；请求确定的发起方重建文件连接。 |
| `file-meta` | `seq,id,name,size,mime,totalChunks`，`id` 为发送方传输标识。聊天附件再带 `chat:true,aid,caption?,senderName?,ts?,replyTo?`；历史重放带 `hist:true`。`aid` 为 8–48 位 `[a-z0-9_]`，只向已宣告聊天能力的接收者发聊天附件。 |
| `file-accept` / `file-reject` | `seq`。启用 `fa1` 时发送方在发正文前等待接受，5 秒未接受或明确拒绝只结束这一份。 |
| `file-done` / `file-abort` | `seq,id`。前者表示发送端已提交完毕，可能早于最后一片；后者取消本次传输。 |
| `file-done-ack` | `seq`。启用 `fa1` 时，已接受且组装完成后确认，发送方从 `file-done` 开始最多等待 30 秒。**不是用户已保存到磁盘。** |

双方未同时声明 `fa1` 时使用旧式 `file-meta` → 分片 → `file-done`，不等待接受或组装确认，不显示已确认。未知 `sup` 不能擅自启用新握手。

每个二进制消息仅含一片：

| 偏移 | 宽度 | 内容 |
| --- | --- | --- |
| 0 | 4 字节 | 无符号小端 `seq`，1 至 4294967295，在当前会话、方向的在途传输中唯一 |
| 4 | 4 字节 | 无符号小端 `chunkIdx`，从 0 开始 |
| 8 | 1–65536 字节 | 原始内容，末片以外恰好 65536 字节 |

`size` 为非负安全整数字节数，`totalChunks = ceil(size / 65536)`。零字节文件不发送二进制消息，仍走元数据与完成握手。接收端先验证几何、文件名、重复序号和额度（单文件 ≤512 MiB，每房间接收记录最多 64 份、合计 ≤512 MiB），再分配接收状态。按 `seq` 找记录、按索引组装，不重复计数；核对最后一片的实际长度。发送方遵守每通道背压，超过 1 MiB 暂停，降至 256 KiB 恢复。

```js
import { validFileGeometry, encodeFilePacket, readFileFrameHeader,
  readFileFramePayload } from './file-transfer.js';

const packet = encodeFilePacket(7, 0, new Uint8Array([0x61]));
// 07 00 00 00 00 00 00 00 61
const h = readFileFrameHeader(packet);
if (h?.seq === 7 && validFileGeometry(h.seq, 1, 1)) {
  const bytes = readFileFramePayload(packet, h, 1, 1);
  console.assert(bytes?.[0] === 0x61);
}
```

[file-transfer.js](./file-transfer.js) 的两个读取函数失败时返回 `null`，成功的负载是原缓冲区视图。实际接收时从已验证记录传入 `size,totalChunks`，不要相信分片自行声明的大小。另有 `sanitizeIncomingFileName(raw)`、`sanitizeIncomingMime(raw)` 和 `await waitForBufferDrain(dc,deadlineMs,canceled)`（绝对时间戳、取消回调，返回布尔值）。

## 媒体和语音

| `type` | 载荷与行为 |
| --- | --- |
| `media-state` | `active:boolean`，发布者明确通知开始或停止采集。收到 `true` 且有存活视频轨道即可挂载，不必等待 `unmute`；`false` 移除画面。旧客户端未发此帧时以轨道解除静音判断开播。 |
| `renegotiate-offer` / `renegotiate-answer` | `sdp:string`，主连接需要增补轨道时重新协商；按会话串行处理。 |
| `viewer-quality-request` | 对端声明 `viewer-quality-v1` 后，观看端发送 `requestId`（正安全整数）、`resolution`（`auto`、`3840x2160`、`2560x1440`、`1920x1080`、`1280x720`、`854x480`）、`bitrateKbps`（`null` 自动，或 1000、2000、4000、10000、20000、35000、50000）。 |
| `viewer-quality-result` | `requestId,status`，状态为 `applied` 已应用、`pending` 待应用、`unsupported` 不支持、`rejected` 被拒绝、`partial` 部分生效。只处理当前请求；不是实际画质保证。 |
| `voice-state` | `state:'off'|'live'|'muted'`。语音需 `chat-hello.voice:true` 且双方都加入。 |
| `voice-offer` / `voice-answer` | 独立音频连接 `voicePc`，由身份较小者发起；`attemptId` 为 1–128 码元的字符串，应答照抄。`sdp` 为含候选的完整字符串，忽略过期尝试。不发 `voice-ice`。 |
| `voice-stop` | 无载荷；停止该对语音，不关闭主连接或文件连接。 |

## 单跳桥接

[peer-bridge.js](./peer-bridge.js) 仅在**直连** `ctrl` 上协商管理帧。A、B 为无法直连的两端，A 的 UUID 较小，M 是共同直连成员。没有共同成员或对方不支持 `bp1` 时不尝试。路由 ID 为 8–64 位 `[A-Za-z0-9_-]`，按当前直连来源、路由角色、生命周期核对，不能凭 ID 接管路由。

1. 直连互发 `bridge-cap {v:1,sup:'bp1',from,neighbors,seq}`，`neighbors` 仅列直连 UUID，最多 64。也接受含 `bp1` 的能力数组。可用 `reply` 回显对方序号，回复不再触发回复。
2. 等待直连至少约 4 秒后，A → M：`bridge-route-request {routeId,from:A,target:B}`。M → B：`bridge-route-invite {routeId,from:A,via:M}`。注意邀请的 `from` 是 A 而不是发帧者 M。
3. B → M：`bridge-route-accepted {routeId,from:B}`。M → A：`bridge-route-ready {routeId,from:M,via:M,target:B}`。其余管理帧的 `from` 对应直接发帧者。
4. 各腿交换 `bridge-route-signal {routeId,from,sdp}` 或 `{routeId,from,candidate}`，二选一。这里 `sdp` 为 `{type:'offer'|'answer',sdp:string}`，候选为非空的 `RTCIceCandidateInit`。拒绝或拆除分别用 `bridge-route-reject`、`bridge-route-terminate`，字段 `routeId,from,reason?`。

M 分别终止两腿的媒体、文件和语音连接，重新协商各腿 SDP/ICE。业务帧仍按 A、B 的逻辑身份处理，文件与聊天回执由最终接收者产生。桥接内层禁止所有 `bridge-*`，非法 JSON 和未知版本不转发。中继断开会终止在途传输；重新发现的路径是新会话，不是断点续传。

## 同源窗口接口

这是应用内部的 `postMessage` 协议，**不开放给跨站父页面**。使用结构化对象而非 JSON 字符串，指定确切 `targetOrigin`，接收方同时检查 `event.origin === location.origin` 和 `event.source`（父窗口或已登记 iframe）。[shell-protocol.js](./shell-protocol.js) 的 `isRoomReport(data)`、`isRoomCommand(data)` 只校验方向和字段，不授予权限。除 `type`、可选 `v` 及下表字段外不接受其他字段。

| 方向 | `type` | 字段 |
| --- | --- | --- |
| 子 → 父 | `vds-room-ready` | `roomId,mode,signal`，非空密钥必须与该 iframe 登记值一致，模式与信令用路由枚举。 |
| 子 → 父 | `vds-room-unread` | `count` 非负安全整数，0 清零。 |
| 子 → 父 | `vds-room-preview` | `text` 最多 80 码点，截断可再加 `…`；`ts` 非负安全整数，`text:'',ts:0` 清空。 |
| 子 → 父 | `vds-room-draft` | `draft:boolean`，不传草稿内容。 |
| 父 → 子 | `vds-room-visible` / `vds-room-covered` | 分别为 `visible:boolean` / `covered:boolean`。隐藏或被遮挡不等于离房。 |
| 父 → 子 | `vds-room-read` | 无载荷，明确标记已读。 |
| 双向 | `vds-room-leave` | 无载荷，父发离房命令，子清理后确认；父只在该房间等待离房时处理确认。 |

## 互通检查

在仓库根目录执行。协议单测不需要浏览器；真实互通测试按 [README 本地测试](./README.md#本地测试) 安装浏览器依赖后串行运行。

```sh
npm --prefix tests run test:protocol   # URL、窗口、控制帧和二进制向量
npm --prefix tests run test:manual     # 邀请和应答
npm --prefix tests run test:firefox    # Chromium 与 Firefox，文字回执和附件
npm --prefix tests run test:bridge     # 直连优先、单跳转发与故障恢复
```

实现新能力时，先约定能力标记、缺省行为和旧客户端退路，再更新本页和互通用例。不要为增加一个可选字段而给已有无版本帧强制加 `v`。
