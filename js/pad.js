// 手机手柄端：读动作传感器，识别“击打 / 挥动”起点并立即发给 iPad，同时以传感器频率发原始帧。
'use strict';
{
  const $ = (id) => document.getElementById(id);
  const T = NET.T;

  // 识别阈值（阶段 0 的初始值，可按试玩反馈调整）
  const JOLT_T = 6;      // 线性加速度 m/s²，超过即视为“击打/猛动”（延迟测量用）
  const SWING_T = 300;   // 角速度 °/s，超过即视为“挥动开始”（挥拍游戏用）
  const JOLT_GAP = 300, SWING_GAP = 350; // 两次触发之间的最短间隔（毫秒）

  const link = { peer: null, conn: null, fast: null };
  let code = new URLSearchParams(location.search).get('r') || '';
  let mode = 'lobby', color = '#ffd23f', seq = 0, lastT = 0;
  let lastJolt = -1e9, lastSwing = -1e9, joltArmed = true, swingArmed = true;
  let evCount = 0, hz = 0, connected = false, wakeLock = null, roundId = null, lastPing = 0, stale = false;

  // 动作识别（js/motion.js）：校准结果存在这台手机上，换手机或换拿法可在 iPad 上点“重新校准”
  const load = (k) => { try { return JSON.parse(localStorage.getItem(k)); } catch (_) { return null; } };
  // grav：只记重力读数的正负号（拿稳 1 秒就学到），倾斜类游戏够用；cal：完整校准，分方向的动作要它
  const motion = new Motion.Recognizer({
    cal: load('tg0-motion-cal'), grav: load('tg0-motion-grav'), onAction: onAction, onCal: onCal,
    onGrav: (g) => { try { localStorage.setItem('tg0-motion-grav', JSON.stringify(g)); } catch (_) {} },
  });
  let lastAct = null;
  // 动作实验室录原始数据：iPad 开始测试时让手机开录，测完要回去，方便在电脑上回放、对着真人动作调识别。最多录 7 分钟。
  const rec = { on: false, t0: 0, s: [] };
  const REC_MAX = 60 * 60 * 7 * 2; // 约 7 分钟（按每秒 120 帧算的上限）
  const q = (v, k) => (v == null || !isFinite(v) ? null : Math.round(v * k));

  $('code').value = code;
  try { $('nick').value = localStorage.getItem('tg0-nick') || ''; } catch (_) {}
  if (code) $('code').classList.add('hide');

  // ---------- 传感器 ----------
  function onMotion(e) {
    const now = performance.now();
    evCount++;
    const dt = lastT ? now - lastT : 16.7; lastT = now;
    let a;
    const acc = e.acceleration;
    if (acc && acc.x != null) a = Math.hypot(acc.x, acc.y, acc.z);
    else {
      const g = e.accelerationIncludingGravity || {};
      a = Math.abs(Math.hypot(g.x || 0, g.y || 0, g.z || 0) - 9.81);
    }
    const rr = e.rotationRate || {};
    const r = Math.hypot(rr.alpha || 0, rr.beta || 0, rr.gamma || 0);
    seq++;

    // 起点识别：只在“上升沿”触发，比等动作结束早很多
    if (a > JOLT_T && joltArmed && now - lastJolt > JOLT_GAP) {
      lastJolt = now; joltArmed = false;
      NET.send(link, [T.JOLT, seq, now]);
      if (mode === 'latency') flash();
    }
    if (a < JOLT_T * 0.5) joltArmed = true;
    if (r > SWING_T && swingArmed && now - lastSwing > SWING_GAP) {
      lastSwing = now; swingArmed = false;
      NET.send(link, [T.SWING, seq, Math.round(r), now]);
    }
    if (r < SWING_T * 0.5) swingArmed = true;

    if (rec.on && rec.s.length < REC_MAX) {
      // 一帧 10 个数：时刻（毫秒，相对开录）、去重力加速度 ×100、含重力加速度 ×100、转速 alpha/beta/gamma ×10，都是浏览器给的原样读数
      const ac = acc || {}, g = e.accelerationIncludingGravity || {};
      rec.s.push([Math.round(now - rec.t0), q(ac.x, 100), q(ac.y, 100), q(ac.z, 100), q(g.x, 100), q(g.y, 100), q(g.z, 100), q(rr.alpha, 10), q(rr.beta, 10), q(rr.gamma, 10)]);
    }
    const st = motion.feed({ t: now, acc: e.acceleration, aig: e.accelerationIncludingGravity, rot: e.rotationRate });
    if (connected) NET.send(link, [T.FRAME, seq, +a.toFixed(2), Math.round(r), Math.round(dt * 10) / 10, st.tilt, st.pitch, st.still ? 1 : 0]);
  }

  setInterval(() => {
    hz = evCount; evCount = 0;
    // iPad 每 200ms 发一次测速包；3 秒没收到说明 iPad 锁屏、离开 Wi-Fi 或关了页面
    if (connected && lastPing && performance.now() - lastPing > 3000 && !stale) { stale = true; setNet('收不到 iPad 信号'); }
    drawStats();
  }, 1000);

  async function enableSensors() {
    // iOS 13+ 必须在点按事件里直接调用 requestPermission，且页面必须是 HTTPS
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
      const res = await DeviceMotionEvent.requestPermission();
      if (res !== 'granted') throw new Error('没有获得“动作与方向”权限。请在 Safari 地址栏的“aA”菜单 → 网站设置里允许，然后刷新。');
    }
    if (!window.isSecureContext) throw new Error('页面不是 HTTPS，手机浏览器不会提供动作传感器数据。');
    window.addEventListener('devicemotion', onMotion);
  }

  async function keepAwake() {
    try { if ('wakeLock' in navigator) wakeLock = await navigator.wakeLock.request('screen'); } catch (_) {}
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { keepAwake(); if (!connected && link.peer) reconnect(); }
  });

  // ---------- 连接 ----------
  function connect() {
    setNet('正在连接…');
    if (!link.peer || link.peer.destroyed) {
      link.peer = new Peer({ debug: 1 });
      link.peer.on('open', dial);
      link.peer.on('error', (err) => {
        if (err.type === 'peer-unavailable') showErr('找不到房间 ' + code + '，请确认 iPad 上的房间码。');
        else showErr('连接出错：' + err.type);
        setNet('未连接');
      });
      link.peer.on('disconnected', () => { try { link.peer.reconnect(); } catch (_) {} });
    } else if (link.peer.open) dial();
  }

  function dial() {
    const conn = link.peer.connect(NET.roomPeerId(code), { reliable: true, serialization: 'json' });
    link.conn = conn;
    // 配对服务器找到了房间，但手机和 iPad 之间直连打不通时，WebRTC 不会报错，只会一直等。
    // 12 秒还没通就明说原因，不让人对着“正在连接…”干等。
    clearTimeout(link.dialTimer);
    link.dialTimer = setTimeout(() => {
      if (connected || link.conn !== conn) return;
      try { conn.close(); } catch (_) {}
      showErr('连不上 iPad。请确认手机和 iPad 连的是同一个 Wi-Fi，路由器没开“访客网络/AP 隔离”，然后再点开始。');
      setNet('未连接');
    }, 12000);
    conn.on('open', () => {
      clearTimeout(link.dialTimer);
      connected = true;
      link.fast = NET.openFast(conn, onFast);
      conn.send({ t: 'hi', ua: navigator.userAgent.slice(0, 120), nick: $('nick').value.trim().slice(0, 8), cal: !!motion.cal });
      $('join').classList.add('hide'); $('play').classList.remove('hide'); $('retry').classList.add('hide');
      setNet('已连接');
      pollPath();
    });
    conn.on('data', onCtrl);
    conn.on('close', lost);
    conn.on('error', lost);
  }

  function lost() {
    if (!connected) return;
    connected = false; link.fast = null;
    setNet('已断开');
    $('hint2').textContent = '连接断开了';
    $('sub2').textContent = '可能是锁屏或 Wi-Fi 切换。';
    $('retry').classList.remove('hide');
  }
  function reconnect() { $('retry').classList.add('hide'); connect(); }

  function onFast(m) {
    // 原样回传 iPad 的时间，再附上手机此刻的时间，iPad 据此算往返时间和两边时钟差
    if (m[0] === T.PING) {
      lastPing = performance.now();
      if (stale) { stale = false; setNet('已连接'); }
      NET.send(link, [T.PONG, m[1], m[2], lastPing]);
    }
  }

  function onCtrl(m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'fast') { onFast(m.d); return; }
    if (m.t === 'hello') {
      color = m.color; document.body.style.background = shade(color);
      $('who').textContent = m.name;
    }
    if (m.t === 'mode') setMode(m.m, m.msg, m.h);
    if (m.t === 'msg') $('sub2').textContent = m.text;
    if (m.t === 'fb') onFeedback(m);
    if (m.t === 'round-end') askRating(m);
    if (m.t === 'cal') motion.startCal({ quick: !!m.quick });
    if (m.t === 'rec') {
      if (m.on) { rec.on = true; rec.s = []; rec.t0 = performance.now(); }
      else { rec.on = false; if (m.dump) dumpRaw(m.id); }
    }
  }
  // PeerJS 的 JSON 通道一条消息不能超过约 16KB，所以每块 100 帧（约 5KB）；发送缓冲积压时等一等再发
  async function dumpRaw(id) {
    const s = rec.s; rec.s = [];
    const CH = 100, n = Math.max(1, Math.ceil(s.length / CH));
    for (let i = 0; i < n; i++) {
      const c = link.conn;
      if (!c || !c.open) return;
      while (c.dataChannel && c.dataChannel.bufferedAmount > 256 * 1024) await new Promise((r) => setTimeout(r, 30));
      c.send({ t: 'raw', id, i, n, t0: rec.t0, cal: motion.cal, ua: navigator.userAgent.slice(0, 160), d: s.slice(i * CH, (i + 1) * CH) });
    }
  }
  // iPad 发来的即时反馈：判定、分数、连击、名次
  function onFeedback(m) {
    const sc = $('score');
    if (m.k === 'count' || m.k === 'go') { $('hint2').textContent = m.text; sc.classList.add('hide'); if (m.k === 'go') buzz(60); return; }
    if (m.k === 'hit') {
      $('hint2').textContent = m.j + (m.g ? ' · 金球' : '') + ` +${m.pts}`;
      $('sub2').textContent = m.c >= 2 ? `连击 ${m.c}${m.mult > 1 ? '，分数 ×' + m.mult : ''}` : '继续！';
      sc.textContent = m.s + ' 分'; sc.classList.remove('hide');
      flash(m.j === '完美' ? color : '#ffffff'); buzz(m.j === '完美' ? 40 : 20);
      return;
    }
    if (m.k === 'miss') {
      $('hint2').textContent = m.j;
      $('sub2').textContent = m.text || '连击断了';
      if (m.s != null) { sc.textContent = m.s + ' 分'; sc.classList.remove('hide'); }
      buzz([30, 40, 30]);
      return;
    }
    if (m.k === 'race') {
      $('hint2').textContent = m.hold ? '抢跑，等一下…' : `第 ${m.rank} 名`;
      $('sub2').textContent = m.hold ? '马上就能出发' : (m.of > 1 ? `共 ${m.of} 人 · ` : '') + '使劲摇！';
      sc.textContent = m.pct + '%'; sc.classList.remove('hide');
      return;
    }
    // 新游戏通用的提示：大字、小字、分数、闪屏颜色、震动
    if (m.k === 'say') {
      if (m.h != null) $('hint2').textContent = String(m.h);
      if (m.s != null) $('sub2').textContent = String(m.s);
      if (m.sc != null) { sc.textContent = String(m.sc); sc.classList.remove('hide'); } else if (m.sc === null) sc.classList.add('hide');
      if (m.bg) document.body.style.background = m.bg === 'me' ? shade(color) : String(m.bg).replace(/[^#0-9a-fA-F]/g, '').slice(0, 7);
      if (m.fl) flash(m.fl === 'me' ? color : String(m.fl).replace(/[^#0-9a-fA-F]/g, '').slice(0, 7));
      if (m.bz) buzz(m.bz);
      return;
    }
    if (m.k === 'finish') { $('hint2').textContent = '到终点了！'; $('sub2').textContent = m.text; flash(color); buzz(80); }
  }
  // 认出一个动作：带着“动作开始的那一刻”（手机时钟）发给 iPad
  function onAction(act) {
    if (connected) NET.send(link, [T.ACT, seq, act.type, act.dir || '', act.strength, act.t, act.f || []]);
    if (mode === 'lab' && act.type !== 'still') {
      lastAct = act;
      $('score').textContent = Motion.label(act); $('score').classList.remove('hide');
      flash(color);
    }
  }
  // 校准过程：提示显示在手机上，同时告诉 iPad
  function onCal(c) {
    if (c.phase === 'grav') { buzz(60); flash(color); $('hint2').textContent = '好了'; $('sub2').textContent = '看 iPad'; if (link.conn && link.conn.open) link.conn.send({ t: 'cal', phase: c.phase, text: c.text }); return; }
    if (c.phase === 'hold' && c.quick) { $('hint2').textContent = '屏幕朝上，拿稳 1 秒'; $('sub2').textContent = '像遥控器一样拿，手机头朝 iPad'; if (link.conn && link.conn.open) link.conn.send({ t: 'cal', phase: 'hold', quick: 1, text: c.text }); return; }
    if (c.phase === 'done') { try { localStorage.setItem('tg0-motion-cal', JSON.stringify(c.cal)); } catch (_) {} buzz(60); flash(color); }
    else if (c.ok) buzz(40); // 上一步记下了，震一下再提示下一步
    $('hint2').textContent = c.phase === 'done' ? '校准好了' : c.text;
    $('sub2').textContent = c.phase === 'done' ? '看 iPad 上的提示做动作' : '像遥控器一样拿：屏幕朝上，手机头朝 iPad';
    if (link.conn && link.conn.open) link.conn.send({ t: 'cal', phase: c.phase, text: c.text });
  }

  // 安卓手机会震一下；iPhone 的 Safari 不支持震动，这一行在 iPhone 上什么也不做
  function buzz(p) { try { if (navigator.vibrate) navigator.vibrate(p); } catch (_) {} }

  const HINTS = {
    lobby: ['等待游戏开始', '在 iPad 上选一个游戏'],
    swing: ['像握球拍一样挥', '球落到击球线时挥动手机，抓紧手机'],
    race: ['使劲摇！', '摇得越快，车跑得越快'],
    latency: ['用笔敲一下手机侧面', '或者手指点屏幕。手机和 iPad 都会闪白'],
    lab: ['看 iPad 上的提示', '像遥控器一样拿：屏幕朝上，手机头朝 iPad。认出的动作会显示在这里'],
  };
  function setMode(m, msg, head) {
    mode = m;
    $('score').classList.add('hide');
    document.body.style.background = shade(color);
    const h = HINTS[m] || HINTS.lobby;
    $('hint2').textContent = head || h[0];
    $('sub2').textContent = msg || h[1];
  }

  // 触摸也作为一种输入，延迟测量时用来和“动作”做对比
  document.addEventListener('touchstart', (e) => {
    if (!connected || e.target.closest('button,input')) return;
    NET.send(link, [T.TAP, seq, performance.now()]);
    if (mode === 'latency') flash();
  }, { passive: true });

  function flash(bg) {
    const f = $('flash');
    f.style.background = bg || '#fff';
    f.style.transition = 'none'; f.style.opacity = '1';
    requestAnimationFrame(() => requestAnimationFrame(() => { f.style.transition = 'opacity .15s'; f.style.opacity = '0'; }));
  }

  // ---------- 主观评分 ----------
  function askRating(m) {
    roundId = m.id;
    const head = m.of > 1 ? (m.rank === 1 ? '你赢了！' : `第 ${m.rank} 名`) : '本局结束';
    $('rateRes').innerHTML = '';
    const d = document.createElement('div');
    d.style.cssText = 'font-size:30px;font-weight:900';
    d.textContent = head + (m.pb ? ' · 新纪录' : '');
    const r = document.createElement('div');
    r.className = 'dim'; r.textContent = m.result || '';
    $('rateRes').append(d, r);
    $('rate').classList.remove('hide');
  }
  [1, 2, 3, 4, 5].forEach((v) => {
    const b = document.createElement('button');
    b.textContent = v;
    b.addEventListener('click', () => { if (link.conn) link.conn.send({ t: 'rate', v, id: roundId }); $('rate').classList.add('hide'); });
    $('rateBtns').appendChild(b);
  });
  $('rateSkip').addEventListener('click', () => $('rate').classList.add('hide'));

  // ---------- 界面 ----------
  let path = null;
  async function pollPath() {
    while (connected) {
      path = await NET.pathInfo(link.conn);
      drawStats();
      await new Promise((r) => setTimeout(r, 3000));
    }
  }
  function drawStats() {
    if (!lastT) { $('stats').textContent = ''; return; }
    $('stats').textContent = `传感器 ${hz} 次/秒 · ${connected ? NET.pathLabel(path) : '未连接'} · 通道 ${link.fast && link.fast.readyState === 'open' ? '快速' : '可靠'}`;
  }
  function setNet(t) { $('net').textContent = t + (code ? ' · 房间 ' + code : ''); }
  function showErr(t) { $('err').textContent = t; $('join').classList.remove('hide'); $('play').classList.add('hide'); }
  function shade(hex) { // 玩家颜色调暗做背景
    const n = parseInt(hex.slice(1), 16), k = 0.35;
    return `rgb(${(n >> 16) * k | 0},${((n >> 8) & 255) * k | 0},${(n & 255) * k | 0})`;
  }

  $('start').addEventListener('click', () => {
    $('err').textContent = '';
    code = (code || $('code').value).replace(/\D/g, '');
    try { localStorage.setItem('tg0-nick', $('nick').value.trim().slice(0, 8)); } catch (_) {}
    if (code.length !== 4) { showErr('请输入 iPad 上显示的 4 位房间码'); return; }
    // 注意：requestPermission 必须在点按处理函数里同步发起
    enableSensors().then(() => { keepAwake(); connect(); }).catch((e) => showErr(e.message));
  });
  $('retry').addEventListener('click', reconnect);
  setNet('未连接');
}
