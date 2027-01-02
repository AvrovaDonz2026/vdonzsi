# v.donz.si 架构设计文档

> 纯静态托管的浏览器 P2P 工具，包含多人视频房、OBS 观看端、房间聊天、成员语音和文件传输。没有自建后端或服务端媒体中继。优先直连，无法直连的成员对可经共同在线成员进行一跳桥接。公共节点只负责寻址，用户内容不经过它们。操作说明见 [README](./README.md)。
>
> **维护约定**：本文以实现为准，不是产品愿望清单。代码与文档冲突时先改代码或先改这里的对应条目；数值、时限、帧名、存储键均可在括号标注的源文件位置复核。本文只描述用户界面之外的内部行为；怎么用、怎么排障写在 [README](./README.md)。

第三方接入、消息字段、版本与错误语义见[开放 API 与通信协议 v1](./PROTOCOL.md)。本文描述其背后的运行时状态和资源管理。

## 目录

- [1. 设计原则与取舍](#1-设计原则与取舍)
- [2. 系统结构](#2-系统结构)
  - [2.1 文件、模块与加载关系](#21-文件模块与加载关系)
  - [2.2 运行时边界](#22-运行时边界)
- [3. 身份与寻址](#3-身份与寻址)
  - [3.1 Hash 路由](#31-hash-路由)
  - [3.2 房间密钥](#32-房间密钥)
  - [3.3 房间派生](#33-房间派生)
  - [3.4 peerId 与确定性裁决](#34-peerid-与确定性裁决)
- [4. 信令路径](#4-信令路径)
  - [4.1 Tracker](#41-tracker)
  - [4.2 加密信封 MQTT 与 Nostr](#42-加密信封-mqtt-与-nostr)
  - [4.3 手动码](#43-手动码)
  - [4.4 节点配置面板](#44-节点配置面板)
  - [4.5 信令模块契约](#45-信令模块契约)
- [5. Peer 与会话模型](#5-peer-与会话模型)
- [6. 媒体与画质控制](#6-媒体与画质控制)
- [7. 文件传输](#7-文件传输)
- [8. 房间聊天与成员语音](#8-房间聊天与成员语音)
- [9. 安全与隐私边界](#9-安全与隐私边界)
- [10. 静态部署边界](#10-静态部署边界)
- [11. 测试矩阵与 CI](#11-测试矩阵与-ci)
- [12. 已知限制](#12-已知限制)
- [13. 维护者速查](#13-维护者速查)

## 1. 设计原则与取舍

| 维度 | 决策 | 理由与代价 |
| --- | --- | --- |
| 部署形态 | 同源静态文件，无构建 | 浏览器直接加载 HTML、CSS 与原生 ES 模块；托管方不保存房间状态。部署清单见第 10 节。 |
| 信令机制 | 自动模式优先使用加密信令，必要时回退到 Tracker | 也可显式指定 Tracker、MQTT、Nostr 或不连接信令服务器的手动码。 |
| 房间隐私 | 房间密钥是 10 词助记词（词表 256 词，名义 80 bit 选择熵），只放在 URL `#hash` 里 | 静态托管服务器看不到 hash。任何拿到链接的人都能进房。链接本身就是凭证。名义 80 bit 只描述 10 次独立选取 256 词表的选择空间，不代表认证或抗猜测保证；自己选择的短口令只有与口令长度相应的强度。 |
| NAT 穿透 | 公共 STUN，无 TURN，支持共同在线成员桥接 | 无可用直连时尝试经一名共同成员转发。若无法连到任何成员仍会失败。桥接消耗成员带宽与浏览器资源。 |
| 多人视频 | 优先 Full-Mesh，缺失的成员对可一跳桥接 | 成员浏览器承担转发，无服务端扇出。两跳各自加密，桥接者能够访问转发内容。 |
| 房间聊天 | 按逻辑成员的加密 `ctrl` 通道扇出文字与附件卡片 | 可直连或经共同成员桥接。IndexedDB 保存加密历史及附件，保留 48 小时。新成员可请求在线成员回放，回放不再广播，删除只影响本机。 |
| 成员语音 | 每个成员对按需建立独立的加密音频连接 | 麦克风只在加入语音后启用。连接在需要时逐对建立。静音停用发送轨道。离开语音关闭对应连接。 |
| 文件传输 | 独立的文件连接与四条二进制通道 | 文件流量与媒体连接隔开。每个新版接收者先回复接受再接收分片。组装完成后发送方收到确认。旧版本使用原提交路径。 |
| 码率 | 协商时把 SDP 上限固定在最高档。发送端通过发送参数做实时上限 | 切换上限不用重新协商。上限只是发送侧限制。它不代表实测速率。 |

明确不支持 TURN 中继。明确不支持服务端混流或转发。明确不支持大文件流式落盘。接收端在内存组装接收文件。明确不支持对称型 NAT 穿透承诺。

**硬性不变量**（代码层面反复依赖，改动时优先检查）：

1. 房间凭证只有链接/助记词；不存在服务端账号、成员名册或踢人接口。
2. 所有用户数据（音频、视频、聊天、语音、文件）只在浏览器之间流动；公共节点只处理信令与 STUN。
3. 每个逻辑对端最多一个 `mediaPc` 会话对象，文件字节与语音媒体不走 `ctrl`。桥接成员在 `PeerBridge` 中额外持有两腿原生连接，转发主媒体、控制通道、独立文件通道和独立语音媒体。
4. 每次进房递增 `state.runId`，所有异步回调以它（及 `state.roomId`）做身份守卫；旧房间的迟到回调不得修改新房间。
5. 对端提供的 SDP、帧、文件名、MIME、聊天文本、候选与信封全部视为不可信输入，先校验再分配/渲染。
6. 信令端点必须 TLS（`wss://`），只有回环测试允许 `ws://`；存储里的旧值在加载时重新校验。

**代码保证与浏览器/网络尽力而为的区别**：本文说「保证」时指本仓库代码可验证的行为（校验、边界、状态机、加密参数、存储事务）。ICE 能否打通、NAT 类型、丢包与延迟、公共节点存活、浏览器存储配额、SCTP 缓冲区实际吞吐、页面被系统杀死等属于浏览器/网络尽力而为，代码只能设上限、超时和显式失败，不能承诺结果。

## 2. 系统结构

```mermaid
flowchart LR
    subgraph Client["浏览器页面（全部逻辑在此）"]
        UI["界面与语言 i18n"]
        Peer["Peer 会话<br/>mediaPc + ctrl 通道"]
        FilePc["filePc + 4 条文件通道"]
        Sig["信令引擎（按模式选路径）"]
    end
    subgraph Public["公共节点（仅信令，不转发媒体/文件）"]
        T["WSS Tracker"]
        M["MQTT over WSS"]
        N["Nostr 中继"]
        S["公共 STUN"]
    end
    PeerB["对方浏览器<br/>同一套页面逻辑"]
    Sig -->|"任一可用节点即可"| T
    Sig -->|"AES-GCM 加密封包"| M
    Sig -->|"AES-GCM 加密封包"| N
    S -.->|"候选发现"| Peer
    Peer -->|"DTLS-SRTP 音视频与语音"| PeerB
    FilePc -->|"DTLS 之上的 SCTP 文件分片"| PeerB
```

多房间 shell 运行时时，父页面只保留清单/可见性/未读/生命周期，每个已加入房间是一个同源 iframe 中的独立引擎实例（各自 peerId、信令、PC、聊天存储与手动码面板）：

```mermaid
flowchart LR
    subgraph Parent["父页面（shell，普通 #file/#push/#view 路由）"]
        Sidebar["左侧房间列表<br/>已保存清单 · data-live · 未读"]
        Host["#roomFrameHost<br/>可见帧 is-visible"]
        Store["localStorage<br/>v_donz_si_saved_rooms_v1"]
    end
    subgraph Frames["同源 iframe（每房间一个，?embed=1）"]
        FA["房间 A 引擎<br/>独立 peerId/信令/PC/IDB"]
        FB["房间 B 引擎<br/>独立 peerId/信令/PC/IDB"]
    end
    Sidebar -->|"点击：加入(若离线)并切换可见性"| Host
    Host --- FA
    Host --- FB
    FA -->|"READY / UNREAD / LEAVE<br/>postMessage(origin, 已登记 source)"| Sidebar
    Sidebar -->|"VISIBLE / LEAVE"| FA
    Store --- Sidebar
```

### 2.1 文件、模块与加载关系

`index.html` 是唯一页面；样式与逻辑都在同源静态模块里。没有打包器、转译器或运行时依赖注入。

| 文件 | 角色 | 加载方式 | 关键约束 |
| --- | --- | --- | --- |
| `index.html` | 页面骨架、所有 DOM id、meta CSP | 直接打开 | 顶栏、首页、房间三视图共用一份 DOM；`<script type="module" src="app.js">` 在 `<head>`，`i18n.js` 是同步普通脚本，必须先于模块执行。 |
| `i18n.js` | 同步语言资源，暴露 `window.VDonzI18n` 的 `t` / `getLanguage` / `setLanguage` | 同步 `<script>` | `app.js` 启动即读取；缺少它页面无法启动。 |
| `app.js` | 状态、DOM、WebRTC、信令引擎、聊天/语音/文件编排 | `<script type="module">` | 加载下列静态依赖，持有会话和权限判断。 |
| `room-links.js` | 房间 hash、邀请链接与信令枚举 | 静态导入 | 纯解析不生成房间密钥。 |
| `shell-protocol.js` | 同源房间窗口的命令和报告 | 静态导入 | 校验方向和字段；页面验证来源和已登记的房间。 |
| `ctrl-protocol.js` | 有序控制通道的帧类型、版本与编解码 | 应用和桥接模块共用 | 只有直连允许桥接管理帧，业务侧继续检查会话和时序。 |
| `manual-code.js` | 纯函数：CRC32、Base64、房间指纹、`VD1` 编解码、房间令牌归一化 | 被 `app.js` 静态导入 | 无 DOM、无 RTC、无状态；格式兼容旧版。 |
| `file-transfer.js` | 纯函数：8 字节分片头、分片几何校验、文件名/MIME 清洗、通道背压等待 | 被 `app.js` 静态导入 | 无 DOM、无 RTC 生命周期；线上格式不变（4 条有序通道、64 KiB 负载、同一头布局）。 |
| `peer-bridge.js` | 共同成员发现、桥接协商、两腿 RTC 转发与清理 | 被 `app.js` 静态导入 | 仅一跳，直连优先。桥接者分别终止每跳加密，可访问转发内容。 |
| `signaling.js` | 加密信令运行时：MQTT/Nostr socket、房间密钥派生、密封/解封、二维码 | 页面按需 `import()`（`loadSignalModule`） | 显式 Tracker 模式不依赖它；MQTT/Nostr、自动模式与手动码二维码需要它。 |
| `vendor/` | `mqtt.esm.js`、`noble/{curves,hashes}`、`qrcode-generator/qrcode.js` | 动态 import | 只在需要对应能力时下载；Nostr 用 Noble 的 secp256k1 Schnorr。 |
| `styles.css` | 页面样式与 OBS 纯净模式 | `<link>` | 不参与逻辑。 |
| `CNAME` | GitHub Pages 自定义域名 | 静态文件 | 不是运行时资源。 |
| `LICENSE` | BSD 3-Clause | 静态文件 | — |

模块内的段落编号（`app.js` 注释）保持稳定，便于按注释定位：常量与状态 → DOM → 工具/助记词 → 媒体/协商 → Peer 绑定 → ctrl → 文件 → 聊天 → 存储 → 语音 → 传输 UI → Tracker/加密信令 → 手动码 → 路由与房间 → 配置面板 → 启动。

### 2.2 运行时边界

- **必需资源**见 [README 部署清单](./README.md#自己部署)。缺少任一静态导入都会影响所有模式启动，手动码与纯 Tracker 也一样。
- **按需资源**：`signaling.js` 与 `vendor/` 提供加密信令和手动二维码；显式 Tracker 不依赖它们，但完整部署应保留，否则 MQTT / Nostr、节点默认值和二维码不可用。
- **运行时**没有构建步骤或后端状态。普通房间由 shell 托管，每个同源 iframe 运行独立引擎，切换可见房间不拆除后台连接。已保存清单只保存房间密钥及路由元数据，详见第 3.1、9.5 和 10 节。

## 3. 身份与寻址

### 3.1 Hash 路由

`parseRoomHash(window.location.hash)` 用 `URLSearchParams` 解析参数，房间令牌先经 `normalizeRoomToken`。无 hash 回首页。解析器不生成密钥；进入空房间路由时由房间引擎生成 10 词助记词。

| Hash 形态 | 模式 | 缺省行为 | 备注 |
| --- | --- | --- | --- |
| 空 | home | 首页 | — |
| `#push=<密钥>` | 会议/推流 | 空值在进入时生成密钥 | 不看 `clean`。 |
| `#view=<密钥>` | 观看/OBS | **空值保持空房间**，由 `enterMode` 再生成助记词 | `clean=1` 进入 OBS 纯净模式（直接单房间页面，不进入 shell）；其它值不算纯净。 |
| `#file=<密钥>` | 文件快传 | 空值在进入时生成密钥 | 不看 `clean`；普通路由由 shell 托管。 |
| 其它/未知参数 | home | 回首页 | 只认 `push`/`view`/`file`。 |

`signal` 参数只接受 `auto`、`tracker`、`mqtt`、`nostr`、`manual`；其它值归一化为空。首次进房缺 `signal` 时走旧版 Tracker 路径；shell 重新打开已有房间时可沿用保存的方式。首页三个进入按钮都会写回 `&signal=<下拉值>`；「进入观看端」要求先有密钥，空值提示 `room.need`；会议与文件按钮允许自动生成。首页主按钮「开始聊天」复用原来的文件按钮和 `#file=` 路由（不新增路由、不改连接方式）；会议/观看为次级入口。

分享链接由 `buildShareUrls()` 生成四条：`chat` 为 `#file=<密钥>`（聊天/文件邀请，常驻显示），`push` 为 `#push=<密钥>`（参会链接，只在 push/会议模式显示，`meetingLinkWrap`），`obs` 为 `#view=<密钥>&clean=1`，`view` 为 `#view=<密钥>`；当前信令方式不是 `tracker` 时四者都追加 `&signal=<方式>`。分享链接始终去掉内部的 `?embed=1` 参数，收到链接的人打开的是普通页面而不是 shell 帧。

**多房间 shell（同一标签页）**：普通的 `#file` / `#push` / `#view` 房间由父页面 shell 托管：每个已加入房间在自己的同源 iframe（`…?embed=1#<模式>=<密钥>&signal=…`）里运行完整的单房间引擎，shell 只负责已保存清单、可见性、未读和生命周期。切换房间只切换 iframe 可见性（`shellShowRoom`），**不调用** `leaveCurrentRoom`/`enterMode`，所以后台房间保持连接。外层 URL 用 `history.replaceState` 始终指向可见房间（切换后刷新会重新加入它）；`#view=…&clean=1` 的 OBS 纯净模式仍是直接单房间页面，不进入 shell。`?embed=1` 在顶层打开时是普通引擎页面（隐藏 shell 自己的侧栏等），只有被 shell iframe 承载时才进入隐藏、受限模式。

房间内的会话侧栏在平板及以上宽度（≥721 px）可以收起为窄栏，收起按钮留在栏内，`aria-expanded` 与名称同步更新；移动端的抽屉仍用自己的返回/关闭流程，不受这个开关影响。收起状态存在 `v_donz_si_conversation_collapsed_v1`，刷新后保留。

### 3.2 房间密钥

- 生成：`crypto.getRandomValues` 为每个词取一个 0–255 字节，从 256 词表选 10 个词，用 `-` 连接。词表大小与选择次数决定名义 80 bit 选择熵；这不是密码学认证。
- 归一化（`normalizeRoomToken`，`manual-code.js`）：去首尾空白、转小写、把空白/下划线折叠为 `-`、合并连续 `-`、去掉首尾 `-`。手输、口播、空格分隔与连字符分隔都会落到同一房间。
- 房间密钥只出现在 URL `#hash`、输入框与本机存储派生中；`#hash` 不随 HTTP 请求发送。

### 3.3 房间派生

所有派生都从**归一化后的密钥**出发；改一个字符就是另一个房间。

| 用途 | 输入与算法 | 输出/位置 | 源 |
| --- | --- | --- | --- |
| Tracker `info_hash` | `SHA-1("v-donz-si-v1:" + normalizedRoomId)`，按 WebTorrent 约定用 20 字节 | `computeInfoHash` | `app.js` |
| MQTT/Nostr topic | `SHA-256("v-donz-si/room/" + id)` 作为 IKM，HKDF-SHA-256（空 salt，info `v-donz-si/signal-topic/v1`）取 128 bit，转 hex | `v-donz-si/<32 hex>` | `signaling.js` |
| MQTT/Nostr 信封密钥 | 同一 IKM，HKDF info `v-donz-si/signal-key/v1` 取 128 bit，导入为 AES-GCM 密钥 | 仅内存 | `signaling.js` |
| 手动码房间指纹 | `SHA-1("v-donz-si-v1:" + id)` 的前 4 字节，hex | 码内 `room` 字段 | `manual-code.js` |
| 聊天持久化密钥 | `HKDF` 的 IKM 为 UTF-8 `"v-donz-si/chat-seed/v2:" + id`，salt 为 `"v-donz-si/chat-salt/v2"`，info 为 `"v-donz-si/chat-idb-entry/v3"`，导出 AES-GCM 256 | `state.chatRoomCtx.key` | `app.js` |
| 附件持久化密钥 | 同一 IKM 与 salt，info 为 `"v-donz-si/chat-idb-attachment/v4"`，导出 AES-GCM 256 | `state.chatRoomCtx.attachmentKey` | `app.js` |
| 聊天房间指纹 | `SHA-256("v-donz-si/chat-fp/v3:" + id)` 前 12 字节，hex（24 字符） | IndexedDB 键 `msgs.<fp>` 与由 `<fp>`、附件 id 组成的 `files` 键 | `app.js` |

手动码指纹用于拒绝贴错房间的码（仅防误贴，不做认证）。聊天指纹只用于查找与分区，本身不是机密。

### 3.4 peerId 与确定性裁决

`peerId` 是每个浏览器（同源）稳定不变的 UUID（`v_donz_si_identity_uuid_v1`），不是每个页面会话新生成。首次访问时用浏览器指纹信号混合 `crypto.getRandomValues` 熵生成，并写入 `localStorage`；此后刷新、换房间都复用同一个值。指纹信号只在本地参与生成，从不发送或持久化原文，离开页面的只有这个不透明 UUID。可编辑的显示名称仍是对人可见的聊天 ID 与提及名，UUID 才是用户/对端判别符，在成员列表与对端信息里显示为前 8 个字符的短标签。

- 加密信封（`hello`、`offer`、`answer`、`ice`）与手动码里的 `from`/`to` 携带完整 UUID。
- Tracker 线路仍要求旧式 20 字符 peer_id（`-VD0100-` + 12 字符），由 UUID 可逆映射得到：12 个 base-57 字符恰好装进 UUID 的 72 个有效位，其余位是按 token 派生的确定性填充。Tracker 边界仍严格按该格式校验，收到后能反推回 UUID。非本应用生成的 UUID 仍会得到一个确定但不可逆的别名。
- 旧版 20 字符 peer_id 仍可被读取以保持兼容。

**熵与版本边界**：Tracker 别名只有 12 个 base-57 字符，约 70 bit，因此经 Tracker 路径可区分的身份熵约为 70 bit，而不是 UUID 名义上的 122 bit。UUID 本身在本机是持久的，但同名多标签页、清空站点数据或换浏览器都会得到不同身份。旧版客户端只认 20 字符 peer_id，不携带 UUID；新旧混用时只有经 Tracker 别名可对上的身份才能互认，不能把 UUID 当成跨版本认证。

同一对端需要确定性裁决时，双方按**字典序字符串比较** peerId，结果一致：

- ctrl 就绪后，`state.peerId > session.remotePeerId` 的一方发起 `filePc`；
- 语音连接由较小一方发起（`state.peerId < remotePeerId`）；
- 加密信令的 offer 由较小一方创建（见 4.2）；
- 手动码的发起/应答由人在带外决定，不靠 peerId 裁决。

## 4. 信令路径

`signal=auto` 先启动 MQTT / Nostr；在收到任何可用的同房加密信封前，2,000 毫秒后开始 Tracker 回退。有效信封把加密发现证据续到 30 秒；证据过期且没有已建立的加密会话时，再等 2,000 毫秒才启动 Tracker。已建立的加密协商会话持续抑制 Tracker。实际向 Tracker 公告前再次检查，避免连接刚恢复就把 SDP 发给 Tracker。代价是已通过加密信令连接的房间可能发现不了后来只走 Tracker 的成员。不带 `signal` 的旧链接和显式 Tracker 均直接使用旧的多 Tracker 路径；手动码不参与自动回退。

```mermaid
sequenceDiagram
    participant U as 用户
    participant P as 页面
    participant T as Tracker
    participant E as MQTT/Nostr
    U->>P: 打开房间链接
    P->>P: parseRoomHash + enterShellRoute / enterMode
    alt signal=auto
        P->>E: 订阅加密 topic 并发送 hello
        Note over P,E: 2000 ms 发现窗口
        alt 加密路径发现同房成员
            E-->>P: hello / offer
            Note over P: 抑制 Tracker 公告
        else 窗口内无发现
            P->>T: 公告预收集的 SDP offer
        end
    else signal=tracker 或缺省
        P->>T: 公告预收集的 SDP offer
    else signal=mqtt 或 nostr
        P->>E: 订阅并等待 hello
    else signal=manual
        Note over P: 不连接任何信令服务器
    end
```

### 4.1 Tracker

按 WebTorrent 公共 Tracker 协议用 WSS 工作：

- 发起方等 ICE 收集完成（最长 2.8 秒兜底）后把完整 SDP 一次性 `announce` 到全部在线 Tracker（non-trickle：候选随 SDP 发送）。此后开启摄像头或共享屏幕不会撤销已发布的待处理 offer；后进者应答后，当前采集按普通协商接入现有连接。
- 每 25 秒补发重 announce：把 pending offer 池补足到 2 个并广播最新 2 个，供后进者发现；超过 90 秒未用的 pending offer 会被关闭；已消费的 SDP 不重放。
- 后进者经任一 Tracker 收到对端 offer 后应答；同一对端从多 Tracker 同时到达时先到者胜出，冲突时保留已建立的一条，未建立则按 peerId 字典序裁决并关闭另一条。
- 每节点独立重连：指数退避（2 秒起步、15 秒封顶，另加 0–50% 抖动），单次连接尝试 10 秒超时；连接稳定 ≥8 秒后重置退避阶梯；单节点断开不影响已建立的 P2P 连接。
- SDP 在此路径上按协议明文发送给 Tracker 节点（见第 9 节）。

### 4.2 加密信封 MQTT 与 Nostr

- MQTT / Nostr 的默认节点见 `signaling.js`（当前内置 4 个 MQTT、7 个 Nostr 中继），Tracker 的默认列表在 `app.js`（当前 10 个）；两者都可在本机配置面板修改。
- `hello`、`offer`、`answer` 和 `ice` 用房间派生密钥做 AES-GCM 加密。两种传输上的密封载荷按 **base64url 编码后**的长度限制为 48 KiB，而非允许 48 KiB 明文。按 12 字节 IV + 16 字节 GCM tag 计算，明文上限为 36,836 字节；`seal` 在加密前先按 JSON 文本字节数与编码结果双重检查，`open` 只接受合法 base64url 且长度在 38 字符到 49,152 字符之间的载荷。双方都声明支持时才使用紧凑对象格式，仍可接收旧版字符串信封。发现与去重记录的数量有上限（hello 128 条、已见 offer 400 条）。
- `openSignalSocket` 只负责单节点连接与收发，**自身不重试**；重试与退避由页面侧按与 Tracker 相同的策略驱动（≥8 秒稳定重置、抖动退避），连接尝试的所有权始终在页面侧。MQTT 客户端使用 `clean:true`、MQTT 3.1.1、`reconnectPeriod:0`、连接超时 10 秒、keepalive 30 秒；keepalive 使用窗口原生定时器（`timerVariant: 'native'`），因为 CSP 的 `worker-src 'none'` 禁止 Worker 定时器，而 keepalive 只维持 broker 会话，不接管重连。只有收到唯一一个被授予的订阅（拒绝码 0x80 视为失败）后才报告 ready。发布固定 QoS 0、不保留。
- Nostr 走 NIP-01 临时事件：kind 固定 20000，`t` 标签为派生 topic，`limit:0`；收到 `EOSE` 才算 ready。事件在哈希与 Schnorr 之前先经过有界资格筛选：丢弃自己的中继回显，校验 kind/topic、信封形态、时间偏差窗口以及标签数量与文本长度；通过后再校验规范小写 hex、事件 id 与签名。已验证事件 id 缓存与每 socket 的签名验证预算进一步限制工作量，不合格事件不进入验证。`CLOSED` 针对本订阅时按连接失败处理。每次连接随机生成 secp256k1 密钥，仅用于事件签名，与房间密钥无绑定。
- 发现用确定性的发起方规则：收到 `hello` 后按 peerId 字典序由较小一方为该对端创建带 `offerId` 的 pending 连接并计时失效（30 秒），较大一方只应答；跨节点重复靠去重窗口合并。pending 的 offer 在到期前不重放陈旧 SDP，到期后新的 `hello` 可重建。
- 加密路径的 offer 提前建好 sendrecv 音视频槽位，后续开/关摄像头是轨道替换而非重新协商。
- 加密路径的在线证据有 30 秒新鲜度窗口（`ENCRYPTED_PRESENCE_FRESH_MS`）；hello 以 25 秒节奏重发，保留 25 秒的存在回放窗口。

**Trickle ICE（仅加密信封路径）**：当且仅当两端都在 `hello` 里声明支持（`sup: 'ti'`）时，初始 SDP 去掉候选行、改由后续加密 `ice` 封包携带累计候选快照分批送达，完整 SDP 握手则保持原样不变。候选以 100 毫秒合并窗口发送，累计上限 64 条，单条候选 SDP 属性上限 2,048 字符，整包候选预算约 34,000 字符。任一端是旧版本（未声明）时，双方都回落到随 SDP 发全部候选。Tracker、手动码与 `filePc` 不走这条：它们各自用完整 SDP 或经 ctrl 通道逐条转发候选。Trickle 只改变候选投递时机，ICE 服务器不变。

### 4.3 手动码

- 不连接任何信令服务器。用真实 `localDescription` 生成 offer/answer，ICE 等待最长 12 秒。只发布或应用含可用 ICE 目的地址的 SDP（仅有主动发起连接的 TCP 候选不算）；收集超时但已有可用地址时标记「部分候选」。本地没有可用地址时关闭本次连接、不发码，提示重试；应答方可以重新应用原邀请。重置会取消未完成的收集。
- SDP 经 `deflate-raw` 压缩后封装为 `VD1:` 文本码（版本 + 标志 + CRC32 + Base64），含房间指纹、双方 peerId 与 `offerId`；压缩前后载荷上限 128 KiB。解码端先查前缀、base64 长度、magic/版本、CRC 与解压后大小，再用 fatal UTF-8 解析 JSON 并校验 `v === 1`。
- 一次只保留一个未决邀请（新邀请替换并关闭旧的）；贴错房间、贴错目标、重复应用、损坏或超限都会明确报错并保留原邀请。损坏与超限是不同反馈：CRC 不符、base64 余数/字母表错误、CRC 有效但 deflate 无法解压等畸形码归为「已损坏」，提示对方重发；只有真正超过编码或解压后上限时才显示「码超出大小上限」，不会把畸形码误报为过大。生成应答码、显示二维码和手动选中文本都不启动计时。应答方仅在点「复制应答码」时启动 15 秒看门狗；发起方在成功应用应答码后启动同一个看门狗。双方无需依赖复制按钮就能直连。控制通道打开或会话被清理时取消该定时器。控制通道首次打开前，ICE 或连接状态变成 `failed` / `disconnected` 时，双方都取消本轮计时、不回收会话；终态 `closed` 仍回收。同一计时期间重复点复制不会延长时限；超时回收后再次复制不能恢复，需要重新走一次邀请/应答流程。
- 装得下（≤2953 字节）时用 `signalQrDataUrl` 在本地生成二维码（纠错级别 L，4 倍模块、4 模块边距），纯文本与二维码等价。码体积随候选数量变化，不承诺固定长度。
- QR 与文本通过带外信道传递 SDP，初始连接仍需可用的直连路径。手动模式已连通的共同成员可提供桥接，无 TURN 时仍不保证所有网络可达。

```mermaid
sequenceDiagram
    participant A as 发起方
    participant B as 应答方
    A->>A: 生成邀请码 offer（不自动计时）
    A-->>B: 带外发送邀请码
    B->>B: 应用邀请码，生成应答码
    B-->>A: 带外回传应答码
    A->>A: 应用应答码，启动 15 秒交接计时
    B->>B: 点「复制应答码」，启动 15 秒交接计时
    alt ctrl 通道在时限内打开
        A-->>B: DTLS/SCTP 直连
        A->>A: 取消计时
        B->>B: 取消计时
    else 超时且未收到终态 closed
        Note over A,B: 报失败并清理这条会话；有其他已连成员时只提示，否则弹诊断浮层（第 5 节）
    end
```

### 4.4 节点配置面板

顶栏「信令节点」在首页与房间内共用同一面板，三组（Tracker / MQTT / Nostr）各一个多行输入（每行一个 `wss://`，`ws://` 仅本地测试）、逐组保存：非法行使整组拒绝并标行号，重复地址按首次出现去重，至少保留一个有效节点；「恢复默认」移除该组本机覆盖、回到代码内置列表。编辑/保存只写本浏览器 `localStorage`（键：`v_donz_si_trackers_v2`、`v_donz_si_mqtt_v1`、`v_donz_si_nostr_v1`），不改当前连接；房间内点「应用已保存节点」才按现行模式重新寻址：只清理未完成的握手，已建立的 P2P 会话及其媒体、聊天、文件与语音工作保留（它们改用新的信令运行身份，但房间纪元不变），完整重连才会递增房间纪元并拆除全部对端。节点只参与握手，面板不改变媒体路径。载入时还会用 `isUsableStoredEndpoint` 复核存量条目，被篡改的存储无法把信令降级为明文。

### 4.5 信令模块契约

`signaling.js` 的对外接口只有四项，`app.js` 不复制其中的默认节点列表：

| 导出 | 输入 | 输出/行为 |
| --- | --- | --- |
| `SIGNAL_ENDPOINTS` | — | `{ mqtt: string[], nostr: string[] }`，公共默认值，无可用性承诺。 |
| `openSignalSocket(method, opts)` | `method` 为 `mqtt` 或 `nostr`；`{url, topic, onReady, onMessage, onClose}` | 同步返回 `{send(payloadString): boolean, close()}`；`send` 在未 ready/未连接时返回 false，绝不排队。 |
| `createSignalRoom(normalizedRoomId)` | 归一化房间令牌 | 返回 `{topic, seal(value): Promise<string>, open(payloadString): Promise<value>}`；topic 与 AES-GCM 密钥由 3.3 的 HKDF 派生。 |
| `signalQrDataUrl(text)` | 要编码的文本 | 返回 PNG data URL；超过 2,953 UTF-8 字节直接拒绝。 |

模块内部用惰性 import 加载 `vendor/mqtt.esm.js` 与 `vendor/noble/*`；失败的 import 不永久缓存，下一次调用可重试。所有回调异常被隔离，不会杀死 socket。

## 5. Peer 与会话模型

- **一对端一会话**。`mediaPc` 承载音视频与一条 `ctrl` JSON 控制通道。设备自报、画质请求、文件元信息、文件通道协商、聊天和语音协商都走这条通道。`filePc` 独立承载文件。语音按需在每个成员对上建立独立的音频连接。这些连接的 ICE 服务器相同。
- **ICE 服务器（全部路径共用）**。三条公共 STUN：`stun.l.google.com:19302`、`stun1.l.google.com:19302`、`stun.cloudflare.com:3478`。**没有 TURN**。常规信令的媒体 PC 使用 `iceCandidatePoolSize: 4` 加快冷启动；手动码的邀请与应答按本次交换收集，不预分配候选。`filePc` 与语音 PC 的池大小同为 0。`filePc` 在设置远端描述前经 ctrl 逐条转发候选；语音连接同样经对应成员的 `ctrl` 通道交换协商信息。
- **传输加密**。媒体 PC、每对端的文件 PC 与语音 PC 都使用 `PC_SECURITY_OPTIONS` 构造，选项包含最大捆绑与严格复用策略。应用不限制候选类型。WebRTC 没有明文模式。媒体恒为 DTLS-SRTP。数据通道恒为建立在 DTLS 之上的 SCTP。DTLS 握手不成功就没有任何媒体、聊天、语音或文件字节流动。这只保证被动窃听下的机密性。它不保证对端身份。身份边界见第 9 节。

### 5.1 连接构成

| 连接 | 建立者 | 承载 | 候选池 | 备注 |
| --- | --- | --- | --- | --- |
| `mediaPc` | 信令 offer 的发起方；手动码由邀请方 | 音视频 + 一条 `ctrl` DataChannel | 常规 4，手动 0 | 加密路径预建 sendrecv 槽位；旧 Tracker SDP 在 ctrl 打开后按需 `renegotiate-*`。 |
| `filePc` | ctrl 就绪后 peerId 较大的一方 | 4 条有序二进制 DataChannel（`file-0`…`file-3`） | 0 | 协商经 ctrl 的 `file-pc-offer` / `file-pc-answer` / `file-pc-ice`；候选排队上限 64。 |
| `voicePc` | 双方都加入语音后由 peerId 较小的一方 | 单向/双向音频 | 0 | 协商经 ctrl 的 `voice-offer` / `voice-answer`；使用完整 SDP。 |

**就绪后的动作**：媒体连接进入已连接状态后应用发送端参数并渲染宫格。`ctrl` 就绪后按 peerId 字典序由较大一方发起 `filePc` 并行开启 4 条文件通道。同一握手中发送聊天能力与当前语音状态。已经加入语音的一方随即为新成员对建立语音连接。

### 成员桥接

`PeerBridge` 通过已打开的直连 `ctrl` 交换桥接能力与直接邻居信息。双方直连未建立时，按成员身份确定发起方，并选择共同邻居。桥接协商走已有成员连接，不依赖公共信令再次投递。

端点仍持有真实 `RTCPeerConnection`，逻辑身份保持为远端成员。中间成员为主媒体、文件和语音分别持有两腿原生连接，转发媒体轨道和数据通道，代换各腿 SDP 与候选。文件使用独立二进制通道，聊天校验、回执、文件接受与组装确认继续由最终接收者处理。成员列表与诊断明确标注桥接路径，地址及 RTT 仅描述本地到桥接者这一跳。

路径最多经过一名中间成员，不使用递归转发。路由、候选和发送缓冲均设上限。已连接的直连 PC 即使控制通道尚未打开，也优先于迟到的桥接邀请和就绪消息；通知中间成员终止竞争路由，不替换直连。离房销毁房间内桥接实例，迟到异步回调不得创建新房间的连接。桥接中断会关闭对应会话及进行中的传输，有替代共同成员时重新发现并建立新路径。

桥接两端在 `chat-hello` 声明 `directProbe: 1` 后，由 UUID 较大的一端通过桥接 `ctrl` 发送 `direct-probe`，按 `attemptId` 配对主连接和文件连接的 SDP。探测受会话身份、连接上限、15 秒期限和退避限制；不替换工作中的桥接，也不提前发送媒体。双端四条文件通道及新控制通道均打开后，在新有序通道上完成 `ready → switch → accepted`，空闲时才切换。应答方保留旧控制连接，直到发起方确认接管并通过中间成员释放旧路由，超时也会清理。旧版成员或不可直连的网络继续使用桥接。

每一跳使用 WebRTC 的 DTLS-SRTP / DTLS-SCTP。桥接者终止两条连接的加密，能够访问转发内容，不能将其称作跨桥接者的端到端加密。两人房间或无法连接任何成员的用户仍无法依靠此机制连通，无 TURN 的边界不变。

### 5.2 ctrl 帧协议

`ctrl` 只发 JSON 文本；单帧上限 262144 个 UTF-16 码元，SDP 字符串上限 131072 个。`bridge-route-signal` 使用嵌套 SDP 描述或 ICE 候选。未知类型、非法版本、错误方向的管理帧不进入业务处理。完整字段和版本要求见 [v1 协议](./PROTOCOL.md)，主要消息如下：

| 类别 | 帧 | 方向/含义 |
| --- | --- | --- |
| 存活 | `dc-ping` / `dc-pong` | 每 4 秒 ping；对端只回 pong；约 12 秒无 pong 判死。 |
| 旧版重协商 | `renegotiate-offer` / `renegotiate-answer` | 仅 Tracker 等非预建槽位的旧式会话，串行队列避免 glare。 |
| 文件 PC | `file-pc-offer` / `file-pc-answer` / `file-pc-ice` / `file-pc-reinit` | `offer`/`answer` 带 SDP；answer 可带 `sup:'fa1'`。`file-pc-reinit` 无载荷，应答方请确定性发起方重建文件连接。 |
| 文件 | `file-meta` / `file-accept` / `file-reject` / `file-done` / `file-done-ack` / `file-abort` | 元信息含 `seq,size,totalChunks,name,mime`，聊天附件另带 `chat:true`、可选 `hist:true`、`aid`、`caption`、`senderName`、`ts`。所有回复按 `seq` 对应。 |
| 会话 | `peer-leave` | 主动离开；收到即清理该会话，不等 ICE 宽限期。 |
| 采集 | `media-state` | `active` 为布尔值，明确停止后移除对应画面；不把短暂 RTP 静音当成停播。 |
| 聊天扩展 | `chat-edit`、`chat-reaction`、`chat-typing`、`chat-sync-cancel`、`chat-sync-cancel-ack` | 编辑、反应、输入提示与取消历史同步。 |
| 桥接 | `bridge-cap`、`bridge-route-*` | 仅在直连上协商一跳路径。 |
| 身份 | `display-name`、`display-name-request`、`display-name-ack` | 名称同步与缺失重试（1.5 秒 × 最多 8 次）。 |
| 设备信息 | `device-info`、`device-info-request`、`device-info-ack` | 发受控的 OS/浏览器/应用枚举、能力位与经控制字符清理、最长 200 字符的 UA；不发 IP 或设备 ID。 |
| 聊天 | `chat-hello`、`chat-message`、`chat-delivery-ack`、`chat-read-ack`、`chat-read-request`、`chat-sync-request`、`chat-sync-offer`、`chat-sync-pull`、`chat-history` | `chat-hello` 声明聊天和回执补发能力，可带语音能力与语音状态；两种 `{type,v:1,id}` 回执只用于实时文字，是纯控制帧（不产生记录、徽标或未读分界）；其余见第 8 节。 |
| 语音 | `voice-state`、`voice-offer`、`voice-answer`、`voice-stop` | `voice-state` 为 `off`、`live` 或 `muted`；`voice-ice` 当前被忽略（语音用完整 SDP）；`voice-stop` 立即拆除该对语音。 |
| 观看端画质 | `viewer-quality-request` / `viewer-quality-result` | 请求带 `requestId` 与白名单值；结果带 `applied`、`pending`、`unsupported`、`rejected` 或 `partial`。 |

会议/文件界面的「接收方」监控与视频瓦片 `title` 会显示从 `getStats()` 的 candidate-pair 得到的本地/远端 `IP:port` 和经清洗的 UA（列表内截断到 40 字符，`title` 显示全文）；这些 IP 不是 `device-info` 帧的字段，`device-info` 只带 OS/浏览器/应用枚举、能力位与 UA。

### 5.3 生命周期、计时器与所有权的实现约束

- **两个身份：信令 run 与房间纪元**：`enterMode` 递增 `state.runId` 与 `state.roomEpoch`，并快照 `runRoomToken = state.roomId`。信令链（socket、握手、通告）用 run 守卫；与 PeerConnection 绑定的异步链（文件发送与回放、统计循环、语音加入、附件读取）用 `roomEpoch` 与房间身份守卫。聊天历史加载用独立的加载令牌和房间身份守卫，同房间重连不取消加载。`leaveCurrentRoom` 同时递增两者，使旧回调失效。房间内「应用已保存节点」等保留已建立会话的重寻址只递增 run、不改房间纪元，因此已接入对端的在途工作继续有效；完整重连递增两者。
- **状态所有权**：`state.peers` 是唯一的在线会话表；`session` 对象持有 pc、dc、文件/语音子连接与计时器。重新绑定（rebind）会把新对象放进 `state.peers`，旧对象的迟到帧只有在其通道仍是唯一可用通道时才被「收养」到新对象；否则丢弃。延时清理只允许删除它捕获的那个 session 对象，不能按 peerId 误删新会话。
- **时长表**（均为代码常量，不是浏览器承诺）：

| 常量 | 值 | 作用 |
| --- | --- | --- |
| `ICE_GATHER_TIMEOUT_MS` | 2,800 ms | 常规 SDP 等待候选收集的兜底。 |
| `MANUAL_ICE_GATHER_TIMEOUT_MS` | 12,000 ms | 手动码等待候选；超时有可用地址则标记部分候选，否则不发码。 |
| `P2P_CONNECT_TIMEOUT_MS` | 15,000 ms | 绑定后的 ICE/握手看门狗；手动码由交接动作启动。 |
| `ICE_DISCONNECT_GRACE_MS` | 12,000 ms | 持续 `disconnected`/`failed` 的回收宽限。 |
| `CTRL_PING_INTERVAL_MS` | 4,000 ms | ctrl 心跳间隔。 |
| `PING_GRACE_MS` | 12,000 ms | 无 pong 的判死窗口（约两轮）。 |
| `DISCOVERY_TIMEOUT_MS` | 20,000 ms | 「还没找到对端」的提示时限，与 ICE 看门狗独立。 |
| `TRACKER_CONNECT_TIMEOUT_MS` | 10,000 ms | 单次 Tracker WS 连接超时。 |
| `TRACKER_RETRY_BASE_MS` / `TRACKER_RETRY_MAX_MS` | 2,000 / 15,000 ms | 指数退避；另加 0–50% 抖动。 |
| `TRACKER_STABLE_MS` | 8,000 ms | 稳定连接后重置退避。 |
| `AUTO_FALLBACK_MS` | 2,000 ms | 无新鲜加密证据时启动 Tracker 前的延迟；证据本身在 30 秒内视为新鲜。 |
| `HELLO_TTL_MS` | 25,000 ms | 加密信令 hello 去重/存在窗口。 |
| `SIGNAL_OFFER_TTL_MS` | 30,000 ms | 加密路径 pending offer 失效。 |
| `FILE_ACCEPT_TIMEOUT_MS` / `FILE_DONE_TIMEOUT_MS` | 5,000 / 30,000 ms | 等待接收方接受 / 等待组装确认。 |

- **失败判定时限（互不冒充）**：
  - 寻址发现提示：进入房间约 20 秒仍未发现对端时，按路径给出原因（无在线节点 / 无同房间对端），并继续寻址（连同节点重连退避）。
  - 建连超时：常规信令在绑定会话时开始 15 秒 ICE 看门狗，ICE `failed` 也会报告失败。手动码按上文的交接动作开始 15 秒计时，以控制通道打开为准；未开始计时时，控制通道在首次打开前关闭不会回收会话；计时期间提前关闭控制通道会报告失败。失败时，若房内还有已连对端，只提示并清理这条会话，其余不受影响；否则弹出诊断浮层（ICE/信令状态 + 本地候选类型如 `host`/`srflx`）。
  - 对端无通知死亡（如直接杀进程、断电）的回收：ICE 或 `connectionState` 持续断开 12 秒即回收；已建立的 `ctrl` 通道意外关闭则直接清理。即便没有状态回调，控制通道也每约 4 秒发送 `dc-ping`，对端仅回 `dc-pong`。正常调度时，从上次回复（首次探测前没有回复时从首次探测）起超过 12 秒未获回复即回收。若上轮已获回复而本页暂停调度，恢复后先探测，不把没能发出探测的额外停顿算作对端失联；已有未回复的探测不会因后续发送延长截止时间。统计循环每约 1 秒独立检查超时、补装丢失的心跳计时器，并回收超过初始绑定时限还未打开控制通道的常规会话。
  - 已建立连接意外失败后的补发现：同房间的故障合并为一次延迟 600–1000 ms 的补发，复用可用的 MQTT/Nostr hello 或当前 Tracker announce；已有新绑定或待处理 offer 的成员跳过。清除丢失成员的 hello 接收去重，仍缺失时在 15.5 秒后最多补一次。正常状态无额外轮询；手动码、正常退出及普通清理不触发。停止信令时取消全部恢复定时器，异步发送仍受运行身份和房间守卫约束。健康成员之间的连接不重建。
- **连接预算**：本机最多持有 16 个基础 PeerConnection；Tracker 预生成和待应答的连接、加密信令及手动码待完成的连接都占位，因此不是「保证 17 人入房」。每位已接入的对端另可有一条文件连接和一条语音连接。`filePc` 在设置远端描述前最多排队 64 个候选；Trickle 加密信令同样以 64 个累计候选为上限。
- **离开/切房**：先通知旧对端，并立即从本机成员表和界面移除旧会话，清空排队发送、临时下载链接和房间状态。旧连接仅为已排队的网络数据保留有限的排空时间；之后关闭，不等它排空才允许进入新房间。延迟回调不能更新新房间，连同名对端也不会被旧会话的清理误删。

```mermaid
sequenceDiagram
    participant A as 发起方 A
    participant B as 对端 B
    A->>B: SDP offer（Tracker 完整 SDP 或加密信封）
    B->>A: SDP answer
    Note over A,B: DTLS 握手，媒体与 ctrl 同时就绪
    A->>B: ctrl: device-info / display-name / chat-hello / voice-state
    alt A 的 peerId 大于 B
        A->>B: ctrl: file-pc-offer
        B->>A: ctrl: file-pc-answer
        Note over A,B: 4 条 file 通道打开
    end
    loop 每 4 秒
        A->>B: dc-ping
        B->>A: dc-pong
    end
    Note over A,B: 任一侧持续 12 秒无 pong / ICE 断开 → 清理该会话
```

## 6. 媒体与画质控制

### 6.1 采集

- 分辨率/帧率是请求目标（`ideal` 约束），实际值以 `track.getSettings()` 回读为准并显示；支持时用 `applyConstraints()` 原地调整当前摄像头/屏幕轨道，不重建流。
- 屏幕共享自动把「画面优化」切到 `detail`、摄像头切到 `motion`（`contentHint`）；编码偏好（自动/AV1/VP9/H.264）通过 `setCodecPreferences` 在协商时设置，**不是热切换**，下次协商/轨道接续时生效。
- 摄像头镜像只对本机预览元素应用 CSS 水平翻转，不改变发送给对端的 `MediaStreamTrack`；屏幕共享不应用该效果。

### 6.2 协商与发送上限

- SDP 协商期对 video 段注入固定上限：`b=AS/TIAS` 与 `x-google-max-bitrate` 均为最高档 50 Mbps（含 start/min 提示值，不随 UI 实时变化）；这样 UI 之后调高上限无需重协商。
- `RTCRtpSender.setParameters` 才是运行中的发送上限（UI 选项 4/10/20[默认]/35/50 Mbps），写参数按 sender 串行化（`getParameters` 有 transaction ID）；视频写 `maxBitrate/maxFramerate/scaleResolutionDownBy` + `degradationPreference: maintain-resolution`。码率与帧率上限调整不需要断线；分辨率请求受源尺寸限制、不会放大。
- **Pro Audio 模式**（默认开启，UI 可关）：开时采集禁用回声消除/降噪/自动增益、请求双声道 48 kHz；SDP 的 Opus `fmtp` 追加 `stereo=1;sprop-stereo=1;maxaveragebitrate=510000;cbr=1;useinbandfec=1`，发送端音频上限同样固定 510 kbps。关时采集恢复三项处理，音频参数写入跳过。

### 6.3 观看端按来源请求上限

观看端可为每个视频对端单设「分辨率上限 × 码率上限」，经该连接的 `ctrl` 通道以 `viewer-quality-request` 下发（`viewer-quality-v1` 能力位由推流/文件模式自报；无能力位且已收到设备信息而未声明时显示不支持）。

- 推流端只接收白名单内的分辨率（3840×2160、2560×1440、1920×1080、1280×720、854×480）与码率（1/2/4/10/20/35/50 Mbps 或 auto），按连接独立存储，实际生效上限为 `min(推流端自身上限, 观看端请求上限)`，分辨率以 `scaleResolutionDownBy` 实现（≥1，不放大）。
- 「跟随推流端」（auto）时恢复源分辨率与推流端上限。
- 结果经 `viewer-quality-result` 回报（`applied/pending/unsupported/rejected/partial`），观看端 5 秒无响应显示无响应状态。旧版对端无法按此协议请求，界面明确显示而不是悄悄无效。

## 7. 文件传输

`filePc` 与 `mediaPc` 分开。它隔离文件突发与视频拥塞控制。文件通道在 `ctrl` 就绪后用该通道协商。所以文件 PC 的候选池为 0。

文件连接硬失败时（`failed`、`closed` 或全部已知通道关闭），应答方每个损坏代次最多发一次 `file-pc-reinit`。确定性发起方随后用带 `sup:'fa1'` 的新 `file-pc-offer` 与 `file-pc-answer` 重建。单独的 `disconnected` 不触发恢复。若只有一侧先看到通道关闭，一个 800 毫秒宽限期让关闭事件传播后再行动。恢复守卫在替换通道打开或会话拆除时清除。旧的部分传输结算为 Failed 且从不重发。恢复后的文件选择、拖放与聊天附件都使用替换通道。

对用户而言，恢复是同一会话内的有界重建：旧的进行中发送与接收在原通道上以 Failed 结算（同一行、无下载、之后也不会变成 Done），不会被移植到替换通道；恢复完成后，用户可以重新选择并发送，新的普通文件与聊天附件在替换通道上按原字节与哈希送达。每个损坏代次最多一次恢复尝试，不会形成重试风暴。

### 7.1 线上格式

| 层 | 格式 | 参数 |
| --- | --- | --- |
| 传输 | 4 条 SCTP DataChannel，`ordered: true` | 名字 `file-0`…`file-3`；每条通道内有序，跨通道可乱序。 |
| 分片头 | 8 字节小端 | `uint32 fileSeq`（1–0xffffffff） + `uint32 chunkIdx`（从 0 开始）。 |
| 分片负载 | 原始字节 | 每片最多 64 KiB；最后一片按文件大小截短，零字节文件没有分片。 |
| 几何 | `totalChunks === ceil(size / 65536)` | 单文件 `size ≤ 512 MiB`；接收端在分配数组前校验。 |
| 背压 | 每通道 `bufferedAmount` | 超过 1 MiB 暂停，降到 256 KiB 以下继续；40 ms 轮询 + `bufferedamountlow`，到期/关闭/取消都返回失败。 |
| 文件名 | 发送端提供的 basename | 丢弃路径、控制字符与 bidi 覆盖/隔离符，折叠纯点串，最多 255 个码点，去尾部点。纯点名（`.`、`..`、`...`）不是可用 basename，发送端在任何传输行或 `file-meta` 存在前本地拒绝并提示文件名无效，对端不会收到；`.env` 不是纯点串，沿用既有归一化（前导点丢弃、折叠点串）后作为 `env` 传输。 |
| MIME | 小写、≤128 字符 | 必须匹配 `type/subtype` 的受限字符集，否则回退 `application/octet-stream`。 |

### 7.2 通道与分片

每个文件会话使用 4 条有序二进制通道。每片负载 64 KiB，前面加 8 字节小端头。接收端按片序号直写预分配数组，因此容许跨通道乱序，通道内保持有序。接收端保留原始帧缓冲区，并以零拷贝视图指向 payload；载荷本身不复制。

### 7.3 队列与每位收件人一份会话

同一时刻最多发送两个文件。其余文件留在发送队列中等待。每个文件开始发送时固定一份收件人名单。名单之后的加入者不参加这一次发送。没有可发送收件人时，这次发送直接失败。

每位收件人有独立的文件会话和四条通道。各会话共用单通道缓冲上限。某条通道不可用时，只结束该收件人这一份。每个收件人有独立的发送游标：较慢的收件人不会阻塞其他收件人；分片通过一个有界共享缓存复用，缓存淘汰后落后收件人只重读该分片，不会为每人保留整文件副本。进度条按分片计一次（无论几个收件人收到），界面进度按动画帧合并刷新；全部收件人结束后再写入发送行的结果。发送方收到某位合格收件人的组装确认后，该收件人之后的文件通道关闭不再判它失败，其他收件人仍在发送时同样如此。

聊天附件卡片和传输列表同步刷新，显示已传字节、总量和平均速度。发送百分比按首次成功写入数据通道的分片累计，接收百分比按实际收到的分片累计。写完不等于对端组装完毕：等待收件人确认时单独显示「等待确认」，历史卡片尚未收到文件时显示「等待文件」。

### 7.4 新版回执 `fa1`

接收方回复接受后，发送方才发送文件正文。接受回复最多等待 5 秒。接收方组装完成后回复确认。确认最多等待 30 秒，计时从发送完成消息时开始。两种超时都只结束对应的那一份。明确拒绝按同样方式只结束这一份。

发送端为每个 `(session, seq)` 建一条 receipt，阶段为 `accept` 或 `done`，并缓存提前到达的接受/确认；`file-done-ack` 只有在同一有序 ctrl 通道上先收到过 `file-accept` 才生效（新版发送方在接受前没有发过任何正文，合法接收方的确认必然晚于接受）。零字节文件仍走 `file-meta` → `file-accept` → `file-done` → `file-done-ack`，没有分片。

```mermaid
sequenceDiagram
    participant S as 发送方
    participant R as 接收方
    S->>R: ctrl file-meta seq size totalChunks name mime
    alt 元数据有效且有配额
        R->>S: ctrl file-accept seq
        loop 4 条 file 通道并行
            S->>R: 8B 头 + ≤64 KiB 负载
        end
        S->>R: ctrl file-done seq
        R->>R: 组装 Blob / 持久化历史附件
        R->>S: ctrl file-done-ack seq
    else 几何非法、重名、超配额或聊天能力不符
        R->>S: ctrl file-reject seq
    end
    Note over S,R: 接受 5 秒、确认 30 秒；超时或 file-abort 只结束这一份
```

### 7.5 旧版本回退

未声明 `fa1` 的对端不等待接受与确认。发送方沿用原有提交方式。能力不一致时不会冒充新版本对端。聊天附件走同一条文件路径；只有声明了 `chat-v1` 的在线成员才会成为聊天附件收件人，旧版对端既不会收到聊天附件，也不会让一次发送被误判为失败。

### 7.6 收齐不等于保存到设备

零字节文件由完成消息结束。普通文件收齐后在当前页传输行点下载；在离开前可对同一 URL 重复下载，离开房间时撤销全部接收 Blob URL 并清空传输行。

聊天附件不自动下载：本页刚组装完成的入站卡片直接用它当前的 Blob URL 下载；刷新或重新进房后恢复的卡片才按需从持久存储读取、解密并生成一次性 URL；发送方在至少一位收件人确认收齐时保留的本机副本同样按需读取。下载后立即撤销一次性 URL，保留期内字节仍在时可再次下载。二者都不会自动触发浏览器下载。回执只确认组装完成，不确认用户已保存。

### 7.7 接收上限与历史回放的特殊路径

分配接收分片数组前校验元数据。单文件上限 512 MiB；当前房间保留的接收记录最多 64 条、合计最多 512 MiB。离开房间后撤销临时链接、释放缓存。这些是接收限制，不是第 8 节的跨房间持久存储限额。

普通文件、实时聊天附件与历史回放的进行中接收超过 30 秒没有新的有效分片或初始进展时，释放已缓冲分片与接收配额并保留失败行。单条通道关闭本身不构成丢片证据。已有的 ctrl `file-abort` 或断连仍会更快结算。零字节传输等待 ctrl `file-done` 结束，若该消息始终不到，则按同一条 30 秒不活动规则超时。

历史回放接收先持久化字节再回复完成 ACK；已挂到卡片的完成行会在 ACK 前同步释放其 Blob 与传输行，未挂上卡片的持久行仍计入 64 条 / 512 MiB 配额，不能借持久化绕过限制。回放发送端使用同一 `file-meta`/`file-accept`/`file-done` 路径，但 meta 带 `hist:true` 与持久 `aid`，且是单收件人会话。

## 8. 房间聊天与成员语音

文字消息按纯文本显示，最多 2000 个码点。新成员通过 `ctrl` 请求历史：先收集 3 秒报价（必要时只延长一次），在未试过的在线来源中按 peerId 字典序选最小者；记录分批回放（每批最多 12 KiB / 50 条），附件字节单独走文件通道。回放按持久标识去重，不再次广播。当前来源断开时可以改试其他在线来源，总共最多 3 次尝试；最终未取得字节的附件不能下载。

### 8.1 记录与实时消息

运行时记录由 `buildChatRecord` 生成：

| 字段 | 含义 |
| --- | --- |
| `id` | `c_` + 20 位随机串；发送端的记录标识。 |
| `from` / `fromShort` | 发送者 peerId（UUID）与其前 8 位短标签；旧式 20 字符 id 仍取末 5 位。 |
| `name` | 发送时清洗后的显示名称，≤24 码点。 |
| `text` | 纯文本，≤2000 码点；附件卡片可为说明文字。 |
| `ts` | 毫秒时间戳。 |
| `kind` | `text` 或 `file`。 |
| `file` | 附件元信息；持久附件标识在 `file.aid`。 |
| `mine` / `read` | 只用于本机渲染。 |

实时 `chat-message` 的接收校验很窄：`v === 1`、`kind === 'text'`、`id` 为 1–80 字符、`from` 必须等于该连接的 `remotePeerId`、`text` ≤2000 码点、`name` ≤24 码点、`ts` 为正安全整数；不满足就丢弃。发送方只向 ctrl 已打开的会话扇出，不等待应用层回执；`sentTo === 0` 时界面提示无对端。`chat-message` 只发文字；实时附件卡片由 `file-meta` 描述，字节走独立文件通道。

自己的实时文字显示三种状态：`sent`（✓ 已发送）表示至少一个在线对端发送成功，`delivered`（✓✓ 已送达）表示至少一人确认收到，`read`（✓✓ 已读 n/N）表示 N 位原收件人中已有 n 位回了 `chat-read-ack`。接收端仅在文字进入当前可见会话的视口或用户明确标为已读时向原发送者回报。离线发送、附件和无回执的旧记录没有标记；历史回放不触发回执。

发送方按当前房间连接及原收件人列表校验回执，成员身份来自连接。每位成员仅计一次，已读隐含送达，迟到的送达回执不能降级。发送方加密保存待确认成员、收件人总数、已读成员及本机收到回执的时间；接收方加密保存实时文字的未读/已读状态。历史同步只发送消息内容及相关元数据，不传播这些字段。

重连或连接恢复后，双方本机历史加载完毕才通过 `chat-hello` 声明 `readSync:1`。发送方只向仍欠回执的原收件人发送 `chat-read-request {v:1,ids}`（每次最多 200 条），不广播名单。接收方仅对原发送人请求的、自己实际读过的实时文字补回 `chat-read-ack`。本机尚未阅读的消息仍需进入视口或手动标为已读；断线期间也能记录阅读。旧端无此能力时仍沿用实时回执。

增强控件共用同一套暖纸/夜间 token，触控目标 ≥36×36，焦点环来自全局 `:focus-visible` 规则，动画在 `prefers-reduced-motion` 下关闭：

| DOM 契约 | 含义 |
| --- | --- |
| `.chat-msg .chat-reactions > button.chat-reaction[data-emoji][data-count]` | 每条消息的回应汇总；`.mine` 表示自己回过；没有回应时容器隐藏。 |
| `.chat-head button.chat-react-btn[data-chat-react=id]` | 打开表情选择器；与回复/删除一样在悬停或键盘焦点时淡入（仅精确指针），触控下始终可见。 |
| `div.chat-emoji-picker > button.chat-emoji-option[data-emoji]` | 固定定位的表情面板，不挤占消息布局。 |
| `span.chat-edited[data-i18n-title=chat.edited]` | 已编辑标记，随记录持久化并可在刷新后恢复。 |
| `div#chatPinnedBanner.chat-pinned-banner(.hidden)`（`.chat-pinned-text`、`#chatUnpinBtn`），`.chat-msg.chat-pinned` | 置顶条只在本机，不广播给对端。 |
| `div#chatTypingIndicator.chat-typing(.hidden)` | 对端正在输入时的即时提示，停止输入后隐藏。 |
| `#chatContextMenu [data-chat-action]` | 在原有 reply/copy/delete 之外新增 `edit`、`pin`、`react`。 |

### 8.2 历史回放协议

回放是「请求者拉、单个捐赠者推」的有界协议，不是广播：

| 帧 | 方向 | 关键字段/语义 |
| --- | --- | --- |
| `chat-sync-request` | 请求者 → 所有 ctrl 已打开的成员 | `v:1`、`rid`（32 字符）、`known`（已有记录 id）、`knownAids`（本地持有、正在接收/写入或已排除的附件 id）、可选 `wantAids`（缺失字节的补取目标，含首次请求）；只有声明聊天能力的成员会响应。 |
| `chat-sync-offer` | 捐赠者 → 请求者 | `rid`、`count`；`0` 表示本轮明确没有可提供内容，不作为本轮拉取候选。 |
| `chat-sync-pull` | 请求者 → 选中的捐赠者 | 与 request 相同的游标；同一个 `rid` 只允许一个在途回放。 |
| `chat-history` | 捐赠者 → 请求者 | `rid`、`batch`（记录数组，≤50 条且 ≤12 KiB）、`done`；全部附件发完后另发空 batch + `done:true`。 |

- **选源**：请求者对每个 ctrl 已打开的成员发一次请求，收集 3,000 ms 报价；已有正报价且仍有在线、未试过、既没报价也没明确回 0 的成员时，只延长一个窗口（总计 ≤2×3,000 ms），然后按 peerId 字典序取最小的未试候选。明确回 0 是本轮空报价，未回应不等于空报价，已掉线的正报价提供者不能拉取。三者均可能随落盘或重连变化；无可用正报价时结束本轮，若仍有预算则重新请求，总共最多 3 轮（含首次），全空房也遵守此上限，用尽后显示「无历史」。
- **游标**：`known` 是请求者已接受的记录 id 与本机删除标记的并集。构造 `knownAids` 与下载共用持久字节存在性检查，不把保留卡片当作字节副本；本页仍可用的文件、正在接收或尚未完成的写入也占有该 aid，避免重复补取。已淘汰、失败或仅等回放字节的附件列入首次 request 及 pull 的 `wantAids`，让捐赠者即使看到相同记录 id 也要补字节；同时仍可接收其他未知历史。补取按 aid 复用原卡，不改其记录 id。删除标记列入排除游标并从补取目标移除，捐赠者也先过滤本机删除标记（rid 与 aid 双重匹配）；其余 `wantAids` 覆盖游标。
- **游标边界与报价一致性（D02）**：request 与 pull 共用解析及回放资格规则：记录 id 保持大小写，附件 id 必须匹配 `[a-z0-9_]{8,48}`（输入不区分大小写），统一转小写并去重后再计限额；无效项和重复项不占游标位置。接收 `known` / `knownAids` 各最多 800 个有效唯一值，`wantAids` 最多 400 个；本机生成游标仍最多各 400 个。捐赠者先排除持久与本页删除标记，再应用 wanted 优先于 known 的规则；同一存储快照与游标产生同一回放计划，剔除单条超过 12 KiB 的记录，保留最新最多 200 条，再按 50 条 / 12 KiB 切批。报价只统计计划内卡片，附件发送名单只来自这些卡片，不会报价一条却因另一套游标解析回空，也不会为未入批卡片发送附件。
- **顺序**：捐赠者先把**所有**记录（文字与文件卡片）按 `ts` 升序切成 ctrl 批次发出；文件记录随后经 `filePc` 逐个补字节，接收端把字节链接到刚创建的卡片，不另建卡片。附件重放使用 `hist:true`、`aid`，接收端先持久化再 ACK；回放期间每接受一条记录、每收到一片、每次捐赠方结算都重置 60 秒静默看门狗，整体硬上限 5 分钟。
- **失败与重试**：捐赠者离开、静默或回放窗口过期时，总共最多 3 次尝试（含首次），两次重试之间退避 800 ms；重试游标重新计算（包含本轮新接受的记录），避免重复。`done` 只在两件事都完成后才发：所有批次已经发出，且所有附件已经发送并结算；接收端不会仅凭 `done` 把未收到字节的附件标为可下载。请求者只从 `rid` 匹配且 `session.remotePeerId === donorPeerId` 的帧接收历史，别的成员无法插入。历史附件的 `file-meta` 同样只接受当前 `chatSyncIn` 的捐赠者，且在分配接收行或计时器之前就按来源拒绝。线上格式没有回放级的 `rid`，也不因此改变，无 `fa1` 的旧路径不受影响。因此重试时的来源判断只依据当前活动的捐赠者，没有新的尝试级 `rid` 认证。
- **去重与不回播**：`rid` 防止旧回放串台；`known`/`knownAids` 防止重复；收到的回放记录只追加到本机（不重新 `chat-message` 扇出）。游标以持久附件 id 作为内容身份，避免同一内容被重复拉取，即使不同捐赠者给不同记录 id。同一 aid 在活动或已完成时重复到达的元信息被拒绝，缺失、失败或仍在等字节的则会被替换。重试保留那张卡片原有的记录 id，并复用活动的传输或新建 `h_` 占位与 pending 跟踪。共享清理只移除仍指向旧接收的 `incomingFiles` 条目、计时器、URL、缓冲以及传输与 pending 标识，不触碰已替换的新接收。

```mermaid
sequenceDiagram
    participant N as 新成员
    participant D1 as 捐赠者 1
    participant D2 as 捐赠者 2
    N->>D1: chat-sync-request rid known knownAids
    N->>D2: chat-sync-request rid known knownAids
    D1-->>N: chat-sync-offer rid count=5
    D2-->>N: chat-sync-offer rid count=9
    Note over N: 3 秒窗口 + 至多一次延长，选 peerId 最小的 D1
    N->>D1: chat-sync-pull rid ...
    loop 每批 ≤50 条 / ≤12 KiB
        D1-->>N: chat-history batch done=false
    end
    loop 每个文件记录
        D1->>N: file-meta hist=true aid
        N->>D1: file-accept
        D1->>N: 分片
        D1->>N: file-done
        N->>D1: file-done-ack（先持久化字节）
    end
    D1-->>N: chat-history batch=[] done=true
    Note over N: 无可用报价或尝试用尽 → 无历史；总共最多 3 次尝试
```

### 8.3 保留与恢复

本机 IndexedDB 按房间保留最近 200 条记录，同源所有房间合计最多保留 512 MiB 附件字节，优先淘汰最旧附件。第 2 版存储为 `files` 建立 `[at, total]` 复合索引，以元数据计算总量和逐出顺序，无需为此读取附件内容。新附件以 1 MiB 为单位加密，密文分段存为 Blob；旧格式的加密分块仍可读取。

记录和附件共享房间期限，每次成功写入或退出时刷新为 48 小时。启动时无需房间密钥即可依据期限记录清理过期房间。没有期限记录的旧条目在下次持钥进房时处理；对缺失期限或期限为零的可解密旧记录，迁移时保留未被排除的历史和加载期间收到的消息，原子补写加密记录及新的期限。

进房加载先读入已持久化的密文批并解密，再把本机内存中已经到达的实时记录与排除标记合并进去，然后才允许写入：加载期间记录与排除的落盘被推迟，实时消息不会用不完整的快照覆盖已有历史。合并完成后若加载期间有新内容，按合并后的完整记录集与排除集再写一次。加载期间用户清空历史同样遵守这条顺序：清除的持久化半段可以等待，但已存快照不得复活已清记录，清空期间发送的新消息会保留；离开再进房或刷新后，只留下清空后的内容与持久的排除标记，被清空的附件字节行也不再回来。进房先恢复记录和卡片，不因渲染而批量解密附件。卡片元信息不等于本机仍有字节；可下载性取决于实际可用的附件，点击时才读取并解密。聊天附件的发送目标只包含已声明聊天能力的在线成员；旧版本对端不会成为聊天附件的收件人，也不会因此把一次发送判为失败。部分收件人失败但至少一位确认收齐时，发送方仍把本机副本写入房间加密历史（传输行如实显示该收件人失败），重新进房后按需下载。

清理过期房间时（启动清理与进房修剪都会删除该房间的消息、期限记录和附件字节），不影响其他房间；处理并发写入时，不能凭旧快照把已更新的记录或期限覆盖。存储不可用时不改用明文持久化。删除单条记录同时删其本机附件字节；清空删除本机当前房间的记录和附件字节。两者均写入排除标记（记录 id 及附件标识），不传播到其他成员，也不删除已下载的文件。存储操作失败时如实提示。

### 8.4 IndexedDB 结构与加密参数

| 项 | 值 |
| --- | --- |
| 数据库 | `v_donz_si_chat_v3`，版本 2（`CHAT_IDB_VERSION`）。 |
| `msgs` store | 无 keyPath。键 `<fp>`（24 位 hex）存整间房的密文批；键由 `expiry` 前缀加 `<fp>` 组成，存明文 `{ expiresAt }` 期限旁路，和密文同事务写入。 |
| `files` store | 无 keyPath。键由 `<fp>`、分隔符与 `<aid>` 依次组成；新行值 `{ v: 4, at, total, senderAttested, packed }`，`packed` 为分段密文 Blob；`atTotal` 索引建在 `[at, total]` 上。 |
| 房间密文批明文 | `{ v: 3, expiresAt, records: [...], exclusions: [{ id, ts, aid? }] }`，AES-GCM 密文前缀 12 字节 IV。 |
| 附件加密 | 每 1 MiB 明文单独 AES-GCM，使用附件密钥；AAD 为版本、房间指纹、附件 id、总大小、分片序号、分片总数与发送方声明字段的固定类型 JSON 数组。存由 12 字节 IV 与密文依次拼接成的 Blob；每段解密校验长度，最后核对总大小与完整分片集合。 |
| 密钥/指纹 | 见 3.3；密钥只驻留内存，指纹可出现在键名中。 |
| 逐出 | 记录超过 200 条时保留最新 200；附件总量超过 512 MiB 时按 `[at,total]` 从最旧开始逐出，直到新附件能放下；新附件本身过大时拒绝。 |
| 排除标记 | `state.chatExclusions`，上限 1,000 条，随房间 48 小时期限一起清理；持久化为 `exclusions` 数组。 |
| 旧格式 | 无 `v` 的附件行按旧记录密钥、无 AAD 读取（旧的 `packed` 与 `{ chunks: Uint8Array[] }` 布局）；未知版本拒绝；聊天记录旧嵌套形状在解密时归一化。新旧附件行共享同一房间 48 小时期限。 |

存储失败（`QuotaExceededError`、IDB 被 block、事务中止）统一置 `chatStorageOk = false` 并提示，绝不退回明文或假装成功。附件下载成功后才撤销一次性 URL；删除附件以事务提交后的再读结果为准。

### 8.5 期限与清理流程

```mermaid
flowchart TD
    A["页面启动"] --> B["openChatDb v2"]
    B --> C["pruneExpiredRoomsAtStartup"]
    C --> D{"msgs 键为 24 位 hex?"}
    D -->|否| E["跳过 expiry 旁路"]
    D -->|是| F{"有 expiry 旁路且已到期?"}
    F -->|是| G["删除该房间密文、旁路与 files 前缀行"]
    F -->|否| H["保留，等持钥进房再按密文内 expiresAt 判定"]
    H --> I["进房：deriveChatRoomMaterial"]
    I --> J["pruneChatRetention：过期/超 200 条时修剪"]
    J --> K["解密、恢复卡片、合并本机记录与排除标记（合并完成前推迟落盘）"]
    K --> L["写入：刷新 now+48h，原子写密文 + 旁路"]
    L --> M["离开：flush 快照，保留 48h；到期后下次启动清理"]
```

并发保护：修剪在事务内重新读取并比较密文与旁路（`sameChatCiphertext`），发现其他标签页已更新就放弃本次覆盖。进房加载、清空与过期清理交错时也以同一规则为准：不凭加载前的旧快照覆盖更新的记录、排除标记或期限。页面升级导致 `onversionchange` 时关闭连接并置空句柄；页面继续以内存状态运行，重载后使用新 schema，不在此路径删除数据。

### 8.6 语音

语音只在点击加入后才请求麦克风。两位成员都加入后才为这一对建立音频连接，协商信息走相应的 `ctrl` 通道（完整 SDP，`voice-offer`/`voice-answer`）。静音停用发送轨道，开始时关闭的麦克风不会向对端发送。离开语音或离开房间都会关闭语音连接。OBS 纯净模式隐藏聊天卡片和语音按钮，只输出媒体画面。

- 能力在 `chat-hello` 里用 `voice:true` 声明，状态另由 `voice-state` 帧同步；状态为 `off`、`live`、`muted`。
- 每对成员一条独立语音 PC，候选池 0；与媒体/文件连接相互独立，离开语音只拆语音 PC，不影响视频与文件。
- OBS 纯净模式的 HUD 默认隐藏：桌面悬停或键盘焦点（`focus-within`）时显示；触摸设备没有悬停，只保留「退出纯净模式」按钮。
- 语音轨用独立的 `getUserMedia({ audio })` 流；加入前不请求麦克风，离开后停止轨道并移除远端音频元素。
- 非纯净模式下才显示语音按钮；语音状态文字放入 `#voiceStatus` 的 live region。
- 语音采集固定开启回声消除、降噪与自动增益（与摄像头的 Pro Audio 链路无关）；每条远端语音用独立的 `<audio>` 元素播放，拆除时清空 `srcObject` 并移除元素。

## 9. 安全与隐私边界

先说结论。**房间链接就是全部的房间凭证**。任何拿到链接的人都能加入并看到成员画面。自己选择的短口令强度受口令长度限制。没有服务端账号体系。

| 路径/部件 | 谁能看到什么 |
| --- | --- |
| 静态托管 | 只能看到页面与静态资源请求。`#hash` 不发送给服务器。聊天历史与附件存于 IndexedDB，不随请求发送。运营方能看到访问日志中的 IP。 |
| 房间成员（P2P 内） | 音视频与文件本身。`ctrl` 发送设备自报（OS/浏览器/应用枚举与 UA）、显示名称、聊天、附件卡片和语音状态。与任何 WebRTC 参与方一样，对端可从其连接得知你的 IP。 |
| 桥接成员 | 同时直连两端，可访问转发的聊天、文件、语音、视频和连接信息。它是各跳的加密端点，不能提供跨越自身的端到端内容保密。 |
| Tracker 节点 | 明文 SDP 包含 ICE 候选并可暴露公网 IP。节点还可看到 `info_hash`、连接 IP 与时序。`info_hash` 由命名空间与归一化密钥派生。 |
| MQTT / Nostr 节点 | 派生 topic、密文负载（AES-GCM）、连接 IP/时序；不知道密钥无法解密 SDP 或关联到明文房间名。节点仍可按 topic 计数同房间连接。 |
| STUN 服务器 | 绑定请求与 ICE 连通性检查，看到源 IP/端口与映射探测；不参与房间逻辑。 |
| 手动码 | 码本身可能被任何经手者抄录（相当于 SDP+候选外带）；CRC32 只检测意外损坏，不构成认证；没有签名，信任完全来自带外渠道。 |

### 9.1 连接加密

媒体连接使用 DTLS-SRTP。数据通道使用建立在 DTLS 之上的 SCTP。DTLS 未握手成功时没有字节流动。因此不存在可关闭的明文模式。加密只能防止窃听。它不能证明对端是房间成员。

| 数据/部件 | 加密与完整性 | 密钥来源 | 备注 |
| --- | --- | --- | --- |
| 音视频、语音 | DTLS-SRTP | WebRTC 临时密钥 | 指纹随 SDP/信令传递；是否可信取决于信令路径。 |
| 聊天/文件/ctrl | DTLS + SCTP | WebRTC 临时密钥 | 与媒体同一安全边界；未握手无字节。 |
| 加密信令信封 | AES-GCM 128 bit，12 字节随机 IV | 房间令牌 HKDF 派生 | 节点可见密文与 topic；无发送方签名。 |
| Nostr 事件 | Schnorr（secp256k1） | 每次连接随机生成 | 只证明事件由该临时密钥签名，不绑定房间成员身份。 |
| 本机聊天记录 | AES-GCM 256 | 房间令牌 HKDF 派生 | 房间指纹/附件 id/大小/时间/期限不是机密。 |
| 本机附件字节 | AES-GCM 256，每 1 MiB 独立 IV | 同一聊天房间密钥 | 密文为 Blob；旧分块格式仍可读。 |
| 手动码 | 无加密；deflate-raw + CRC32 | 无 | CRC 只查损坏；码可被抄录/替换。 |

### 9.2 身份认证边界

DTLS 只证明你正在和连接信息中指定的临时密钥通话。它不能证明对端是房间成员。谁能替换连接指纹谁就能冒充对端。

- MQTT/Nostr：SDP 在 AES-GCM 信封内（密钥由房间密钥派生），节点无法替换指纹；但信封没有发送方签名，任何持有房间密钥者（即链接持有者）都能伪造任意对端。Nostr 事件的 Schnorr 签名用的是每次连接临时生成、与房间密钥无绑定的密钥，只防节点伪造/篡改转发内容，不构成成员身份。
- Tracker（显式选择、旧链接或自动回退）：Tracker 能读取 SDP，也能替换连接指纹。因而媒体即使用 DTLS 加密，也不能以此证明对端身份。
- 手动码：指纹随码带外传递，信任完全来自渠道；CRC32 只查损坏。
- 稳定 UUID 只是本机持久化的判别符，不是认证：它没有私钥或签名，任何持有房间密钥的人都能在信封里自称任意 UUID。经 Tracker 时它又被压成约 70 bit 的别名，所以不能把它当作跨版本或跨路径的身份证明。
- 任何路径都不提供端到端身份认证、成员名册或消息签名；也没有服务端治理。

一句话：**加密防窃听。链接定边界**。没有 TURN 时，对端 IP 暴露给 ICE 双方是 WebRTC 的固有属性。本项目在 README 中已向用户声明。

### 9.3 信令端点与 TLS

信令节点清单（内置默认与经面板保存的自定义）始终经 TLS：面板保存时（`parseEndpointLines`）远程 `ws://` 会整组拒绝并给出 err.wsRemote 提示，`ws://` 只放行回环主机 `127.0.0.1`/`localhost`（不含 IPv6 `[::1]`，与 CSP 的 `connect-src` 一致）；页面加载时 `loadTrackers` / `signalEndpointList` 还会用 `isUsableStoredEndpoint` 对 localStorage 里的存量条目按同一规则重新校验（仅 `wss://` 与上述回环 `ws://` 存活），所以被篡改的存储无法把信令降级为明文。

### 9.4 资源加载与 CSP

HTML meta CSP 以 `default-src 'none'` 为基线，实际指令为：

```
default-src 'none';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data: blob:;
media-src 'self' blob:;
font-src 'self';
connect-src 'self' wss: ws://127.0.0.1:* ws://localhost:*;
frame-src 'self';
worker-src 'none';
base-uri 'self';
form-action 'self'
```

上面为便于阅读按指令分行；`index.html` 的 meta 实际是单行、以分号连接。`script-src 'self'` 只允许同源脚本，没有内联应用脚本或脚本哈希；样式允许同源样式表与既有内联样式属性。字体使用系统回退；图片可用 `data:` / `blob:`，媒体可用 `blob:`。信令允许 `wss:`，仅回环测试允许特定本地 `ws:`。

不在 meta 中声明 `frame-ancestors`：浏览器只接受 **HTTP 响应头**里的这一指令，写进 meta 不会限制祖先页面。普通 `#push` / `#view` / `#file` 页面需要由外壳嵌入同源 `?embed=1` 引擎，所有 HTML 共用部署规则时应设置：

```http
Content-Security-Policy: frame-ancestors 'self'
```

该策略只允许同协议、主机名和端口的祖先，不允许任意外部来源；嵌套时每一级祖先都必须同源。`frame-ancestors 'none'` 不是这里可用的加固选项：它会阻断房间引擎，父页面的 `frame-src 'self'` 不能覆盖子页面的祖先限制。独立 OBS 纯净页面（`#view=…&clean=1`）直接运行单房间引擎，不依赖 iframe，作为顶层 OBS 浏览器源仍可启动。

此头由静态托管/CDN 或反向代理返回，包括带 `?embed=1` 的 HTML 请求；保留 meta 中的资源策略。若已有 CSP 响应头，应将指令并入现有策略，清除其它策略中的冲突限制：多条 CSP（包括 meta 与响应头）取共同约束，不会以后者覆盖前者。避免同时设置 `X-Frame-Options: DENY`；需要兼容旧浏览器时使用 `SAMEORIGIN`。部署者仍需检查实际 HTML 响应头并验证入房，不能只检查首页或 meta；这里不声称已验证线上服务器。

CSP 是**浏览器强制**的加载边界，不是网络隔离：页面仍会连接操作者选择的公共信令/STUN 节点；`connect-src` 允许所有 `wss:`，因此节点域名不受白名单限制。

`frame-src 'self'` 只允许同源 iframe，是多房间 shell 的最小权限。shell 与房间帧之间的 `postMessage` 双向校验：父页面只接受 `event.origin === location.origin` 且 `event.source` 是**已登记** iframe 的 `contentWindow` 的消息，并按类型（READY / UNREAD / LEAVE）校验字段；帧只接受 `event.source === window.parent` 且同源的消息，只处理 VISIBLE / LEAVE，且 `visible` 必须是布尔值。房间身份永远来自父页面的登记表，绝不来自消息载荷，所以一个帧只能代表它自己的房间。发送一律指定目标 origin，从不使用 `'*'`。

### 9.5 本机存储的可见性

IndexedDB 不随请求发给托管方。`msgs` 中的房间记录用 HKDF 派生的房间密钥做 AES-GCM 加密；`files` 中的附件字节分块加密。但房间指纹、附件标识、大小、写入时间和 `expiry|<房间指纹>` 中的期限不是机密。期限与加密记录在同一事务中写入，供首页清理使用。界面语言和自定义节点只存本机；显示名称也存本机，但会经 `ctrl` 同步给房内成员。已保存房间清单（`v_donz_si_saved_rooms_v1`）同样只在本机：每项仅含规范化后的房间密钥、进入方式（`push`/`view`/`file`）、信令方式和上次进入时间，最多 8 项，加载时逐项校验（只读，不写回；无效条目在下一次变更时被清理）；房间密钥本身就是入房凭证，因此清单不存消息、附件或邀请 URL，也从不发送给服务器或房内成员。同一标签页内的多房间由 shell 托管：每个已加入房间在独立的同源 iframe 引擎实例中运行（见 3.1 与 9.4），切换只改可见性。首页已保存列表的 ↗ 仍可用 `window.open(..., '_blank')` 另开标签页（并清空 `opener`），但不再是多房间的唯一途径；每个 iframe 和每个标签页都各自持有独立的信令与 WebRTC 状态。清单跨标签页同步：`storage` 事件（键 `v_donz_si_saved_rooms_v1` 或被清除）触发 `adoptStoredSavedRooms` 重新读取并只更新列表，不触碰活动房间会话；每次变更（`mutateSavedRooms`）都先读取最新存储再应用，避免恢复别处已删除的条目或丢失别处新增的条目。启动时只读取并校验清单、不写回，防止旧标签页覆盖其他标签页刚写入的房间。不能据此推断整个浏览器存储都已加密。

Cookie 只用于旧版聊天记录的一次性迁移：进房时读取本房间旧条目、导入后删除该条目；新记录不再写 Cookie。清除站点数据会同时丢失 IndexedDB 与旧 Cookie 历史。

## 10. 静态部署边界

- [完整部署清单](./README.md#自己部署)包含所有静态导入和按需加载的资源。无需打包。GitHub Pages 使用根目录的 `CNAME` 配置域名。
- 必须由支持安全上下文的来源提供（HTTPS，本地回环开发除外），否则摄像头/屏幕采集等设备 API 不可用。各托管平台步骤与 `CNAME` 细节见 [README](./README.md)。
- 运行时不依赖自建服务，第三方请求只有信令/STUN 节点。页面通过 CSP `<meta>` 收紧来源。公共节点不可用时可换节点或改用手动码，成员桥接需要至少已连通共同成员，不能取代初始寻址。
- 静态托管只需按原相对路径提供文件；没有 SPA 回退、服务端路由或环境变量。`#hash` 路由完全在客户端解析；HTML 响应头仍须允许应用内部同源嵌入，配置见第 9.4 节（`frame-ancestors 'self'`，不能统一设为 `'none'`）。
- 升级/回滚就是替换静态文件。当前 IndexedDB 升级只创建缺失的 store/index，不删除已有数据；旧页面遇到新版本数据库会关闭自己的连接（`onversionchange`），不会写入半新半旧的数据。

## 11. 测试矩阵与 CI

浏览器端到端测试全部在 `tests/` 下，仅依赖 Node 22 与 Playwright；应用本身不参与构建。默认在回环夹具中运行，不依赖公共节点。本地会议、手动码、多房间和共享聊天夹具允许 Chromium 额外收集回环 ICE 候选，同机测试无需依赖外部网卡；仍由浏览器实际建连并传输数据。生产冒烟不启用该选项。

| 命令 | 文件 | 浏览器 | 运行条件 | 覆盖重点 |
| --- | --- | --- | --- | --- |
| `npm test` | `tests/meeting.e2e.mjs` | Chromium | 每次 CI（PR/push 本地；schedule/workflow_dispatch 为线上会议冒烟） | 会议、Tracker、聊天、文件扇出、CSP；`--tracker-only` / `--chat` / `--fanout` 可单跑阶段。文件扇出由 `meeting.e2e.mjs` 导入 `file-fanout.e2e.mjs` 执行，没有独立命令；设置 `VDS_BASE_URL` 的线上冒烟不运行聊天与文件扇出。 |
| `npm run test:late-join` | `tests/late-join-name.e2e.mjs` | Chromium | 每次 CI | 进房后保存名称、首帧丢失后的重试同步。 |
| `npm run test:mesh` | `tests/mesh-recovery.e2e.mjs`、`tests/mesh-tracker.e2e.mjs` | Chromium | PR/push | 三端 Mesh 单条连接断开后自动恢复、其余连接保持、已读回执补发；Tracker 快速重新通告与离房隔离。 |
| `npm run test:bridge` | `tests/peer-bridge.e2e.mjs` | Chromium | PR/push | 阻断一对成员的直连后，经共同成员传递聊天、回执、文件和媒体，检查桥接离开与替代路径、房间隔离及输入边界。 |
| `npm run test:tombstone` | `tests/chat-tombstone.e2e.mjs` | Chromium | 每次 CI | 本机删除/清空不被回放复活、零期限迁移、超过 200 条淘汰时不释放仍在进行的实时附件传输。 |
| `npm run test:ordering` | `tests/chat-ordering.e2e.mjs` | Chromium | 每次 CI | O1–O20 选定的有限确定性竞态（ctrl 与文件通道的合法跨通道类；含同 aid 实时先完成与实时未完成时历史后到的去重类、accept 阶段中止、finalize 后 abort 先于 done-ack、历史与实时元信息的先后、当前无 fa1 的旧路径分支、能力未知时拉取历史并释放被扣住的 file-pc-answer（O19）、回放已结束后迟到的 file-pc-answer 不产生陈旧历史元信息/accept/done-ack 也不复活已清空卡片（O19b）、旧捐赠者进行中数据与另一路回放的重叠）。 |
| `npm run test:manual` | `tests/manual-handoff.e2e.mjs` | Chromium | 每次 CI | 无可用候选时拒绝发码或应用、重置取消收集、部分候选延迟交接后可聊天；手动码交接计时、错房/损坏拒绝；被拒绝的应答码保留邀请，重试成功后远端画面帧持续推进；CRC 有效但解压失败的码归为损坏而不是超限，LF 换行的 SDP 也能应用。 |
| `npm run test:storage` | `tests/storage.e2e.mjs` | Chromium + Firefox | PR/push（安装 Firefox 后） | 过期清理、旧条目、超限修剪、跨标签页、迁移下载；加载期合并与 pagehide 写入、v4 附件往返/旧行/篡改拒绝；加载状态在多语言切换后重译、加载期间清空不复活旧快照、versionchange 后并发写入重新打开连接。 |
| `npm run test:signaling-media` | `tests/signaling-media.e2e.mjs` | Chromium | PR/push | 本地 ws MQTT 发现、CSP 下原生定时器发送真实 PINGREQ、Nostr 资格筛选与去重、画质请求、独立语音 PC、SUBACK 失败恢复；应用已保存节点后已建立对端的工作继续，其中一次真实分片读取在 Apply 期间被暂停、释放后按 SHA-256 校验完整字节；随后离开仍被清理；还覆盖采集取消与并发、语音重连关闭过期 PC、旧 Tracker 同时重协商时的礼貌回滚、纯点文件名本地拒绝。 |
| `npm run test:receipts` | `tests/chat-receipts.e2e.mjs`、`tests/receipt-reconnect.e2e.mjs`、`tests/offline-read.e2e.mjs` | Chromium | PR/push | 分别扣住并释放送达、已读回执，验证状态、已读名单、双向发送、刷新恢复、回执丢失和断线期间阅读后的定向补发；对端气泡与离线发送无标记。 |
| `npm run test:enhancements` | `tests/chat-enhancements.e2e.mjs` | Chromium | PR/push | 多分片附件中间进度、完成状态与下载字节校验；表情回应添加/取消的双向同步与空容器隐藏、编辑同步 + `.chat-edited` + 刷新持久、本机置顶条与取消、`#chatTypingIndicator` 出现与隐藏、右键菜单 `edit/pin/react`；共享内容 Files/Links 标签、文件名/发送者（含本机显示名与本地化 `你`/`You`）/空结果搜索、跳转关闭抽屉且下载仍在、链接真实剪贴板复制与不安全 URL 排除、单条 51 链接首屏上限/跨页搜索/`#sharedMoreBtn` 分页、打开时编辑 URL；多选顺序复制与本机批量删除不复活；375 夜景触屏选择几何与共享长 URL 省略/触控目标。 |
| `npm run test:multiroom` | `tests/multiroom.e2e.mjs` | Chromium | PR/push | 同标签页 A+B（及后台 `#push` C）多房间 iframe 同时在线；切换可见房间不断连；后台仅送达，手动标为已读或切回看到消息后才已读；未读筛选/分隔线/回复；独立离房与重进；刷新仅外层 URL 房间自动重连且各房间历史隔离。 |
| `npm run test:firefox` | `tests/firefox.e2e.mjs` | Chromium + Firefox | PR/push（独立并行作业 `firefox-interop`） | Chromium ↔ Firefox 互操作：双向聊天、Firefox 端下载文件并按 SHA-256 核对、刷新后历史仍在（本地 Nostr 转发器）；不涉及移动设备。 |
| `npm run test:firefox-media` | `tests/firefox-media.e2e.mjs` | Chromium + Firefox（Linux Xvfb） | PR/push（`firefox-interop` 作业，需 `xvfb`、`xauth`、`x11-utils`） | Firefox ↔ Chromium 在本地 Nostr `#push` 房间的音视频：假麦克风/摄像头下双向音视频，初次由摄像头推流以及每次从共享切回摄像头后，视频帧持续推进且收到入站音频 RTP；Xvfb 中 Firefox 原生共享桌面（品红→黄）给 Chrome，Chrome 原生共享标签页（青→黄）给 Firefox；不代表真实设备采集，不验证共享期间系统声音。 |
| `npm run test:identity` | `tests/identity.e2e.mjs` | Chromium | 本地可跑，未接入 CI | 每浏览器稳定 UUID（刷新/换房复用）、同显示名不同 UUID、瓦片/成员标题同时显示名称与短 UUID、聊天发送者与引用只显示人类名称；晚加入者获得名称/UUID 映射。 |
| `npm run test:ui` | `tests/ui.e2e.mjs` | Chromium | PR/push | 界面/无障碍回归：双主题对比度、布局换行、键盘焦点、触控目标、OBS 纯净 HUD、主题与语言切换后的按钮名称与持久化、退出纯净模式保留路由参数、移动宽度下的控件尺寸与模式网格布局、已保存房间清单的持久化/重开/切换/移除/校验。 |
| `npm run test:unit` | `tests/*.test.mjs` | 无 | 每次 CI | 协议、持久化合并、附件可用性与同步游标。 |
| `npm run test:kind` | `tests/kind-webrtc.sh`、`tests/kind-webrtc.e2e.mjs`、`tests/kind-peer.mjs` | Chromium | 本地按需，Debian 13 amd64 | 手动配对时无信令服务；四 Pod 摄像头会议和纯文件房间同时发送两份文件，各核验六次下载、长度、SHA-256、发送窗口重叠和实际 Pod 间 UDP 路径。集群、依赖和结果路径见 [README](./README.md)。 |
| `npm run test:regressions` | `tests/static-assets.e2e.mjs`、`tests/deployment-headers.e2e.mjs`、`tests/capture-visibility.e2e.mjs`、`tests/chat.e2e.mjs`、`tests/file-fanout.e2e.mjs` | Chromium | PR/push | 静态资源和 HTTP CSP（同源房间、独立 OBS、跨来源阻断），以及切房期间的采集授权、心跳超时与发送页跳过 13 秒定时器后的文件长度和 SHA-256、附件补取、回放调度与取消、独立语音恢复、文件完成回执。 |
| 线上冒烟 | `tests/meeting.e2e.mjs` | Chromium | schedule/workflow_dispatch，`VDS_BASE_URL=https://v.donz.si/` | 对已部署页面跑 `meeting.e2e.mjs`（跳过聊天与文件扇出）。 |

- **主测试** `tests/meeting.e2e.mjs` 在回环夹具中运行四个真实浏览器，检查双向媒体、摄像头预览镜像、文件内容、下载前不触发自动保存、通道中断、非法元数据、页面 CSP 与字体请求。普通文件路径还验证文件名中的成对 Unicode 隔离标记（FSI/PDI）被剥离、其余字符保留，且该文件仍可下载、字节摘要一致。Tracker 阶段验证：开启摄像头后，先发布到 Tracker 的待处理 offer 保持有效，一条真实的应答仍能在同一 PC 上接通，且后续视频帧持续前进；摄像头→屏幕→摄像头的切换在同一连接上进行；文件通道中断后的恢复与零字节下载仍然成立。`node meeting.e2e.mjs --tracker-only` 只运行这一阶段。
- **聊天测试**使用会议、观看和文件三种页面各一名成员。它检查实时文字只收到一次并显示正确发送者，标记内容按纯文本显示。它检查后来加入者能收到先前文字与附件，回放附件摘要与原件一致，并通过聊天卡片下载、刷新后从本机历史重新下载核对。它检查加入语音前的数据隔离、双方加入后的真实音频、静音/离开语音对轨道的影响，以及离开房间后语音不再增加。它检查本机 IndexedDB 的内容保密（无消息明文、名称、房间口令或附件字节）与房间隔离，删除单条消息只影响本机且不会从历史复活，刷新恢复与清除结果符合预期。它覆盖零字节与单分片附件边界、空聊天占位在删除最后一条后恢复并随语言切换重译，以及 65 条历史附件回放（刚超过 64 条接收上限）全部持久化、可下载、接收端不残留这些回放传输行，随后一条实时附件仍能落在配额内。
- **文件扇出测试** `tests/file-fanout.e2e.mjs` 由 `meeting.e2e.mjs` 导入 `runFileFanout` 执行（默认 `npm test` 的本地流程包含它，`--fanout` 可单跑，没有独立 npm 命令）：先按住一位收件人的接受回复，确认文件正文尚未发送。再按住组装确认，确认发送方继续等待。测试用可控方式增加通道缓冲压力：制造压力的那一位收件人必须保持暂停，而不受压的收件人必须在此期间完成，释放后受压收件人才完成。它把一个副本改为明确拒绝。它还让快收件人先确认组装，再原生关闭快收件人的文件通道，同时让慢收件人保持暂停，验证快收件人不再被判失败、所有收件人内容与摘要一致且发送成功。另一个场景在真实 ctrl 仍开启时原生关闭一条部分接收的通道并推进测试时钟，验证超过 30 秒没有新的有效分片或初始进展后释放缓冲与接收配额并保留失败行。其他收件人得到的文件内容不变且摘要正确。重建场景在同一个 P1↔P4 原生配对上进行，按原生角色推导，并以 ctrl 上互相匹配的原生 ICE ufrag hash 确认。接收端先收到大于 0 且小于文件大小的旧部分字节，随后旧的 filePc 被关闭而主 ctrl 保持开启。测试侧用一个新的原生 filePc 在同一条真实 ctrl 上发出真实的 file-pc-offer，接收端应用接受并在同一 ctrl 上应答。重新邀请后等待 800 毫秒，旧行恰好一条且为 Failed、没有下载、不是 Done，旧 seq 没有 accept 或 done-ack。新协商声明 sup，新传输恰好一次 accept 和一次 done-ack。接收端原有的活动发送与部分接收同样结算为 Failed，未受影响的收件人仍能下载且 SHA-256 一致。在新通道上发送旧 seq 的分片不改变已失败的行。新文件经实际界面下载，长度与 SHA-256 均一致，ctrl 与会话保持不变。自然恢复场景不注入合成 offer，完全由应用自身的确定性发起方规则恢复通道。测试分别让接收端充当发起方与应答方，应答方每个损坏代次最多发一次 `file-pc-reinit`，发起方重建并重新协商。测试还先关闭发起方一侧的旧 filePc，让确定性发起方在应答方仍看似已连接时先检测到失败，验证真实的替换 offer 被推迟而不是丢弃，之后应答方关闭时要么采用该 offer，要么触发恰好一次 reinit/reoffer 对，不会形成重试风暴。恢复后同一会话保持，旧部分行恰好一条且为 Failed、没有下载，之后的选择器文件与聊天附件都按摘要成功。需要说明范围：合成互操作场景仍由测试代码的原生 RTCPeerConnection 协议对端发送入站 SDP 与新文件，它使用捐赠者真实的 ctrl 与 encodeFilePacket，接收端是正常应用。它还用注入方式把一位已连接成员建模为旧版非聊天端（抑制该页发出的 `chat-*` ctrl 帧）：聊天附件不得发往该端；另一个真实可用的合格收件人在一次明确的接受拒绝期间仍能收齐；发送方对至少一位成功收件人保留本机副本，重新进房前后都按摘要核对同一字节。它不会运行真实的历史版本，也不证明任意版本组合的兼容性。这个测试只在本地运行，不覆盖发送期间新加入的成员。
- **手动交接测试** `tests/manual-handoff.e2e.mjs` 由 `npm run test:manual` 运行：应答码发布后不自动开始计时，只有点「复制应答码」才启动应答方的 15 秒期限，重置与离开会取消它；发布超过 15 秒的应答码仍可用，码经 DOM 文本区传递即可直连；错房指纹、以及确定性地破坏一个存储 CRC 字节的码都会被拒绝且不创建原生 RTCPeerConnection，损坏码显示损坏提示，原邀请保留。它还填入一个字符串校验通过、但浏览器会拒绝的应答 SDP：只报错，不消耗或关闭原邀请，不绑定会话，也不显示已连接；随后真正的应答码仍能完成直连。它用带有效 CRC 的畸形 deflate 以及错误的 base64 余数/字母表构造损坏码，确认提示为「码已损坏」而不是「码超出大小上限」，也确认用 LF 换行的 SDP 生成的码可以正常应用。这次成功重试使用真实开启摄像头的应答方浏览器：邀请方必须渲染远端画面并持续解码，`currentTime` 在等待后继续前进，证明绑定应答后帧没有停住。只在本地 Chromium 运行。
- **界面测试** `tests/ui.e2e.mjs` 由 `npm run test:ui` 运行：只启动本地静态服务器并屏蔽外部请求，不连接任何信令节点（需要房间时用手动码房间）。它覆盖双主题下舞台占位文字的可读性、聊天控件在桌面与移动宽度下的换行、可聚焦控件的焦点环、原生按钮的键盘可操作性、本地化无障碍名称、粗指针下的触控目标尺寸、键盘焦点/触摸时的瓦片操作与 OBS 纯净 HUD，以及徽标和删除按钮的对比度。它还验证夜间主题在刷新后持久化、按钮名称表示下一步动作、语言切换后重译，`html` 与 `body` 的 `data-mode` 一致且夜间声明深色 `color-scheme`。它验证退出纯净模式只去掉 `clean=1` 并保留路由参数，刷新后不再进入纯净模式。它在 375×812 与平板宽度下检查按钮和下拉框至少 36 像素、删除按钮为 36×36、信令下拉框不被裁切，并确认模式卡片不会出现 2+1 的孤立布局。它还检查每个视图只有一个 `h1`、标题不为空且可本地化，以及长标签不会挤掉状态圆点。已保存房间用例验证：进入房间后清单只写入 `{roomId, mode, signal, ts}` 且规范化/去重/上限 8 条；刷新后清单仍在并能从首页条目重进（保留信令方式）；切换房间后仍只有一个活动房间；移除在刷新后保持；被篡改的条目在加载时被规范化或丢弃并写回；从房间内会话列表的 ↗ 与首页 ↗ 分别打开两个已保存房间会得到两个独立标签页，两者同时保持各自房间 hash 的活动会话（各自只有一个活动房间、房间身份互不相同），不需要信令；新标签页动作不会改变当前标签页的活动房间；在首页标签页移除一个房间后，另一标签页的列表同步减少但活动会话的 hash、房间身份与工作室保持不变，之后进入新房间也不会复活已移除条目；启动读取被篡改的清单时不写回存储，下一次变更才校验并提交。只在 PR/push 的 Chromium 运行。
- **加密信令/媒体测试** `tests/signaling-media.e2e.mjs` 由 `npm run test:signaling-media` 运行：本地 ws MQTT broker 上的真实发现与聊天、观看端码率上限到达发送端且回退自动时恢复、语音作为独立 RTCPeerConnection（会议与语音各有独立的麦克风轨道和独立的静音按钮；离开语音只拆除语音，静音只停用对应轨道）。在聊天、文件和语音都进行中时，通过真实面板点「应用已保存节点」（同一本地端点）：已建立的对端仍保留，语音加入状态、远端语音元素、聊天与文件传输都继续可用，其中一次真实文件分片读取在 Apply 期间被暂停、释放后传输继续并按 SHA-256 校验完整字节；随后对端浏览器被直接关闭（不发离开消息），保留的会话仍通过自身的关闭/存活路径从本机移除。它还让 broker 一次性拒绝 SUBACK（0x80），验证应用不会误置 ready 或发现成员，随后由应用自身的重试重新订阅并恢复聊天。在 `worker-src 'none'` 的 CSP 下，它压缩 keepalive 周期并断言 broker 收到真实的 PINGREQ 帧、socket 仍可用且没有 Worker 相关的 CSP 违规，证明 `timerVariant: 'native'` 生效。对 Nostr，它用 Node 级假中继验证：自己的事件回显在验签前被丢弃；过期/未来事件、错误 kind/topic、超量标签与超长标签文本都不进入 `onMessage`；同一有效事件去重后只投递一次。它还通过真实媒体按钮验证被拒绝的权限提示不会破坏当前流的结束处理，先解析较新的并发请求时旧流会被停止而不会被采用。它以新的 attempt id 重连语音，验证旧的纯音频 PC 被关闭并在新连接上应答。它让旧 Tracker 路径两侧同时发起摄像头重协商，验证礼貌方回滚并应答，双方远端画面持续推进且保留本地轨道。只有应答未携带本地轨道变更时，礼貌方才重试自己的变更。它验证纯点文件名（`.`、`..`）在发送端就被拒绝且不会产生传输行或元信息，而 `.env` 按既有归一化作为 `env` 传输。只在本地运行。
- **删除/清空定向验收** `tests/chat-tombstone.e2e.mjs` 由 `npm run test:tombstone` 运行：三人对等场景下验证本机删除或清空后回放不得复活已删内容（排除标记覆盖记录 id 与持久附件标识），且只删除本房间的附件字节行、捐赠者副本不受影响；另以无对端的手动房间验证零期限旧条目迁移会保留未排除历史和加载期间的实时消息、过滤已清除或排除的记录，并补齐 48 小时期限边车。它还验证超过 200 条记录淘汰最旧条目时，不会释放仍在进行的实时接收传输（即使字节已持久化），该附件的页面下载与 IndexedDB 行都仍然可用，只有对应记录已消失的历史传输才会被释放。
- **存储测试** `npm run test:storage` 在 Chromium 和 Firefox 中覆盖过期条目清理、零期限或缺失期限的旧条目不误删、超上限加载修剪、跨标签页期限可见性，并从迁移后的卡片下载 `legacy.bin`，核对文件名和全部 8 个字节，而不只检查下载按钮可见。它还门控聊天记录解密，在加载窗口内触发 `pagehide`，断言这次写入不会用未合并的快照覆盖已持久化记录，最终合并结果保留持久化记录与 v4 附件。附件 v4 部分验证常规、多分片与零字节行用独立密钥 + AAD 往返成功；被篡改的分片顺序、总大小或用错密钥的行一律不可解密/下载，也不会回退到旧格式；无版本的旧 packed 行仍可读。它还验证加载状态在加载结束后清除，并在语言切换时用存储的键与参数重新渲染。它在一次被挂起的 IDB 读取/解密期间执行清空，确认旧快照不会复活，清空期间新发的消息在离开、重进和刷新后仍然存在，清空的排除标记也持久保留。它还在 `onversionchange` 之后让两个并发写入重新打开当前版本的数据库，确认写入不会失败或产生两个句柄。
- **顺序测试** `tests/chat-ordering.e2e.mjs` 由 `npm run test:ordering` 运行，是选定的有限确定性竞态矩阵，只覆盖协议导出的合法跨通道类，不覆盖所有交错：ctrl 按方向有序，fa1 的 accept 先于二进制，因此 chunk-before-accept、done-ack-before-accept 以及 done/abort-before-meta 不属于合法调度；四条文件通道彼此独立。覆盖类包括：O1 在捐赠方 Blob 读取被门控时验证回放卡片、文字与元信息先到、卡片保持待定、释放后内容与摘要一致（不验证历史协议 `done:true` 先于附件字节：`done:true` 在文件发送和 ACK 等待结束后才发出，只有收到确认时才说明接收方已确认）；O2 按住接收方最后一个分片，验证 ctrl file-done 先到时不提前完成、释放后只完成一次并收到确认；O3 验证离开后旧房间立即逻辑分离，旧房间的后续 ctrl 帧不进入新房间，反之亦然（传输层尾流数据有界排空，与逻辑分离正交）；O4 以真实门控让同一 aid 的历史持有请求与实时 file-meta 竞争，验证中途加入者只保留一张卡片、以该 aid 下载到与原件一致的字节，并确定性覆盖同 aid 的实时采用；O5 验证捐赠者对首个回放附件的 ACK 在其等待计时结束前到达时被复用，下一个附件立即继续，两个附件的总回放耗时有上限（不断言所有排列）；O6 在真实回放中扣留尾片并关闭捐赠方实际使用过的文件通道，验证发送方不发 file-done 而中止、file-abort 仅在 ctrl 仍活动时发出且中止迅速、发送方的回放行被清理而原有已完成传输行保留、请求方不会误报 Done（不断言所有排列）；O7 把接收方的 file-done-ack 提前到发送方 file-done 派发之前（发送方的 done 帧被扣住），验证早到的 ACK 被缓存、发送方只派发一次 done、释放后不产生第二个 ACK，最终一张卡片/一次完成且字节摘要一致；O8 在接收方已 finalize 后才投递 file-abort，验证晚到的 abort 不会撤销 Done、不产生重复 ACK 或传输行，字节仍可下载且摘要一致；O9 覆盖零字节 live 与零字节历史回放（done→持久化→ACK），验证 0 个二进制分片、恰好一次 done、accept 先于 ACK、0 字节下载；O10 在接收方扣住一个非尾部分片时先送 ctrl file-done，验证尾片已到也不提前完成、释放中间片后只 finalize/ACK 一次且分片不重复，字节摘要一致；O11 反向覆盖 O4：加入者在尚不知附件时发出的真实 chat-sync-request 被原生 ctrl 发送边界扣住，一次真实实时附件的 file-meta 先到后原样释放该 request，实时字节完成并被接受、卡片 Done、下载 SHA-256 一致后，再释放其产生的真实 chat-sync-pull；捐赠者按同一 aid 回放，历史批次中的文件记录按 aid 去重，随后 hist:true file-meta 被显式拒绝且不 accept/ack，最终只有一张卡片和一条接收行，下载字节与原件一致。O12 覆盖同一 aid 在加入者实时接收仍未完成时由真实第三成员提供历史回放的顺序：测试只扣住并释放真实原生通道帧，待两条路径都结算后断言最终只有一张卡片、没有残留的 pending 行，下载字节与原件一致。O13 扣住真实的 accept，验证发送方在 accept 阶段的有界等待后以 0 个二进制分片中止、不产生 done-ack，迟到的 accept 不会复活已中止的传输；O14 在接收方已 finalize 且 done-ack 被扣住时让发送方在尾片后关闭已用通道并先投递 abort，验证接收方仍为 Done、只有一次 ACK 和一条传输行且摘要一致；O15 在接收方边界扣住真实实时 file-meta，由第三位成员的同 aid 历史先完成，释放后仍只有一张卡片、没有残留的实时 pending 行；O16 与 O15 相同但扣住真实历史文件通道分片，使释放实时元信息时历史仍在进行，实时被拒绝后历史结算为一张卡片且摘要一致；O17 只覆盖当前无 fa1 的旧路径分支，把真实出站 file-pc-answer 改写为不带 sup:'fa1' 并扣住接收方的 done-ack，完成只证明当前回退路径，不证明与真实历史版本互操作；O18 以 page.evaluate 在活动的 A 与 B 页面上现场安装探针，并在请求方进入前断言探针已就绪。它扣住旧捐赠者 A 的真实历史 file-meta，再扣住第二位捐赠者 B 的真实 offer 以便选中 A，请求方在真实静默失败后按现有 60 秒夹具重试并生成新的 rid 与 offer。释放 B 的 offer 后，原生请求者收到 A 与 B 同一 aid 但记录 id 与 seq 不同的历史元信息。它先释放 B 的前缀分片，再释放 A 的陈旧元信息，最后释放 B 的尾部分片。陈旧的 A 没有字节、accept 或 ack，B 的全部有序分片到达，最后一个分片之后恰好一次 accept 与一次 ack，最终一条 Done 行与一张卡片且下载摘要一致，并以 try/finally 释放与恢复。O19 在能力未知时由 page.evaluate 在活动的 L 页面上现场安装包装，并在 R 进入前断言 window.__ordO19 带有 release 与 restore，L 不重新导航。它扣住真实的入站 file-pc-answer，先收到真实的 chat-sync-pull，800 毫秒后原样释放该事件，随后才出现历史 file-meta，最终一张卡片且下载摘要一致。O19 的迟到分支在请求方公开清除并结束回放后释放被扣住的应答，验证不再出现历史元信息、accept 或 done-ack，也没有卡片复活。O20 在旧捐赠者的最后分片之前扣住数据，再发起新的请求并以新的 rid 释放。陈旧的 rid 保持被扣住，最终 B 的全部片段、身份、一条行、一张卡片、一次 ack 与摘要一致。
- **迟到名称同步** `tests/late-join-name.e2e.mjs` 由 `npm run test:late-join` 运行：成员已进房后保存名称，新成员再通过会议链接加入；首个 `display-name`/`device-info` ctrl 帧被丢弃时，重试同步仍会把名称和设备信息送达。
- **身份、媒体与 ICE 边界**：`tests/identity.e2e.mjs` 仅本地运行、未接入 CI。`tests/meeting.e2e.mjs:85–88` 的固定地址只在真实 selected/succeeded candidate pair 存在后替换 `getStats` 中的地址字段，不代表实际公网 IP 泄露；浏览器通常隐藏 candidate address。涉及采集的测试使用 Chromium 假摄像头/麦克风；会议屏幕共享调用真实 `getDisplayMedia` 但自动选择合成标签页，不是真实物理采集。本地夹具剥离公共 STUN，只走 host-only 回环 ICE；仅 `VDS_BASE_URL` 线上 `meeting.e2e.mjs` 与部署版共享内容复测保留默认 ICE/公共 STUN，仍不证明真实 NAT 可达。
- **CI 与触发范围**（`.github/workflows/ci.yml`）：`browser-e2e` 每次运行 `test:unit`、`npm test`、`test:late-join`、`test:tombstone`、`test:ordering`、`test:manual`。PR/push 并行运行 `browser-regressions`（`test:ui`、`test:regressions`、`test:receipts`、`test:enhancements`、`test:multiroom`、`test:mesh`、`test:bridge`、`test:storage`、`test:signaling-media`）及 `firefox-interop`（`test:firefox` 与 `test:firefox-media`）。`test:identity` 仅在本地运行。schedule/workflow_dispatch 仅 `tests/meeting.e2e.mjs` 读取 `VDS_BASE_URL` 并对线上运行（跳过聊天与文件扇出），其他脚本仍对本地回环夹具运行。固定 Node 22、Playwright 1.62.0，并上传 `VDS_EVIDENCE_PATH` 证据（保留 7 天）。
- **边界**：回环测试验证协议行为，不代表公共节点、真实旧版本兼容性或跨网络 NAT 在生产可用；测试中的「旧版」是抑制聊天帧的注入模型，不是真实历史构建。生产冒烟说明见 [README](./README.md#本地测试)。

### 共享内容双端复测

本地 `npm run test:enhancements` 已覆盖共享内容基础流程、51 个链接分页、夜间模式与手机布局；发布前再在部署版做一次双端人工复测。以下 8 步可手工执行；核对总数前先清空搜索框。

1. **隔离环境与配对**：开两个彼此隔离的浏览器配置（两个不同 profile，或普通窗口+无痕窗口，或 Playwright 独立 context；同一无痕配置下的多个窗口共享存储，不能算隔离），各自打开同一新建随机房间的 `https://v.donz.si/#file=<room>&signal=auto`（把 `<room>` 替换为双方相同的随机房间名），并设置不同显示名。必须显式带上 `signal=auto`：缺少 `signal` 的房间链接会按旧行为回退到 Tracker，而不是 auto。确认初始时间线为空、双方各看到 1 个对端且文件通道就绪。连不上公共节点时把链接中的 `signal=auto` 换成 `signal=manual`：A 生成邀请码交给 B，B 应用后回传应答码给 A；刷新或换房间都要重新配对。
2. **附件边界与摘要**：A 发零字节文件 `zero-demo.bin`；B 确认未自动下载，手动下载核对 0 字节与空串 SHA-256。B 发自然长文件名附件，例如含中文和 emoji 的 `测试-这是一段很长很长的文件名-🚀-demo.txt`，A 下载核对大小与 SHA-256。随后双方各发一个同名不同内容的文件（均叫 `same-demo.txt`，A/B 字节不同），在两端分别下载发来与发出两张卡片，核对摘要且互不混淆。
3. **文件标签与跳转**：在 B 展开房间详情里的共享内容（默认收起），确认默认在“文件”且计数正确；依次按零字节名、Unicode 前缀、同名（应有两行）、A/B 显示名及本地化的“你/You”搜索，检查条目、发送者/时间与无结果空态。搜索唯一长文件名并点击跳转：详情抽屉关闭且正确原消息高亮；重新打开详情后共享区仍展开，标签与搜索词保留。
4. **链接提取、复制与无请求**：**发链接前先开启网络记录**。A 发 `a-link-demo https://example.org/from-a-demo.`；B 发 `punct (https://example.org/demo/a_(b)))., bracket (https://example.org/demo/bracket_(z)]). tail`；另发含 `javascript:`、`https://user:pass@example.org/...`、`data:` 的消息。打开“链接”标签，确认合法 URL 精确（保留成对括号，剥掉尾部 `.,` 与多余的 `)`/`]`），不安全 URL 不出现且总数不增；按 URL 片段与发送者搜索，点击复制后核对真实剪贴板完全一致，空结果正常。确认 `example.org` 零请求、无跳转；点击唯一结果应高亮正确原消息。
5. **打开时编辑、删除、置顶与多选**：保持详情展开，右键编辑 B 的链接消息改 URL 为 `…/edited_(c)`，确认旧 URL 即时消失、新 URL 出现且总数不变，对端同步新文本；另发一条独立链接消息并在本机删除确认，确认条目消失、总数减一，对端消息/条目/总数保留。置顶一条保留消息，确认仅本机出现置顶横幅与标记；再另发两条独立消息，每条各含一个互不相同的合法链接，只选中这两条并本机批量删除，确认共享内容总数恰好减少 2（纯文本消息不会改变总数）、对端仍保留，先前编辑的链接与文件不受影响。
6. **刷新与墓碑**：刷新 B 的房间页；确认已删消息（包括 A 再发一条新消息后）都不复活，编辑后的 URL 与置顶状态保留，已保留文件仍可下载且大小与 SHA-256 一致；共享内容的文件/链接计数和条目同步更新，已删项不再出现。
7. **多房间与清空隔离**：A、B 各自在原标签页内通过 URL 或侧栏加入同一个新随机房间 R2（不退出 R1），确认 R2 初始为空且共享计数为 0；在 R2 交换链接与小文件（共享计数应为 2，不含 R1 内容）。用侧栏切回 R1，确认 R1 消息、文件、链接、置顶完好且无 R2 泄漏；同一 shell 切回只改变可见房间，R1 上次激活的共享标签与搜索仍保留（离开重进才重置）。在 B 的 R2 点“清空本机记录”并确认：R2 时间线与共享计数归零，A 的 R2 仍保留；B 切回 R1 确认未受影响，刷新后 R1 仍完整、重新进入 R2 仍为空。
8. **375×812 夜间模式与 zh/en**：用 375×812 触屏、夜间模式、中文的隔离上下文打开新房间，发一条含超长且末尾带括号与标点 URL 的文本；打开共享内容 →“链接”搜索，确认页面与面板无横向溢出、长 URL 以省略号截断、跳转/复制按钮不小于 36×36，复制得到精确 URL，空态为中文。用页面语言下拉框切到 English（共享面板保持展开），确认标签、占位符与空态重译，夜间模式与无溢出保持。

说明：此前另一次独立的部署版双端复测曾用外部临时方式把信令指向本地 Nostr 转发器（不改应用代码或默认 ICE，只替换信令端点，不能当作公共节点或 NAT 验证）；那是一次单独的测试设置，本节使用 `signal=auto` 的手工步骤不需要也不包含该设置。

核对每个下载文件的大小与 SHA-256，记录浏览器/系统版本、部署地址、传输方式、脱敏步骤结果、脱敏截图及页面错误/CSP 违规计数；每次复测使用独立目录，失败日志与截图留在该目录。共享证据中不要写房间密钥、完整 URL、IP、peer ID、显示名或令牌等原始值，必要时替换为占位符。本地自动测试覆盖基础流程、分页、删除不回放与房间隔离；部署版双端复测是人工验收，未接入 CI，也不替代真实公共节点、物理采集或跨 NAT 验证。

## 12. 已知限制

- **对称型 NAT / 严格防火墙**：无 TURN 时可能直接连不上；15 秒看门狗后会明确报错。同网段/VPN（如 host 候选可达）是零成本替代。
- **Full-Mesh 规模**：每人对每人一条媒体连接和一条文件连接。人数多时各端上行与解码压力上升。没有合流或订阅控制。文件发送使用独立收件会话并共用四通道缓冲上限。
- **大文件内存**：接收端全量在内存组装 Blob；发送端按片从 `File.slice` 读取无整文件常驻。超大文件失败风险随接收端内存上升。
- **手动码体积**：随候选数量增长，超过 QR 容量（2953 字节）时只有文本可用；且双方仍须能直连。
- **公共节点可用性**：内置列表是尽力而为，节点可能关停、限流或被网络屏蔽；可用顶栏面板换成自有节点后「应用已保存节点」。
- **链接泄露即入房**：没有口令二次校验、没有管理员踢人等服务端治理（浏览器端断开仅关本地会话）。
- **本机历史与保管**：聊天记录和附件只在本机保留 48 小时（每次写入或离开刷新），需要在线且声明聊天能力的对端才能回放缺失历史；没有在线来源时只能恢复本机已有记录。清除站点数据会丢失本机历史，服务端没有备份；删除或清空只影响本机。
- **旧版本互操作**：协议只保证当前实现与「未声明新能力」的旧路径共存；没有完整的跨版本测试矩阵。新版能力位（`fa1`、`chat-v1`、`voice-v1`、`viewer-quality-v1`、`ti`）缺失时各自回退。
- **浏览器存储配额**：代码上限是每源 512 MiB 附件 + 每房间 200 条记录，但浏览器可能给更小的配额；配额失败会显式提示并停止该次持久化，不静默降级为明文。512 MiB 附件上限是同源共享的：shell 里同时在线的多个房间一起计入，新附件可能淘汰别的在线房间的最旧附件字节（聊天记录本身按房间保留，淘汰的是可重新请求的附件副本）。
- **多房间资源**：同一页面最多 4 个在线房间（每个 iframe 一个完整引擎实例），每个实例有自己的连接、定时器、聊天存储连接和媒体元素。后台房间保持连接但静音，且不允许获取摄像头/麦克风（共享设备只给可见房间）；设备被可见房间占用时，其他房间的采集会失败并提示。刷新只重新加入外层 URL 指向的房间，其他已保存房间需重新点击。

## 13. 维护者速查

### 13.1 想改什么，先看哪里

| 目标 | 位置 | 同步检查 |
| --- | --- | --- |
| 房间路由/分享链接 | `app.js` 的 `parseHash`、`buildShareUrls`、`enterMode`。 | 改 hash 字段时同时更新 README 与第 3.1 节；留意 `clean=1` 与 `signal` 缺省。 |
| 房间密钥/派生 | `app.js` 的 `generateMnemonicToken`、`computeInfoHash`；`signaling.js` 的 `deriveRoomMaterial`；`manual-code.js` 的 `roomFingerprint`。 | 改派生会创造不兼容房间；必须同时改测试与本文 3.3。 |
| 信令节点默认值 | `signaling.js` 的 `SIGNAL_ENDPOINTS`、`app.js` 的 `DEFAULT_TRACKERS`。 | 面板、CSP 与 README 的节点说明一起改。 |
| 新增 ctrl 帧 | `setupCtrlChannel` 的 `dc.onmessage` 分派。 | 保持文本 JSON、未知类型忽略、大小上限；更新 5.2 帧表。 |
| 改文件上限/分片 | `file-transfer.js` 常量与几何函数；`app.js` 的接收配额。 | 同时检查发送端镜像、历史回放、测试与 README。 |
| 改聊天保留/逐出 | `CHAT_RETENTION_*`、`pruneChatRetention`、`pruneExpiredRoomsAtStartup`。 | 保持「密文 + 期限旁路同事务」与旧格式读取；更新 8.3/8.4。 |
| 改已保存房间清单 | `app.js` 的 `SAVED_ROOMS_*`、`sanitizeSavedRoom`、`savedRoomsFromStorage`、`mutateSavedRooms`、`adoptStoredSavedRooms`、`commitSavedRooms`、`rememberRecentRoom`、`renderSavedRooms`、`renderConversationList`。 | 只存房间密钥与路由元数据并逐项校验；每次变更先读最新存储；`storage` 事件只更新列表、不碰活动会话；启动只读不写；保持单活动房间生命周期；同步 README「聊天」与本文 9.5；`tests/ui.e2e.mjs` 覆盖持久化/重开/切换/移除/清理/跨标签页同步与双标签页在线。 |
| 改 CSP | `index.html` 的 meta。 | 与 `connect-src` 的 `ws://` 例外、README 部署说明同步。 |
| 改测试/CI | `tests/package.json`、`.github/workflows/ci.yml`。 | 更新第 11 节的命令/浏览器/触发条件；`test:ui` 是 `ui.e2e.mjs` 的入口，PR/push 运行。 |

### 13.2 关键常量索引

| 组 | 常量（当前值） |
| --- | --- |
| ICE/握手 | `ICE_GATHER_TIMEOUT_MS` 2800、`MANUAL_ICE_GATHER_TIMEOUT_MS` 12000、`P2P_CONNECT_TIMEOUT_MS` 15000、`ICE_DISCONNECT_GRACE_MS` 12000。 |
| 心跳 | `CTRL_PING_INTERVAL_MS` 4000、`PING_GRACE_MS` 12000。 |
| 发现/信令 | `DISCOVERY_TIMEOUT_MS` 20000、`AUTO_FALLBACK_MS` 2000、`HELLO_TTL_MS` 25000、`SIGNAL_OFFER_TTL_MS` 30000、`TRACKER_*` 10/2/15/8 秒。 |
| 连接预算 | `MAX_BASE_PCS` 16、`MAX_HELLOS` 128、`MAX_SEEN_OFFERS` 400、`TRICKLE_MAX_CANDS` 64。 |
| 文件 | `FILE_CHANNEL_COUNT` 4、`FILE_CHUNK_SIZE` 64 KiB、高/低水位 1 MiB/256 KiB、单文件 512 MiB、接收记录 64 条/合计 512 MiB、接受 5 秒、确认 30 秒。 |
| 聊天 | 文本 2000 码点、名称 24 码点、每房间 200 条、每源附件 512 MiB、加密块 1 MiB、排除 1000 条、回放 200 条/12 KiB/50 条、报价 3 秒、尝试 3 次、捐赠窗口 60 秒、退避 800 ms、等字节 20 秒。 |
| Nostr 资格 | 时钟偏差 ±120 秒、每事件 16 个标签记录/每标签 8 字段/标签文本 1024 字符、已验证 id 缓存 1024、每 socket 64 次签名验证/10 秒。 |
| 加密信封 | 编码后 48 KiB、明文 36,836 字节、base64url、AES-GCM 12 字节 IV、MQTT/Nostr topic 128 bit、密钥 128 bit。 |

### 13.3 文档与代码的对应

- 第 2.1 节的加载关系对应 `index.html` 的 script/link 标签与 `app.js` 顶部 import。
- 第 3 节对应 `parseHash`/`buildShareUrls`/派生函数；手动码格式对应 `manual-code.js` 顶部注释。
- 第 4 节对应 `signaling.js` 与 `app.js` 的 `start*`/`handleSignalMessage`/`manual*`。
- 第 5 节对应 `createPeerConnection`、`bindPeerSession`、`setupCtrlChannel`、`armCtrlHeartbeat`、`cleanupPeer`。
- 第 6 节对应 `mungeSdpForHighBitrate`、`writePeerSenderSettings`、`applyLiveSenderBitrate`、`handleViewerQualityRequest`。
- 第 7 节对应 `file-transfer.js` 与 `sendSingleFileParallel`/`finalizeIncomingFile` 及文件回执逻辑。
- 第 8 节对应聊天处理、`persistChatRoom`、`pruneChatRetention`、`pruneExpiredRoomsAtStartup`、`sendHistFileParallel` 与语音函数。
- 第 9 节对应 `index.html` 的 meta CSP、`parseEndpointLines`、`isUsableStoredEndpoint`。

实现入口：[`index.html`](./index.html)、[`styles.css`](./styles.css)、[`app.js`](./app.js)、[`manual-code.js`](./manual-code.js)、[`file-transfer.js`](./file-transfer.js)、[`i18n.js`](./i18n.js) 与 [`signaling.js`](./signaling.js)。操作与排障见 [README](./README.md)；许可见 [LICENSE](./LICENSE)。
