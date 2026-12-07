# v.donz.si 架构设计文档

> **定位**：100% 纯静态托管、零自建后端、零中继带宽成本的 VDO.Ninja 风格多人超高清 WebRTC 视频房、OBS 导播推流与 P2P 并发文件快传工具。

## 1. 核心设计原则与取舍

| 维度 | 设计决策 | 理由 | 
| ----- | ----- | ----- | 
| **部署形态** | 静态四件套（`index.html`、`i18n.js`、`signaling.js`、`vendor/`，零构建） | 新房间默认自动并行会用到 `signaling.js` 与其自带资源；`i18n.js` 负责界面中英文切换。四件套一起放到 HTTPS 静态托管并保持相对路径。Tracker 单独路径仍只用页面本身。 |
| **信令机制** | 新房间默认三路并行握手（多 Tracker 加 MQTT 加 Nostr） | 新链接默认带 `&signal=auto` 并同时打开三条信令。任意一条可用就能完成握手，旧链接不带参数时仍走多 Tracker。手动码保持独立路径不参与并行。 |
| **房间隐私** | 10 词助记密钥（256 词库 / 80-bit 熵）存入 URL `#hash` | 兼顾高熵防碰撞与口播/手输可读性（自动兼容空格与连字符）；Hash 不发往静态托管服务器，本地归一化后 SHA-1 哈希为 `info_hash` 再上公网 Tracker。 | 
| **NAT 穿透策略** | 仅公共 STUN，**禁用 TURN**，失败显式报错 | 保持绝对零服务器带宽成本；15 秒 ICE Watchdog 超时或 `failed` 时明确提示“P2P 直连失败”及本地候选诊断。 | 
| **多人视频与高码率** | Full-Mesh 多人自适应宫格 + SDP Munging + `RTCRtpSender` 热调参 | 房间内多人全互联同屏（支持单人聚焦与 OBS 多人纯净宫格），最高支持 50 Mbps 推流与 510 kbps 立体声 Opus 音频。 | 
| **文件传输** | 独立 `filePc` + 4 路并发 `RTCDataChannel` + 64KB 切片背压 | 音视频与文件拥有各自独立的 `RTCPeerConnection` 与拥塞控制；文件切片跨 4 条通道并发条带化传输，不抢占视频带宽且消除队头阻塞。 | 

## 2. 系统整体架构

整个应用只在浏览器端运行。信令节点参与发现与 SDP 交换并在房间存续期间维持可用性。Tracker 路径靠周期补发维护发现，MQTT 与 Nostr 靠 presence 心跳维持发现。建立直连后音视频帧与文件分片走端到端加密通道（DTLS-SRTP / SCTP）。

```
flowchart LR
    subgraph Push["推流端 Browser (#push=随机密钥&signal=auto)"]
        Cap["媒体采集<br/>4K/60fps · Pro Audio"]
        FileA["文件分片队列<br/>64KB + 背压流控"]
        SigA["并行信令引擎<br/>hello / offer / answer"]
    end

    subgraph PublicInfra["公共节点（仅信令）"]
        T1["WSS Tracker<br/>多节点并行"]
        MQ["MQTT over WSS<br/>加密 topic"]
        NO["Nostr 中继<br/>加密事件"]
        STUN["公共 STUN<br/>Google / Cloudflare"]
    end

    subgraph View["拉流端 / OBS 浏览器源 (#view=随机密钥&clean=1&signal=auto)"]
        Player["纯净全屏播放器<br/>实时码率/RTT遥测"]
        FileB["分片重组与自动保存"]
        SigB["并行信令引擎"]
    end

    SigA <-->|"SDP Offer / Answer"| T1
    SigA <-->|"加密信封"| MQ
    SigA <-->|"加密事件"| NO
    T1 <--> SigB
    MQ <--> SigB
    NO <--> SigB

    SigA -.->|"探测公网映射 IP:Port"| STUN
    SigB -.->|"探测公网映射 IP:Port"| STUN

    Cap ===|"SRTP 超高码率音视频直连 (最高 50 Mbps)"| Player
    FileA <===>|"独立 filePc · 4 路并发二进制通道 (file-0~3)"| FileB


```

## 3. 核心模块实现思路

### 3.1 多 Tracker 并行无服务器信令

浏览器无法直接访问传统 UDP BitTorrent Tracker，因此采用 WebTorrent 协议扩展的 **WebSocket Tracker（`wss://`）**：

1. **房间隔离**：将用户房间密钥加上命名空间前缀 `v-donz-si-v1:<roomId>`，使用 WebCrypto `SHA-1` 计算出 20 字节二进制 `info_hash`。

2. **Offer 预收集（Non-Trickle ICE）**：由于公共 Tracker 不适合高频转发零散 ICE Candidate，发起端创建 `RTCPeerConnection` 后等待 `iceGatheringState === 'complete'`（最长 2.8 秒兜底），将所有候选打包进完整 SDP Offer，再一次性向全部在线 Tracker 并行发送 `action: "announce"`。

3. **多路去重与同时入房**：同一对端可能通过多个 Tracker 同时返回 Answer；连接通常由先到的信令胜出。若 Answer 与尚未建立的 inbound Offer 会话冲突，优先保留已打开 `ctrl` 或 `RTCPeerConnection.connectionState === 'connected'` 的会话；两者都未建立时按 `peerId` 字典序裁决：较小 ID 保留 outbound，较大 ID 保留 inbound，另一条连接关闭回收。重复 Offer/Answer 仍按 `remotePeerId` 去重。

4. **多人 Mesh 池化与后进发现**：每 25 秒维护至少 2 份预收集的空闲 Offer（仅广播最新可用的一小批，不重放已消费的 SDP）并向在线 Tracker 补发；Tracker 连接断开时按指数退避（2 秒起步、上限 15 秒叠加 0~50% 抖动）自动重连并在连接稳定约 8 秒后重置退避；单个节点的重连不影响其余 Tracker 与已建立的 P2P 连接。离开房间或切换房间时统一取消重连、超时与信令定时器，避免旧套接字向新房间串扰。若进入房间约 20 秒仍未发现对端，顶栏按"无在线 Tracker"与"Tracker 在线但无同房间对端"两种原因给出提示并继续寻址。确保第 3、4、5 位成员随时加入都能与房内现有成员完成全互联（Full-Mesh），并自动渲染至自适应宫格画布（支持单画面聚焦与单人独立静音）；当某位成员打洞失败时仅隔离报错，不影响房内其余已直连成员。

### 3.1a 备选信令路径：MQTT / Nostr / 手动码

URL Hash 增加 `signal=mqtt|nostr|manual|auto` 字段并随分享链接传播。新建房间链接默认带 `&signal=auto`。自动并行下 Tracker、MQTT 与 Nostr 三条信令同时打开。两边在任一传输上共用一个可达节点即可完成握手。三组节点列表统一在顶栏「信令节点」面板维护（首页与房间共用一个实例）：每组多行输入、逐组保存（非法行整组拒绝并标出行号、重复地址去重保序、至少一个有效节点）、恢复默认（移除该组存储覆盖并显示当前 `SIGNAL_ENDPOINTS`/内置 Tracker 默认，不快照序列化，后续默认扩充在恢复后可见）。编辑与保存只写本浏览器，不改动当前套接字与状态计数；房间内「应用已保存节点」走既有重连生命周期（run bump → 共享停机 → 寻址提示与 20s 超时只重装一次 → 按当前模式重启信令），已建立 P2P 会话保留、仅清理未完成的握手会话。不带 `signal` 的旧链接仍走多 Tracker 路径。手动码保持独立。状态按传输分别展示。同一远端最终只建立一个会话。重复 offer 与 answer 按会话是否已建立裁决。

* **MQTT over WSS / Nostr 中继**：每条路径维护可编辑的公共节点列表（默认列表由自托管 `signaling.js` 模块提供，模块同时暴露 `SIGNAL_ENDPOINTS`、`openSignalSocket`（返回 `{send, close}`，自身不重试）、`createSignalRoom`（房间级加密 seal/open）与 `signalQrDataUrl`）。应用对每个节点沿用 Tracker 的连通期限 + 指数退避（按连接持续 ≥8 秒重置）+ 抖动重连逻辑。载荷不是明文 SDP：应用把信令封包（`hello`/`offer`/`answer` JSON）经 `room.seal()` 加密后发出，中转节点只见密文，房间归属由加密 topic 本身证明，封包内不再冗余指纹。**确定性发现**：收到 `hello` 后，同一对两端按 `peerId` 字典序唯一确定发起方——较小的一方为该对端创建一个专用、寻址的 pending PC 与 `offerId`（每对端同时最多一个，30 秒内无应答即作废释放，后续 hello 可重建，不会重放陈旧 SDP），较大的一方只应答；`hello` 回声与跨节点重复由按 `peerId` 的去重窗口合并。应答按 `offerId` 与对端相关联校验后才绑定；发现超时提示保持武装直到真正收到有效 Offer/Answer。所有异步等待后都按捕获的 run/方法/room 校验再继续，被放弃的 PC 就地关闭；模块加载失败与网络错误分别以真实错误提示，不吞成"成功"。备选模式的 PC 在发起时就带 sendrecv 音视频 transceiver：发起方在 `createOffer` 前添加，应答方在 `setRemoteDescription` 之后把既有 transceiver 调成 sendrecv 并 `replaceTrack`，之后开摄像头/屏幕只是 `replaceTrack`，不再 addTrack/重协商，后续视频与 ctrl/文件通道全部走既有流程。

* **Trickle ICE（加密信令内协商）**：`signal=auto` / `mqtt` / `nostr` 的加密封包新增按对协商的早发 SDP 能力位——`hello` 携带 `sup:'ti'`（表示本构建支持双向早发），`offer`/`answer` 仅在**两端都支持**时携带该位；协商成立后，初始 SDP 用单一精确替换去除 `a=candidate:` 与 `a=end-of-candidates` 行（保留 ICE 凭据与选项），候选改经同一加密信封引擎以单一 `ice` 封包传输：`{to, from, offerId, candidates, complete}`，`candidates` 为**单调累计前缀**（`candidate.toJSON()` 字段：`candidate`/`sdpMid`/`sdpMLineIndex`/`usernameFragment`，≤64 条，发送端 ~100ms 合并，逐条预算计入解码明文 ≤35KB，密封后仍低于 48KiB 上限），`complete:true` 仅出现在 `candidate===null`（全局收集结束）后的最终快照并立即发送。接收端只保留**最长已收前缀**（按收到的记录数比较，而非已放行数），`complete` 前缀即终点（其后不再接受更长前缀），乱序 / 重复 / 中间批次丢失自然恢复：SRD 完成后顺序补放未见过后缀，整个前缀排空且 `complete` 后精确调用一次 `addIceCandidate(null)`；迟到重复或更短快照不会回退状态、不会二次触发 EOC；`CandidateInit` 允许 `sdpMid`/`sdpMLineIndex`/`usernameFragment` 为 null，但至少需要一个 mid 或 m-line 锚点。生命周期：候选监听在 `setLocalDescription` 之前挂接；两端都有**闸门**——发起方等到匹配的 trickle answer 应用、应答方等到自身 offer 的 SRD 完成，之后才放行本地候选，因此每条 `ice` 快照都由**已绑定 owner** 发出（诚实发送端不存在未配对候选；未匹配 / 过期的 `ice` 直接丢弃，不做预 offer 暂存）；同一次尝试的 trickle 状态挂在 PC 上，随 keepPc 同步移交 pending→bound，单一对象贯穿全程；offer 的过期定时器在发送前武装，`signalSend` 在**密封之后**校验捕获的 runId 与 owner 身份，过期 / 闪烁 / 清理 / 重开房全部取消 flush 与队列，且过期清理绝不误删同远端的替换尝试；绑定时保留基线仲裁、不提前销毁未配对的尝试。能力位严格匹配：广告了 trickle 的 offer 若收到不带 `sup` 的 answer，不伪装成半 trickle 对（前一个 offer 无候选可补），等待 TTL 后按完整 SDP 重试。旧版本任一端未广告 `sup` 时，两端角色都保持原先随 SDP 一并发送候选（2.8s 兜底）的完整 SDP 握手，无超时回归；Tracker / 手动码 / filePc 的既有 ICE 行为不变。仍无 TURN：Trickle 只改变候选的投递时机，ICE 服务器不变。

* **手动码（离线 QR）**：完全不连任何信令服务器。发起方生成真实 `localDescription`（等待 ICE 收集完成，最多 12 秒兜底并明确提示"部分候选"而非谎称 complete），经 `CompressionStream('deflate-raw')` 压缩后封装为 `VD1:` 前缀 + 版本 + 标志 + CRC32 + Base64 的文本码；CRC 只用于意外损坏检测，不构成密码学认证。码内含房间指纹（SHA-1 前 4 字节）、双方 peerId、`offerId` 与 SDP；压缩前与解压后都设 128KB 上限，inflate 失败与超限都有界消费并明确报错。单个未决邀请同时只保留一个 PC（ctrl 通道在生成邀请时就创建，应答应用时经正常 `bindPeerSession` 注册，确定性 filePc 与后续重协商全部可用）；生成新邀请会替换并关闭旧的未决邀请；应答码只应用到匹配 `offerId`/房间/目标 的邀请，贴错、损坏、超限、版本不符或贴了自己的码都只提示并保留原邀请。等待人工回传期间不启动 15 秒 ICE 看门狗；应答应用后恢复常规看门狗。装得下时用模块的 `signalQrDataUrl` 本地生成二维码；装不下仍可纯文本复制，两者等价。码体积取决于候选数量，不承诺 300–500 字符，也不承诺对称型 NAT 打通（无 TURN）。

### 3.2 超高码率音视频调优链路

浏览器 WebRTC 默认面向普通视频会议（通常限制在 2\~4 Mbps、开启语音频段降噪）。为了达到 VDO.Ninja 级别的广电/导播画质，采用**四层叠加调优**：

1. **采集层约束**：支持 4K / 2K / 1080p 与 60/120 FPS；界面里的分辨率 / 帧率是请求目标，实际采集值以 `getSettings()` 回读为准。开启 **Pro 音频模式**时显式关闭 `echoCancellation`、`noiseSuppression`、`autoGainControl`，保留双声道 48 kHz 原始立体声。

2. **SDP Munging（协商期解锁上限）**：

   * 在 `m=video` 段注入 `b=AS:<kbps>` 和 `b=TIAS:<bps>`，并在视频 `a=fmtp` 行追加 `x-google-max-bitrate` 与 `x-google-start-bitrate`。

   * 在 `m=audio` 的 Opus `a=fmtp` 行追加 `stereo=1;sprop-stereo=1;maxaveragebitrate=510000;cbr=1;useinbandfec=1`。

3. **编解码器偏好与内容提示**：

   * 通过 `RTCRtpTransceiver.setCodecPreferences()` 优先协商 **AV1 / VP9 / H.264**。

   * 根据场景设置 `track.contentHint`：屏幕共享自动设为 `detail`（文字锐利不糊），摄像头设为 `motion`（动态流畅）。

4. **推流期实时热调参**：

   * 通过 `RTCRtpSender.setParameters()` 动态修改 `maxBitrate`（最高 50 Mbps）、`maxFramerate`、`scaleResolutionDownBy`（默认 `1`）及 `degradationPreference: 'maintain-resolution'`，**切换码率 / 帧率上限无需断线重连**；码率是发送上限，不等于实测网络速率。
   * 分辨率 / 帧率变更会尝试应用到当前摄像头或屏幕轨道（浏览器支持 `applyConstraints()` 时原地生效）；编码偏好仍按现有协商路径，在下次协商 / 连接时生效。
   * 接收端可按视频来源通过既有 `ctrl` DataChannel 为本条 P2P 连接请求分辨率 / 码率上限；推流端按连接独立应用，Auto 恢复源分辨率与推流端自身码率上限。目标只是上限，受源尺寸与网络限制且不会放大；无活动轨道、旧版本或参数被拒绝时会明确显示状态。

### 3.3 显式 P2P 打洞失败检测（No-TURN 策略）

为了避免对称型 NAT 环境下页面无限期“转圈”：

* **双阶段状态分离**：先展示 Tracker 信令连接数（如 `6/9`），确认已收到对端 Offer/Answer 后进入“正在 P2P 打洞”阶段。

* **15 秒 Watchdog + ICE 状态监听**：设置远端描述后启动 15 秒定时器；一旦 `iceConnectionState === 'failed'` 或超时仍未到达 `connected`/`completed`，立即弹出红色诊断浮层，直接告知 **P2P 直连失败**，并打印本地实际收集到的 ICE 候选类型（`host` / `srflx`），帮助用户判断是局域网/防火墙拦截还是对称型 NAT。

### 3.4 双 PeerConnection 隔离与多路并发文件传输

为了避免大文件突发流量冲击 50 Mbps 超清视频流的拥塞控制（GCC），应用将媒体流与文件流拆分到**两条完全独立的 `RTCPeerConnection`**：

* **`mediaPc`（媒体主连接）**：仅承载高码率音视频轨道 + 轻量级 `ctrl` JSON 控制通道。

* **`filePc`（文件专用连接）**：`ctrl` 通道就绪后，由 `peerId` 字典序较大的一方自动发起，直接复用 `ctrl` 通道通过 Trickle ICE 毫秒级建连（不增加公网 Tracker 负担），并在其上并行开启 **4 条二进制 DataChannel（`file-0` \~ `file-3`）**。

**多路并发条带化与背压机制**：

1. **多文件并发**：队列支持最多 **2 个文件同时传输**，元信息通过 `ctrl` 通道发送（`file-meta` 携带 `seq` 编号与 `totalChunks`）。

2. **4 路切片并发**：每个文件启动 4 个并发 Worker，共享递增切片游标，以 **64 KB** 切片并封装 **8 字节二进制头（`4B fileSeq + 4B chunkIdx`）**，通过 `file-0` \~ `file-3` 并行发送。

3. **独立背压流控**：每条通道各自监控 `bufferedAmount`（超过 `1 MB` 暂停、降至 `256 KB` 恢复），互不阻塞。

4. **乱序直写重组**：接收端在任意通道收到分片后，直接按 `chunkIdx` 写入预分配数组 `chunks[chunkIdx]`，收齐后组装 `Blob` 自动触发下载。

## 4. 静态部署与 OBS 使用指南

### 一键静态托管

把仓库中的 `index.html`、`i18n.js`、`signaling.js` 与 `vendor/` 目录一起推送到以下任意平台即可（**必须使用 HTTPS**，否则浏览器会禁用摄像头与屏幕采集 API；四者的相对路径必须保持不变，`i18n.js` 提供界面语言切换，MQTT / Nostr 模式与手动二维码依赖旁路的 `signaling.js` 及其自带资源）：

* **GitHub Pages**：仓库 Settings → Pages → 指向根目录。

* **Cloudflare Pages / Vercel / Netlify**：直接上传整个目录即可上线。

### URL Hash 路由规范

* **推流端**：`https://v.donz.si/#push=<10词助记密钥>&signal=auto`

* **普通观看端**：`https://v.donz.si/#view=<10词助记密钥>&signal=auto`

* **OBS 纯净模式**：`https://v.donz.si/#view=<10词助记密钥>&clean=1&signal=auto`

  * 在 OBS 中添加 **浏览器源（Browser Source）**，分辨率设为 `1920×1080`（或 `3840×2160`），勾选 **“通过 OBS 控制音频”** 即可直接接入导播台。

* **纯文件模式**：`https://v.donz.si/#file=<10词助记密钥>&signal=auto`

## 5. 已知边界与后续可扩展方向

* **超大文件（> 2 GB）内存限制**：当前接收端使用内存 `Blob` 组装分片，数百 MB 至 1\~2 GB 通常无压力；若需传输 10 GB+ 超大文件，可接入 Chrome 的 **File System Access API**（`showSaveFilePicker`）直接流式落盘。

* **国内网络下的公共节点连通性**：内置 10 个公共 WSS Tracker（涵盖 WebTorrent 社区节点与 PeerTube 公共中继）以及 4 个 MQTT / 7 个 Nostr 公共节点（MQTT / Nostr 的默认列表由自托管 `signaling.js` 的 `SIGNAL_ENDPOINTS` 提供；其中本次在 Tracker / MQTT / Nostr 三组新增的 8 个节点均经实际浏览器验证协议转发；所有公共节点不承诺可用性）；顶栏「信令节点」面板提供可持久化的三组自定义列表（非法行整组拒绝、重复去重、恢复默认即移除覆盖），房间内可一键「应用已保存节点」按当前信令方式重新寻址且保留已建立的 P2P 会话；如果特定网络环境屏蔽了默认节点，可随时替换为可用的地址。

* **对称型 NAT**：按设计原则不引入 TURN，遇到此类网络时最快的无成本替代是让两端连入同一虚拟局域网（如 Tailscale / ZeroTier），此时 ICE 会直接走 `host` 候选秒通。