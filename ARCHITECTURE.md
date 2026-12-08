# v.donz.si 架构设计文档

> 定位：纯静态托管的浏览器直连工具——多人视频房、OBS 观看端与 P2P 文件传输。没有自建后端、没有媒体中继；公共节点只帮浏览器彼此找到对方，音视频与文件不经过它们。本文只记录代码实际实现的设计与边界；操作说明见 [README](./README.md)。

## 1. 设计原则与取舍

| 维度 | 决策 | 理由与代价 |
| --- | --- | --- |
| 部署形态 | 静态文件，零构建 | `index.html` + `i18n.js` + 按需加载的 `signaling.js` 与 `vendor/`。托管方只发静态资源，不参与房间逻辑。 |
| 信令机制 | 四种可选路径：自动并行、多 Tracker、MQTT、Nostr，另有独立的手动码 | 任一公共信令都可能不可用或被网络屏蔽，多路径让新手链接默认自动并行也能完成握手。手动码完全离线、自成一条路径，不与自动并行混用。 |
| 房间隐私 | 房间密钥是 10 词助记词（词表 256 词，名义 80 bit 选择熵），只放在 URL `#hash` 里 | 静态托管服务器看不到 hash；但任何拿到链接的人都能进房，链接本身就是凭证。 |
| NAT 穿透 | 只有公共 STUN，**没有 TURN** | 不引入中继带宽成本；代价是对称型 NAT / 严格防火墙下可能直连失败，页面超时后显式报错并给出本地候选诊断，不无限等待。 |
| 多人视频 | Full-Mesh：每位成员与其他成员各一条媒体连接 | 实现简单、延迟低；连接数随人数增长，大房间受各端上行与浏览器能力限制，没有服务端扇出。 |
| 文件传输 | 独立的 `filePc` + 4 条二进制通道，与媒体连接隔开 | 文件突发流量不挤占视频的拥塞控制；代价是每对端多一条连接与内存重组缓冲。 |
| 码率 | 协商时把 SDP 上限固定在最高档，发送端再用 `RTCRtpSender` 参数做实时上限 | 切换上限不用重新协商；上限只是发送侧限制，不代表实测速率。 |

明确不支持：TURN 中继、服务端混流/转发（SFU）、大文件流式落盘（接收端在内存组装，见第 7 节）、对称型 NAT 穿透承诺。

## 2. 系统架构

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
    Peer ===>"DTLS-SRTP 音视频"| PeerB
    FilePc ===>"SCTP 文件分片"| PeerB
```

运行时边界：

- **页面本体**：`index.html` 同步加载 `i18n.js`（`window.VDonzI18n`，浏览器语言优先、手动选择只存本机）。界面字体经 Google Fonts 异步加载（`media=print` 切换手法），加载失败不影响功能。
- **旁路模块**：`signaling.js` 与 `vendor/`（MQTT 客户端、noble curves、二维码生成）只由自动并行 / MQTT / Nostr 与手动二维码**动态导入**。模块加载失败时对应模式报错并可重试，纯 Tracker 模式不受影响。
- **没有构建步骤、没有后端状态**：房间状态只存在于各浏览器页面内；刷新页面即离开房间。

## 3. 身份与寻址

- **Hash 路由**：`#push=`（推流/会议）、`#view=`（观看，`clean=1` 为纯净模式）、`#file=`（文件模式），可带 `signal=auto|tracker|mqtt|nostr|manual`。房间 hash 缺 `signal` 时按旧版多 Tracker 路径走（首页下拉的自动选择不被 URL 覆盖）。不带 `push/view/file` 的 hash 回到首页。`push`/`file` 的密钥为空时自动生成新助记词；`parseHash` 对空 `view` 仅得空房间、随后 `enterMode` 生成新助记词——点「进入观看端」按钮时才有先填密钥的校验（见 README）。
- **房间密钥**：`crypto.getRandomValues` 从 256 词表取 10 词连字符连接；输入时归一化（小写，空格/下划线折叠为连字符），手输与口播都可恢复同一房间。
- **房间在各路径上的派生**（都从归一化密钥出发，改密钥即改房间）：
  - Tracker：`SHA-1("v-donz-si-v1:" + 密钥)` 生成 `info_hash`。
  - MQTT / Nostr：`SHA-256` 后经 HKDF 派生加密 topic 与 AES-GCM 密钥（房间封包的 topic 后缀与密钥各 128 bit）。
  - 手动码：码内带同一 SHA-1 的前 4 字节指纹，用于拒绝贴错房间的码（仅防误贴，不做认证）。
- **peerId**：每页面会话随机生成；同一对端在需要确定性裁决时（如谁发起握手、谁发起 `filePc`）按字典序比较 peerId，结果两边一致。

## 4. 信令路径

新建的分享链接默认带 `signal=auto`；不带 `signal` 的旧链接走多 Tracker。自动并行下三条信令同时打开，两边在任一路径上共用一个可达节点即可完成握手；同一远端最终只建立一个会话。界面另可从首页选择单一路径。

### 4.1 Tracker（旧默认与 auto 的一条腿）

按 WebTorrent 公共 Tracker 协议用 WSS 工作：

- 发起方等 ICE 收集完成（最长 2.8 秒兜底）后把完整 SDP 一次性 `announce` 到全部在线 Tracker（non-trickle：候选随 SDP 发送）。
- 每 25 秒补发重 announce，维持一个小型预收集 offer 池，供后进者发现；已消费的 SDP 不重放。
- 后进者经任一 Tracker 收到对端 offer 后应答；同一对端从多 Tracker 同时到达时先到者胜出，冲突时保留已建立的一条，未建立则按 peerId 字典序裁决并关闭另一条。
- 每节点独立重连：指数退避（2 秒起步、15 秒封顶，另加 0~50% 抖动），连接稳定 ≥8 秒后重置退避阶梯；单节点断开不影响已建立的 P2P 连接。
- SDP 在此路径上按协议明文发送给 Tracker 节点（见第 8 节）。

### 4.2 MQTT / Nostr（加密信封）

- 节点默认列表在 `signaling.js` 的 `SIGNAL_ENDPOINTS`（MQTT 4 个、Nostr 7 个）；Tracker 默认 10 个在 `index.html` 的 `DEFAULT_TRACKERS`。以代码内置列表为准，本文不复制一份 URL 副本。
- 信令封包（`hello` / `offer` / `answer` / `ice` JSON）经 `createSignalRoom().seal()` 做 AES-GCM 加密后发出，节点只见密文与派生 topic；封包含大小上限（`MAX_ENVELOPE` 48 KiB），超限拒绝。
- `openSignalSocket` 只负责单节点连接与收发，**自身不重试**；重试与退避由页面侧按与 Tracker 相同的策略驱动（≥8 秒稳定重置、抖动退避）。
- 发现用确定性的发起方规则：收到 `hello` 后按 peerId 字典序由较小一方为该对端创建带 `offerId` 的 pending 连接并计时失效（30 秒），较大一方只应答；跨节点重复靠去重窗口合并。pending 的 offer 在到期前不重放陈旧 SDP，到期后新的 `hello` 可重建。
- 加密路径的 offer 提前建好 sendrecv 音视频槽位，后续开/关摄像头是轨道替换而非重新协商。

**Trickle ICE（仅加密信封路径）**：当且仅当两端都在 `hello` 里声明支持（`sup: 'ti'`）时，初始 SDP 去掉候选行、改由后续加密 `ice` 封包携带累计候选快照分批送达，完整 SDP 握手则保持原样不变。任一端是旧版本（未声明）时，双方都回落到随 SDP 发全部候选。Tracker、手动码与 `filePc` 不走这条：它们各自用完整 SDP 或经 ctrl 通道逐条转发候选。Trickle 只改变候选投递时机，ICE 服务器不变。

### 4.3 手动码（离线）

- 不连接任何信令服务器。用真实 `localDescription` 生成 offer/answer（ICE 等待最长 12 秒，超时标记为"部分候选"而非谎称完整），经 `deflate-raw` 压缩后封装为 `VD1:` 文本码（版本 + 标志 + CRC32 + Base64），含房间指纹、双方 peerId 与 `offerId`；压缩前后载荷上限 128 KiB。
- 一次只保留一个未决邀请（新邀请替换并关闭旧的）；贴错房间、贴错目标、重复应用、损坏或超限都会明确报错并保留原邀请。等待人工回传期间不启动 ICE 看门狗，应答应用后恢复常规看门狗。
- 装得下（≤2953 字节）时用 `signalQrDataUrl` 在本地生成二维码，纯文本与二维码等价。码体积随候选数量变化，不承诺固定长度。
- QR 与文本都只是把 SDP 带出带外信道：双方网络仍需能直连（无 TURN 时对称 NAT 仍可能失败），见 README 的操作说明。

### 4.4 节点配置面板

顶栏「信令节点」在首页与房间内共用同一面板，三组（Tracker / MQTT / Nostr）各一个多行输入（每行一个 `wss://`，`ws://` 仅本地测试）、逐组保存：非法行使整组拒绝并标行号，重复地址按首次出现去重，至少保留一个有效节点；「恢复默认」移除该组本机覆盖、回到代码内置列表。编辑/保存只写本浏览器 `localStorage`，不改当前连接；房间内点「应用已保存节点」才按现行模式重新寻址（清理未完成握手，已建立 P2P 会话保留）。节点只参与握手，面板不改变媒体路径。

## 5. Peer 与会话模型

- **一对端一会话**：`mediaPc` 承载音视频与一条 `ctrl` JSON 控制通道（设备自报、画质请求、文件元信息、文件通道协商都走它）；`filePc` 独立承载文件（第 7 节）。两条连接各自的 ICE 服务器同为下述 STUN 列表。
- **ICE 服务器（全部路径共用）**：三条公共 STUN（Google 两条 + Cloudflare 一条），**无任何 TURN**。媒体 PC 的 `iceCandidatePoolSize` 为 4；`filePc` 的池大小为 **0**（其候选在建连时经 ctrl 通道逐条转发，不做预收集——文件通道不追求抢跑）。两者的 `iceServers` 仅为 STUN，但注意：预挖 4 个候选只是媒体 PC 的冷启动优化，不带来中继能力。
- **就绪后的动作**：媒体连接 `connected/completed` 后应用发送端参数、渲染宫格；`ctrl` 就绪后按 peerId 字典序由较大一方发起 `filePc` 并行开启 4 条文件通道（`file-0`~`file-3`）。
- **失败判定时限（互不冒充）**：
  - 寻址发现提示：进入房间约 20 秒仍未发现对端时，按路径给出原因（无在线节点 / 无同房间对端），并继续寻址（连同节点重连退避）。
  - ICE 看门狗：远端描述设置后 15 秒未到达 `connected/completed`，或 ICE 状态为 `failed`，即判定 P2P 直连失败：若房内还有已连对端，只提示并清理这条会话，其余不受影响；否则弹出诊断浮层（ICE/信令状态 + 本地候选类型如 `host`/`srflx`）。
- **离开/切换房间**：统一取消定时器与套接字、关闭会话；应用层用 `runId` 与房间令牌校验每步异步续作，被放弃的连接就地关闭，避免旧房间回调串入新房间。

## 6. 媒体与画质控制

### 6.1 采集

- 分辨率/帧率是请求目标（`ideal` 约束），实际值以 `track.getSettings()` 回读为准并显示；支持时用 `applyConstraints()` 原地调整当前摄像头/屏幕轨道，不重建流。
- 屏幕共享自动把"画面优化"切到 `detail`、摄像头切到 `motion`（`contentHint`）；编码偏好（自动/AV1/VP9/H.264）通过 `setCodecPreferences` 在协商时设置，**不是热切换**，下次协商/轨道接续时生效。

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

`filePc` 与 `mediaPc` 分开的意义是拥塞控制隔离：文件突发不改变视频的 GCC 调参；文件通道在 `ctrl` 就绪后用该通道协商 `filePc`（offer/answer 与逐条 ICE 候选都经 ctrl 转发，所以池大小为 0）。

- **通道与分片**：4 条有序二进制通道 `file-0`~`file-3`。每片负载 64 KiB，前面加 8 字节小端头（`fileSeq: uint32LE` + `chunkIdx: uint32LE`）。接收端按 `chunkIdx` 直写预分配数组，允许跨通道乱序（通道内有序，通道间不保证先后）。
- **并发**：最多 2 个文件同时发送；每个文件由 `min(各接收方可用通道数, 总分片数)` 个 worker 共享递增游标切片（多接收方时同一分片扇出到每个接收方）。
- **背压**：每条通道独立监控 `bufferedAmount`（>1 MiB 暂停、降至 256 KiB 恢复，也监听 `bufferedamountlow`）。SCTP 本身提供可靠有序投递，本节背压只限制发送端缓冲占用。
- **收齐判定**：普通文件以收齐 `totalChunks` 后组装 `Blob` 自动下载为准；零字节文件走 `file-done` 控制消息完成。元信息用 ctrl 的 `file-meta`（`seq/id/name/size/mime/totalChunks`）。
- **失败处理**：发送端任一接收方通道失败即对该接收方发 `file-abort` 并标记本文件失败；接收端在会话/filePc 拆除或收到 abort 时将未完成记录置失败并释放缓冲。**未收齐的文件不会触发下载**；已完成的记录与已触发的下载不受后续断开影响。没有断点续传，失败需重发。
- **内存上限**：接收端在内存中保留全部分片再组装 Blob，文件大小受浏览器内存约束（数百 MB 一般无碍，GB 级需谨慎）；流式落盘/分片存储未实现。

## 8. 安全与隐私边界

先说结论：**房间链接（含密钥）就是全部的房间凭证**；任何拿到链接的人都能加入并看到成员画面。无服务端的账号体系。

| 路径/部件 | 谁能看到什么 |
| --- | --- |
| 静态托管 | 只能看到页面与静态资源请求；`#hash` 不发送给服务器；但运营方能看到访问日志中的 IP |
| 房间成员（P2P 内） | 音视频与文件本身；`ctrl` 的 `device-info` 发送自报的粗略设备分类（OS/浏览器/App 令牌集合、截断至 200 字的完整 UA 串、能力位）与显示名称；与任何 WebRTC 参与方一样，对端可自其连接得知你的 IP（见 README） |
| Tracker 节点 | 明文 SDP（含 ICE 候选，可暴露公网 IP）、`info_hash`、连接 IP/时序。`info_hash` 由 SHA-1(命名空间 + 归一化密钥) 派生；未泄露的密钥在 256 词表 × 10 词下的选择熵为名义 80 bit |
| MQTT / Nostr 节点 | 派生 topic、密文负载（AES-GCM）、连接 IP/时序；不知道密钥无法解密 SDP 或关联到明文房间名。节点仍可按 topic 计数同房间连接 |
| STUN 服务器 | 绑定请求与 ICE 连通性检查，看到源 IP/端口与映射探测；不参与房间逻辑 |
| 手动码 | 码本身可能被任何经手者抄录（相当于 SDP+候选外带）；CRC32 只检测意外损坏，不构成认证；没有签名，信任完全来自带外渠道 |

媒体与文件在已建立连接上走 DTLS-SRTP / SCTP 加密；信令节点的加密只覆盖 MQTT/Nostr 路径，Tracker 路径没有这层。没有 TURN 时，对端 IP 暴露给 ICE 双方是 WebRTC 的固有属性，本项目在 README 中已向用户声明。

本地存储只放非敏感偏好：界面语言、信令节点三组自定义、显示名称（上限 24 字）。房间密钥只出现在 URL 与页面内存中，不写入 storage。

## 9. 静态部署边界

- 发布物：`index.html`、`i18n.js`（必需，同步加载）、`signaling.js` 与 `vendor/`（自动并行 / MQTT / Nostr / 手动二维码时动态导入；纯 Tracker 模式缺失时不受影响，但对应模式会明确报错）。四者相对路径必须保持（模块内部用相对路径导入 `vendor/`）。
- 必须由支持安全上下文的来源提供（HTTPS，本地回环开发除外），否则摄像头/屏幕采集等设备 API 不可用。各托管平台步骤与 `CNAME` 细节见 [README](./README.md)。
- 运行时不依赖自建服务；唯一的第三方请求是公共信令/STUN 节点与可选的 Google Fonts 样式。公共节点关停或被封时，正确路径是换节点或改走手动码，不是加中继。

## 10. 测试与验证边界

- 本地端到端测试在 [`tests/meeting.e2e.mjs`](./tests/meeting.e2e.mjs)：默认在本机回环启动静态服务 + 一台本地中继替身（同一进程同时实现最小 Nostr 转发与最小 Tracker `announce` 转发），真实 Chromium（假摄像头、真实标签页屏幕捕获）。主剧本走 **Nostr 路径的四人房**：四人入房、屏幕共享、双文件并发与校验和比对六次下载、文件通道中断后接收记录显示失败。本地专属追加剧本（仅未设 `VDS_BASE_URL` 时）走 **Tracker 路径的双人房**：把 `v_donz_si_trackers_v2` 指向本地中继替身、新开 Tracker 房间，发送端依次摄像头 → 屏幕共享（品红标签页）→ 返回摄像头（`trackerSwitch`，接收端断言帧持续前进、品红标记出现后消失、发送端轨道与本地预览同源），同一会话续跑关闭首条文件通道的回归（`trackerClosedLane`：两端终局失败不假成功、恢复文件与零字节文件校验和）。本地外网被阻断且公共 STUN 被剥离，因此只验证回环主机候选，**不证明公共 Tracker / MQTT / Nostr 节点可用性或 NAT 穿透**。
- CI（[`.github/workflows/ci.yml`](./.github/workflows/ci.yml)）：PR 与推到 `main` 只跑这条本机回环 Browser E2E（Node 22），不依赖公网基础设施；「Production smoke」是独立检查，只能在 Actions 里手动触发或由每日定时运行，它把主剧本指向生产站 `https://v.donz.si/`（`trackerSwitch`/`trackerClosedLane` 仅 `!LIVE`，Production smoke 跳过），走公共自动信令——只证明当次生产流程能找到一条可用路径完成端到端握手，不逐一证明每个公共 Tracker / MQTT / Nostr 节点的健康；失败不会拦截合入，也不需要任何生产密钥。
- 公共路径边界：本地剧本里的 Tracker 与 Nostr 都走回环替身，MQTT 与手动码流程不在本地自动化覆盖内；任何单个公共节点的可用性都不由 Production smoke 逐个背书，仍需按需人工确认；不做真实设备矩阵测试，实际采集分辨率/帧率与编解码器支持以运行时统计回读为准。

## 11. 已知限制

- **对称型 NAT / 严格防火墙**：无 TURN 时可能直接连不上；15 秒看门狗后会明确报错。同网段/VPN（如 host 候选可达）是零成本替代。
- **Full-Mesh 规模**：每人对每人一条媒体 + 一条文件连接；人数多时各端上行与解码压力线性上升，没有合流或订阅控制。
- **大文件内存**：接收端全量在内存组装 Blob；发送端按片从 `File.slice` 读取无整文件常驻。超大文件失败风险随接收端内存上升。
- **手动码体积**：随候选数量增长，超过 QR 容量（2953 字节）时只有文本可用；且双方仍须能直连。
- **公共节点可用性**：内置列表是尽力而为，节点可能关停、限流或被网络屏蔽；可用顶栏面板换成自有节点后「应用已保存节点」。
- **链接泄露即入房**：没有口令二次校验、没有管理员踢人等服务端治理（浏览器端断开仅关本地会话）。

实现细节以代码为准：[`index.html`](./index.html)、[`signaling.js`](./signaling.js)、[`i18n.js`](./i18n.js)；使用与排障见 [README](./README.md)。
