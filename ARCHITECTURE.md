# v.donz.si 架构设计文档

> **定位**：100% 纯静态托管、零自建后端、零中继带宽成本的 VDO.Ninja 风格多人超高清 WebRTC 视频房、OBS 导播推流与 P2P 并发文件快传工具。

## 1. 核心设计原则与取舍

| 维度 | 设计决策 | 理由 | 
| ----- | ----- | ----- | 
| **部署形态** | 单文件 HTML（零构建、零外部 JS 依赖） | 直接丢进 GitHub Pages / Cloudflare Pages / Vercel 甚至双击打开即可运行，不依赖第三方 CDN 存活。 | 
| **信令机制** | 9 个公共 WebTorrent WSS Tracker 并行握手 | 彻底免去自建 WebSocket 信令服务器；多节点并行可对冲单个免费节点抽风或高延迟。 | 
| **房间隐私** | 10 词助记密钥（256 词库 / 80-bit 熵）存入 URL `#hash` | 兼顾高熵防碰撞与口播/手输可读性（自动兼容空格与连字符）；Hash 不发往静态托管服务器，本地归一化后 SHA-1 哈希为 `info_hash` 再上公网 Tracker。 | 
| **NAT 穿透策略** | 仅公共 STUN，**禁用 TURN**，失败显式报错 | 保持绝对零服务器带宽成本；15 秒 ICE Watchdog 超时或 `failed` 时明确提示“P2P 直连失败”及本地候选诊断。 | 
| **多人视频与高码率** | Full-Mesh 多人自适应宫格 + SDP Munging + `RTCRtpSender` 热调参 | 房间内多人全互联同屏（支持单人聚焦与 OBS 多人纯净宫格），最高支持 50 Mbps 推流与 510 kbps 立体声 Opus 音频。 | 
| **文件传输** | 独立 `filePc` + 4 路并发 `RTCDataChannel` + 64KB 切片背压 | 音视频与文件拥有各自独立的 `RTCPeerConnection` 与拥塞控制；文件切片跨 4 条通道并发条带化传输，不抢占视频带宽且消除队头阻塞。 | 

## 2. 系统整体架构

整个应用只在浏览器端运行，公共网络节点仅参与最初 1\~3 秒的“牵线”与公网 IP 探测，建立直连后所有音视频帧与文件分片均走端到端加密通道（DTLS-SRTP / SCTP）。

```
flowchart LR
    subgraph Push["推流端 Browser (#push=随机密钥)"]
        Cap["媒体采集<br/>4K/60fps · Pro Audio"]
        FileA["文件分片队列<br/>64KB + 背压流控"]
        SigA["并行信令引擎<br/>SHA-1 info_hash"]
    end

    subgraph PublicInfra["零成本公共基础设施（仅握手阶段）"]
        T1["WSS Tracker 1<br/>openwebtorrent"]
        T2["WSS Tracker 2<br/>webtorrent.dev"]
        T3["WSS Tracker 3~9<br/>ftorrent / btorrent / PeerTube 等"]
        STUN["公共 STUN<br/>Google / Cloudflare"]
    end

    subgraph View["拉流端 / OBS 浏览器源 (#view=随机密钥&clean=1)"]
        Player["纯净全屏播放器<br/>实时码率/RTT遥测"]
        FileB["分片重组与自动保存"]
        SigB["并行信令引擎"]
    end

    SigA <-->|"SDP Offer / Answer (JSON)"| T1
    SigA <-->|"并行广播"| T2
    SigA <-->|"并行广播"| T3
    T1 <--> SigB
    T2 <--> SigB
    T3 <--> SigB

    SigA -.->|"探测公网映射 IP:Port"| STUN
    SigB -.->|"探测公网映射 IP:Port"| STUN

    Cap ===|"SRTP 超高码率音视频直连 (最高 50 Mbps)"| Player
    FileA <===>|"独立 filePc · 4 路并发二进制通道 (file-0~3)"| FileB






```

## 3. 核心模块实现思路

### 3.1 多 Tracker 并行无服务器信令

浏览器无法直接访问传统 UDP BitTorrent Tracker，因此采用 WebTorrent 协议扩展的 **WebSocket Tracker（`wss://`）**：

1. **房间隔离**：将用户房间密钥加上命名空间前缀 `v-donz-si-v1:<roomId>`，使用 WebCrypto `SHA-1` 计算出 20 字节二进制 `info_hash`。

2. **Offer 预收集（Non-Trickle ICE）**：由于公共 Tracker 不适合高频转发零散 ICE Candidate，发起端创建 `RTCPeerConnection` 后等待 `iceGatheringState === 'complete'`（最长 2.8 秒兜底），将所有候选打包进完整 SDP Offer，再一次性向 9 个 Tracker 并行发送 `action: "announce"`。

3. **多路去重与同时入房**：同一对端可能通过多个 Tracker 同时返回 Answer；连接通常由先到的信令胜出。若 Answer 与尚未建立的 inbound Offer 会话冲突，优先保留已打开 `ctrl` 或 `RTCPeerConnection.connectionState === 'connected'` 的会话；两者都未建立时按 `peerId` 字典序裁决：较小 ID 保留 outbound，较大 ID 保留 inbound，另一条连接关闭回收。重复 Offer/Answer 仍按 `remotePeerId` 去重。

4. **多人 Mesh 池化与后进发现**：每 25 秒维护至少 2 份预收集的空闲 Offer 并向 9 个 Tracker 补发，确保第 3、4、5 位成员随时加入都能与房内现有成员完成全互联（Full-Mesh），并自动渲染至自适应宫格画布（支持单画面聚焦与单人独立静音）；当某位成员打洞失败时仅隔离报错，不影响房内其余已直连成员。

### 3.2 超高码率音视频调优链路

浏览器 WebRTC 默认面向普通视频会议（通常限制在 2\~4 Mbps、开启语音频段降噪）。为了达到 VDO.Ninja 级别的广电/导播画质，采用**四层叠加调优**：

1. **采集层约束**：支持 4K / 2K / 1080p 与 60/120 FPS；开启 **Pro 音频模式**时显式关闭 `echoCancellation`、`noiseSuppression`、`autoGainControl`，保留双声道 48 kHz 原始立体声。

2. **SDP Munging（协商期解锁上限）**：

   * 在 `m=video` 段注入 `b=AS:<kbps>` 和 `b=TIAS:<bps>`，并在视频 `a=fmtp` 行追加 `x-google-max-bitrate` 与 `x-google-start-bitrate`。

   * 在 `m=audio` 的 Opus `a=fmtp` 行追加 `stereo=1;sprop-stereo=1;maxaveragebitrate=510000;cbr=1;useinbandfec=1`。

3. **编解码器偏好与内容提示**：

   * 通过 `RTCRtpTransceiver.setCodecPreferences()` 优先协商 **AV1 / VP9 / H.264**。

   * 根据场景设置 `track.contentHint`：屏幕共享自动设为 `detail`（文字锐利不糊），摄像头设为 `motion`（动态流畅）。

4. **推流期实时热调参**：

   * 通过 `RTCRtpSender.setParameters()` 动态修改 `maxBitrate`（最高 50 Mbps）、`maxFramerate`、`scaleResolutionDownBy: 1` 及 `degradationPreference: 'maintain-resolution'`，**切换码率无需断线重连**。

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

将 `p2p-ninja.html` 重命名为 `index.html`，直接推送到以下任意平台即可（**必须使用 HTTPS**，否则浏览器会禁用摄像头与屏幕采集 API）：

* **GitHub Pages**：仓库 Settings → Pages → 指向根目录。

* **Cloudflare Pages / Vercel / Netlify**：直接拖入单文件目录即可上线。

### URL Hash 路由规范

* **推流端**：`https://v.donz.si/#push=<10词助记密钥>`

* **普通观看 / 文件互传端**：`https://v.donz.si/#view=<10词助记密钥>`

* **OBS 浏览器源纯净模式**：`https://v.donz.si/#view=<10词助记密钥>&clean=1`

  * 在 OBS 中添加 **浏览器源（Browser Source）**，分辨率设为 `1920×1080`（或 `3840×2160`），勾选 **“通过 OBS 控制音频”** 即可直接接入导播台。

* **纯文件快传模式**：`https://v.donz.si/#file=<10词助记密钥>`

## 5. 已知边界与后续可扩展方向

* **超大文件（> 2 GB）内存限制**：当前接收端使用内存 `Blob` 组装分片，数百 MB 至 1\~2 GB 通常无压力；若需传输 10 GB+ 超大文件，可接入 Chrome 的 **File System Access API**（`showSaveFilePicker`）直接流式落盘。

* **国内网络下的公共 Tracker 连通性**：内置了 9 个公共 WSS Tracker（涵盖 WebTorrent 社区节点与 PeerTube 公共中继），同时在首页提供了可持久化的自定义 Tracker 文本框；如果特定网络环境屏蔽了上述节点，可随时替换为可用的 WSS Tracker，或按相同接口扩展 Nostr 中继作为备用信令。

* **对称型 NAT**：按设计原则不引入 TURN，遇到此类网络时最快的无成本替代是让两端连入同一虚拟局域网（如 Tailscale / ZeroTier），此时 ICE 会直接走 `host` 候选秒通。