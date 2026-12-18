// 动作实验室（iPad 端）：一个人拿手机，按屏幕提示逐个做动作，统计每种动作认对多少、认错成什么、没提示时有没有乱认。
// 只用 host.js 提供的 HOST 接口，和游戏用的是同一套动作数据。
'use strict';
{
  const $ = (id) => document.getElementById(id);
  const H = window.HOST;
  const esc = H.esc;
  const ITEMS = [
    { k: 'swing·R', type: 'swing', dir: 'R', say: '向右挥', how: '手机头从左往右水平扫过去' },
    { k: 'swing·L', type: 'swing', dir: 'L', say: '向左挥', how: '手机头从右往左水平扫过去' },
    { k: 'swing·U', type: 'swing', dir: 'U', say: '往上挑', how: '手腕带着手机头往上甩' },
    { k: 'swing·D', type: 'swing', dir: 'D', say: '往下劈', how: '手机头往下劈' },
    { k: 'punch', type: 'punch', say: '向前出拳', how: '拿着手机朝 iPad 直直打出去，手机别转' },
    { k: 'jump', type: 'jump', say: '原地跳一下', how: '手机拿在胸前，双脚离地' },
    { k: 'twist', type: 'twist', say: '快速扭手腕', how: '像拧门把手，左右都行' },
    { k: 'still', type: 'still', say: '晃一下再别动', how: '晃一晃，然后举着不动' },
    { k: 'tilt', type: 'tilt', say: '倾斜到目标角度', how: '像方向盘一样左右倾斜，让指针停在绿色区域' },
  ];
  const NAME = (a) => (a ? Motion.label(a) : '没认出');
  const REST = 1400, WIN = 2500, TAIL = 500, TILT_WIN = 6000, TILT_HOLD = 600, TILT_TOL = 6, FREE_MS = 30000;
  const TARGET = { acc: 0.9, fp: 0.05 };

  let subj = null;            // 正在测的玩家
  let reps = H.store.get('tg0-lab-reps', 10);
  let sel = H.store.get('tg0-lab-sel', ITEMS.map((x) => x.k).concat(['free']));
  let run = null;             // 进行中的测试
  let calText = '';
  let recent = [];            // 最近认出的动作（试一试）
  let history = H.store.get('tg0-lab', []);
  let lastRes = null;
  let raw = null;             // 最近一次测试的原始数据（只在内存里，太大不存历史）

  // 手机传回的原始数据（分块）
  H.on('raw', (m) => {
    if (!raw || m.id !== raw.id || raw.done || m.i < 0 || m.i >= m.n || m.n > 5000) return;
    if (!raw.parts[m.i]) { raw.parts[m.i] = m.d; raw.got++; }
    raw.n = m.n; raw.t0 = m.t0; raw.cal = m.cal; raw.ua = m.ua;
    if (raw.got === raw.n) { raw.done = true; if (H.mode === 'lab' && !run) render(); }
  });
  function rawFile() {
    const r = raw, res = r.res;
    return JSON.stringify({
      kind: 'tg0-lab-raw', v: 1, res,
      phone: { ua: r.ua, cal: r.cal, t0: r.t0 },
      // 每帧：[相对 t0 的毫秒, 去重力加速度 x,y,z ×100, 含重力加速度 x,y,z ×100, rotationRate alpha,beta,gamma ×10]
      samples: [].concat(...r.parts),
    });
  }
  function saveRaw() {
    const blob = new Blob([rawFile()], { type: 'application/json' });
    const d = new Date(raw.id), pad = (x) => String(x).padStart(2, '0');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `tg0-lab-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.json`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  }

  function pickSubj() {
    const ps = H.players();
    if (subj && ps.includes(subj)) return subj;
    subj = ps.find((p) => p.calibrated) || ps[0] || null;
    return subj;
  }

  // ---------- 事件 ----------
  H.on('act', (a) => {
    if (a.p !== pickSubj()) return;
    recent.unshift({ ...a, at: performance.now() }); recent = recent.slice(0, 8);
    if (run) onRunAct(a);
    if (H.mode === 'lab' && !run) render();
  });
  H.on('cal', (c) => {
    if (c.p !== pickSubj()) return;
    calText = c.phase === 'done' ? '校准好了，可以开始测试' : c.text;
    if (c.phase === 'done') H.beep(990, 0.15);
    if (H.mode === 'lab') render();
  });
  H.on('players', () => { if (H.mode === 'lab' && !run) render(); });
  H.on('mode', (m) => { if (m !== 'lab' && run) stopRun(false); if (m === 'lab') render(); });

  // ---------- 测试流程 ----------
  function buildPlan() {
    const plan = [];
    for (const it of ITEMS) {
      if (!sel.includes(it.k)) continue;
      const n = it.type === 'tilt' ? Math.min(6, reps) : reps;
      const tilts = [-35, 20, -10, 35, -20, 10];
      for (let i = 0; i < n; i++) plan.push({ it, i, n, target: it.type === 'tilt' ? tilts[i % tilts.length] : null });
    }
    if (sel.includes('free')) plan.push({ it: { k: 'free', type: 'free', say: '自由活动 30 秒', how: '拿着手机走走、说话、比划，但别做上面的动作' }, i: 0, n: 1 });
    return plan;
  }
  function startRun() {
    const p = pickSubj(); if (!p || !p.calibrated) return;
    run = { p, plan: buildPlan(), idx: -1, trials: [], restEv: [], restN: 0, freeEv: [], t0: Date.now() };
    H.send(p, { t: 'mode', m: 'lab' });
    H.send(p, { t: 'rec', on: true }); // 手机开始录原始数据，测完传回
    nextTrial();
  }
  function stopRun(finish) {
    if (!run) return;
    clearTimeout(run.timer); cancelAnimationFrame(run.raf);
    if (finish) {
      lastRes = summarize(run); saveResult(lastRes);
      raw = { id: lastRes.at, res: lastRes, parts: [], got: 0, n: null, done: false };
      H.send(run.p, { t: 'rec', on: false, dump: true, id: lastRes.at });
    } else H.send(run.p, { t: 'rec', on: false });
    run = null; render();
  }
  function nextTrial() {
    run.idx++;
    if (run.idx >= run.plan.length) { stopRun(true); H.beep(660, 0.12); H.beep(990, 0.2); return; }
    const tr = run.plan[run.idx];
    run.cur = { tr, phase: 'rest', ev: [], start: performance.now() };
    run.restN++;
    render();
    run.timer = setTimeout(goTrial, REST);
  }
  function goTrial() {
    const c = run.cur; c.phase = 'go'; c.goAt = performance.now();
    H.beep(880, 0.12);
    H.send(run.p, { t: 'msg', text: '现在：' + c.tr.it.say });
    render();
    if (c.tr.it.type === 'tilt') { c.inSince = null; tiltLoop(); return; }
    const win = c.tr.it.type === 'free' ? FREE_MS : c.tr.it.type === 'still' ? 4000 : WIN;
    run.timer = setTimeout(endTrial, win);
  }
  function onRunAct(a) {
    const c = run.cur; if (!c) return;
    if (c.phase === 'rest') { if (a.type !== 'still') run.restEv.push({ k: c.tr.it.k, a: NAME(a), idx: run.idx }); return; }
    if (c.phase === 'go' && c.tr.it.type === 'free') { if (a.type !== 'still') run.freeEv.push(NAME(a)); render(); return; }
    if (c.phase !== 'go' && c.phase !== 'tail') return;
    if ((c.tr.it.type !== 'still') !== (a.type !== 'still')) return; // 测“静止”时只看静止；测别的动作时不看静止
    if (c.tr.it.type === 'tilt') return;
    c.ev.push({ type: a.type, dir: a.dir, strength: a.strength, f: a.f, delay: a.tHost != null ? Math.round(a.recvAt - a.tHost) : null, react: Math.round((a.tHost ?? a.recvAt) - c.goAt) });
    if (c.ev.length === 1) {
      const ok = match(c.tr.it, a);
      H.beep(ok ? 1040 : 220, 0.12, ok ? 'triangle' : 'sawtooth', 0.15);
      c.phase = 'tail'; clearTimeout(run.timer); run.timer = setTimeout(endTrial, TAIL);
      render();
    }
  }
  function match(it, a) {
    if (it.type !== a.type) return false;
    return it.type === 'swing' ? it.dir === a.dir : true;
  }
  function tiltLoop() {
    const c = run && run.cur; if (!c || c.phase !== 'go') return;
    const now = performance.now(), v = run.p.tilt;
    const inside = v != null && Math.abs(v - c.tr.target) <= TILT_TOL;
    if (inside) { if (c.inSince == null) c.inSince = now; } else c.inSince = null;
    drawGauge(v, c.tr.target, inside);
    if (c.inSince != null && now - c.inSince >= TILT_HOLD) { c.tiltMs = Math.round(c.inSince - c.goAt); H.beep(1040, 0.12); endTrial(); return; }
    if (now - c.goAt > TILT_WIN) { endTrial(); return; }
    run.raf = requestAnimationFrame(tiltLoop);
  }
  function endTrial() {
    const c = run.cur; if (!c || c.phase === 'done') return;
    clearTimeout(run.timer); cancelAnimationFrame(run.raf);
    c.phase = 'done';
    const it = c.tr.it;
    const w = [c.start, c.goAt, performance.now()].map(Math.round); // 休息开始、提示开始、结束（iPad 时钟，回放时换成手机时钟）
    if (it.type === 'free') run.freeW = w;
    if (it.type === 'tilt') run.trials.push({ k: it.k, ok: c.tiltMs != null, ms: c.tiltMs ?? null, target: c.tr.target, w });
    else if (it.type !== 'free') {
      const first = c.ev[0];
      run.trials.push({ k: it.k, ok: !!first && match(it, first) && c.ev.length === 1, got: first ? NAME(first) : '没认出', extra: Math.max(0, c.ev.length - 1), ev: c.ev, w });
      if (!first) H.beep(220, 0.15, 'sawtooth', 0.12);
    }
    nextTrial();
  }

  // ---------- 统计 ----------
  function summarize(r) {
    const per = {};
    for (const t of r.trials) {
      const s = (per[t.k] = per[t.k] || { n: 0, ok: 0, got: {}, extra: 0, ms: [] });
      s.n++; if (t.ok) s.ok++;
      if (t.got && !t.ok) s.got[t.got + (t.extra ? '（多认出 ' + t.extra + ' 个）' : '')] = (s.got[t.got + (t.extra ? '（多认出 ' + t.extra + ' 个）' : '')] || 0) + 1;
      if (t.ms != null) s.ms.push(t.ms);
      const d = t.ev && t.ev[0] && t.ok ? t.ev[0].delay : null;
      if (d != null) (s.dly = s.dly || []).push(d);
    }
    for (const s of Object.values(per)) if (s.dly) { s.dly.sort((a, b) => a - b); s.delayMed = s.dly[s.dly.length >> 1]; delete s.dly; }
    const disc = r.trials.filter((t) => t.k !== 'tilt');
    const delays = r.trials.filter((t) => t.k !== 'still').flatMap((t) => (t.ev || []).slice(0, 1).map((e) => e.delay)).filter((x) => x != null).sort((a, b) => a - b);
    const freeMin = r.plan.some((x) => x.it.k === 'free') ? FREE_MS / 60000 : 0;
    return {
      who: r.p.name, at: Date.now(), reps,
      per, acc: disc.length ? disc.filter((t) => t.ok).length / disc.length : r.trials.length ? r.trials.filter((t) => t.ok).length / r.trials.length : null,
      restN: r.restN, restFalse: r.restEv.length, fp: r.restN ? new Set(r.restEv.map((e) => e.idx)).size / r.restN : 0,
      restEv: r.restEv.slice(0, 30),
      freePerMin: freeMin ? r.freeEv.length / freeMin : null, freeEv: r.freeEv.slice(0, 30),
      delayMed: delays.length ? delays[delays.length >> 1] : null, delayP95: delays.length ? delays[Math.min(delays.length - 1, Math.ceil(delays.length * 0.95) - 1)] : null,
      trials: r.trials.map((t) => ({ k: t.k, ok: t.ok, got: t.got, extra: t.extra, ms: t.ms, target: t.target, f: t.ev && t.ev[0] ? t.ev[0].f : undefined, s: t.ev && t.ev[0] ? t.ev[0].strength : undefined, w: t.w })),
      freeW: r.freeW, off: r.p.off != null ? Math.round(r.p.off * 10) / 10 : null, // 手机时钟 = iPad 时钟 + off
      ua: navigator.userAgent.slice(0, 80),
    };
  }
  function saveResult(res) { history.unshift(res); history = history.slice(0, 20); H.store.set('tg0-lab', history); }
  const pct = (x) => (x == null ? '—' : Math.round(x * 100) + '%');

  // ---------- 画面 ----------
  function resultHtml(res) {
    const pass = res.acc != null && res.acc >= TARGET.acc && res.fp <= TARGET.fp;
    const rows = ITEMS.filter((it) => res.per[it.k]).map((it) => {
      const s = res.per[it.k];
      const wrong = Object.entries(s.got).map(([g, v]) => `${esc(g)} ${v}`).join('，');
      const extra = it.type === 'tilt' && s.ms.length ? `平均 ${(s.ms.reduce((a, b) => a + b, 0) / s.ms.length / 1000).toFixed(1)} 秒到位` : [wrong, s.delayMed != null && it.type !== 'still' ? `延迟 ${s.delayMed}ms` : ''].filter(Boolean).join('；');
      return `<tr><td>${esc(it.say)}</td><td class="${s.ok / s.n >= TARGET.acc ? 'good' : 'bad'}">${s.ok}/${s.n}</td><td class="dim">${extra}</td></tr>`;
    }).join('');
    return `<div class="labRes">
      <div class="big">${pass ? '达标' : '还没达标'}：认对 ${pct(res.acc)}，误触发 ${pct(res.fp)}</div>
      <div class="dim">目标：认对 ≥${pct(TARGET.acc)}，没提示时乱认 ≤${pct(TARGET.fp)}。${esc(res.who)} · ${new Date(res.at).toLocaleString('zh-CN')}</div>
      <table><tr><th>动作</th><th>认对</th><th>认错成 / 说明</th></tr>${rows}</table>
      <div class="dim">没提示时乱认：${res.restFalse} 次 / ${res.restN} 段休息${res.restEv.length ? '（' + esc(res.restEv.map((e) => e.a).join('、')) + '）' : ''}${res.freePerMin != null ? `；自由活动 30 秒认出 ${res.freeEv.length} 个${res.freeEv.length ? '（' + esc(res.freeEv.join('、')) + '）' : ''}` : ''}</div>
      <div class="dim">从动作开始到 iPad 收到：中位数 ${res.delayMed ?? '—'} 毫秒，p95 ${res.delayP95 ?? '—'} 毫秒（挥和扭要等这一下做完才判方向，所以比出拳、跳慢约 0.3 秒；判定时机用的是动作开始那一刻，不受影响）</div>
    </div>`;
  }

  function render() {
    const box = $('labv'); if (!box) return;
    const ps = H.players(), p = pickSubj();
    if (!ps.length) { box.innerHTML = `<div class="labC"><div class="big">动作实验室</div><div class="dim">先让一位家人扫码加入（点左上角二维码）。</div></div>`; return; }
    if (run) {
      const c = run.cur, tr = c.tr, it = tr.it;
      const prog = `${run.idx + 1}/${run.plan.length}`;
      let main;
      if (c.phase === 'rest') main = `<div class="labPrompt dim">准备… 别动</div><div class="dim">下一个：${esc(it.say)}</div>`;
      else if (it.type === 'tilt') main = `<div class="labPrompt">${esc(it.say)}：${tr.target > 0 ? '向右' : '向左'} ${Math.abs(tr.target)}°</div><canvas id="gauge" width="600" height="170"></canvas>`;
      else if (it.type === 'free') main = `<div class="labPrompt">${esc(it.say)}</div><div class="dim">${esc(it.how)}</div><div class="big">已乱认 ${run.freeEv.length} 个</div>`;
      else {
        const first = c.ev[0];
        const fb = !first ? '' : match(it, first) ? `<div class="big good">✓ ${esc(NAME(first))}</div>` : `<div class="big bad">✗ 认成了 ${esc(NAME(first))}</div>`;
        main = `<div class="labPrompt">${esc(it.say)}</div><div class="dim">${esc(it.how)} · 第 ${tr.i + 1}/${tr.n} 次</div>${fb}`;
      }
      box.innerHTML = `<div class="labC"><div class="dim">${esc(run.p.name)} · 第 ${prog} 步</div>${main}<button id="labStop">停止</button></div>`;
      $('labStop').addEventListener('click', () => stopRun(false));
      if (it.type === 'tilt' && c.phase === 'go') drawGauge(run.p.tilt, tr.target, false);
      return;
    }
    const pick = ps.length > 1 ? `<div class="seg" id="labWho">${ps.map((q) => `<button data-i="${q.i}" class="${q === p ? 'on' : ''}">${esc(q.name)}</button>`).join('')}</div>` : '';
    const items = ITEMS.map((it) => `<button data-k="${it.k}" class="${sel.includes(it.k) ? 'on' : ''}">${esc(it.say)}</button>`).join('') + `<button data-k="free" class="${sel.includes('free') ? 'on' : ''}">自由活动 30 秒</button>`;
    const live = recent.map((a) => `<span class="chip">${esc(NAME(a))}${a.tHost != null && a.type !== 'still' ? ` <span class="dim">${Math.round(a.recvAt - a.tHost)}ms</span>` : ''}</span>`).join('') || '<span class="dim">还没认出动作</span>';
    const hist = history.slice(0, 5).map((r, i) => `<tr><td>${new Date(r.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</td><td>${esc(r.who)}</td><td>${pct(r.acc)}</td><td>${pct(r.fp)}</td><td><button data-h="${i}">看</button></td></tr>`).join('');
    box.innerHTML = `<div class="labGrid">
      <div class="card">
        <div class="big">动作实验室</div>
        <div class="dim">像遥控器一样拿：屏幕朝上，手机头朝 iPad。每种动作按提示做 ${reps} 次，看认对多少、会不会认错，以及没提示时会不会乱认。</div>
        ${pick}
        ${p.calibrated
          ? `<div>${esc(calText || '已校准')} <button id="labCal">重新校准</button></div>`
          : `<div class="bad">${esc(calText || '这台手机还没校准（拿稳加四下挥动，约 20 秒）')}</div><button class="primary" id="labCal">开始校准</button>`}
        <div class="dim">要测的动作（点选）</div>
        <div class="labItems" id="labItems">${items}</div>
        <div>每种做 ${'<span class="seg" id="labReps">' + [5, 10].map((n) => `<button data-n="${n}" class="${n === reps ? 'on' : ''}">${n} 次</button>`).join('') + '</span>'}</div>
        <button class="primary" id="labGo" ${p.calibrated ? '' : 'disabled'}>开始测试</button>
      </div>
      <div class="card">
        <div class="dim">试一试：随便做，认出的动作和“动作开始到 iPad 收到”的毫秒数会出现在这里</div>
        <div class="labLive">${live}</div>
        <div id="labTilt" class="dim">倾斜 —</div>
        ${lastRes ? resultHtml(lastRes) + '<button id="labCopy">复制这次的数据</button> <span class="dim" id="labCopied"></span>' + (raw && raw.res === lastRes ? (raw.done ? ' <button id="labRaw">保存原始数据文件</button><div class="dim">原始数据文件给 Claude 回放用：存到“文件”后，在 Claude Duet 里作为附件发过来。刷新页面就没了。</div>' : ' <span class="dim">原始数据传输中…</span>') : '') : ''}
        ${hist ? `<div class="dim" style="margin-top:12px">最近的测试</div><table class="labHist"><tr><th>时间</th><th>谁</th><th>认对</th><th>误触发</th><th></th></tr>${hist}</table>` : ''}
      </div></div>`;
    const on = (id, ev, fn) => { const el = $(id); if (el) el.addEventListener(ev, fn); };
    on('labCal', 'click', () => { calText = '看手机上的提示'; H.send(p, { t: 'mode', m: 'lab' }); H.send(p, { t: 'cal' }); render(); });
    on('labGo', 'click', startRun);
    on('labRaw', 'click', saveRaw);
    on('labWho', 'click', (e) => { const b = e.target.closest('button'); if (b) { subj = ps.find((q) => q.i === +b.dataset.i) || subj; calText = ''; render(); } });
    on('labItems', 'click', (e) => { const b = e.target.closest('button'); if (!b) return; const k = b.dataset.k; sel = sel.includes(k) ? sel.filter((x) => x !== k) : sel.concat(k); H.store.set('tg0-lab-sel', sel); render(); });
    on('labReps', 'click', (e) => { const b = e.target.closest('button'); if (!b) return; reps = +b.dataset.n; H.store.set('tg0-lab-reps', reps); render(); });
    on('labCopy', 'click', async () => { try { await navigator.clipboard.writeText(JSON.stringify(lastRes)); $('labCopied').textContent = '已复制，可以粘贴给 Claude 调阈值'; } catch (_) { $('labCopied').textContent = '复制失败'; } });
    box.querySelectorAll('[data-h]').forEach((b) => b.addEventListener('click', () => { lastRes = history[+b.dataset.h]; render(); }));
  }

  function drawGauge(v, target, inside) {
    const c = $('gauge'); if (!c) return;
    const g = c.getContext('2d'), W = c.width, Hh = c.height, cx = W / 2, cy = Hh - 20, R = Hh - 40;
    const ang = (d) => -Math.PI / 2 + (d / 60) * (Math.PI / 2);
    g.clearRect(0, 0, W, Hh);
    g.lineWidth = 18; g.strokeStyle = '#2a3d31'; g.beginPath(); g.arc(cx, cy, R, ang(-60), ang(60)); g.stroke();
    g.strokeStyle = inside ? '#7bd88f' : '#3f7a4c'; g.beginPath(); g.arc(cx, cy, R, ang(target - TILT_TOL), ang(target + TILT_TOL)); g.stroke();
    if (v != null) {
      const a = ang(Math.max(-60, Math.min(60, v)));
      g.strokeStyle = '#ffd23f'; g.lineWidth = 6; g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a) * (R + 10), cy + Math.sin(a) * (R + 10)); g.stroke();
      g.fillStyle = '#f3f6ef'; g.font = '20px system-ui'; g.textAlign = 'center'; g.fillText(`${v > 0 ? '右' : '左'} ${Math.abs(v).toFixed(0)}°`, cx, cy - 6);
    }
  }

  window.__tg0lab = { rawFile: () => (raw && raw.done ? rawFile() : null) }; // 测试脚本用

  // 不在测试时，实时显示倾斜读数
  setInterval(() => {
    if (H.mode !== 'lab' || run) return;
    const el = $('labTilt'), p = pickSubj();
    if (el && p) el.textContent = p.tilt == null ? '倾斜 —（校准后才有）' : `倾斜 ${p.tilt > 0 ? '右' : '左'} ${Math.abs(p.tilt).toFixed(0)}°，抬头 ${p.pitch.toFixed(0)}°${p.still ? '，静止' : ''}`;
  }, 150);
}
