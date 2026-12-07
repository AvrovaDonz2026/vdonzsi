/* v.donz.si — self-hosted i18n (zh-CN / en). No build, no CDN, no dependencies.
 * Loaded synchronously in <head> before the app script; exposes window.VDonzI18n.
 * Rules: single dictionary per locale, {named} args only, textContent only —
 * no HTML interpolation. Live re-render via the document event 'vdonzsi:langchange'.
 */
(() => {
  'use strict';

  const STORAGE_KEY = 'v_donz_si_lang_v1';
  const CHANGE_EVENT = 'vdonzsi:langchange';
  const LOCALES = ['zh-CN', 'en'];
  const DEFAULT_LOCALE = 'zh-CN';

  const DICT = {
    'zh-CN': {
      // Topbar
      'brand.title': '返回首页',
      'status.ready': '就绪',
      'signal.config.btn': '信令节点',
      'signal.config.title_attr': '信令节点配置',
      'theme.toggle.title': '切换昼 / 夜模式',
      'theme.day': '昼',
      'theme.night': '夜',
      'leave.room': '退出房间',
      'lang.label': '语言',
      'lang.aria': '选择语言',
      // Landing
      'hero.h1': '视频房和文件直传',
      'hero.p': '开房后，把链接发给对方。',
      'room.label': '房间密钥',
      'room.regen': '重新生成密钥',
      'room.regen.toast': '已生成新的 10 词助记密钥',
      'room.copy': '复制密钥',
      'room.copied': '房间密钥已复制',
      'room.input.placeholder': '输入房间密钥',
      'room.need': '请先输入或粘贴对方的房间密钥',
      'signal.auto': '信令：自动并行（Tracker + MQTT + Nostr）',
      'signal.tracker': '信令：多 Tracker',
      'signal.mqtt': '信令：MQTT over WSS',
      'signal.nostr': '信令：Nostr 中继',
      'signal.manual': '信令：手动码（离线 QR）',
      'signal.select.title': '选择信令方式',
      'card1.h3': '会议',
      'card1.p': '开摄像头或共享屏幕，和大家一起开会。',
      'card1.btn': '进入会议',
      'card2.h3': '观看 / OBS',
      'card2.p': '观看画面，或接入 OBS。',
      'card2.btn': '进入观看端',
      'card3.h3': '文件直传',
      'card3.p': '不用开摄像头。',
      'card3.btn': '进入文件快传',
      // Stage
      'ph.default.title': '等待媒体源或远端流…',
      'ph.default.sub': '开启摄像头 / 屏幕共享，或等待远端接入。',
      'ph.push.title': '尚未开启采集',
      'ph.push.sub': '点下方「开启摄像头」或「共享屏幕」开始推流；也可在右侧传文件。',
      'ph.view.title': '等待推流端接入…',
      'ph.view.sub.auto': '正在通过 Tracker、MQTT 和 Nostr 查找推流端。',
      'ph.view.sub.tracker': '房间 Hash 已向公共 Tracker 广播，推流端进入后自动直连。',
      'ph.view.sub.mqtt': '正在通过 {name} 信令等待推流端进入同一房间。',
      'ph.view.sub.manual': '用右侧「手动信令码」面板与推流端交换码，完成后自动直连。',
      'ph.file.title': '纯 P2P 文件传输',
      'ph.file.sub': '把「观看 / 文件链接」发给对方，连接后拖入文件即可互传。',
      'hud.room': 'ROOM · 多人推流',
      'hud.view': 'VIEW · 拉流',
      'hud.view.clean': 'OBS · 纯净拉流',
      'hud.file': 'FILE · 文件快传',
      'hud.stream.wait': '等待 P2P 直连…',
      'hud.stream.rtt': 'P2P 已连接 · {ms} ms',
      'hud.stream': 'P2P 已连接 · {res} @ {fps} fps · {mbps} Mbps · {ms} ms',
      'exit.clean': '退出纯净模式',
      'p2p.err.title': 'P2P 直连失败（NAT 打洞超时）',
      'p2p.err.body': '双方都在严格的 NAT / 防火墙后，未建立直连通道；本站为纯 P2P，不使用 TURN 中继。',
      'p2p.retry': '重新尝试打洞',
      'p2p.dismiss': '关闭提示',
      // Controls
      'controls.push': '采集与参数',
      'controls.view': '播放控制',
      'controls.file': '文件传输（可随时加视频流）',
      'peers.count': '已连接节点: {n}',
      'btn.cam': '开启摄像头',
      'btn.screen': '共享屏幕',
      'btn.mute': '静音麦克风',
      'btn.unmute': '取消静音',
      'btn.cam.pause': '暂停画面',
      'btn.cam.resume': '恢复画面',
      'btn.stop': '停止采集',
      'field.resolution': '分辨率',
      'opt.res.3840': '4K',
      'opt.res.2560': '1440p',
      'opt.res.1920': '1080p',
      'opt.res.1280': '720p',
      'opt.res.480': '480p',
      'field.fps': '帧率',
      'opt.fps.60': '60',
      'opt.fps.30': '30',
      'opt.fps.120': '120',
      'field.bitrate': '码率上限',
      'opt.br.1': '1 Mbps',
      'opt.br.2': '2 Mbps',
      'opt.br.4': '4 Mbps',
      'opt.br.10': '10 Mbps',
      'opt.br.20': '20 Mbps',
      'opt.br.35': '35 Mbps',
      'opt.br.50': '50 Mbps',
      'field.codec': '编码（下次协商）',
      'opt.codec.auto': '自动',
      'opt.codec.av1': 'AV1',
      'opt.codec.vp9': 'VP9',
      'opt.codec.h264': 'H.264',
      'field.hint': '画面优化',
      'opt.hint.motion': '流畅优先',
      'opt.hint.detail': '细节优先',
      'chk.proaudio': '专业音频（采集或协商时应用）',
      'capture.readout': '目标 {target} · 实际 {actual}',
      'capture.wait.connection': '参数将在连接后生效',
      'capture.failed.default': '权限被拒绝或设备不可用',
      'capture.failed': '采集失败：{msg}',
      'capture.rejected': '设备不支持 {w}×{h}，保持 {cur}',
      'capture.started.cam': '摄像头已开启',
      'capture.started.screen': '屏幕共享已开启',
      'capture.stopped': '已停止本地采集',
      'settings.bitrate.applied': '码率上限已生效（{n} Mbps）',
      'settings.bitrate.rejected': '发送端拒绝了 {n} Mbps，保持原值',
      // View controls
      'opt.res.auto': '跟随推流端',
      'opt.br.auto': '跟随推流端',
      'view.quality.source': '视频来源',
      'view.quality.source.none': '等待可用视频来源…',
      'view.quality.peer': '来源 {id}',
      'view.quality.resolution': '分辨率上限',
      'view.quality.bitrate': '视频码率上限',
      'view.quality.note': '仅作用于所选来源到本接收端。仅设上限；实际值可更低，不会放大。以实时遥测为准。',
      'view.quality.status.no-source': '等待可用视频来源',
      'view.quality.status.waiting': '等待控制通道…',
      'view.quality.status.sending': '已发送请求，等待推流端应用…',
      'view.quality.status.pending': '请求已记录，等待视频轨道 / 编码器就绪。',
      'view.quality.status.applied': '推流端已应用上限；实际值可能更低。',
      'view.quality.status.partial': '码率上限已应用；无法取得源尺寸以限制分辨率。',
      'view.quality.status.unsupported': '推流端不支持此功能。',
      'view.quality.status.rejected': '推流端未能应用设置；请求未生效。',
      'view.quality.status.no-response': '推流端未响应（可能是旧版本）；设置未确认。',
      'btn.view.unmute': '取消静音 / 恢复播放',
      'btn.view.fullscreen': '全屏播放',
      'btn.view.pip': '画中画 (PiP)',
      'btn.view.clean': '预览 OBS 纯净模式',
      'btn.view.reconnect': '强制重连',
      'view.unmuted.toast': '已尝试恢复远端播放',
      'view.pip.fail': '当前无法开启画中画',
      // Share links
      'share.title': '分享链接',
      'share.meeting': '参会链接',
      'share.meeting.hint': '对方点开后进入同一会议室，可自己开摄像头或共享屏幕。',
      'share.obs': 'OBS 纯净链接',
      'share.view': '观看 / 文件链接',
      'share.copy': '复制',
      'share.copied.obs': 'OBS 纯净链接已复制',
      'share.copied.view': '观看 / 文件链接已复制',
      'share.copied.meeting': '参会链接已复制',
      // Manual codes
      'manual.title': '手动信令码',
      'manual.reset': '重置',
      'manual.intro': '① 生成邀请码并发给对方 → ② 对方应用后回传应答码 → ③ 应用应答码完成直连。全程不连信令服务器（ICE 仍会查询 STUN）。',
      'manual.offer.heading': '邀请码（Offer → 对方）',
      'manual.answer.heading': '应答码（Answer → 回传）',
      'manual.offer.placeholder': '尚未生成',
      'manual.answer.placeholder': '应用对方邀请码后自动生成',
      'manual.offer.qr.alt': '邀请码二维码',
      'manual.answer.qr.alt': '应答码二维码',
      'manual.gen': '生成邀请码',
      'manual.gen.copy': '复制邀请码',
      'manual.gen.apply': '应用邀请码',
      'manual.answer.apply': '应用应答码',
      'manual.answer.copy': '复制应答码',
      'manual.offer.copied': '邀请码已复制',
      'manual.answer.copied': '应答码已复制',
      'manual.need.offer': '请先生成邀请码',
      'manual.need.answer.yet': '应答码会在应用对方邀请码后自动生成',
      'manual.partial.ice': '（候选收集未完全完成，已用部分候选；若连接失败请重试生成）',
      'manual.offer.qr.ok': '二维码已生成（适合扫码）',
      'manual.offer.qr.big': 'SDP 较大，二维码装不下，请用文本复制传递（不保证 300–500 字符内或对称 NAT 可连，无 TURN 中继）',
      'manual.answer.qr.ok': '二维码已生成（适合扫码）',
      'manual.answer.qr.big': 'SDP 较大，二维码装不下，请用文本复制传递',
      'manual.offer.generated': '手动信令：邀请码已生成，等待对方应答…',
      'manual.answer.generated': '手动信令：应答码已生成，请回传给对方',
      'manual.answer.applying': '应答已应用，正在建立 P2P 连接…',
      'manual.handover': '手动信令：握手完成，正在 P2P 连接…',
      'manual.wait.codes': '手动信令：等待交换码…',
      'manual.reset.status': '手动信令：已重置，请重新生成并交换邀请码',
      'manual.reset.kept': '邀请已重置；已有成员保持在线',
      'manual.reset.none': '没有未完成的邀请可重置',
      'manual.no.reconnect': '手动模式无服务器可重连，请重新交换邀请码',
      'manual.error.own': '不能应用自己生成的邀请码',
      'manual.error.wrongroom': '邀请码属于另一个房间，已拒绝',
      'manual.error.applied': '该邀请码已应用过',
      'manual.error.answer.wrongroom': '应答码属于另一个房间，已拒绝',
      'manual.error.mismatch': '该应答码与当前邀请不匹配（可能已重置或重新生成过邀请码）',
      'manual.error.notforme': '应答码不是发给本机的',
      'manual.error.corrupted': '码已损坏，请让对方重发',
      'manual.error.version': '版本不匹配',
      'manual.error.toolarge': '码超出大小上限',
      'manual.error.invalid': '码内容无效',
      'manual.error.parse': '解析失败：{msg}',
      'manual.error.gen': '生成邀请码失败：{msg}',
      // Telemetry
      'stat.title': '实时遥测',
      'stat.bitrate': '视频码率',
      'stat.res': '分辨率 / 帧率',
      'stat.rtt': '往返延迟 (RTT)',
      'stat.loss': '丢包 / 编码',
      // Files
      'file.title': 'P2P 文件传输',
      'file.status.disconnected': '未连接',
      'file.status.waiting': '等待并发通道',
      'file.status.ready': '独立连接 · {n} 路并发就绪',
      'file.drop.title': '点击选择或拖入文件',
      'file.drop.sub': '独立连接 · 4 路并发 · 直传对方',
      'file.tx.send': '↑ 发送',
      'file.tx.recv': '↓ 接收',
      'file.tx.done': '完成',
      'file.tx.failed': '传输失败',
      'file.tx.save': '保存',
      'file.saved.toast': '已接收文件: {name}',
      'file.send.done': '文件发送完成 ({n}路): {name}',
      'file.send.aborted': '发送中断：{name}',
      'file.not.ready': '并发文件通道尚未就绪，请等待 P2P 连接完成',
      // Signaling status cards
      'tracker.card.title': 'Tracker 信令状态',
      'signal.card.title': '信令节点状态',
      'signal.card.title.full': 'MQTT / Nostr 信令节点状态',
      'status.ok': '已连接',
      'status.err': '离线',
      'status.retry': '重连中',
      'status.wait': '连接中',
      'group.unavailable.module': '模块未加载',
      'group.unavailable.empty': '未提供默认节点',
      'group.unavailable.default': '不可用',
      // Signaling nodes dialog
      'nodes.title': '信令节点配置',
      'nodes.close': '关闭',
      'nodes.close.title': '关闭（Esc）',
      'nodes.intro': '每行一个节点地址，支持 wss://（公网）与 ws://（本地测试）。保存只写入本浏览器；房间内用「应用已保存节点」重新寻址，已建立的连接保持。',
      'nodes.group.tracker': 'Tracker（WebTorrent WSS，自动并行与多 Tracker 模式共用）',
      'nodes.group.mqtt': 'MQTT over WSS（自动并行与 MQTT 模式共用）',
      'nodes.group.nostr': 'Nostr 中继（自动并行与 Nostr 模式共用）',
      'nodes.save': '保存',
      'nodes.restore': '恢复默认',
      'nodes.apply': '应用已保存节点',
      'nodes.apply.hint.room': '「应用已保存节点」会按当前信令方式重新寻址；已建立的 P2P 会话保持连接。',
      'nodes.apply.hint.home': '进入房间后可在此应用已保存的节点列表。',
      'nodes.apply.hint.manual': '手动码模式不连任何信令服务器，没有可应用的节点。',
      'nodes.apply.btn.title': '按当前信令方式重新寻址（保持已建立的 P2P）',
      'nodes.saved': '已保存 {n} 个节点到本浏览器。',
      'nodes.save.failed': '保存失败（浏览器存储不可用）：{msg}',
      'nodes.restore.ok': '已移除自定义列表，显示当前默认（{n} 个节点）；保存或应用后生效。',
      'nodes.restore.empty': '模块未提供默认节点。',
      'nodes.need.one': '至少需要一个有效节点；要回到默认列表请用「恢复默认」。',
      'nodes.err.hash': '第 {n} 行不应包含 # 片段：{line}',
      'nodes.err.scheme': '第 {n} 行只支持 ws:// 或 wss:// 地址：{line}',
      'nodes.err.url': '第 {n} 行不是有效的 URL：{line}',
      'nodes.err.creds': '第 {n} 行不应包含用户名/密码：{line}',
      'nodes.err.host': '第 {n} 行缺少主机名：{line}',
      'nodes.err.module': '默认节点来自 signaling.js，模块未能加载：{msg}。已保存的自定义列表仍会在房间内生效。',
      'reconnect.auto': '正在重新发起三路并行握手（Tracker + MQTT + Nostr）…',
      'reconnect.encrypted': '正在重新发起 {name} 握手…',
      'reconnect.tracker': '正在重新发起多 Tracker 握手…',
      // Global status / discovery
      'status.connecting.tracker': '正在通过多 Tracker 寻址…',
      'status.connecting.auto': '自动并行信令：Tracker + MQTT + Nostr 三路寻址中…',
      'status.connecting.encrypted': '正在通过 {name} 信令寻址…',
      'status.p2p.connected': 'P2P 已直连',
      'status.p2p.recovering': '连接波动，尝试恢复…',
      'status.p2p.failed': 'P2P 直连失败',
      'status.signaling.progress': '信令握手完成，正在 P2P 打洞…',
      'status.auto.all.offline': '寻址超时：所有信令通道均离线（{groups}），正在重连…',
      'status.auto.waiting': '寻址超时：未发现同房间对端，继续并行寻址（{groups}）…',
      'status.method.offline': '寻址超时：无在线 {name}，正在重连…',
      'status.method.waiting': '寻址超时：未发现同房间对端，继续通过 {name} 寻址…',
      'method.tracker': 'Tracker',
      'method.mqtt': 'MQTT',
      'method.nostr': 'Nostr',
      // Receiver monitor (push side)
      'rcv.title': '接收方',
      'rcv.unknown': '未知设备',
      'rcv.metrics.partial': 'W×H {res} @ {fps} fps',
      'rcv.wait': '连接中…',
      'rcv.codec': '{codec}',
      'device.os.windows': 'Windows',
      'device.os.macos': 'macOS',
      'device.os.linux': 'Linux',
      'device.os.android': 'Android',
      'device.os.ios': 'iOS',
      'device.os.other': '未知系统',
      'device.browser.chrome': 'Chrome',
      'device.browser.edge': 'Edge',
      'device.browser.firefox': 'Firefox',
      'device.browser.safari': 'Safari',
      'device.browser.obs': 'OBS',
      'device.browser.electron': 'Electron',
      'device.browser.other': '未知浏览器',

      // Peer tiles
      'tile.local.camera': '本机 · 摄像头',
      'tile.local.screen': '本机 · 屏幕共享',
      'tile.remote': '远端 · {id}',
      'tile.pin': '聚焦',
      'tile.unpin': '恢复网格',
      'tile.mute': '静音',
      'tile.unmute': '取消静音',
      'display.name.label': '显示名称',
      'display.name.placeholder': '例：小明',
      'display.name.save': '保存',
      'peer.ip.label': 'IP',
      'peer.ua.label': '浏览器 UA',
      'peer.self.label': '本机',
      'autoplay.blocked': '浏览器拦截了有声自动播放，请点击「取消静音」',
      'peer.p2p.fail.toast': '节点 {id} P2P 打洞失败（{reason}），其余成员保持在线',
      'p2p.timeout': 'ICE 打洞超时 (15s)',
      'p2p.fail.state': 'ICE 状态变为 failed',
      'diag.node': '节点: {id} | 原因: {reason}',
      'diag.local': '本地候选类型: [{types}] (无 TURN 中继)',
      // Copy
      'copy.failed': '复制失败，请手动选中复制',
      'copy.label': '已复制',
      // Misc
      'title.default': 'v.donz.si — 纯静态 WebRTC 视频与文件快传'
    },
    'en': {
      // Topbar
      'brand.title': 'Back to home',
      'status.ready': 'Ready',
      'signal.config.btn': 'Nodes',
      'signal.config.title_attr': 'Signaling nodes',
      'theme.toggle.title': 'Toggle day / night',
      'theme.day': 'Day',
      'theme.night': 'Night',
      'leave.room': 'Leave room',
      'lang.label': 'Language',
      'lang.aria': 'Choose language',
      // Landing
      'hero.h1': 'Video rooms and file sharing',
      'hero.p': 'Open a room, then share its link.',
      'room.label': 'Room key',
      'room.regen': 'New key',
      'room.regen.toast': 'New 10-word room key generated',
      'room.copy': 'Copy key',
      'room.copied': 'Room key copied',
      'room.input.placeholder': 'Enter a room key',
      'room.need': 'Enter or paste the other side\'s room key first',
      'signal.auto': 'Signaling: auto parallel (Tracker + MQTT + Nostr)',
      'signal.tracker': 'Signaling: multi-tracker',
      'signal.mqtt': 'Signaling: MQTT over WSS',
      'signal.nostr': 'Signaling: Nostr relay',
      'signal.manual': 'Signaling: manual codes (offline QR)',
      'signal.select.title': 'Choose signaling method',
      'card1.h3': 'Meeting',
      'card1.p': 'Turn on your camera or share your screen to meet together.',
      'card1.btn': 'Join meeting',
      'card2.h3': 'Watch / OBS',
      'card2.p': 'Watch a stream or add it to OBS.',
      'card2.btn': 'Open viewer',
      'card3.h3': 'File sharing',
      'card3.p': 'No camera needed.',
      'card3.btn': 'Open file drop',
      // Stage
      'ph.default.title': 'Waiting for media or a remote stream…',
      'ph.default.sub': 'Start the camera / screen share, or wait for a peer to join.',
      'ph.push.title': 'No capture yet',
      'ph.push.sub': 'Click "Camera" or "Screen" below to start pushing; or drop files on the right.',
      'ph.view.title': 'Waiting for the pusher…',
      'ph.view.sub.auto': 'Looking for the sender via Tracker, MQTT and Nostr.',
      'ph.view.sub.tracker': 'The room hash is announced to public trackers; the pusher joins automatically.',
      'ph.view.sub.mqtt': 'Waiting via {name} signaling for the pusher to enter the same room.',
      'ph.view.sub.manual': 'Exchange codes with the pusher in the "Manual codes" panel on the right.',
      'ph.file.title': 'Pure P2P file transfer',
      'ph.file.sub': 'Send the "view / file link" to the other side, then drop files to transfer.',
      'hud.room': 'ROOM · group push',
      'hud.view': 'VIEW · pull',
      'hud.view.clean': 'OBS · clean pull',
      'hud.file': 'FILE · drop',
      'hud.stream.wait': 'Waiting for P2P…',
      'hud.stream.rtt': 'P2P connected · {ms} ms',
      'hud.stream': 'P2P connected · {res} @ {fps} fps · {mbps} Mbps · {ms} ms',
      'exit.clean': 'Exit clean mode',
      'p2p.err.title': 'P2P connection failed (NAT traversal timeout)',
      'p2p.err.body': 'Both sides are behind strict NAT / firewalls and no direct path was established. This app is pure P2P and uses no TURN relay.',
      'p2p.retry': 'Retry',
      'p2p.dismiss': 'Dismiss',
      // Controls
      'controls.push': 'Capture & parameters',
      'controls.view': 'Playback controls',
      'controls.file': 'File transfer (video can join anytime)',
      'peers.count': 'Peers: {n}',
      'btn.cam': 'Camera',
      'btn.screen': 'Screen',
      'btn.mute': 'Mute mic',
      'btn.unmute': 'Unmute',
      'btn.cam.pause': 'Pause video',
      'btn.cam.resume': 'Resume video',
      'btn.stop': 'Stop capture',
      'field.resolution': 'Resolution',
      'opt.res.3840': '4K',
      'opt.res.2560': '1440p',
      'opt.res.1920': '1080p',
      'opt.res.1280': '720p',
      'opt.res.480': '480p',
      'field.fps': 'Frame rate',
      'opt.fps.60': '60',
      'opt.fps.30': '30',
      'opt.fps.120': '120',
      'field.bitrate': 'Bitrate cap (live)',
      'opt.br.1': '1 Mbps',
      'opt.br.2': '2 Mbps',
      'opt.br.4': '4 Mbps',
      'opt.br.10': '10 Mbps',
      'opt.br.20': '20 Mbps',
      'opt.br.35': '35 Mbps',
      'opt.br.50': '50 Mbps',
      'field.codec': 'Codec (next negotiation)',
      'opt.codec.auto': 'Auto',
      'opt.codec.av1': 'AV1',
      'opt.codec.vp9': 'VP9',
      'opt.codec.h264': 'H.264',
      'field.hint': 'Content hint',
      'opt.hint.motion': 'Motion',
      'opt.hint.detail': 'Detail',
      'chk.proaudio': 'Pro audio (on capture or negotiation)',
      'capture.readout': 'Target {target} · Actual {actual}',
      'capture.wait.connection': 'Settings apply once connected',
      'capture.failed.default': 'permission denied or device unavailable',
      'capture.failed': 'Capture failed: {msg}',
      'capture.rejected': 'Device rejected {w}×{h}, keeping {cur}',
      'capture.started.cam': 'Camera started',
      'capture.started.screen': 'Screen share started',
      'capture.stopped': 'Local capture stopped',
      'settings.bitrate.applied': 'Bitrate cap applied ({n} Mbps)',
      'settings.bitrate.rejected': 'Sender rejected {n} Mbps, keeping the previous cap',
      // View controls
      'opt.res.auto': 'Follow sender',
      'opt.br.auto': 'Follow sender',
      'view.quality.source': 'Video source',
      'view.quality.source.none': 'Waiting for an available video source…',
      'view.quality.peer': 'Source {id}',
      'view.quality.resolution': 'Resolution cap',
      'view.quality.bitrate': 'Video bitrate cap',
      'view.quality.note': 'Affects only the selected source → this viewer. These are caps; actual values can be lower, never upscaled. See live telemetry.',
      'view.quality.status.no-source': 'Waiting for an available video source',
      'view.quality.status.waiting': 'Waiting for the control channel…',
      'view.quality.status.sending': 'Request sent; waiting for sender…',
      'view.quality.status.pending': 'Request saved; waiting for video track / encoder.',
      'view.quality.status.applied': 'Sender applied the caps; actual values may be lower.',
      'view.quality.status.partial': 'Bitrate cap applied; source dimensions are unavailable for the resolution cap.',
      'view.quality.status.unsupported': 'Sender does not support this feature.',
      'view.quality.status.rejected': 'Sender could not apply the settings; request was not applied.',
      'view.quality.status.no-response': 'No response (possibly an older version); settings are unconfirmed.',
      'btn.view.unmute': 'Unmute / resume',
      'btn.view.fullscreen': 'Fullscreen',
      'btn.view.pip': 'PiP',
      'btn.view.clean': 'Preview OBS clean mode',
      'btn.view.reconnect': 'Reconnect',
      'view.unmuted.toast': 'Tried to resume remote playback',
      'view.pip.fail': 'Picture in picture is unavailable now',
      // Share links
      'share.title': 'Share links',
      'share.meeting': 'Meeting link',
      'share.meeting.hint': 'Opens this meeting room; they can turn on their own camera or share their screen.',
      'share.obs': 'OBS clean link',
      'share.view': 'View / file link',
      'share.copy': 'Copy',
      'share.copied.obs': 'OBS clean link copied',
      'share.copied.view': 'View / file link copied',
      'share.copied.meeting': 'Meeting link copied',
      // Manual codes
      'manual.title': 'Manual codes',
      'manual.reset': 'Reset',
      'manual.intro': '1. Generate the invite code and send it → 2. The other side applies it and sends back the answer → 3. Apply the answer to connect. No signaling server is used (ICE may still query STUN).',
      'manual.offer.heading': 'Invite code (Offer → them)',
      'manual.answer.heading': 'Answer code (Answer → back)',
      'manual.offer.placeholder': 'Not generated yet',
      'manual.answer.placeholder': 'Generated after applying their invite',
      'manual.offer.qr.alt': 'Invite code QR',
      'manual.answer.qr.alt': 'Answer code QR',
      'manual.gen': 'Generate invite',
      'manual.gen.copy': 'Copy invite',
      'manual.gen.apply': 'Apply invite',
      'manual.answer.apply': 'Apply answer',
      'manual.answer.copy': 'Copy answer',
      'manual.offer.copied': 'Invite code copied',
      'manual.answer.copied': 'Answer code copied',
      'manual.need.offer': 'Generate the invite code first',
      'manual.need.answer.yet': 'The answer code is generated after applying their invite',
      'manual.partial.ice': '(ICE gathering was not fully complete; partial candidates used — retry if the connection fails)',
      'manual.offer.qr.ok': 'QR generated (suitable for scanning)',
      'manual.offer.qr.big': 'SDP too large for a QR — copy the text instead (no guarantee within 300–500 chars or behind symmetric NAT, no TURN relay)',
      'manual.answer.qr.ok': 'QR generated (suitable for scanning)',
      'manual.answer.qr.big': 'SDP too large for a QR — copy the text instead',
      'manual.offer.generated': 'Manual signaling: invite generated, waiting for their answer…',
      'manual.answer.generated': 'Manual signaling: answer generated, send it back',
      'manual.answer.applying': 'Answer applied, establishing P2P…',
      'manual.handover': 'Manual signaling: handshake done, establishing P2P…',
      'manual.wait.codes': 'Manual signaling: waiting for the code exchange…',
      'manual.reset.status': 'Manual signaling: reset — generate and exchange codes again',
      'manual.reset.kept': 'Invite reset; connected peers stay online',
      'manual.reset.none': 'No pending invite to reset',
      'manual.no.reconnect': 'Manual mode has no server to reconnect; exchange codes again',
      'manual.error.own': 'You cannot apply your own invite code',
      'manual.error.wrongroom': 'The invite belongs to another room and was rejected',
      'manual.error.applied': 'This invite was already applied',
      'manual.error.answer.wrongroom': 'The answer belongs to another room and was rejected',
      'manual.error.mismatch': 'This answer does not match the current invite (it may have been reset or regenerated)',
      'manual.error.notforme': 'This answer is not addressed to this device',
      'manual.error.corrupted': 'The code is corrupted — ask them to resend',
      'manual.error.version': 'Version mismatch',
      'manual.error.toolarge': 'The code exceeds the size limit',
      'manual.error.invalid': 'Invalid code content',
      'manual.error.parse': 'Parse failed: {msg}',
      'manual.error.gen': 'Failed to generate invite: {msg}',
      // Telemetry
      'stat.title': 'Live telemetry',
      'stat.bitrate': 'Video bitrate',
      'stat.res': 'Resolution / FPS',
      'stat.rtt': 'Round-trip (RTT)',
      'stat.loss': 'Loss / codec',
      // Files
      'file.title': 'P2P file transfer',
      'file.status.disconnected': 'Disconnected',
      'file.status.waiting': 'Waiting for lanes',
      'file.status.ready': 'Dedicated link · {n} lanes ready',
      'file.drop.title': 'Click or drop files here',
      'file.drop.sub': 'Dedicated connection · 4 lanes · direct to peers',
      'file.tx.send': '↑ Send',
      'file.tx.recv': '↓ Recv',
      'file.tx.done': 'Done',
      'file.tx.failed': 'Failed',
      'file.tx.save': 'Save',
      'file.saved.toast': 'File received: {name}',
      'file.send.done': 'File sent ({n} lanes): {name}',
      'file.send.aborted': 'Send interrupted: {name}',
      'file.not.ready': 'File lanes are not ready yet; wait for the P2P connection',
      // Signaling status cards
      'tracker.card.title': 'Tracker signaling',
      'signal.card.title': 'Signaling nodes',
      'signal.card.title.full': 'MQTT / Nostr signaling nodes',
      'status.ok': 'Connected',
      'status.err': 'Offline',
      'status.retry': 'Retrying',
      'status.wait': 'Connecting',
      'group.unavailable.module': 'Module not loaded',
      'group.unavailable.empty': 'No default endpoints',
      'group.unavailable.default': 'Unavailable',
      // Signaling nodes dialog
      'nodes.title': 'Signaling nodes',
      'nodes.close': 'Close',
      'nodes.close.title': 'Close (Esc)',
      'nodes.intro': 'One endpoint per line; wss:// (public) and ws:// (local testing) are supported. Saving only writes to this browser; use "Apply saved nodes" inside a room to re-address — established connections are kept.',
      'nodes.group.tracker': 'Trackers (WebTorrent WSS, shared by auto & multi-tracker modes)',
      'nodes.group.mqtt': 'MQTT over WSS (shared by auto & MQTT modes)',
      'nodes.group.nostr': 'Nostr relays (shared by auto & Nostr modes)',
      'nodes.save': 'Save',
      'nodes.restore': 'Restore defaults',
      'nodes.apply': 'Apply saved nodes',
      'nodes.apply.hint.room': '"Apply saved nodes" re-addresses the current signaling method; established P2P sessions are kept.',
      'nodes.apply.hint.home': 'You can apply saved lists here once inside a room.',
      'nodes.apply.hint.manual': 'Manual codes use no signaling server; there is nothing to apply.',
      'nodes.apply.btn.title': 'Re-address by current signaling method (keeps established P2P)',
      'nodes.saved': 'Saved {n} nodes to this browser.',
      'nodes.save.failed': 'Save failed (browser storage unavailable): {msg}',
      'nodes.restore.ok': 'Custom list removed; showing current defaults ({n} nodes). Save or apply to take effect.',
      'nodes.restore.empty': 'The module provides no default nodes.',
      'nodes.need.one': 'At least one valid node is required; use "Restore defaults" to go back.',
      'nodes.err.hash': 'Line {n} must not contain a # fragment: {line}',
      'nodes.err.scheme': 'Line {n} only accepts ws:// or wss:// addresses: {line}',
      'nodes.err.url': 'Line {n} is not a valid URL: {line}',
      'nodes.err.creds': 'Line {n} must not contain username/password: {line}',
      'nodes.err.host': 'Line {n} is missing a hostname: {line}',
      'nodes.err.module': 'Defaults come from signaling.js; the module failed to load: {msg}. Saved custom lists still apply in rooms.',
      'reconnect.auto': 'Restarting parallel handshakes (Tracker + MQTT + Nostr)…',
      'reconnect.encrypted': 'Restarting the {name} handshake…',
      'reconnect.tracker': 'Restarting tracker handshakes…',
      // Global status / discovery
      'status.connecting.tracker': 'Addressing via trackers…',
      'status.connecting.auto': 'Auto parallel signaling: Tracker + MQTT + Nostr…',
      'status.connecting.encrypted': 'Addressing via {name} signaling…',
      'status.p2p.connected': 'P2P connected',
      'status.p2p.recovering': 'Connection hiccup, recovering…',
      'status.p2p.failed': 'P2P connection failed',
      'status.signaling.progress': 'Signaling handshake done, punching P2P…',
      'status.auto.all.offline': 'Addressing timed out: every signaling channel is offline ({groups}), reconnecting…',
      'status.auto.waiting': 'Addressing timed out: no peer in this room yet, still addressing ({groups})…',
      'status.method.offline': 'Addressing timed out: no {name} online, reconnecting…',
      'status.method.waiting': 'Addressing timed out: no peer yet, still addressing via {name}…',
      'method.tracker': 'Tracker',
      'method.mqtt': 'MQTT',
      'method.nostr': 'Nostr',
      // Receiver monitor (push side)
      'rcv.title': 'Receiver',
      'rcv.unknown': 'Unknown device',
      'rcv.metrics.partial': 'W×H {res} @ {fps} fps',
      'rcv.wait': 'connecting…',
      'rcv.codec': '{codec}',
      'device.os.windows': 'Windows',
      'device.os.macos': 'macOS',
      'device.os.linux': 'Linux',
      'device.os.android': 'Android',
      'device.os.ios': 'iOS',
      'device.os.other': 'Unknown OS',
      'device.browser.chrome': 'Chrome',
      'device.browser.edge': 'Edge',
      'device.browser.firefox': 'Firefox',
      'device.browser.safari': 'Safari',
      'device.browser.obs': 'OBS',
      'device.browser.electron': 'Electron',
      'device.browser.other': 'Unknown browser',
      // Peer tiles
      'tile.local.camera': 'Local · Camera',
      'tile.local.screen': 'Local · Screen',
      'tile.remote': 'Remote · {id}',
      'tile.pin': 'Pin',
      'tile.unpin': 'Unpin',
      'tile.mute': 'Mute',
      'tile.unmute': 'Unmute',
      'display.name.label': 'Display name',
      'display.name.placeholder': 'e.g. Xiaoming',
      'display.name.save': 'Save',
      'peer.ip.label': 'IP',
      'peer.ua.label': 'Browser UA',
      'peer.self.label': 'You',
      'autoplay.blocked': 'The browser blocked autoplay with sound — click "Unmute"',
      'peer.p2p.fail.toast': 'Peer {id} failed to punch through ({reason}); other peers stay online',
      'p2p.timeout': 'ICE timeout (15s)',
      'p2p.fail.state': 'ICE state became failed',
      'diag.node': 'Peer: {id} | Reason: {reason}',
      'diag.local': 'Local candidate types: [{types}] (no TURN relay)',
      // Copy
      'copy.failed': 'Copy failed — select and copy manually',
      'copy.label': 'Copied',
      // Misc
      'title.default': 'v.donz.si — pure-static WebRTC video & file transfer'
    }
  };

  let current = DEFAULT_LOCALE;

  function storedPreference() {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (LOCALES.includes(saved)) return saved;
    } catch (_) {}
    return '';
  }

  function navigatorPreference() {
    const langs = Array.isArray(navigator.languages) && navigator.languages.length
      ? navigator.languages
      : (navigator.language ? [navigator.language] : []);
    for (const raw of langs) {
      const tag = String(raw || '').toLowerCase();
      if (tag === 'zh-cn' || tag === 'zh-hans' || tag.startsWith('zh-hans-')) return 'zh-CN';
      if (LOCALES.includes(tag)) return tag;
      if (tag.startsWith('zh')) return 'zh-CN';
      if (tag.startsWith('en')) return 'en';
    }
    return '';
  }

  function resolveInitial() {
    return storedPreference() || navigatorPreference() || DEFAULT_LOCALE;
  }

  function fmt(template, args) {
    if (!args || typeof template !== 'string') return template;
    return template.replace(/\{(\w+)\}/g, (m, name) => {
      return Object.prototype.hasOwnProperty.call(args, name) ? String(args[name]) : m;
    });
  }

  function t(key, args) {
    const dict = DICT[current] || DICT[DEFAULT_LOCALE];
    const value = Object.prototype.hasOwnProperty.call(dict, key) ? dict[key] : undefined;
    const fallback = value !== undefined ? value : (DICT[DEFAULT_LOCALE][key] || key);
    return fmt(fallback, args);
  }

  function has(key) {
    return Object.prototype.hasOwnProperty.call(DICT[current] || {}, key) ||
      Object.prototype.hasOwnProperty.call(DICT[DEFAULT_LOCALE], key);
  }

  function setProperty(el, attr, key, args) {
    if (!el) return;
    const value = t(key, args);
    if (attr) el.setAttribute(attr, value);
    else if (el.textContent !== value) el.textContent = value;
  }

  // data-i18n → textContent; data-i18n-title → title attr; data-i18n-placeholder /
  // data-i18n-alt / data-i18n-aria-label → the matching attribute.
  function applyStatic() {
    document.querySelectorAll('[data-i18n]').forEach((el) => {
      setProperty(el, '', el.getAttribute('data-i18n'));
    });
    const attrMap = [
      ['data-i18n-title', 'title'],
      ['data-i18n-placeholder', 'placeholder'],
      ['data-i18n-alt', 'alt'],
      ['data-i18n-aria-label', 'aria-label']
    ];
    attrMap.forEach(([attrKey, domAttr]) => {
      document.querySelectorAll('[' + attrKey + ']').forEach((el) => {
        setProperty(el, domAttr, el.getAttribute(attrKey));
      });
    });
  }

  function applyDocumentChrome() {
    document.documentElement.lang = current;
    document.title = t('title.default');
  }

  function renderAll() {
    applyDocumentChrome();
    applyStatic();
    // App-owned live regions (status pill, mode texts, lists, transfers, tiles,
    // manual hints) re-render on this document event; see index.html.
    document.dispatchEvent(new CustomEvent(CHANGE_EVENT));
  }

  function setLanguage(lang, { persist = true } = {}) {
    if (!LOCALES.includes(lang) || lang === current) {
      if (!LOCALES.includes(lang)) return current;
      return current;
    }
    current = lang;
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, lang); } catch (_) {}
    }
    renderAll();
    return current;
  }

  function getLanguage() {
    return current;
  }

  // ---------- Boot ----------
  current = resolveInitial();
  applyDocumentChrome();
  applyStatic();

  document.addEventListener('DOMContentLoaded', renderAll);

  window.VDonzI18n = { t, has, getLanguage, setLanguage, locales: LOCALES.slice() };
})();
