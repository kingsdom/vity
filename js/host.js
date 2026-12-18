// iPad 主机端：开房间、接收手机手柄、运行三个模式（挥拍 / 摇晃竞速 / 延迟测量）和记录页。
'use strict';
{
  const $ = (id) => document.getElementById(id);
  const T = NET.T;
  const COLORS = ['#ffd23f', '#4cc9f0', '#ff6b9a', '#7bd88f'];
  const NAMES = ['黄队', '蓝队', '粉队', '绿队'];
  const TABS = [['swing', '挥拍'], ['race', '摇晃竞速'], ['latency', '延迟测量'], ['log', '记录']];
  const slots = [null, null, null, null];
  const players = () => slots.filter(Boolean);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  let peer = null, code = '', mode = 'lobby', audio = null, pingId = 0;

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
      showRoom(); setMode('swing');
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
      i, conn, fast: null, color: COLORS[i], name: NAMES[i],
      seen: performance.now(), rtts: [], arrive: [], syncs: [], off: null, oneWay: [], rawOffsets: [], lastArr: 0, frameCnt: 0, hz: 0, a: 0, path: null, jolts: 0, taps: 0,
      swingAt: -1e9, offsets: [], score: 0, perfect: 0, good: 0, bad: 0, miss: 0, left: 0, next: 0,
      x: 0, v: 0, finish: null, cell: null,
    };
    slots[i] = p;
    p.fast = NET.openFast(conn, (m) => onFast(p, m));
    conn.on('data', (m) => onCtrl(p, m));
    conn.on('close', () => removePlayer(p));
    conn.on('error', () => removePlayer(p));
    conn.send({ t: 'hello', color: p.color, name: p.name });
    conn.send({ t: 'mode', m: phoneMode() });
    beep(660, 0.12); beep(990, 0.15);
    $('qrBig').classList.add('hide');
    refreshChips(); buildLatency();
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
        p.lastArr = now; p.a = +m[2] || 0;
        if (mode === 'race') raceFrame(p, +m[4] || 16.7);
        break;
      }
      case T.SWING: oneWay(p, now, m[3]); onSwing(p, now, m[3]); break;
      case T.JOLT: p.jolts++; latFlash(p); oneWay(p, now, m[2]); break;
      case T.TAP: p.taps++; latFlash(p); oneWay(p, now, m[2]); break;
    }
  }

  // 手机时间换算成 iPad 时间；没同步好时返回 null
  function toHost(p, tPhone) { return tPhone != null && p.off != null ? tPhone - p.off : null; }
  // 事件单程实测：手机识别到动作 → iPad 收到，用同步后的时钟直接相减
  function oneWay(p, now, tPhone) { const t = toHost(p, tPhone); if (t != null) NET.pushCap(p.oneWay, now - t, 300); }

  // ---------- 模式切换 ----------
  function phoneMode() { return mode === 'log' ? 'lobby' : mode; }
  function setMode(m) {
    mode = m;
    $('tabs').innerHTML = TABS.map(([k, l]) => `<button data-k="${k}" class="${k === m ? 'on' : ''}">${l}</button>`).join('');
    $('lat').classList.toggle('hide', m !== 'latency');
    $('log').classList.toggle('hide', m !== 'log');
    cv.classList.toggle('hide', m === 'latency' || m === 'log');
    swing.state = 'idle'; race.state = 'idle';
    players().forEach((p) => p.conn.send({ t: 'mode', m: phoneMode() }));
    if (m === 'latency') buildLatency();
    if (m === 'log') drawLog();
    setOverlay();
  }
  $('tabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setMode(b.dataset.k); });

  function setOverlay() {
    const o = $('overlay');
    const n = players().length;
    if (mode === 'swing' && swing.state !== 'play') {
      o.innerHTML = `<div class="big">${swing.state === 'done' ? '本局结束' : '挥拍击球'}</div>${swing.state === 'done' ? resultsHtml() : ''}
        <div class="dim">${n ? '球落到白色击球带时挥动手机。每人 15 个球，屏幕会显示你早了还是晚了几毫秒。' : '先让家人扫码加入（点左上角二维码）'}</div>
        ${n ? `<button class="primary" id="go">${swing.state === 'done' ? '再来一局' : '开始一局'}</button>
        <button id="comp">延迟补偿：${swing.comp ? '开（方案 A2）' : '关（方案 A）'}</button>
        <div class="dim" style="font-size:14px;max-width:34em">补偿开：按手机上识别到挥动的那一刻判定击球，网络延迟不影响判定。补偿关：按 iPad 收到的时刻判定。各玩几局，比较“跟手”评分。</div>` : ''}`;
    } else if (mode === 'race' && (race.state === 'idle' || race.state === 'done')) {
      o.innerHTML = `<div class="big">${race.state === 'done' ? '比赛结束' : '摇晃竞速'}</div>${race.state === 'done' ? resultsHtml() : ''}
        <div class="dim">${n ? '倒数后使劲摇手机，先冲过终点的赢。' : '先让家人扫码加入（点左上角二维码）'}</div>
        ${n ? `<button class="primary" id="go">${race.state === 'done' ? '再比一次' : '开始比赛'}</button>` : ''}`;
    } else o.innerHTML = '';
    const go = $('go'); if (go) go.addEventListener('click', () => (mode === 'swing' ? startSwing() : startRace()));
    const cb = $('comp'); if (cb) cb.addEventListener('click', () => { swing.comp = !swing.comp; store.set('tg0-comp', swing.comp); setOverlay(); });
  }

  function refreshChips() {
    $('players').innerHTML = players().map((p) => {
      const r = NET.median(p.rtts);
      return `<div class="chip"><span class="dot" style="background:${p.color}"></span>${p.name}<span class="dim">${NET.pathLabel(p.path)}${isNaN(r) ? '' : ' · 往返 ' + r.toFixed(0) + 'ms'}</span></div>`;
    }).join('') || '<div class="chip dim">还没有手机加入</div>';
    if (mode !== 'swing' && mode !== 'race') return;
    if ((mode === 'swing' && swing.state !== 'play') || (mode === 'race' && (race.state === 'idle' || race.state === 'done'))) setOverlay();
  }

  // ---------- 回合结束：记录 + 让手机打分 ----------
  let lastResults = [];
  function resultsHtml() {
    if (!lastResults.length) return '';
    return `<div class="results">${lastResults.map((r) => `<div><span class="dot" style="background:${r.color}"></span><b>${esc(r.name)}</b> ${esc(r.result)}</div>`).join('')}</div>`;
  }
  function endRound(game, summaries) {
    const id = Date.now().toString(36);
    lastResults = summaries.map((s) => ({ name: s.p.name, color: s.p.color, result: s.result }));
    const time = new Date().toLocaleString('zh-CN', { hour12: false });
    summaries.forEach((s) => logRows.push({ id, time, game, slot: s.p.i, name: s.p.name, result: s.result, offset: s.offset, raw: s.raw ?? null, oneWay: Math.round(NET.median(s.p.oneWay)) || null, path: NET.pathLabel(s.p.path), rtt: Math.round(NET.median(s.p.rtts)) || null, rate: null }));
    store.set('tg0-log', logRows);
    summaries.forEach((s) => s.p.conn.send({ t: 'round-end', id }));
  }

  // =================== 挥拍游戏 ===================
  const swing = { state: 'idle', balls: [], D: 1100, endAt: 0, comp: store.get('tg0-comp', true) };
  const BALLS = 15, WIN = 250, PERFECT = 70, GOOD = 140;

  function startSwing() {
    const now = performance.now();
    swing.state = 'play'; swing.balls = []; swing.endAt = 0;
    players().forEach((p, k) => Object.assign(p, { offsets: [], rawOffsets: [], oneWay: [], score: 0, perfect: 0, good: 0, bad: 0, miss: 0, left: BALLS, next: now + 1200 + k * 250 }));
    players().forEach((p) => p.conn.send({ t: 'mode', m: 'swing' }));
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
    let best = null;
    for (const b of swing.balls) {
      if (b.p !== p || b.state !== 'fly') continue;
      if (Math.abs(t - b.tArr) <= WIN && (!best || Math.abs(t - b.tArr) < Math.abs(t - best.tArr))) best = b;
    }
    if (!best) return;
    const off = t - best.tArr, ab = Math.abs(off);
    best.state = 'hit'; best.hitAt = now; best.off = off;
    p.offsets.push(off); p.rawOffsets.push(now - best.tArr);
    if (ab <= PERFECT) { best.judge = '完美'; p.perfect++; p.score += 3; beep(880, 0.12); }
    else if (ab <= GOOD) { best.judge = '不错'; p.good++; p.score += 1; beep(660, 0.1); }
    else { best.judge = off < 0 ? '太早' : '太晚'; p.bad++; best.state = 'bad'; }
  }

  function updateSwing(now) {
    if (swing.state !== 'play') return;
    for (const p of players()) {
      if (p.left > 0 && now >= p.next) {
        swing.balls.push({ p, t0: now, tArr: now + swing.D, state: 'fly' });
        p.left--; p.next = now + 1300 + Math.random() * 900;
      }
    }
    for (const b of swing.balls) if (b.state === 'fly' && now > b.tArr + WIN) { b.state = 'miss'; b.hitAt = now; b.judge = '漏'; b.p.miss++; }
    swing.balls = swing.balls.filter((b) => !(b.hitAt && now - b.hitAt > 900) && slots.includes(b.p));
    const busy = players().some((p) => p.left > 0) || swing.balls.some((b) => b.state === 'fly');
    if (!busy) {
      if (!swing.endAt) swing.endAt = now + 900;
      else if (now > swing.endAt) {
        swing.state = 'done';
        endRound(swing.comp ? '挥拍·补偿开' : '挥拍·补偿关', players().map((p) => ({
          p, raw: p.rawOffsets.length ? Math.round(NET.median(p.rawOffsets)) : null, result: `${p.score} 分（完美 ${p.perfect} / 不错 ${p.good} / 偏差大 ${p.bad} / 漏 ${p.miss}）`,
          offset: p.offsets.length ? Math.round(NET.median(p.offsets)) : null,
        })));
        setOverlay();
      }
    }
  }

  function drawSwing(now) {
    const ps = players(), n = Math.max(1, ps.length), lw = W / n;
    const hitY = H * 0.78, top = -20, speed = (hitY - top) / swing.D;
    ctx.fillStyle = '#2f7a46'; ctx.fillRect(0, 0, W, H);
    for (let y = 0; y < H; y += 80) { ctx.fillStyle = 'rgba(255,255,255,.035)'; ctx.fillRect(0, y, W, 40); }
    // 击球带：宽度 = ±70ms 的“完美”窗口，直观显示时间窗口
    ctx.fillStyle = 'rgba(255,255,255,.18)'; ctx.fillRect(0, hitY - PERFECT * speed, W, PERFECT * speed * 2);
    ctx.fillStyle = '#e9f2e4'; ctx.fillRect(0, hitY - 2, W, 4);
    ps.forEach((p, k) => {
      const cx = lw * k + lw / 2;
      if (k) { ctx.fillStyle = 'rgba(233,242,228,.5)'; ctx.fillRect(lw * k - 1, 0, 2, H); }
      // 顶部信息
      ctx.fillStyle = p.color; ctx.font = '800 22px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(`${p.name}  ${p.score} 分`, cx, 34);
      ctx.font = '15px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = '#e9f2e4';
      if (p.offsets.length) { const md = NET.median(p.offsets); ctx.fillText(`平均${md < 0 ? '早' : '晚'} ${Math.abs(md).toFixed(0)}ms · 剩 ${p.left} 球`, cx, 58); }
      else if (swing.state === 'play') ctx.fillText(`剩 ${p.left} 球`, cx, 58);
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
      const cx = lw * k + lw / 2;
      let y = top + (now - b.t0) * speed, x = cx, r = 16, alpha = 1;
      if (b.state === 'hit') { const s = now - b.hitAt; y = hitY - s * 1.4; x = cx + (b.off || 0) * 0.6 * (s / 300); r = 16 * Math.max(0.3, 1 - s / 900); }
      if (b.state === 'miss' || b.state === 'bad') alpha = Math.max(0, 1 - (now - b.hitAt) / 600);
      if (b.state === 'bad') y = top + (b.hitAt - b.t0) * speed + (now - b.hitAt) * speed;
      ctx.globalAlpha = alpha;
      ctx.fillStyle = 'rgba(0,0,0,.25)'; ctx.beginPath(); ctx.ellipse(x + 6, y + 10, r, r * 0.6, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#d8f23a'; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(x - r * 0.9, y, r * 0.9, -0.9, 0.9); ctx.stroke();
      ctx.globalAlpha = 1;
      if (b.judge && now - b.hitAt < 700) {
        ctx.font = '900 26px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
        ctx.fillStyle = b.state === 'hit' ? '#ffd23f' : '#ff6b5a';
        const ms = b.off != null ? ` ${b.off < 0 ? '早' : '晚'}${Math.abs(b.off).toFixed(0)}ms` : '';
        ctx.fillText(b.judge + ms, cx, hitY - 70 - (now - b.hitAt) * 0.04);
      }
    }
  }

  // =================== 摇晃竞速 ===================
  const race = { state: 'idle', t0: 0, order: [], firstAt: 0 };
  const K = 0.014, DRAG = 1.2;

  function startRace() {
    race.state = 'count'; race.t0 = performance.now() + 3000; race.order = []; race.firstAt = 0;
    players().forEach((p) => Object.assign(p, { x: 0, v: 0, finish: null }));
    setOverlay();
  }
  function raceFrame(p, dtMs) {
    if (race.state !== 'go' || p.finish != null) return;
    const e = Math.min(Math.max(0, p.a - 1.5), 25);
    p.v += e * K * Math.min(dtMs, 50) / 16.7; // 按手机传感器频率归一，避免高频手机占便宜
  }
  let lastCount = 0;
  function updateRace(now, dt) {
    if (race.state === 'count') {
      const c = Math.ceil((race.t0 - now) / 1000);
      if (c !== lastCount && c > 0) { beep(440, 0.15); lastCount = c; }
      if (now >= race.t0) { race.state = 'go'; beep(880, 0.3); lastCount = 0; players().forEach((p) => p.conn.send({ t: 'msg', text: '开！使劲摇！' })); }
      return;
    }
    if (race.state !== 'go') return;
    for (const p of players()) {
      if (p.finish != null) continue;
      p.v *= Math.exp(-DRAG * dt); p.x += p.v * dt;
      if (p.x >= 100) { p.x = 100; p.finish = now - race.t0; race.order.push(p); beep(1040 - race.order.length * 120, 0.25); if (!race.firstAt) race.firstAt = now; }
    }
    const all = players().every((p) => p.finish != null);
    if (all || (race.firstAt && now - race.firstAt > 15000) || now - race.t0 > 90000) {
      race.state = 'done';
      endRound('摇晃竞速', players().map((p) => ({ p, result: p.finish != null ? `第 ${race.order.indexOf(p) + 1} 名，${(p.finish / 1000).toFixed(2)} 秒` : `未完成（${p.x.toFixed(0)}%）`, offset: null })));
      setOverlay();
    }
  }
  function drawRace(now) {
    const ps = players(), n = Math.max(1, ps.length);
    ctx.fillStyle = '#1f2a24'; ctx.fillRect(0, 0, W, H);
    const lh = Math.min(170, (H - 40) / n), y0 = (H - lh * n) / 2, x0 = 70, x1 = W - 90;
    // 终点线
    for (let y = y0; y < y0 + lh * n; y += 12) for (let c = 0; c < 2; c++) { ctx.fillStyle = ((y - y0) / 12 + c) % 2 ? '#fff' : '#111'; ctx.fillRect(x1 + 30 + c * 12, y, 12, 12); }
    ps.forEach((p, k) => {
      const y = y0 + k * lh, cy = y + lh / 2;
      ctx.fillStyle = k % 2 ? '#2a3730' : '#323f37'; ctx.fillRect(0, y, W, lh);
      ctx.strokeStyle = 'rgba(255,255,255,.25)'; ctx.setLineDash([18, 14]); ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(0, y + lh); ctx.lineTo(W, y + lh); ctx.stroke(); ctx.setLineDash([]);
      const x = x0 + (p.x / 100) * (x1 - x0), wob = race.state === 'go' && p.finish == null ? Math.sin(now / 40) * Math.min(3, p.v / 3) : 0;
      // 车
      ctx.save(); ctx.translate(x, cy + wob);
      ctx.fillStyle = 'rgba(0,0,0,.3)'; ctx.beginPath(); ctx.ellipse(4, 26, 52, 9, 0, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.color; ctx.beginPath(); ctx.roundRect(-50, -16, 100, 30, 12); ctx.fill();
      ctx.beginPath(); ctx.roundRect(-22, -34, 46, 22, 10); ctx.fill();
      ctx.fillStyle = 'rgba(15,26,20,.8)'; ctx.beginPath(); ctx.roundRect(-14, -29, 30, 14, 6); ctx.fill();
      ctx.fillStyle = '#111'; [-30, 30].forEach((wx) => { ctx.beginPath(); ctx.arc(wx, 16, 11, 0, Math.PI * 2); ctx.fill(); });
      ctx.fillStyle = '#ccc'; [-30, 30].forEach((wx) => { ctx.beginPath(); ctx.arc(wx, 16, 4, 0, Math.PI * 2); ctx.fill(); });
      ctx.restore();
      // 名字与力量条
      ctx.textAlign = 'left'; ctx.font = '800 18px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = p.color;
      ctx.fillText(p.name + (p.finish != null ? `  第 ${race.order.indexOf(p) + 1} 名 ${(p.finish / 1000).toFixed(2)}s` : ''), 14, y + 24);
      const pw = Math.min(1, p.a / 20);
      ctx.fillStyle = 'rgba(255,255,255,.12)'; ctx.fillRect(14, y + lh - 16, 120, 8);
      ctx.fillStyle = p.color; ctx.fillRect(14, y + lh - 16, 120 * pw, 8);
    });
    if (race.state === 'count') {
      const c = Math.ceil((race.t0 - now) / 1000);
      ctx.fillStyle = '#ffd23f'; ctx.font = '900 120px Nunito, sans-serif'; ctx.textAlign = 'center'; ctx.fillText(String(c), W / 2, H / 2 + 40);
    } else if (race.state === 'go' && now - race.t0 < 700) {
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
      <div style="overflow-x:auto"><table><thead><tr><th>时间</th><th>游戏</th><th>玩家</th><th>结果</th><th>击球偏差中位数</th><th>按收到时刻</th><th>事件单程</th><th>网络</th><th>往返</th><th>跟手评分</th></tr></thead><tbody>
      ${logRows.slice().reverse().map((r) => `<tr><td>${esc(r.time)}</td><td>${esc(r.game)}</td><td>${esc(r.name)}</td><td>${esc(r.result)}</td><td>${r.offset == null ? '–' : (r.offset < 0 ? '早 ' : '晚 ') + Math.abs(r.offset) + 'ms'}</td><td>${r.raw == null ? '–' : (r.raw < 0 ? '早 ' : '晚 ') + Math.abs(r.raw) + 'ms'}</td><td>${r.oneWay == null ? '–' : r.oneWay + 'ms'}</td><td>${esc(r.path)}</td><td>${r.rtt == null ? '–' : r.rtt + 'ms'}</td><td>${r.rate || '–'}</td></tr>`).join('')}
      </tbody></table></div>`;
    $('logCopy').addEventListener('click', () => copy(['时间\t游戏\t玩家\t结果\t偏差ms\t按收到时刻偏差ms\t事件单程ms\t网络\t往返ms\t评分', ...logRows.map((r) => [r.time, r.game, r.name, r.result, r.offset ?? '', r.raw ?? '', r.oneWay ?? '', r.path, r.rtt ?? '', r.rate ?? ''].join('\t'))].join('\n'), $('logCopy')));
    $('logClear').addEventListener('click', (e) => {
      const b = e.currentTarget;
      if (b.dataset.sure) { logRows = []; store.set('tg0-log', logRows); drawLog(); } else { b.dataset.sure = 1; b.textContent = '再点一次确认清空'; }
    });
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
    requestAnimationFrame(loop);
  }
  requestAnimationFrame(loop);

  $('create').addEventListener('click', createRoom);
  $('room').addEventListener('click', () => $('qrBig').classList.remove('hide'));
  $('qrClose').addEventListener('click', () => $('qrBig').classList.add('hide'));
}
