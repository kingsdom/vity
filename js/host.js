// iPad 主机端：开房间、接收手机手柄、运行三个模式（挥拍 / 摇晃竞速 / 延迟测量）和记录页。
// 游戏有难度和赛程选择、开局倒数、连击、金球、抢跑、排名、历史最佳和本次胜场；手机上同步显示判定和名次。
'use strict';
{
  const $ = (id) => document.getElementById(id);
  const T = NET.T;
  const COLORS = ['#ffd23f', '#4cc9f0', '#ff6b9a', '#7bd88f'];
  const NAMES = ['黄队', '蓝队', '粉队', '绿队'];
  const TABS = [['swing', '挥拍'], ['race', '摇晃竞速'], ['lab', '动作实验室'], ['latency', '延迟测量'], ['log', '记录']];
  // 新游戏（js/games.js）用 HOST.addGame 注册进来，插在“动作实验室”前面
  const games = {};
  const slots = [null, null, null, null];
  const players = () => slots.filter(Boolean);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let peer = null, code = '', mode = 'lobby', audio = null, pingId = 0;

  // ---------- 给游戏用的动作接口 ----------
  // HOST.on('act', fn)：手机认出一个动作时调用 fn({ p, type, dir, strength, tPhone, tHost, recvAt, f })
  //   tHost = 动作开始的那一刻换算成 iPad 时钟（performance.now()），判定时用它就不受网络延迟影响
  // HOST.on('cal', fn)：手机校准进度；HOST.on('mode', fn)：切换页面；HOST.on('players', fn)：玩家变化
  // 连续量直接读玩家对象：p.tilt（左右倾斜°，右倾为正）、p.pitch（抬头°）、p.still、p.calibrated
  const hub = {};
  const emit = (ev, x) => (hub[ev] || []).forEach((fn) => { try { fn(x); } catch (e) { console.error(e); } });

  // ---------- 存储（只存在这台 iPad 的浏览器里） ----------
  const store = {
    get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
  };
  let logRows = store.get('tg0-log', []);
  let frameRows = store.get('tg0-frames', []);

  // ---------- 画布 ----------
  const cv = $('cv'), ctx = cv.getContext('2d');
  let W = 0, H = 0;
  function resize() {
    const d = window.devicePixelRatio || 1;
    W = cv.clientWidth; H = cv.clientHeight;
    cv.width = Math.round(W * d); cv.height = Math.round(H * d);
    ctx.setTransform(d, 0, 0, d, 0, 0);
  }
  const ro = new ResizeObserver(resize); ro.observe(cv);

  // ---------- 声音 ----------
  function beep(freq, dur, type, vol) {
    if (!audio) return;
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
    o.type = type || 'triangle'; o.frequency.value = freq;
    g.gain.setValueAtTime(vol || 0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + dur);
  }

  // ---------- 房间与连接 ----------
  function createRoom() {
    $('wErr').textContent = '';
    if (!audio) { try { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch (_) {} }
    code = String(1000 + Math.floor(Math.random() * 9000));
    $('create').disabled = true; $('create').textContent = '正在创建…';
    peer = new Peer(NET.roomPeerId(code), { debug: 1 });
    peer.on('open', () => {
      $('welcome').classList.add('hide'); $('hdr').classList.remove('hide');
      showRoom(); setMode(startTab && TABS.some(([k]) => k === startTab) ? startTab : 'swing');
    });
    peer.on('error', (e) => {
      if (e.type === 'unavailable-id') { peer.destroy(); createRoom(); return; }
      if (!peer.open && !players().length) {
        $('wErr').textContent = '创建失败：' + e.type + '。请检查网络后重试。';
        $('create').disabled = false; $('create').textContent = '创建房间';
      }
    });
    peer.on('disconnected', () => { try { peer.reconnect(); } catch (_) {} });
    peer.on('connection', (conn) => conn.on('open', () => addPlayer(conn)));
  }

  function showRoom() {
    const url = new URL('pad.html?r=' + code, location.href).href;
    const qr = qrcode(0, 'M'); qr.addData(url); qr.make();
    const svg = qr.createSvgTag({ cellSize: 4, margin: 2, scalable: true });
    $('qrSmall').innerHTML = svg; $('qrBigImg').innerHTML = svg;
    $('codeTxt').textContent = code; $('codeTxt2').textContent = code; $('padUrl').textContent = url;
    $('qrBig').classList.remove('hide');
  }

  function addPlayer(conn) {
    const i = slots.indexOf(null);
    if (i < 0) { conn.send({ t: 'msg', text: '房间已满（最多 4 人）' }); setTimeout(() => conn.close(), 500); return; }
    const p = {
      i, conn, fast: null, color: COLORS[i], name: NAMES[i], team: NAMES[i],
      seen: performance.now(), rtts: [], arrive: [], syncs: [], off: null, oneWay: [], rawOffsets: [], lastArr: 0, frameCnt: 0, hz: 0, a: 0, path: null, jolts: 0, taps: 0,
      swingAt: -1e9, offsets: [], score: 0, perfect: 0, good: 0, bad: 0, miss: 0, left: 0, next: 0,
      x: 0, v: 0, finish: null, cell: null,
      tilt: null, pitch: null, still: false, calibrated: false, r: 0,
    };
    slots[i] = p;
    p.fast = NET.openFast(conn, (m) => onFast(p, m));
    conn.on('data', (m) => onCtrl(p, m));
    conn.on('close', () => removePlayer(p));
    conn.on('error', () => removePlayer(p));
    conn.send({ t: 'hello', color: p.color, name: p.name });
    conn.send(modeMsg());
    beep(660, 0.12); beep(990, 0.15);
    $('qrBig').classList.add('hide');
    refreshChips(); buildLatency();
    if (games[mode] && games[mode].onJoin) games[mode].onJoin(p);
  }
  function removePlayer(p) {
    if (slots[p.i] !== p) return;
    slots[p.i] = null; refreshChips(); buildLatency();
  }

  // 每 200ms 测一次往返时间；每 2 秒看一次实际网络路径
  setInterval(() => { const now = performance.now(); players().forEach((p) => NET.send(p, [T.PING, ++pingId, now])); }, 200);
  setInterval(async () => {
    for (const p of players()) {
      // 锁屏、关页面或走出 Wi-Fi 时，WebRTC 可能要几十秒才报断开；6 秒没收到任何包就当它离开了，空出位置
      if (performance.now() - p.seen > 6000) { try { p.conn.close(); } catch (_) {} removePlayer(p); continue; }
      p.path = await NET.pathInfo(p.conn); p.hz = p.frameCnt / 2; p.frameCnt = 0;
    }
    refreshChips();
  }, 2000);

  function onCtrl(p, m) {
    if (!m || typeof m !== 'object') return;
    if (m.t === 'fast') onFast(p, m.d);
    if (m.t === 'hi' && typeof m.nick === 'string') {
      // 手机上填的名字（可不填）；只留可见字符，最多 8 个字，重名时加队色区分
      let nick = m.nick.replace(/[\u0000-\u001f\u007f<>]/g, '').trim().slice(0, 8);
      if (nick && players().some((q) => q !== p && q.name === nick)) nick += '·' + p.team.slice(0, 1);
      if (nick) { p.name = nick; p.conn.send({ t: 'hello', color: p.color, name: p.name }); refreshChips(); buildLatency(); }
    }
    if (m.t === 'hi') { p.calibrated = !!m.cal; emit('players'); }
    // 动作实验室：手机录下的原始传感器数据，分块传回（见 js/lab.js 的“保存原始数据文件”）
    if (m.t === 'raw' && Array.isArray(m.d)) emit('raw', { p, id: m.id, i: m.i | 0, n: m.n | 0, t0: +m.t0 || 0, cal: m.cal && typeof m.cal === 'object' ? m.cal : null, ua: String(m.ua || '').slice(0, 160), d: m.d });
    if (m.t === 'cal' && typeof m.phase === 'string') {
      // 快速校准（只拿稳那一步）不影响“完整校准”的状态
      if (!m.quick && m.phase !== 'grav') p.calibrated = m.phase === 'done';
      emit('cal', { p, phase: m.phase, text: String(m.text || '').slice(0, 60) });
    }
    if (m.t === 'rate') {
      const row = logRows.find((r) => r.id === m.id && r.slot === p.i);
      if (row) { row.rate = Math.max(1, Math.min(5, m.v | 0)); store.set('tg0-log', logRows); if (mode === 'log') drawLog(); }
    }
  }

  function onFast(p, m) {
    if (!Array.isArray(m)) return;
    const now = performance.now();
    p.seen = now;
    switch (m[0]) {
      case T.PONG: {
        const rtt = now - m[2];
        NET.pushCap(p.rtts, rtt, 300);
        if (m[3] != null) {
          // 时钟差 = 手机时间 − iPad 时间；只信往返最短的那次（排队最少，估得最准）
          NET.pushCap(p.syncs, { rtt, off: m[3] - (m[2] + rtt / 2) }, 50);
          p.off = p.syncs.reduce((b, x) => (x.rtt < b.rtt ? x : b)).off;
        }
        break;
      }
      case T.FRAME: {
        p.frameCnt++;
        if (p.lastArr) NET.pushCap(p.arrive, now - p.lastArr, 300);
        p.lastArr = now; p.a = +m[2] || 0; p.r = +m[3] || 0;
        if (m.length > 5) { p.tilt = m[5] == null ? null : +m[5]; p.pitch = m[6] == null ? null : +m[6]; p.still = !!m[7]; }
        if (mode === 'race') raceFrame(p, +m[4] || 16.7);
        else if (games[mode] && games[mode].onFrame) games[mode].onFrame(p, now, +m[4] || 16.7);
        break;
      }
      case T.SWING:
        oneWay(p, now, m[3]); onSwing(p, now, m[3]);
        if (games[mode] && games[mode].onSwing) games[mode].onSwing(p, { now, tPhone: +m[3], tHost: toHost(p, +m[3]), r: +m[2] || 0 });
        break;
      case T.JOLT: p.jolts++; latFlash(p); oneWay(p, now, m[2]); break;
      case T.TAP: p.taps++; latFlash(p); oneWay(p, now, m[2]); break;
      case T.ACT: {
        const tPhone = +m[5];
        if (typeof m[2] !== 'string') break;
        oneWay(p, now, tPhone);
        emit('act', { p, type: m[2].slice(0, 12), dir: String(m[3] || '').slice(0, 2), strength: +m[4] || 0, tPhone, tHost: toHost(p, tPhone), recvAt: now, f: Array.isArray(m[6]) ? m[6].slice(0, 8).map(Number) : [] });
        break;
      }
    }
  }

  // 手机时间换算成 iPad 时间；没同步好时返回 null
  function toHost(p, tPhone) { return tPhone != null && p.off != null ? tPhone - p.off : null; }
  // 事件单程实测：手机识别到动作 → iPad 收到，用同步后的时钟直接相减
  function oneWay(p, now, tPhone) { const t = toHost(p, tPhone); if (t != null) NET.pushCap(p.oneWay, now - t, 300); }

  // ---------- 模式切换 ----------
  function phoneMode() { return mode === 'log' ? 'lobby' : mode; }
  function modeMsg() { const g = games[mode]; return g ? { t: 'mode', m: mode, h: g.phone[0], msg: g.phone[1] } : { t: 'mode', m: phoneMode() }; }
  function drawTabs() { $('tabs').innerHTML = TABS.map(([k, l]) => `<button data-k="${k}" class="${k === mode ? 'on' : ''}">${l}</button>`).join(''); }
  function setMode(m) {
    if (!TABS.some(([k]) => k === m)) m = 'swing';
    const prev = games[mode];
    if (prev && prev.leave && mode !== m) prev.leave();
    mode = m;
    drawTabs();
    $('lat').classList.toggle('hide', m !== 'latency');
    $('log').classList.toggle('hide', m !== 'log');
    $('labv').classList.toggle('hide', m !== 'lab');
    cv.classList.toggle('hide', m === 'latency' || m === 'log' || m === 'lab');
    swing.state = 'idle'; race.state = 'idle';
    players().forEach((p) => p.conn.send(modeMsg()));
    if (games[m] && games[m].enter) games[m].enter();
    if (m === 'latency') buildLatency();
    if (m === 'log') drawLog();
    setOverlay();
    emit('mode', m);
  }
  $('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.k); });

  // =================== 游戏设置、纪录、胜场 ===================
  // 难度：球从顶部落到击球线的时间 D（越短越快）、两球间隔、判定窗口。每局里球会越来越快，最后一个球只剩 D 的 75%。
  const LEVELS = {
    简单: { D: 1450, gap: [1700, 2600], perfect: 90, good: 170, balls: 16 },
    普通: { D: 1150, gap: [1250, 2100], perfect: 70, good: 140, balls: 20 },
    困难: { D: 880, gap: [850, 1500], perfect: 55, good: 110, balls: 24 },
  };
  const DISTS = { 短程: 100, 长程: 250 };
  const cfg = { level: store.get('tg0-level', '普通'), dist: store.get('tg0-dist', '短程') };
  if (!LEVELS[cfg.level]) cfg.level = '普通';
  if (!DISTS[cfg.dist]) cfg.dist = '短程';
  let best = store.get('tg0-best', {});   // 历史最佳：挥拍按最高分，竞速按最短时间，按“游戏|难度或赛程|名字”记
  const wins = {};                         // 本次打开页面以来的胜场（关掉页面就清零）

  function chooser(id, opts, cur) {
    return `<div class="seg" id="${id}">${opts.map((o) => `<button data-v="${esc(o)}" class="${o === cur ? 'on' : ''}">${esc(o)}</button>`).join('')}</div>`;
  }
  function setOverlay() {
    const o = $('overlay');
    const n = players().length;
    const join = '先让家人扫码加入（点左上角二维码）';
    if (mode === 'swing' && (swing.state === 'idle' || swing.state === 'done')) {
      const done = swing.state === 'done';
      o.innerHTML = `<div class="big">${done ? winnerLine() : '挥拍击球'}</div>${done ? resultsHtml() : ''}
        <div class="dim" style="max-width:34em">${n ? '球落到白色击球带时挥动手机。连续打中有连击加倍，金色球分数翻倍，球会越来越快。' : join}</div>
        ${n ? `${chooser('lvl', Object.keys(LEVELS), cfg.level)}
        <button class="primary" id="go">${done ? '再来一局' : '开始一局'}</button>
        <button id="comp">延迟补偿：${swing.comp ? '开（方案 A2）' : '关（方案 A）'}</button>
        <div class="dim" style="font-size:14px;max-width:34em">补偿开：按手机上识别到挥动的那一刻判定击球，网络延迟不影响判定。补偿关：按 iPad 收到的时刻判定。各玩几局，比较“跟手”评分。</div>` : ''}`;
    } else if (mode === 'race' && (race.state === 'idle' || race.state === 'done')) {
      const done = race.state === 'done';
      o.innerHTML = `<div class="big">${done ? winnerLine() : '摇晃竞速'}</div>${done ? resultsHtml() : ''}
        <div class="dim" style="max-width:34em">${n ? '倒数时别摇，抢跑会晚 1.5 秒出发。听到“开”之后使劲摇，先冲过终点的赢。' : join}</div>
        ${n ? `${chooser('dist', Object.keys(DISTS), cfg.dist)}
        <button class="primary" id="go">${done ? '再比一次' : '开始比赛'}</button>` : ''}`;
    } else if (games[mode]) {
      const g = games[mode], html = g.overlay ? g.overlay() : '';
      o.innerHTML = html || '';
      if (html && g.bind) g.bind(o);
      return;
    } else o.innerHTML = '';
    const go = $('go'); if (go) go.addEventListener('click', () => (mode === 'swing' ? startSwing() : startRace()));
    const cb = $('comp'); if (cb) cb.addEventListener('click', () => { swing.comp = !swing.comp; store.set('tg0-comp', swing.comp); setOverlay(); });
    const lv = $('lvl'); if (lv) lv.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; cfg.level = b.dataset.v; store.set('tg0-level', cfg.level); setOverlay(); });
    const ds = $('dist'); if (ds) ds.addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; cfg.dist = b.dataset.v; store.set('tg0-dist', cfg.dist); setOverlay(); });
  }

  function refreshChips() {
    emit('players');
    $('players').innerHTML = players().map((p) => {
      const r = NET.median(p.rtts);
      return `<div class="chip"><span class="dot" style="background:${p.color}"></span>${esc(p.name)}<span class="dim">${NET.pathLabel(p.path)}${isNaN(r) ? '' : ' · 往返 ' + r.toFixed(0) + 'ms'}</span></div>`;
    }).join('') || '<div class="chip dim">还没有手机加入</div>';
    if (games[mode]) { if (!games[mode].busy || !games[mode].busy()) setOverlay(); return; }
    if (mode !== 'swing' && mode !== 'race') return;
    if ((mode === 'swing' && (swing.state === 'idle' || swing.state === 'done')) || (mode === 'race' && (race.state === 'idle' || race.state === 'done'))) setOverlay();
  }

  // ---------- 回合结束：排名、纪录、胜场、记录，再让手机打分 ----------
  let lastResults = [];
  function winnerLine() {
    if (!lastResults.length) return '本局结束';
    if (lastResults.length === 1) return lastResults[0].pb ? '新纪录！' : '本局结束';
    const top = lastResults.filter((r) => r.rank === 1);
    return top.length > 1 ? '平局！' : `${esc(top[0].name)} 赢了！`;
  }
  function resultsHtml() {
    if (!lastResults.length) return '';
    const tally = Object.keys(wins).length ? `<div class="dim" style="font-size:15px">本次战绩：${Object.entries(wins).map(([k, v]) => `${esc(k)} ${v} 胜`).join(' · ')}</div>` : '';
    return `<div class="results">${lastResults.map((r) => `<div><span class="dot" style="background:${r.color}"></span>${lastResults.length > 1 ? `<b>第 ${r.rank} 名</b> ` : ''}<b>${esc(r.name)}</b> ${esc(r.result)}${r.pb ? ' <span class="pb">新纪录</span>' : r.bestText ? ` <span class="dim">（最佳 ${esc(r.bestText)}）</span>` : ''}</div>`).join('')}</div>${tally}`;
  }
  // summaries: [{ p, result, sort, offset, raw }]，sort 越大越好；rec = { key, val, better: 'high'|'low', fmt }
  function endRound(game, summaries) {
    const id = Date.now().toString(36);
    const ranked = summaries.slice().sort((a, b) => b.sort - a.sort);
    ranked.forEach((s, k) => { s.rank = k && s.sort === ranked[k - 1].sort ? ranked[k - 1].rank : k + 1; });
    ranked.forEach((s) => {
      if (!s.rec) return;
      const key = s.rec.key + '|' + s.p.name, old = best[key];
      const better = s.rec.val != null && (old == null || (s.rec.better === 'high' ? s.rec.val > old : s.rec.val < old));
      s.pb = better && (old != null || s.rec.val > 0 || s.rec.better === 'low');
      if (better) best[key] = s.rec.val;
      s.bestText = best[key] != null ? s.rec.fmt(best[key]) : '';
    });
    store.set('tg0-best', best);
    if (ranked.length > 1) ranked.filter((s) => s.rank === 1).forEach((s) => { wins[s.p.name] = (wins[s.p.name] || 0) + 1; });
    lastResults = ranked.map((s) => ({ name: s.p.name, color: s.p.color, result: s.result, rank: s.rank, pb: !!s.pb, bestText: s.bestText }));
    const time = new Date().toLocaleString('zh-CN', { hour12: false });
    ranked.forEach((s) => logRows.push({ id, time, game, slot: s.p.i, name: s.p.name, result: s.result, offset: s.offset, raw: s.raw ?? null, oneWay: Math.round(NET.median(s.p.oneWay)) || null, path: NET.pathLabel(s.p.path), rtt: Math.round(NET.median(s.p.rtts)) || null, rate: null }));
    store.set('tg0-log', logRows);
    ranked.forEach((s) => s.p.conn.send({ t: 'round-end', id, rank: s.rank, of: ranked.length, result: s.result, pb: !!s.pb }));
    // 胜利音：低到高三个音
    [523, 659, 784].forEach((f, k) => setTimeout(() => beep(f, 0.18), k * 140));
  }
  function fb(p, o) { try { p.conn.send(Object.assign({ t: 'fb' }, o)); } catch (_) {} }

  // =================== 挥拍游戏 ===================
  const swing = { state: 'idle', balls: [], endAt: 0, t0: 0, lv: LEVELS.普通, comp: store.get('tg0-comp', true) };
  const WIN = 250; // 超过 ±250ms 不算这个球

  function startSwing() {
    const now = performance.now(), lv = LEVELS[cfg.level];
    swing.state = 'count'; swing.t0 = now + 3000; swing.balls = []; swing.endAt = 0; swing.lv = lv; swing.level = cfg.level;
    players().forEach((p, k) => Object.assign(p, { offsets: [], rawOffsets: [], oneWay: [], score: 0, perfect: 0, good: 0, bad: 0, miss: 0, combo: 0, maxCombo: 0, served: 0, left: lv.balls, next: swing.t0 + 600 + k * 250 }));
    players().forEach((p) => { p.conn.send({ t: 'mode', m: 'swing' }); fb(p, { k: 'count', text: '准备…' }); });
    setOverlay();
  }

  // 方案 A2：按“手机上识别到挥动的那一刻”判定，而不是按 iPad 收到的时刻，扣掉网络和排队的延迟
  function onSwing(p, now, tPhone) {
    p.swingAt = now;
    const tTrue = toHost(p, tPhone);
    const t = swing.comp && tTrue != null ? tTrue : now;
    if (mode !== 'swing') return;
    beep(220, 0.05, 'square', 0.08);
    if (swing.state !== 'play') return;
    const lv = swing.lv;
    let bestBall = null;
    for (const b of swing.balls) {
      if (b.p !== p || b.state !== 'fly') continue;
      if (Math.abs(t - b.tArr) <= WIN && (!bestBall || Math.abs(t - b.tArr) < Math.abs(t - bestBall.tArr))) bestBall = b;
    }
    if (!bestBall) return;
    const b = bestBall, off = t - b.tArr, ab = Math.abs(off);
    b.hitAt = now; b.off = off;
    p.offsets.push(off); p.rawOffsets.push(now - b.tArr);
    if (ab <= lv.good) {
      b.state = 'hit';
      const perfect = ab <= lv.perfect;
      p.combo++; p.maxCombo = Math.max(p.maxCombo, p.combo);
      const mult = p.combo >= 10 ? 3 : p.combo >= 5 ? 2 : 1;
      const pts = (perfect ? 3 : 1) * mult * (b.gold ? 2 : 1);
      p.score += pts; b.pts = pts;
      if (perfect) { b.judge = '完美'; p.perfect++; beep(b.gold ? 1175 : 880, 0.12); } else { b.judge = '不错'; p.good++; beep(660, 0.1); }
      if (p.combo === 5 || p.combo === 10) beep(1320, 0.15);
      fb(p, { k: 'hit', j: b.judge, pts, s: p.score, c: p.combo, mult, g: !!b.gold });
    } else {
      b.state = 'bad'; b.judge = off < 0 ? '太早' : '太晚'; p.bad++; p.combo = 0;
      fb(p, { k: 'miss', j: b.judge, s: p.score });
    }
  }

  function updateSwing(now) {
    if (swing.state === 'count') {
      const c = Math.ceil((swing.t0 - now) / 1000);
      if (c !== lastCount && c > 0) { beep(440, 0.15); lastCount = c; }
      if (now >= swing.t0) { swing.state = 'play'; lastCount = 0; beep(880, 0.25); players().forEach((p) => fb(p, { k: 'go', text: '开始！' })); }
      return;
    }
    if (swing.state !== 'play') return;
    const lv = swing.lv;
    for (const p of players()) {
      if (p.left > 0 && now >= p.next) {
        // 越打越快：第 k 个球的下落时间从 D 线性降到 0.75·D
        const k = p.served, D = lv.D * (1 - 0.25 * k / Math.max(1, lv.balls - 1));
        // 金球：前两个球之后约六分之一的机会
        swing.balls.push({ p, t0: now, tArr: now + D, state: 'fly', gold: k >= 2 && Math.random() < 0.17 });
        p.left--; p.served++;
        p.next = now + lv.gap[0] + Math.random() * (lv.gap[1] - lv.gap[0]);
      }
    }
    for (const b of swing.balls) if (b.state === 'fly' && now > b.tArr + WIN) { b.state = 'miss'; b.hitAt = now; b.judge = '漏'; b.p.miss++; b.p.combo = 0; fb(b.p, { k: 'miss', j: '漏了', s: b.p.score }); }
    swing.balls = swing.balls.filter((b) => !(b.hitAt && now - b.hitAt > 900) && slots.includes(b.p));
    const busy = players().some((p) => p.left > 0) || swing.balls.some((b) => b.state === 'fly');
    if (!busy) {
      if (!swing.endAt) swing.endAt = now + 900;
      else if (now > swing.endAt) {
        swing.state = 'done';
        const lvName = swing.level;
        endRound(`挥拍·${lvName}·${swing.comp ? '补偿开' : '补偿关'}`, players().map((p) => ({
          p, raw: p.rawOffsets.length ? Math.round(NET.median(p.rawOffsets)) : null,
          result: `${p.score} 分（完美 ${p.perfect} / 不错 ${p.good} / 偏差大 ${p.bad} / 漏 ${p.miss}，最高连击 ${p.maxCombo}）`,
          sort: p.score, offset: p.offsets.length ? Math.round(NET.median(p.offsets)) : null,
          rec: { key: 'swing|' + lvName, val: p.score, better: 'high', fmt: (v) => v + ' 分' },
        })));
        setOverlay();
      }
    }
  }

  function drawSwing(now) {
    const ps = players(), n = Math.max(1, ps.length), lw = W / n, lv = swing.lv;
    const hitY = H * 0.78, top = -20, speed = (hitY - top) / lv.D;
    ctx.fillStyle = '#2f7a46'; ctx.fillRect(0, 0, W, H);
    for (let y = 0; y < H; y += 80) { ctx.fillStyle = 'rgba(255,255,255,.035)'; ctx.fillRect(0, y, W, 40); }
    // 击球带：宽度 = “完美”窗口按本局起始球速换算成像素
    ctx.fillStyle = 'rgba(255,255,255,.18)'; ctx.fillRect(0, hitY - lv.perfect * speed, W, lv.perfect * speed * 2);
    ctx.fillStyle = '#e9f2e4'; ctx.fillRect(0, hitY - 2, W, 4);
    ps.forEach((p, k) => {
      const cx = lw * k + lw / 2;
      if (k) { ctx.fillStyle = 'rgba(233,242,228,.5)'; ctx.fillRect(lw * k - 1, 0, 2, H); }
      ctx.fillStyle = p.color; ctx.font = '800 22px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(`${p.name}  ${p.score || 0} 分`, cx, 34);
      ctx.font = '15px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = '#e9f2e4';
      if (swing.state === 'play' || swing.state === 'done') {
        const md = p.offsets.length ? NET.median(p.offsets) : NaN;
        ctx.fillText(`${isNaN(md) ? '' : `平均${md < 0 ? '早' : '晚'} ${Math.abs(md).toFixed(0)}ms · `}剩 ${p.left} 球`, cx, 58);
      }
      if (p.combo >= 2 && swing.state === 'play') {
        const mult = p.combo >= 10 ? 3 : p.combo >= 5 ? 2 : 1;
        ctx.font = '900 20px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = mult > 1 ? '#ffd23f' : '#e9f2e4';
        ctx.fillText(`连击 ${p.combo}${mult > 1 ? '  ×' + mult : ''}`, cx, 84);
      }
      // 球拍：收到挥动事件后立刻转动，这是“跟手”的第一感受
      const since = now - p.swingAt, sw = since < 160 ? Math.sin((since / 160) * Math.PI) : 0;
      ctx.save(); ctx.translate(cx, hitY + 46); ctx.rotate(-0.5 + sw * 1.6);
      ctx.fillStyle = '#3a2a1c'; ctx.fillRect(-5, 0, 10, 58);
      ctx.strokeStyle = p.color; ctx.lineWidth = 7; ctx.beginPath(); ctx.ellipse(0, -34, 30, 38, 0, 0, Math.PI * 2); ctx.stroke();
      ctx.strokeStyle = 'rgba(255,255,255,.45)'; ctx.lineWidth = 1.5;
      for (let g = -24; g <= 24; g += 8) { ctx.beginPath(); ctx.moveTo(g, -66); ctx.lineTo(g, -2); ctx.stroke(); ctx.beginPath(); ctx.moveTo(-28, -34 + g); ctx.lineTo(28, -34 + g); ctx.stroke(); }
      ctx.restore();
    });
    for (const b of swing.balls) {
      const k = ps.indexOf(b.p); if (k < 0) continue;
      const cx = lw * k + lw / 2, bs = (hitY - top) / (b.tArr - b.t0);
      let y = top + (now - b.t0) * bs, x = cx, r = b.gold ? 19 : 16, alpha = 1;
      if (b.state === 'hit') { const s = now - b.hitAt; y = hitY - s * 1.4; x = cx + (b.off || 0) * 0.6 * (s / 300); r *= Math.max(0.3, 1 - s / 900); }
      if (b.state === 'miss' || b.state === 'bad') alpha = Math.max(0, 1 - (now - b.hitAt) / 600);
      if (b.state === 'bad') y = top + (b.hitAt - b.t0) * bs + (now - b.hitAt) * bs;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.beginPath(); ctx.ellipse(x + 6, y + 10, r, r * 0.6, 0, 0, Math.PI * 2); ctx.fill();
      if (b.gold) { ctx.fillStyle = 'rgba(255,210,63,.35)'; ctx.beginPath(); ctx.arc(x, y, r + 9 + Math.sin(now / 90) * 3, 0, Math.PI * 2); ctx.fill(); }
      ctx.fillStyle = b.gold ? '#ffc21a' : '#d8f23a'; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x - r * 0.9, y, r * 0.9, -0.9, 0.9); ctx.stroke();
      ctx.globalAlpha = 1;
      if (b.judge && now - b.hitAt < 700) {
        ctx.font = '900 26px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
        ctx.fillStyle = b.state === 'hit' ? '#ffd23f' : '#ff6b5a';
        const ms = b.off != null ? ` ${b.off < 0 ? '早' : '晚'}${Math.abs(b.off).toFixed(0)}ms` : '';
        ctx.fillText(b.judge + (b.pts ? ` +${b.pts}` : '') + ms, cx, hitY - 70 - (now - b.hitAt) * 0.04);
      }
    }
    drawCount(now, swing.state === 'count' ? swing.t0 : 0);
  }
  function drawCount(now, t0) {
    if (!t0) return;
    const c = Math.ceil((t0 - now) / 1000);
    ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.fillRect(0, 0, W, H);
    ctx.fillStyle = '#ffd23f'; ctx.font = '900 120px Nunito, sans-serif'; ctx.textAlign = 'center'; ctx.fillText(String(Math.max(1, c)), W / 2, H / 2 + 40);
  }

  // =================== 摇晃竞速 ===================
  const race = { state: 'idle', t0: 0, order: [], firstAt: 0, len: 100, lastFb: 0 };
  const K = 0.014, DRAG = 1.2, FALSE_A = 8, HOLD = 1500;

  function startRace() {
    race.state = 'count'; race.t0 = performance.now() + 3000; race.order = []; race.firstAt = 0;
    race.dist = cfg.dist; race.len = DISTS[cfg.dist];
    players().forEach((p) => Object.assign(p, { x: 0, v: 0, finish: null, falseStart: false, holdUntil: 0, top: 0 }));
    players().forEach((p) => { p.conn.send({ t: 'mode', m: 'race' }); fb(p, { k: 'count', text: '拿稳，别摇…' }); });
    setOverlay();
  }
  function raceFrame(p, dtMs) {
    if (race.state === 'count') {
      // 抢跑：倒数时猛摇，出发时原地停 1.5 秒
      if (!p.falseStart && p.a > FALSE_A) { p.falseStart = true; p.holdUntil = race.t0 + HOLD; beep(160, 0.3, 'sawtooth', 0.12); fb(p, { k: 'miss', j: '抢跑！', text: '出发时要等 1.5 秒' }); }
      return;
    }
    if (race.state !== 'go' || p.finish != null || performance.now() < p.holdUntil) return;
    const e = Math.min(Math.max(0, p.a - 1.5), 25);
    p.v += e * K * Math.min(dtMs, 50) / 16.7; // 按手机传感器频率归一，避免高频手机占便宜
  }
  let lastCount = 0;
  function updateRace(now, dt) {
    if (race.state === 'count') {
      const c = Math.ceil((race.t0 - now) / 1000);
      if (c !== lastCount && c > 0) { beep(440, 0.15); lastCount = c; }
      if (now >= race.t0) { race.state = 'go'; beep(880, 0.3); lastCount = 0; players().forEach((p) => fb(p, { k: 'go', text: p.falseStart ? '抢跑了，等一下…' : '开！使劲摇！' })); }
      return;
    }
    if (race.state !== 'go') return;
    for (const p of players()) {
      if (p.finish != null) continue;
      p.v *= Math.exp(-DRAG * dt); p.x += p.v * dt; p.top = Math.max(p.top, p.v);
      if (p.x >= race.len) {
        p.x = race.len; p.finish = now - race.t0; race.order.push(p); beep(1040 - race.order.length * 120, 0.25); if (!race.firstAt) race.firstAt = now;
        fb(p, { k: 'finish', rank: race.order.length, text: `第 ${race.order.length} 名到终点，${(p.finish / 1000).toFixed(2)} 秒` });
      }
    }
    // 每 0.5 秒告诉手机当前名次和进度
    if (now - race.lastFb > 500) {
      race.lastFb = now;
      const order = players().slice().sort((a, b) => (a.finish ?? 1e9) - (b.finish ?? 1e9) || b.x - a.x);
      order.forEach((p, k) => { if (p.finish == null) fb(p, { k: 'race', rank: k + 1, of: order.length, pct: Math.round(p.x / race.len * 100), hold: now < p.holdUntil }); });
    }
    const all = players().every((p) => p.finish != null);
    const grace = race.len > 100 ? 25000 : 15000;
    if (all || (race.firstAt && now - race.firstAt > grace) || now - race.t0 > 120000) {
      race.state = 'done';
      endRound('摇晃竞速·' + race.dist, players().map((p) => ({
        p, offset: null,
        result: (p.finish != null ? `${(p.finish / 1000).toFixed(2)} 秒` : `未完成（${Math.round(p.x / race.len * 100)}%）`) + (p.falseStart ? '，抢跑' : ''),
        sort: p.finish != null ? -p.finish : -1e9 + p.x,
        rec: { key: 'race|' + race.dist, val: p.finish != null ? Math.round(p.finish) : null, better: 'low', fmt: (v) => (v / 1000).toFixed(2) + ' 秒' },
      })));
      setOverlay();
    }
  }
  function drawRace(now) {
    const ps = players(), n = Math.max(1, ps.length);
    ctx.fillStyle = '#1f2a24'; ctx.fillRect(0, 0, W, H);
    const lh = Math.min(170, (H - 60) / n), y0 = (H - lh * n) / 2 + 10, x0 = 70, x1 = W - 90;
    ctx.fillStyle = '#e9f2e4'; ctx.font = '800 18px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(`${race.dist || cfg.dist} · ${race.len} 米`, W / 2, 26);
    // 赛道标记：每 25 米一条
    ctx.strokeStyle = 'rgba(255,255,255,.08)'; ctx.lineWidth = 2;
    for (let m = 25; m < race.len; m += 25) { const x = x0 + (m / race.len) * (x1 - x0); ctx.beginPath(); ctx.moveTo(x, y0); ctx.lineTo(x, y0 + lh * n); ctx.stroke(); }
    for (let y = y0; y < y0 + lh * n; y += 12) for (let c = 0; c < 2; c++) { ctx.fillStyle = ((y - y0) / 12 + c) % 2 ? '#fff' : '#111'; ctx.fillRect(x1 + 30 + c * 12, y, 12, 12); }
    ps.forEach((p, k) => {
      const y = y0 + k * lh, cy = y + lh / 2;
      ctx.fillStyle = k % 2 ? '#2a3730' : '#323f37'; ctx.fillRect(0, y, W, lh);
      ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.setLineDash([18, 14]); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(0, y + lh); ctx.lineTo(W, y + lh); ctx.stroke(); ctx.setLineDash([]);
      const held = race.state === 'go' && now < p.holdUntil;
      const x = x0 + ((p.x || 0) / race.len) * (x1 - x0), wob = race.state === 'go' && p.finish == null && !held ? Math.sin(now / 40) * Math.min(3, (p.v || 0) / 3) : 0;
      // 速度线
      if (race.state === 'go' && (p.v || 0) > 6 && p.finish == null) { ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.lineWidth = 3; for (let s = 0; s < 3; s++) { ctx.beginPath(); ctx.moveTo(x - 60 - s * 14, cy - 10 + s * 10); ctx.lineTo(x - 60 - s * 14 - Math.min(60, p.v * 3), cy - 10 + s * 10); ctx.stroke(); } }
      ctx.save(); ctx.translate(x, cy + wob);
      ctx.fillStyle = 'rgba(0,0,0,.3)'; ctx.beginPath(); ctx.ellipse(4, 26, 52, 9, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.color; ctx.beginPath(); ctx.roundRect(-50, -16, 100, 30, 12); ctx.fill();
      ctx.beginPath(); ctx.roundRect(-22, -34, 46, 22, 10); ctx.fill();
      ctx.fillStyle = 'rgba(15,26,20,.8)'; ctx.beginPath(); ctx.roundRect(-14, -29, 30, 14, 6); ctx.fill();
      ctx.fillStyle = '#111'; [-30, 30].forEach((wx) => { ctx.beginPath(); ctx.arc(wx, 16, 11, 0, Math.PI * 2); ctx.fill(); });
      ctx.fillStyle = '#ccc'; [-30, 30].forEach((wx) => { ctx.beginPath(); ctx.arc(wx, 16, 4, 0, Math.PI * 2); ctx.fill(); });
      ctx.restore();
      ctx.textAlign = 'left'; ctx.font = '800 18px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = p.color;
      ctx.fillText(p.name + (p.finish != null ? `  第 ${race.order.indexOf(p) + 1} 名 ${(p.finish / 1000).toFixed(2)}s` : held ? '  抢跑，等待中…' : ''), 14, y + 24);
      const pw = Math.min(1, (p.a || 0) / 20);
      ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.fillRect(14, y + lh - 16, 120, 8);
      ctx.fillStyle = p.color; ctx.fillRect(14, y + lh - 16, 120 * pw, 8);
    });
    if (race.state === 'count') drawCount(now, race.t0);
    else if (race.state === 'go' && now - race.t0 < 700) {
      ctx.fillStyle = '#ffd23f'; ctx.font = '900 110px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center'; ctx.fillText('开！', W / 2, H / 2 + 40);
    }
  }

  // =================== 延迟测量 ===================
  const refresh = []; // iPad 屏幕帧间隔
  function buildLatency() {
    if (mode !== 'latency') return;
    const ps = players();
    $('lat').innerHTML = `
      <div>
        <div class="panel">
          <h3>实时链路数据</h3>
          <div class="dim" style="font-size:14px">手机被敲一下或被点一下，对应格子会立刻闪白。240fps 慢动作拍下“敲击 → 闪白”，数帧数就是动作到画面的总延迟。</div>
        </div>
        <div id="latCells" style="margin-top:12px">${ps.map((p) => `<div class="cell" id="cell${p.i}" style="border-color:${p.color}"><div class="n" style="color:${p.color}">${p.name}</div><table id="tb${p.i}"></table></div>`).join('') || '<div class="cell dim">还没有手机加入，点左上角二维码。</div>'}</div>
      </div>
      <div>
        <div class="panel">
          <h3>240fps 慢动作测量记录</h3>
          <div class="dim" style="font-size:14px">每帧 = 1000 ÷ 240 ≈ 4.17 毫秒。从“笔碰到手机”那一帧数到“iPad 格子变白”的第一帧。</div>
          <div id="fm">
            <select id="fmType" aria-label="输入方式" style="font-size:16px;border-radius:12px;padding:8px;background:#0b130e;color:var(--ink);border:2px solid #355241"><option value="动作">动作（敲手机）</option><option value="触摸">触摸（点屏幕）</option></select>
            <input id="fmN" type="number" inputmode="numeric" min="1" max="200" placeholder="帧数" aria-label="帧数">
            <button id="fmAdd" class="primary">添加</button>
          </div>
          <div id="fmRes"></div>
          <div id="fmList" class="dim"></div>
          <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap"><button id="fmUndo">删除最后一条</button><button id="fmCopy">复制结果</button></div>
        </div>
        <div class="panel" style="margin-top:12px">
          <h3>怎么拍</h3>
          <ol class="steps">
            <li>另一部 iPhone：设置 → 相机 → 录制慢动作 → 1080p 240 fps。</li>
            <li>手柄手机和 iPad 并排放在镜头里，手柄手机进入本页（会显示“用笔敲一下手机侧面”）。</li>
            <li>开始慢动作录像，用笔每隔约 2 秒敲一次手机侧面，敲 10 次以上。</li>
            <li>在“照片”里逐帧看，数“笔碰到手机”到“iPad 格子变白”的帧数，填到上面。</li>
            <li>再用手指点屏幕测 10 次“触摸”，作为对照。</li>
          </ol>
        </div>
      </div>`;
    ps.forEach((p) => (p.cell = $('cell' + p.i)));
    $('fmAdd').addEventListener('click', addFrames);
    $('fmN').addEventListener('keydown', (e) => { if (e.key === 'Enter') addFrames(); });
    $('fmUndo').addEventListener('click', () => { frameRows.pop(); store.set('tg0-frames', frameRows); drawFrames(); });
    $('fmCopy').addEventListener('click', () => copy(framesText(), $('fmCopy')));
    drawFrames(); drawLatStats();
  }
  function latFlash(p) {
    if (mode !== 'latency' || !p.cell) return;
    p.cell.classList.add('hit');
    clearTimeout(p.flashT); p.flashT = setTimeout(() => p.cell && p.cell.classList.remove('hit'), 120);
  }
  function drawLatStats() {
    if (mode !== 'latency') return;
    const fr = NET.median(refresh);
    for (const p of players()) {
      const tb = $('tb' + p.i); if (!tb) continue;
      const r50 = NET.median(p.rtts), r95 = NET.pct(p.rtts, 95), a95 = NET.pct(p.arrive, 95);
      const f = (v) => (isNaN(v) ? '–' : v.toFixed(1) + ' ms');
      tb.innerHTML = [
        ['网络路径', NET.pathLabel(p.path)],
        ['通道', p.conn.native ? '原生 UDP（不重传）' : p.fast && p.fast.readyState === 'open' ? '快速（不重传）' : '可靠（备用）'],
        ['往返 中位数 / p95', `${f(r50)} / ${f(r95)}`],
        ['单程估算（往返÷2）', f(r50 / 2)],
        ['事件单程实测 中位数 / p95', `${f(NET.median(p.oneWay))} / ${f(NET.pct(p.oneWay, 95))}`],
        ['传感器频率', p.hz ? p.hz.toFixed(0) + ' 次/秒' : '–'],
        ['帧到达间隔 p95', f(a95)],
        ['iPad 刷新间隔', isNaN(fr) ? '–' : `${fr.toFixed(1)} ms（约 ${Math.round(1000 / fr)}Hz）`],
        ['动作 / 触摸 触发', `${p.jolts} / ${p.taps}`],
      ].map(([k, v]) => `<tr><td class="dim">${k}</td><td>${v}</td></tr>`).join('');
    }
  }
  setInterval(drawLatStats, 500);

  function addFrames() {
    const n = parseInt($('fmN').value, 10);
    if (!(n > 0 && n < 500)) return;
    frameRows.push({ type: $('fmType').value, n, ms: +(n * 1000 / 240).toFixed(1), time: new Date().toLocaleString('zh-CN', { hour12: false }) });
    store.set('tg0-frames', frameRows);
    $('fmN').value = ''; $('fmN').focus(); drawFrames();
  }
  function frameStats(type) {
    const ms = frameRows.filter((r) => r.type === type).map((r) => r.ms);
    return { n: ms.length, med: NET.median(ms), p95: NET.pct(ms, 95), max: Math.max(...ms) };
  }
  function drawFrames() {
    const el = $('fmRes'); if (!el) return;
    el.innerHTML = ['动作', '触摸'].map((t) => {
      const s = frameStats(t);
      if (!s.n) return `<div class="dim">${t}：还没有数据</div>`;
      const ok = s.p95 <= 50;
      return `<div><b>${t}</b>：${s.n} 次，中位数 <b>${s.med.toFixed(1)} ms</b>，p95 <b style="color:${ok ? '#7bd88f' : '#ff6b5a'}">${s.p95.toFixed(1)} ms</b>${t === '动作' ? (ok ? '（达到 ≤50ms 目标）' : '（未达 ≤50ms 目标）') : ''}${s.n < 10 ? '，建议至少 10 次' : ''}</div>`;
    }).join('');
    $('fmList').textContent = frameRows.slice(-12).map((r) => `${r.type} ${r.n} 帧 = ${r.ms}ms`).join(' · ');
  }
  function framesText() {
    const lines = ['类型\t帧数\t毫秒\t时间', ...frameRows.map((r) => `${r.type}\t${r.n}\t${r.ms}\t${r.time}`)];
    ['动作', '触摸'].forEach((t) => { const s = frameStats(t); if (s.n) lines.push(`${t}汇总\t${s.n} 次\t中位数 ${s.med.toFixed(1)}ms\tp95 ${s.p95.toFixed(1)}ms`); });
    return lines.join('\n');
  }

  // =================== 记录 ===================
  function drawLog() {
    const rated = logRows.filter((r) => r.rate);
    const avg = rated.length ? rated.reduce((s, r) => s + r.rate, 0) / rated.length : NaN;
    $('log').innerHTML = `
      <div class="panel" style="margin-bottom:12px">
        <h3>试玩记录</h3>
        <div>共 ${logRows.length} 条，“跟手”评分 ${rated.length} 条，平均 <b style="color:${avg >= 4 ? '#7bd88f' : '#ffd23f'}">${isNaN(avg) ? '–' : avg.toFixed(2)}</b> / 5（阶段 0 目标：平均 4 分以上，每人试玩 3 次以上）</div>
        <div style="display:flex;gap:8px;margin-top:10px;flex-wrap:wrap"><button id="logCopy">复制全部</button><button id="logClear">清空</button></div>
      </div>
      ${bestHtml()}
      <div style="overflow-x:auto"><table><thead><tr><th>时间</th><th>游戏</th><th>玩家</th><th>结果</th><th>击球偏差中位数</th><th>按收到时刻</th><th>事件单程</th><th>网络</th><th>往返</th><th>跟手评分</th></tr></thead><tbody>
      ${logRows.slice().reverse().map((r) => `<tr><td>${esc(r.time)}</td><td>${esc(r.game)}</td><td>${esc(r.name)}</td><td>${esc(r.result)}</td><td>${r.offset == null ? '–' : (r.offset < 0 ? '早 ' : '晚 ') + Math.abs(r.offset) + 'ms'}</td><td>${r.raw == null ? '–' : (r.raw < 0 ? '早 ' : '晚 ') + Math.abs(r.raw) + 'ms'}</td><td>${r.oneWay == null ? '–' : r.oneWay + 'ms'}</td><td>${esc(r.path)}</td><td>${r.rtt == null ? '–' : r.rtt + 'ms'}</td><td>${r.rate || '–'}</td></tr>`).join('')}
      </tbody></table></div>`;
    $('logCopy').addEventListener('click', () => copy(['时间\t游戏\t玩家\t结果\t偏差ms\t按收到时刻偏差ms\t事件单程ms\t网络\t往返ms\t评分', ...logRows.map((r) => [r.time, r.game, r.name, r.result, r.offset ?? '', r.raw ?? '', r.oneWay ?? '', r.path, r.rtt ?? '', r.rate ?? ''].join('\t'))].join('\n'), $('logCopy')));
    const bc = $('bestClear');
    if (bc) bc.addEventListener('click', (e) => {
      const b = e.currentTarget;
      if (b.dataset.sure) { best = {}; store.set('tg0-best', best); drawLog(); } else { b.dataset.sure = 1; b.textContent = '再点一次确认清空'; }
    });
    $('logClear').addEventListener('click', (e) => {
      const b = e.currentTarget;
      if (b.dataset.sure) { logRows = []; store.set('tg0-log', logRows); drawLog(); } else { b.dataset.sure = 1; b.textContent = '再点一次确认清空'; }
    });
  }

  // 历史最佳：每个游戏和难度（或赛程）列出前 5 名
  function bestHtml() {
    const groups = {};
    for (const [k, v] of Object.entries(best)) {
      const [game, variant, ...name] = k.split('|');
      const g = (game === 'swing' ? '挥拍 · ' : '摇晃竞速 · ') + variant;
      (groups[g] = groups[g] || []).push({ name: name.join('|'), v, low: game === 'race' });
    }
    const keys = Object.keys(groups).sort();
    if (!keys.length) return '';
    return `<div class="panel" style="margin-bottom:12px"><h3>历史最佳</h3><div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:12px">${keys.map((g) => {
      const rows = groups[g].sort((a, b) => (a.low ? a.v - b.v : b.v - a.v)).slice(0, 5);
      return `<div><b>${esc(g)}</b>${rows.map((r, k) => `<div>${k + 1}. ${esc(r.name)} <span class="dim">${r.low ? (r.v / 1000).toFixed(2) + ' 秒' : r.v + ' 分'}</span></div>`).join('')}</div>`;
    }).join('')}</div><button id="bestClear" style="margin-top:10px">清空最佳纪录</button></div>`;
  }

  function copy(text, btn) {
    const done = (ok) => { const t = btn.textContent; btn.textContent = ok ? '已复制' : '复制失败'; setTimeout(() => (btn.textContent = t), 1500); };
    if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => done(true), () => done(false)); else done(false);
  }

  // =================== 方案 D：原生 App 输入桥 ===================
  // iPad 上的原生宿主 App（native/MotionHost）把这页放进 WKWebView，
  // 再把 iPhone 原生手柄 App 经局域网 UDP 发来的消息交给这里。
  // 消息格式和网页手柄完全一样：数组走 fast()，对象走 ctrl()。
  // 这边发给手机的消息通过 webkit.messageHandlers.motion 交回原生层，由它用 UDP 发出去。
  const natives = {};
  function nativeConn(id) {
    const h = {};
    const post = (c) => { try { window.webkit.messageHandlers.motion.postMessage({ id, c }); } catch (_) {} };
    return {
      native: true, open: true, peerConnection: null,
      send: post,
      on: (ev, fn) => { h[ev] = fn; },
      close: () => { if (h.close) h.close(); },
      _h: h,
    };
  }
  window.nativeInput = {
    join(id) {
      if (natives[id] && slots.includes(natives[id])) return natives[id].i;
      const conn = nativeConn(id);
      addPlayer(conn);
      const p = slots.find((x) => x && x.conn === conn);
      if (p) natives[id] = p;
      return p ? p.i : -1;
    },
    fast(id, arr) { const p = natives[id]; if (p && slots[p.i] === p) onFast(p, arr); },
    ctrl(id, obj) { const p = natives[id]; if (p && slots[p.i] === p) onCtrl(p, obj); },
    leave(id) { const p = natives[id]; if (p) { delete natives[id]; p.conn.open = false; removePlayer(p); } },
  };
  if (/[?&]native=1/.test(location.search)) document.documentElement.classList.add('native');

  // =================== 主循环 ===================
  let last = performance.now();
  function loop(now) {
    const dt = Math.min(0.05, (now - last) / 1000);
    NET.pushCap(refresh, now - last, 120); last = now;
    if (mode === 'swing') { updateSwing(now); drawSwing(now); }
    else if (mode === 'race') { updateRace(now, dt); drawRace(now); }
    else if (games[mode] && games[mode].frame) { try { games[mode].frame(now, dt); } catch (e) { console.error(e); } }
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);
  // 给 test/ 里的验证脚本看内部状态用（只读用途，不影响游戏）
  window.__tg0 = { swing, race, players, cfg, LEVELS };
  window.HOST = {
    on(ev, fn) { (hub[ev] = hub[ev] || []).push(fn); },
    players, toHost, beep, store, esc,
    send(p, msg) { try { p.conn.send(msg); } catch (_) {} },
    get mode() { return mode; },
    // ---- 给 js/games.js 的新游戏用 ----
    // def = { key, label, phone: [手机大字, 手机小字], enter(), leave(), frame(now, dt), overlay() -> html, bind(el), busy() -> 进行中不刷新浮层,
    //         onFrame(p, now, dtMs)：每个传感器帧（p.a 加速度、p.r 转速、p.tilt 倾斜），onSwing(p, {now, tPhone, tHost, r})：挥动起点, onJoin(p) }
    addGame(def) {
      games[def.key] = def;
      const at = TABS.findIndex(([k]) => k === 'lab');
      TABS.splice(at, 0, [def.key, def.label]);
      if (code) drawTabs();
    },
    get ctx() { return ctx; }, get W() { return W; }, get H() { return H; },
    endRound, fb, drawCount, chooser, resultsHtml, winnerLine, setOverlay, NET,
  };
  // 打开 host.html?g=游戏名 时，建好房间直接进那个游戏（首页的入口用）
  const startTab = new URLSearchParams(location.search).get('g');

  $('create').addEventListener('click', createRoom);
  $('room').addEventListener('click', () => $('qrBig').classList.remove('hide'));
  $('qrClose').addEventListener('click', () => $('qrBig').classList.add('hide'));
}
