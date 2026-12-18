// 新游戏（iPad 端）：只用真机已经验证过的输入，方便家人马上能玩。
//   倾斜躲避：方向盘式倾斜（实验室真机 6/6），只要“拿稳 1 秒”的快速校准
//   木头人：摇晃（和摇晃竞速同一个读数）+ 停住不动（只看加速度和转速大小，不用校准）
//   反应王：挥动起点（和挥拍游戏同一个触发），用 A2 的时钟同步算真实反应时间，不受网络延迟影响
// 四个方向的挥、出拳、跳、扭腕还在等实验室真机数据，这里一个都没用。
// 通过 host.js 的 HOST.addGame 注册；排名、纪录、胜场、记录页都和挥拍、竞速共用。
'use strict';
{
  const H = window.HOST, esc = H.esc;
  const F = (w, px) => `${w} ${px}px Nunito, PingFang SC, sans-serif`;
  const say = (p, o) => H.fb(p, Object.assign({ k: 'say' }, o));
  const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
  const rnd = (a, b) => a + Math.random() * (b - a);
  const lerp = (a, b, k) => a + (b - a) * k;
  const ps = () => H.players();
  const JOIN = '先让家人扫码加入（点左上角二维码）';
  function idle(title, done, desc, controls) {
    const n = ps().length;
    return `<div class="big">${done ? H.winnerLine() : esc(title)}</div>${done ? H.resultsHtml() : ''}
      <div class="dim" style="max-width:36em">${n ? desc : JOIN}</div>${n ? controls : ''}`;
  }
  function pick(el, id, fn) { const s = el.querySelector('#' + id); if (s) s.addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) fn(b.dataset.v); }); }
  function heart(c, x, y, s, on) {
    c.fillStyle = on ? '#ff5a6e' : 'rgba(255,255,255,.18)';
    c.beginPath(); c.moveTo(x, y + s * 0.35);
    c.bezierCurveTo(x, y, x - s * 0.5, y, x - s * 0.5, y + s * 0.3); c.bezierCurveTo(x - s * 0.5, y + s * 0.6, x, y + s * 0.8, x, y + s);
    c.bezierCurveTo(x, y + s * 0.8, x + s * 0.5, y + s * 0.6, x + s * 0.5, y + s * 0.3); c.bezierCurveTo(x + s * 0.5, y, x, y, x, y + s * 0.35); c.fill();
  }

  // =================== 倾斜躲避 ===================
  // 每人一条路，车在底部，像方向盘一样左右倾斜手机开车；躲开落下的路障，吃金币。60 秒、3 条命，越往后越快。
  // 大家看到的路障完全一样，比的是谁躲得好。
  const DL = {
    简单: { fall: [2700, 1800], gap: [950, 560], range: 28, reach: 0.9 },
    普通: { fall: [2200, 1350], gap: [780, 430], range: 25, reach: 1.1 },
    困难: { fall: [1800, 1050], gap: [620, 350], range: 22, reach: 1.3 },
  };
  const D_DUR = 60000, CAR_Y = 0.86, CAR_W = 0.2, CAR_H = 0.075, OB_H = 0.05, LIVES = 3, INV = 1200;
  const dg = { state: 'idle', level: H.store.get('tg0-dodge-level', '普通'), obs: [], t0: 0, next: 0 };
  if (!DL[dg.level]) dg.level = '普通';
  const ready = (p) => p.tilt != null;
  // 还不知道重力正负号的手机：让它拿稳 1 秒（快速校准），不用过“向右挥”那一步
  function askHold(p, force) {
    const now = performance.now();
    if (ready(p) && !force) return;
    if (p.qcAt && now - p.qcAt < 4000) return;
    p.qcAt = now; H.send(p, { t: 'cal', quick: 1 });
  }
  const dScore = (d, el) => d.coins * 5 + Math.floor((d.dead != null ? d.dead : Math.min(el, D_DUR)) / 1000);
  function dodgeStart() {
    const now = performance.now(), lv = DL[dg.level];
    Object.assign(dg, { state: 'count', t0: now + 3000, obs: [], next: now + 3600, lv, lvName: dg.level, endAt: 0, safe: 0, lastRow: 0 });
    ps().forEach((p) => {
      p.dd = { x: 0, lives: LIVES, coins: 0, inv: 0, dead: null, neut: [], neutral: 0, lastSay: 0, hitAt: -1e9, coinAt: -1e9 };
      say(p, { h: '手机放平，拿稳', s: '倒数完左右倾斜开车，躲路障、吃金币', sc: null, bg: 'me' });
    });
    H.setOverlay();
  }
  // 出路障时保证“来得及躲”：上一排留下的安全位置（dg.safe）到这一排的安全位置，要在两排之间的空档里横移得过去。
  // 空档 = 两排间隔 − 上一排从车身旁边经过的时间；横移速度按难度每秒 0.9–1.3（全路宽是 2），留够人的反应余量。
  const M = 1 - CAR_W / 2 - 0.04;
  function spawnRow(now, k, dtRow) {
    const fall = lerp(dg.lv.fall[0], dg.lv.fall[1], k);
    const reach = Math.max(0.15, dg.lv.reach * (dtRow - (CAR_H + OB_H) * fall) / 1000);
    const lo = Math.max(-M, dg.safe - reach), hi = Math.min(M, dg.safe + reach);
    const row = [];
    if (k > 0.2 && Math.random() < 0.4) {
      // 一堵墙留一个口子，口子随时间变窄；口子中心一定在够得着的范围里
      const gw = lerp(0.36, 0.26, k), gc = clamp(rnd(lo, hi), -0.95 + gw, 0.95 - gw);
      row.push({ kind: 'rock', x0: -1, x1: gc - gw }, { kind: 'rock', x0: gc + gw, x1: 1 });
      if (Math.random() < 0.6) row.push({ kind: 'coin', x: gc });
      dg.safe = gc;
    } else {
      // 一块路障：挡住的地方要给“够得着的范围”留出至少一个车位
      let x0, x1, tries = 0;
      do {
        const w = rnd(0.32, 0.6), c = rnd(-1 + w / 2, 1 - w / 2); x0 = c - w / 2; x1 = c + w / 2;
      } while (++tries < 20 && !((lo < x0 - CAR_W / 2 - 0.05) || (hi > x1 + CAR_W / 2 + 0.05)));
      row.push({ kind: 'rock', x0, x1 });
      // 新的安全位置：离上一个安全位置最近、又不在路障下面的地方
      const free = (x) => x + CAR_W / 2 + 0.05 < x0 || x - CAR_W / 2 - 0.05 > x1;
      if (!free(dg.safe)) {
        const L = x0 - CAR_W / 2 - 0.08, R = x1 + CAR_W / 2 + 0.08;
        dg.safe = clamp((L >= -M && (R > M || Math.abs(L - dg.safe) < Math.abs(R - dg.safe))) ? L : R, -M, M);
      }
      if (Math.random() < 0.45) {
        const room = [[-0.85, x0 - 0.15], [x1 + 0.15, 0.85]].filter(([u, v]) => v > u);
        if (room.length) { const [u, v] = room[Math.floor(Math.random() * room.length)]; row.push({ kind: 'coin', x: rnd(u, v) }); }
      }
    }
    row.forEach((o) => { o.at = now; o.fall = fall; o.hit = new Set(); dg.obs.push(o); });
  }
  function dodgeFrame(now, dt) {
    const el = now - dg.t0;
    if (dg.state === 'count') {
      // 倒数最后 1.5 秒记下每人“放平”时的倾斜角，当作方向盘的中间位置
      ps().forEach((p) => { if (p.dd && ready(p) && dg.t0 - now < 1500) p.dd.neut.push(p.tilt); });
      const c = Math.ceil((dg.t0 - now) / 1000);
      if (c !== dg.lastC && c > 0) { H.beep(440, 0.15); dg.lastC = c; }
      if (now >= dg.t0) {
        dg.state = 'play'; dg.lastC = 0; H.beep(880, 0.25);
        ps().forEach((p) => { if (!p.dd) return; const n = p.dd.neut; p.dd.neutral = n.length ? clamp(H.NET.median(n), -20, 20) : 0; say(p, { h: '开！', s: '左右倾斜开车', bz: 60 }); });
      }
    }
    const list = ps(), active = dg.state !== 'idle';
    // 车跟着倾斜走（轻微平滑去抖，时间常数 40ms）；没开局时用 dd0 让大家先试着开
    for (const p of list) {
      const d = active && p.dd ? p.dd : (p.dd0 = p.dd0 || { x: 0, neutral: null });
      // 开局前试开：刚拿稳时的角度当方向盘中间（开局倒数时会按当时的拿法再定一次）
      if (d === p.dd0 && d.neutral == null && ready(p)) d.neutral = clamp(p.tilt, -20, 20);
      if (ready(p) && (d.dead == null)) {
        const tx = clamp((p.tilt - (d.neutral || 0)) / (dg.lv || DL[dg.level]).range, -1, 1) * (1 - CAR_W / 2);
        d.x += (tx - d.x) * (1 - Math.exp(-dt / 0.04));
      }
    }
    if (dg.state === 'play') {
      const k = clamp(el / D_DUR, 0, 1);
      while (now >= dg.next && el < D_DUR - 2000) {
        const gap = lerp(dg.lv.gap[0], dg.lv.gap[1], k) * rnd(0.85, 1.2);
        spawnRow(now, k, dg.lastRow ? now - dg.lastRow : 1500); dg.lastRow = now; dg.next += gap;
      }
      for (const p of list) {
        const d = p.dd; if (!d || d.dead != null) continue;
        for (const o of dg.obs) {
          if (o.hit.has(p)) continue;
          const y = (now - o.at) / o.fall;
          if (Math.abs(y - CAR_Y) > (CAR_H + OB_H) / 2) continue;
          // 判定框比画出来的车窄三成：擦边不算撞，手抖和传感器的零点几度误差不该扣命
          const cx0 = d.x - CAR_W * 0.35, cx1 = d.x + CAR_W * 0.35;
          if (o.kind === 'coin') {
            if (Math.abs(o.x - d.x) < CAR_W / 2 + 0.06) { o.hit.add(p); d.coins++; d.coinAt = now; H.beep(1320, 0.08, 'triangle', 0.12); }
          } else if (cx1 > o.x0 && cx0 < o.x1) {
            o.hit.add(p);
            if (now < d.inv) continue;
            d.lives--; d.inv = now + INV; d.hitAt = now; H.beep(140, 0.25, 'sawtooth', 0.15);
            (d.hits = d.hits || []).push({ t: Math.round(el), x: +d.x.toFixed(2), o: [+o.x0.toFixed(2), +o.x1.toFixed(2)] });
            if (d.lives <= 0) { d.dead = el; say(p, { h: '出局了', s: `坚持了 ${(el / 1000).toFixed(1)} 秒`, fl: '#ff4a3a', bz: [120, 60, 120] }); }
            else say(p, { h: '撞了！', s: `还剩 ${d.lives} 条命`, fl: '#ff4a3a', bz: [60, 40, 60] });
          }
        }
        if (now - d.lastSay > 1000) { d.lastSay = now; say(p, { sc: `${dScore(d, el)} 分` }); }
      }
      dg.obs = dg.obs.filter((o) => (now - o.at) / o.fall < 1.25);
      const alive = list.filter((p) => p.dd && p.dd.dead == null);
      if (el >= D_DUR || !alive.length) {
        dg.state = 'done';
        H.endRound('倾斜躲避·' + dg.lvName, list.filter((p) => p.dd).map((p) => {
          const d = p.dd, s = dScore(d, el);
          return {
            p, offset: null, sort: s,
            result: `${s} 分（金币 ${d.coins}，${d.dead != null ? `坚持 ${(d.dead / 1000).toFixed(1)} 秒` : `活到最后，剩 ${d.lives} 条命`}）`,
            rec: { key: 'dodge|' + dg.lvName, val: s, better: 'high', fmt: (v) => v + ' 分' },
          };
        }));
        H.setOverlay();
      }
    }
    dodgeDraw(now);
  }
  function dodgeDraw(now) {
    const c = H.ctx, W = H.W, Hh = H.H;
    const playing = dg.state !== 'idle';
    const list = playing ? ps().filter((p) => p.dd) : ps();
    const n = Math.max(1, list.length), lw = W / n, top = 74, th = Hh - top - 8;
    c.fillStyle = '#1b2620'; c.fillRect(0, 0, W, Hh);
    const el = dg.state === 'play' ? now - dg.t0 : 0;
    list.forEach((p, i) => {
      const lx = i * lw, d = (playing ? p.dd : p.dd0) || { x: 0 };
      const px = (x) => lx + 14 + (x + 1) / 2 * (lw - 28), py = (y) => top + y * th;
      c.fillStyle = '#2c3832'; c.fillRect(lx + 14, top, lw - 28, th);
      c.fillStyle = 'rgba(255,255,255,.65)'; c.fillRect(lx + 10, top, 4, th); c.fillRect(lx + lw - 14, top, 4, th);
      // 中间虚线随车速往下走
      const off = dg.state === 'play' ? ((now - dg.t0) / 4) % 60 : 0;
      c.fillStyle = 'rgba(255,255,255,.18)';
      for (let y = top - 60 + off; y < top + th; y += 60) c.fillRect(lx + lw / 2 - 2, Math.max(top, y), 4, Math.max(0, Math.min(30, top + th - y)));
      if (playing) for (const o of dg.obs) {
        const y = (now - o.at) / o.fall; if (y < -0.05 || y > 1.05) continue;
        if (o.kind === 'coin') {
          if (o.hit.has(p)) continue;
          c.fillStyle = '#ffd23f'; c.beginPath(); c.arc(px(o.x), py(y), 13, 0, Math.PI * 2); c.fill();
          c.fillStyle = '#b8860b'; c.font = F(900, 14); c.textAlign = 'center'; c.fillText('¥', px(o.x), py(y) + 5);
        } else {
          c.fillStyle = o.hit.has(p) ? 'rgba(255,90,74,.55)' : '#c9c2b5';
          c.beginPath(); c.roundRect(px(o.x0), py(y) - OB_H * th / 2, px(o.x1) - px(o.x0), OB_H * th, 8); c.fill();
          c.fillStyle = 'rgba(0,0,0,.18)';
          for (let x = px(o.x0) + 10; x < px(o.x1) - 6; x += 26) c.fillRect(x, py(y) - 3, 12, 6);
        }
      }
      // 车
      const blink = playing && p.dd && now < p.dd.inv && Math.floor(now / 90) % 2;
      const ang = clamp((d.x || 0) * 0.35, -0.35, 0.35);
      if (!(p.dd && p.dd.dead != null)) {
        c.save(); c.translate(px(d.x || 0), py(CAR_Y)); c.rotate(ang); c.globalAlpha = blink ? 0.35 : 1;
        const cw = CAR_W / 2 * (lw - 28), ch = CAR_H * th;
        c.fillStyle = 'rgba(0,0,0,.3)'; c.beginPath(); c.ellipse(4, ch * 0.6, cw * 0.55, 8, 0, 0, Math.PI * 2); c.fill();
        c.fillStyle = p.color; c.beginPath(); c.roundRect(-cw / 2, -ch / 2, cw, ch, 10); c.fill();
        c.fillStyle = 'rgba(15,26,20,.75)'; c.beginPath(); c.roundRect(-cw * 0.3, -ch * 0.35, cw * 0.6, ch * 0.35, 5); c.fill();
        c.restore(); c.globalAlpha = 1;
      }
      if (p.dd && now - p.dd.coinAt < 400) { c.fillStyle = '#ffd23f'; c.font = F(900, 22); c.textAlign = 'center'; c.fillText('+5', px(d.x), py(CAR_Y) - 40 - (now - p.dd.coinAt) / 10); }
      if (p.dd && now - p.dd.hitAt < 300) { c.fillStyle = 'rgba(255,74,58,.25)'; c.fillRect(lx, top, lw, th); }
      // 顶部：名字、分数、命
      c.fillStyle = p.color; c.font = F(800, 20); c.textAlign = 'left';
      c.fillText(p.name, lx + 16, 30);
      c.textAlign = 'right'; c.fillStyle = '#e9f2e4';
      c.fillText(p.dd && playing ? `${dScore(p.dd, el || (p.dd.dead ?? D_DUR))} 分` : ready(p) ? '倾斜试试' : '拿稳 1 秒…', lx + lw - 16, 30);
      if (p.dd && playing) for (let k = 0; k < LIVES; k++) heart(c, lx + 26 + k * 26, 42, 20, k < p.dd.lives);
      if (p.dd && p.dd.dead != null) { c.fillStyle = 'rgba(0,0,0,.45)'; c.fillRect(lx, top, lw, th); c.fillStyle = '#ff8a7a'; c.font = F(900, 34); c.textAlign = 'center'; c.fillText('出局', lx + lw / 2, top + th / 2); }
    });
    if (dg.state === 'play') {
      const left = Math.max(0, Math.ceil((D_DUR - el) / 1000));
      c.fillStyle = '#ffd23f'; c.font = F(900, 22); c.textAlign = 'center'; c.fillText(`${left} 秒`, W / 2, 62);
      if (now - dg.t0 < 700) { c.font = F(900, 110); c.fillText('开！', W / 2, Hh / 2 + 40); }
    }
    H.drawCount(now, dg.state === 'count' ? dg.t0 : 0);
  }
  H.addGame({
    key: 'dodge', label: '倾斜躲避',
    phone: ['像方向盘一样倾斜', '屏幕朝上拿，手机头朝 iPad，左右倾斜开车'],
    enter() { dg.state = 'idle'; ps().forEach((p) => askHold(p)); },
    leave() { dg.state = 'idle'; },
    onJoin(p) { askHold(p); },
    busy: () => dg.state === 'count' || dg.state === 'play',
    frame: dodgeFrame,
    overlay() {
      if (dg.state !== 'idle' && dg.state !== 'done') return '';
      const list = ps(), wait = list.filter((p) => !ready(p));
      const st = list.map((p) => `<span class="chip"><span class="dot" style="background:${p.color}"></span>${esc(p.name)} ${ready(p) ? '✓ 可以开' : '拿稳 1 秒…'}</span>`).join(' ');
      return idle('倾斜躲避', dg.state === 'done',
        '屏幕朝上拿，手机头朝 iPad，像方向盘一样左右倾斜。躲开落下的路障，吃金币 +5，每坚持 1 秒 +1。60 秒，3 条命，越来越快。',
        `<div style="display:flex;flex-wrap:wrap;gap:6px;justify-content:center">${st}</div>
        ${H.chooser('dlv', Object.keys(DL), dg.level)}
        <button class="primary" id="dgo" ${wait.length ? 'disabled' : ''}>${wait.length ? `等 ${wait.length} 人拿稳` : dg.state === 'done' ? '再来一局' : '开始'}</button>
        ${wait.length ? '<button id="dhold">让没好的人重新拿稳</button>' : ''}`);
    },
    bind(el) {
      pick(el, 'dlv', (v) => { dg.level = v; H.store.set('tg0-dodge-level', v); H.setOverlay(); });
      const go = el.querySelector('#dgo'); if (go) go.addEventListener('click', dodgeStart);
      const hb = el.querySelector('#dhold'); if (hb) hb.addEventListener('click', () => ps().forEach((p) => { if (!ready(p)) { p.qcAt = 0; askHold(p); } }));
    },
  });
  H.on('cal', (c) => { if (H.mode === 'dodge' && c.phase === 'grav' && (dg.state === 'idle' || dg.state === 'done')) setTimeout(H.setOverlay, 150); });

  // =================== 木头人 ===================
  // 绿灯使劲摇往前跑；“木头人”喊完、娃娃转过来就是红灯，这时手机一动就被抓，退回去几米。先到终点的赢。
  // “动没动”只看手机加速度和转速的大小，不用校准；三档灵敏度。
  const SL = {
    宽松: { a: 2.0, r: 80, n: 3, back: 10 },
    标准: { a: 1.2, r: 45, n: 2, back: 15 },
    严格: { a: 0.8, r: 30, n: 2, back: 20 },
  };
  const S_LEN = 60, S_GRACE = 500, S_TURN = 450, K = 0.014, DRAG = 1.2, SING = '一二三木头人';
  const sg = { state: 'idle', level: H.store.get('tg0-statue-level', '标准'), light: 'green', from: 0, until: 0, t0: 0, order: [], firstAt: 0 };
  if (!SL[sg.level]) sg.level = '标准';
  function statueStart() {
    const now = performance.now();
    Object.assign(sg, { state: 'count', t0: now + 3000, order: [], firstAt: 0, lv: SL[sg.level], lvName: sg.level, lastFb: 0 });
    ps().forEach((p) => { p.sm = { x: 0, v: 0, finish: null, caught: 0, mv: 0, got: false, caughtAt: -1e9 }; say(p, { h: '准备', s: '绿灯摇，红灯停', sc: null, bg: 'me' }); });
    H.setOverlay();
  }
  function setLight(now, light) {
    sg.light = light; sg.from = now;
    if (light === 'green') {
      sg.until = now + rnd(2200, 4800); H.beep(660, 0.15);
      ps().forEach((p) => { if (p.sm) { p.sm.got = false; p.sm.mv = 0; if (p.sm.finish == null) say(p, { h: '摇！', s: '使劲摇往前冲', bg: '#1d5a2e' }); } });
    } else if (light === 'turn') {
      sg.until = now + S_TURN; H.beep(330, 0.3, 'sawtooth', 0.12);
      ps().forEach((p) => { if (p.sm) { p.sm.v = 0; if (p.sm.finish == null) say(p, { h: '木头人！', s: '马上停住', bg: '#6b5812' }); } });
    } else {
      sg.until = now + rnd(1800, 3400);
      ps().forEach((p) => { if (p.sm && p.sm.finish == null) say(p, { h: '停！别动', s: '动了就退回去', bg: '#6b1d1d' }); });
    }
  }
  function statueOnFrame(p, now, dtMs) {
    const d = p.sm; if (sg.state !== 'play' || !d || d.finish != null) return;
    if (sg.light === 'green') {
      const e = clamp(p.a - 1.5, 0, 25);
      d.v += e * K * Math.min(dtMs, 50) / 16.7;
    } else if (sg.light === 'red' && now >= sg.from + S_GRACE && !d.got) {
      const moving = p.a > sg.lv.a || p.r > sg.lv.r;
      d.mv = moving ? d.mv + 1 : 0;
      if (d.mv >= sg.lv.n) {
        d.got = true; d.caught++; d.caughtAt = now; d.x = Math.max(0, d.x - sg.lv.back); d.v = 0;
        H.beep(150, 0.35, 'square', 0.12);
        say(p, { h: '被抓到了！', s: `退后 ${sg.lv.back} 米`, fl: '#ff4a3a', bz: [80, 50, 80] });
      }
    }
  }
  function statueFrame(now, dt) {
    if (sg.state === 'count') {
      const c = Math.ceil((sg.t0 - now) / 1000);
      if (c !== sg.lastC && c > 0) { H.beep(440, 0.15); sg.lastC = c; }
      if (now >= sg.t0) { sg.state = 'play'; sg.lastC = 0; setLight(now, 'green'); }
    } else if (sg.state === 'play') {
      if (now >= sg.until) setLight(now, sg.light === 'green' ? 'turn' : sg.light === 'turn' ? 'red' : 'green');
      const list = ps().filter((p) => p.sm);
      for (const p of list) {
        const d = p.sm; if (d.finish != null) continue;
        d.v *= Math.exp(-DRAG * dt);
        if (sg.light === 'green') d.x += d.v * dt;
        if (d.x >= S_LEN) {
          d.x = S_LEN; d.finish = now - sg.t0; sg.order.push(p); if (!sg.firstAt) sg.firstAt = now;
          H.beep(1040 - sg.order.length * 120, 0.25);
          say(p, { h: '到终点了！', s: `第 ${sg.order.length} 名，${(d.finish / 1000).toFixed(1)} 秒`, fl: p.color, bz: 80, bg: 'me' });
        }
      }
      if (now - sg.lastFb > 700) { sg.lastFb = now; list.forEach((p) => { if (p.sm.finish == null) say(p, { sc: `${Math.round(p.sm.x / S_LEN * 100)}%` }); }); }
      const all = list.length && list.every((p) => p.sm.finish != null);
      if (all || (sg.firstAt && now - sg.firstAt > 20000) || now - sg.t0 > 120000 || !list.length) {
        sg.state = 'done';
        H.endRound('木头人·' + sg.lvName, list.map((p) => {
          const d = p.sm;
          return {
            p, offset: null,
            sort: d.finish != null ? -d.finish : -1e9 + d.x,
            result: `${d.finish != null ? `${(d.finish / 1000).toFixed(1)} 秒到终点` : `跑了 ${Math.round(d.x)} 米`}，被抓 ${d.caught} 次`,
            rec: { key: 'statue|' + sg.lvName, val: d.finish != null ? Math.round(d.finish) : null, better: 'low', fmt: (v) => (v / 1000).toFixed(1) + ' 秒' },
          };
        }));
        ps().forEach((p) => say(p, { bg: 'me' }));
        H.setOverlay();
      }
    }
    statueDraw(now);
  }
  function statueDraw(now) {
    const c = H.ctx, W = H.W, Hh = H.H;
    const playing = sg.state !== 'idle';
    const list = playing ? ps().filter((p) => p.sm) : ps();
    const red = playing && sg.state === 'play' && sg.light === 'red', turn = sg.state === 'play' && sg.light === 'turn';
    c.fillStyle = red ? '#3a1a1a' : '#1f2a24'; c.fillRect(0, 0, W, Hh);
    const x0 = 60, x1 = W - 170, n = Math.max(1, list.length), lh = Math.min(150, (Hh - 120) / n), y0 = 90;
    // 娃娃：绿灯背对大家（看不到脸），转身时半侧，红灯正面红眼
    const dx = W - 85, dy = Math.min(Hh - 120, y0 + lh * n / 2);
    c.fillStyle = '#e8b04a'; c.beginPath(); c.arc(dx, dy - 70, 36, 0, Math.PI * 2); c.fill();
    c.fillStyle = '#d64f6b'; c.beginPath(); c.roundRect(dx - 34, dy - 36, 68, 90, 18); c.fill();
    if (red || turn) {
      c.fillStyle = red ? '#ff2a2a' : '#222';
      const sx = turn ? 10 : 0;
      [-12, 12].forEach((ex) => { c.beginPath(); c.arc(dx + ex + sx, dy - 74, red ? 6 : 4, 0, Math.PI * 2); c.fill(); });
    } else { c.fillStyle = '#5a3a12'; c.beginPath(); c.arc(dx, dy - 78, 30, Math.PI, 0); c.fill(); }
    // 喊“一二三木头人”：绿灯里一个字一个字出来，喊完就转身
    c.textAlign = 'center';
    if (sg.state === 'play') {
      let txt;
      if (sg.light === 'green') { const k = clamp((now - sg.from) / (sg.until - sg.from), 0, 1); txt = SING.slice(0, Math.max(1, Math.ceil(k * SING.length))); }
      else txt = red ? '不许动！' : '木头人！';
      c.fillStyle = red ? '#ff6b5a' : '#ffd23f'; c.font = F(900, 40); c.fillText(txt, W / 2 - 60, 58);
    } else { c.fillStyle = '#e9f2e4'; c.font = F(800, 22); c.fillText(`木头人 · ${S_LEN} 米`, W / 2 - 60, 50); }
    // 终点线
    for (let y = y0; y < y0 + lh * n; y += 12) for (let k = 0; k < 2; k++) { c.fillStyle = ((y - y0) / 12 + k) % 2 ? '#fff' : '#111'; c.fillRect(x1 + 12 + k * 12, y, 12, 12); }
    list.forEach((p, i) => {
      const y = y0 + i * lh, cy = y + lh / 2, d = p.sm || { x: 0, caught: 0 };
      c.fillStyle = i % 2 ? '#2a3730' : '#323f37'; if (red) c.fillStyle = i % 2 ? '#3d2626' : '#452b2b'; c.fillRect(0, y, x1 + 36, lh);
      const x = x0 + d.x / S_LEN * (x1 - x0);
      const shake = sg.state === 'play' && sg.light === 'green' && d.v > 1 && d.finish == null ? Math.sin(now / 35) * Math.min(6, d.v) : 0;
      // 小人：圆头 + 身体，跑的时候上下颠
      c.fillStyle = p.color;
      c.beginPath(); c.arc(x, cy - 22 + shake, 13, 0, Math.PI * 2); c.fill();
      c.beginPath(); c.roundRect(x - 11, cy - 8 + shake, 22, 30, 8); c.fill();
      if (now - d.caughtAt < 900) { c.strokeStyle = '#ff3b2f'; c.lineWidth = 6; c.beginPath(); c.moveTo(x - 18, cy - 30); c.lineTo(x + 18, cy + 18); c.moveTo(x + 18, cy - 30); c.lineTo(x - 18, cy + 18); c.stroke(); }
      c.textAlign = 'left'; c.font = F(800, 17); c.fillStyle = p.color;
      c.fillText(p.name + (d.finish != null ? `  第 ${sg.order.indexOf(p) + 1} 名 ${(d.finish / 1000).toFixed(1)}s` : '') + (d.caught ? `  被抓 ${d.caught}` : ''), 12, y + 20);
      // 动作强度条：红灯时一眼看出谁在动
      const pw = Math.min(1, Math.max((p.a || 0) / 6, (p.r || 0) / 200));
      c.fillStyle = 'rgba(255,255,255,.12)'; c.fillRect(12, y + lh - 14, 120, 7);
      c.fillStyle = red && pw > 0.2 ? '#ff5a4a' : p.color; c.fillRect(12, y + lh - 14, 120 * pw, 7);
    });
    H.drawCount(now, sg.state === 'count' ? sg.t0 : 0);
  }
  H.addGame({
    key: 'statue', label: '木头人',
    phone: ['木头人', '绿灯使劲摇，红灯举着别动'],
    enter() { sg.state = 'idle'; },
    leave() { sg.state = 'idle'; },
    busy: () => sg.state === 'count' || sg.state === 'play',
    frame: statueFrame,
    onFrame: statueOnFrame,
    overlay() {
      if (sg.state !== 'idle' && sg.state !== 'done') return '';
      return idle('木头人', sg.state === 'done',
        `绿灯（iPad 喊“一二三木头人”时）使劲摇手机往前跑；喊完娃娃一转身就是红灯，这时手机一动就被抓，退回去几米。先跑完 ${S_LEN} 米的赢。不用校准。`,
        `${H.chooser('slv', Object.keys(SL), sg.level)}
        <div class="dim" style="font-size:14px">灵敏度：宽松更不容易被抓，适合小朋友</div>
        <button class="primary" id="sgo">${sg.state === 'done' ? '再来一局' : '开始'}</button>`);
    },
    bind(el) {
      pick(el, 'slv', (v) => { sg.level = v; H.store.set('tg0-statue-level', v); H.setOverlay(); });
      const go = el.querySelector('#sgo'); if (go) go.addEventListener('click', statueStart);
    },
  });

  // =================== 反应王 ===================
  // iPad 变色的一瞬间挥手机，比谁反应快。5 轮，取平均。变色前挥 = 抢跑。
  // 反应时间 = 手机上识别到挥动的时刻（按 A2 时钟同步换成 iPad 时间）− iPad 变色的时刻，网络慢一点也不影响成绩。
  const R_ROUNDS = 5, R_WAIT = [1800, 4500], R_WIN = 1500, R_LATE = 150, R_SHOW = 2300, R_MIN = 90, PEN_FALSE = 700, PEN_MISS = 1000;
  const rx = { state: 'idle', round: 0, goAt: 0, t0: 0, showUntil: 0 };
  function reactStart() {
    const now = performance.now();
    Object.assign(rx, { state: 'count', t0: now + 3000, round: 0 });
    ps().forEach((p) => { p.rx = { res: [], cur: null }; say(p, { h: '准备', s: 'iPad 变色就挥手机', sc: null, bg: 'me' }); });
    H.setOverlay();
  }
  function nextRound(now) {
    rx.round++; rx.state = 'wait'; rx.goAt = now + rnd(R_WAIT[0], R_WAIT[1]);
    ps().forEach((p) => { if (!p.rx) return; p.rx.cur = { done: false, val: null, ms: null, fs: false, miss: false, fake: false }; say(p, { h: '拿稳，看 iPad', s: `第 ${rx.round}/${R_ROUNDS} 轮 · iPad 变色就挥`, sc: null }); });
  }
  function reactOnSwing(p, e) {
    const cur = p.rx && p.rx.cur;
    if (!cur || cur.done || (rx.state !== 'wait' && rx.state !== 'go')) return;
    // 还没对好时钟（刚连上不到 1 秒）时退而用“收到时刻 − 单程延迟”估
    const t = e.tHost != null ? e.tHost : e.now - (H.NET.median(p.oneWay) || 40);
    cur.fake = e.tHost == null;
    cur.done = true;
    if (t < rx.goAt + R_MIN) {
      cur.fs = true; cur.val = PEN_FALSE; H.beep(160, 0.3, 'sawtooth', 0.12);
      say(p, { h: '抢跑了', s: `这轮记 ${PEN_FALSE} 毫秒`, fl: '#ff4a3a', bz: [60, 40, 60] });
    } else if (t <= rx.goAt + R_WIN) {
      cur.ms = Math.round(t - rx.goAt); cur.val = cur.ms; H.beep(1040, 0.08);
      say(p, { h: `${cur.ms} 毫秒`, s: '等其他人…', fl: p.color, bz: 40 });
    } else cur.done = false;
  }
  function reactFrame(now) {
    if (rx.state === 'count') {
      const c = Math.ceil((rx.t0 - now) / 1000);
      if (c !== rx.lastC && c > 0) { H.beep(440, 0.15); rx.lastC = c; }
      if (now >= rx.t0) { rx.lastC = 0; nextRound(now); }
    } else if (rx.state === 'wait') {
      if (now >= rx.goAt) { rx.state = 'go'; H.beep(988, 0.2, 'square', 0.2); }
    } else if (rx.state === 'go') {
      const list = ps().filter((p) => p.rx && p.rx.cur);
      // 窗口关了之后再多等 150ms，让“在窗口内挥、但包还在路上”的那一下也能算上
      if (list.every((p) => p.rx.cur.done) || now > rx.goAt + R_WIN + R_LATE) {
        list.forEach((p) => {
          const cur = p.rx.cur;
          if (!cur.done) { cur.done = true; cur.miss = true; cur.val = PEN_MISS; say(p, { h: '太慢了', s: `这轮记 ${PEN_MISS} 毫秒` }); }
          p.rx.res.push(cur);
        });
        rx.state = 'show'; rx.showUntil = now + R_SHOW;
      }
    } else if (rx.state === 'show' && now >= rx.showUntil) {
      if (rx.round < R_ROUNDS) nextRound(now);
      else {
        rx.state = 'done';
        H.endRound('反应王', ps().filter((p) => p.rx && p.rx.res.length).map((p) => {
          const r = p.rx.res, avg = Math.round(r.reduce((s, x) => s + x.val, 0) / r.length), good = r.filter((x) => x.ms != null).map((x) => x.ms);
          const fs = r.filter((x) => x.fs).length;
          return {
            p, offset: null, sort: -avg,
            result: `平均 ${avg} 毫秒${good.length ? `（最快 ${Math.min(...good)}）` : ''}${fs ? `，抢跑 ${fs} 次` : ''}`,
            rec: { key: 'react', val: avg, better: 'low', fmt: (v) => v + ' 毫秒' },
          };
        }));
        H.setOverlay();
      }
    }
    reactDraw(now);
  }
  function reactDraw(now) {
    const c = H.ctx, W = H.W, Hh = H.H;
    const go = rx.state === 'go';
    c.fillStyle = go ? '#ffd23f' : '#1f2a24'; c.fillRect(0, 0, W, Hh);
    c.textAlign = 'center';
    const cy = Hh * 0.38;
    if (rx.state === 'wait' || go || rx.state === 'show') {
      c.fillStyle = go ? '#1b1a10' : '#e9f2e4'; c.font = F(900, Math.min(120, W / 6));
      c.fillText(go ? '挥！' : rx.state === 'wait' ? '预备…' : '', W / 2, cy + 40);
      c.font = F(800, 22); c.fillStyle = go ? '#1b1a10' : '#9fb3a4';
      c.fillText(`第 ${rx.round} / ${R_ROUNDS} 轮${rx.state === 'wait' ? ' · 拿稳手机，变色就挥' : ''}`, W / 2, 50);
    }
    // 每人一列：各轮成绩
    const list = rx.state === 'idle' ? [] : ps().filter((p) => p.rx);
    const n = Math.max(1, list.length), cw = Math.min(260, (W - 40) / n), x0 = (W - cw * n) / 2, y0 = Hh * 0.58;
    list.forEach((p, i) => {
      const x = x0 + i * cw + cw / 2, res = p.rx.res.slice(), cur = p.rx.cur;
      if (cur && cur.done && !res.includes(cur)) res.push(cur);
      c.fillStyle = go ? '#1b1a10' : p.color; c.font = F(800, 20); c.fillText(p.name, x, y0);
      res.forEach((r, k) => {
        c.font = F(800, 18);
        c.fillStyle = r.fs || r.miss ? (go ? '#8a1d12' : '#ff8a7a') : (go ? '#1b1a10' : '#e9f2e4');
        c.fillText(r.fs ? '抢跑' : r.miss ? '太慢' : `${r.ms} ms`, x, y0 + 30 + k * 26);
      });
    });
    H.drawCount(now, rx.state === 'count' ? rx.t0 : 0);
  }
  H.addGame({
    key: 'react', label: '反应王',
    phone: ['反应王', 'iPad 变色的一瞬间挥手机'],
    enter() { rx.state = 'idle'; },
    leave() { rx.state = 'idle'; },
    busy: () => rx.state !== 'idle' && rx.state !== 'done',
    frame: reactFrame,
    onSwing: reactOnSwing,
    overlay() {
      if (rx.state !== 'idle' && rx.state !== 'done') return '';
      return idle('反应王', rx.state === 'done',
        `拿稳手机盯着 iPad，屏幕一变黄就挥手机。共 ${R_ROUNDS} 轮，比平均反应时间。变色前挥算抢跑（记 ${PEN_FALSE} 毫秒）。成绩按手机上挥动的真实时刻算，网络慢一点不吃亏。不用校准。`,
        `<button class="primary" id="rgo">${rx.state === 'done' ? '再来一局' : '开始'}</button>`);
    },
    bind(el) { const b = el.querySelector('#rgo'); if (b) b.addEventListener('click', reactStart); },
  });

  // 给 test/ 里的验证脚本看内部状态（只读用途）
  window.__games = { dg, sg, rx, DL, SL, CAR_Y, CAR_W, CAR_H, OB_H, S_LEN };
}
