// 阶段 0 原型：手机 ↔ iPad 之间的连接工具（两端共用）
// 连接方式：PeerJS 公共信令服务器只负责配对；配对后数据走 WebRTC 点对点。
// 控制消息走 PeerJS 的可靠通道；传感器帧和测速包走一条额外的
// “不排队、不重传”的数据通道（ordered:false, maxRetransmits:0），丢旧包也不排队。
'use strict';
const NET = (() => {
  const PREFIX = 'tg0-motion-';            // 房间 ID 前缀，避免和别人的 PeerJS ID 冲突
  const FAST_ID = 100;                      // 双方约定的 negotiated 通道 ID

  // 消息类型（快速通道上的数组，第一个元素是类型）
  const T = { FRAME: 1, PING: 2, PONG: 3, JOLT: 4, TAP: 5, SWING: 6, ACT: 7 };
  // ACT：[7, 序号, 动作, 方向, 力度, 动作开始时刻（手机时钟）, 特征]，见 js/motion.js
  // FRAME：[1, 序号, 加速度大小, 转速大小, 帧间隔, 左右倾斜°, 抬头°, 是否静止]（后三个在校准后才有）

  function roomPeerId(code) { return PREFIX + code; }

  // 在已建立的 PeerJS 连接上再开一条不可靠的快速通道。
  // 两端都调用，negotiated:true 意味着不需要再次协商。
  function openFast(conn, onMessage) {
    const pc = conn.peerConnection;
    if (!pc) return null;
    let dc;
    try {
      dc = pc.createDataChannel('fast', { negotiated: true, id: FAST_ID, ordered: false, maxRetransmits: 0 });
    } catch (e) { console.warn('fast channel failed', e); return null; }
    dc.onmessage = (e) => { try { onMessage(JSON.parse(e.data)); } catch (_) {} };
    return dc;
  }

  // 优先走快速通道，未就绪时退回到可靠通道
  function send(link, arr) {
    const s = JSON.stringify(arr);
    if (link.fast && link.fast.readyState === 'open') { link.fast.send(s); return 'fast'; }
    if (link.conn && link.conn.open) { link.conn.send({ t: 'fast', d: arr }); return 'slow'; }
    return null;
  }

  // 读取当前实际走的网络路径：host = 局域网直连；srflx = 经路由器打洞；relay = 经云端中继（延迟会很高）
  async function pathInfo(conn) {
    if (conn && conn.native) return { local: 'native', remote: 'native', protocol: 'udp', rttMs: null };
    const pc = conn && conn.peerConnection;
    if (!pc || !pc.getStats) return null;
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach((r) => {
        if (r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId);
      });
      if (!pair) stats.forEach((r) => { if (r.type === 'candidate-pair' && r.nominated && r.state === 'succeeded') pair = r; });
      if (!pair) return null;
      const local = stats.get(pair.localCandidateId) || {};
      const remote = stats.get(pair.remoteCandidateId) || {};
      return {
        local: local.candidateType, remote: remote.candidateType,
        protocol: local.protocol,
        rttMs: pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null,
      };
    } catch (e) { return null; }
  }

  function pathLabel(p) {
    if (!p) return '检测中';
    if (p.local === 'native') return '原生 App · 局域网 UDP';
    const t = [p.local, p.remote];
    if (t.includes('relay')) return '云端中继（慢）';
    if (t.every((x) => x === 'host')) return '局域网直连';
    return '路由器打洞直连';
  }

  // 统计工具
  function pct(arr, p) {
    if (!arr.length) return NaN;
    const a = arr.slice().sort((x, y) => x - y);
    const i = Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1));
    return a[i];
  }
  function median(arr) { return pct(arr, 50); }
  function pushCap(arr, v, cap) { arr.push(v); if (arr.length > cap) arr.shift(); }

  return { PREFIX, T, roomPeerId, openFast, send, pathInfo, pathLabel, pct, median, pushCap };
})();
