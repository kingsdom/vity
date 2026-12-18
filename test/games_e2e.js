// 新游戏端到端验证：本机 PeerJS 信令 + 真 WebRTC（libwebrtc）+ jsdom 里原样跑 host.html / pad.html，
// 两台“手机”按真实时间喂物理模拟出来的传感器读数（motion_sim.js，iPhone 式正负号），
// 一个“会玩”的机器人和一个“乱来”的机器人对打三款新游戏：
//   倾斜躲避：两台手机都没校准过 → 进游戏自动“拿稳 1 秒” → 会玩的按路障转方向盘，另一个一直不动
//   木头人：会玩的绿灯摇、红灯停；另一个一直摇
//   反应王：会玩的在变色后 220ms 挥，另一个第一轮抢跑、之后 350ms 挥；对照 iPad 算出来的反应时间
// 用法：node games_e2e.js <motion-phase0 目录的绝对路径>
'use strict';
const path = require('path');
const fs = require('fs');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');
const wrtc = require('@roamhq/wrtc');
const { PeerServer } = require('peer');
const D = process.argv[2];
const SIM = require(path.join(D, 'test', 'motion_sim.js'));
SIM.setSeed(4242);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];
const D2R = Math.PI / 180;
const fails = [];
const check = (ok, msg) => { console.log((ok ? '✓ ' : '✗ ') + msg); if (!ok) fails.push(msg); };

function page(file, query, name) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(`[${name}] ${e.message}`));
  vc.on('error', (...a) => errors.push(`[${name}] console.error ${a.join(' ')}`));
  const dom = new JSDOM(fs.readFileSync(path.join(D, file), 'utf8'), {
    url: 'file://' + path.join(D, file) + (query || ''),
    runScripts: 'dangerously', resources: new ResourceLoader({ userAgent: UA }), pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      class PC extends wrtc.RTCPeerConnection { dispatchEvent(ev) { if (ev && ev.type === 'icecandidate') ev = { type: 'icecandidate', candidate: ev.candidate, target: this }; return super.dispatchEvent(ev); } }
      Object.assign(w, { RTCPeerConnection: PC, RTCSessionDescription: wrtc.RTCSessionDescription, RTCIceCandidate: wrtc.RTCIceCandidate });
      w.fetch = (...a) => fetch(...a); w.TextEncoder = TextEncoder; w.TextDecoder = TextDecoder;
      const _ls = {};
      Object.defineProperty(w, 'localStorage', { configurable: true, value: { getItem: (k) => (k in _ls ? _ls[k] : null), setItem: (k, v) => { _ls[k] = String(v); }, removeItem: (k) => { delete _ls[k]; } } });
      Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
      w.ResizeObserver = class { constructor(f) { this.f = f; } observe() { setTimeout(() => this.f([]), 0); } disconnect() {} };
      // 画布：记下 fillText 的内容，顺便确认画图代码每帧都能跑通（出错会进 errors）
      const noop = new Proxy(function () {}, { get: (t, k) => (k === 'measureText' ? () => ({ width: 10 }) : noop), apply: () => noop, set: () => true });
      w.HTMLCanvasElement.prototype.getContext = () => noop;
      w.AudioContext = class { constructor() { this.currentTime = 0; this.destination = {}; } resume() {} createOscillator() { return { frequency: {}, connect: (x) => x, start() {}, stop() {} }; } createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (x) => x }; } };
      w.navigator.clipboard = { writeText: (t) => { w.__copied = t; return Promise.resolve(); } };
      let Real = null;
      Object.defineProperty(w, 'Peer', {
        configurable: true,
        get() { if (!Real) return undefined; return function (id, o) { if (typeof id === 'object') { o = id; id = undefined; } o = Object.assign({}, o, { host: '127.0.0.1', port: 9000, path: '/', secure: false }); return new Real(id, o); }; },
        set(v) { Real = v; },
      });
    },
  });
  return dom.window;
}
const until = async (f, ms, what) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (f()) return true; } catch (_) {} await sleep(40); } throw new Error('超时：' + what); };
const text = (w, id) => (w.document.getElementById(id) || { textContent: '' }).textContent.replace(/\s+/g, ' ').trim();

// ---------- 一台模拟手机：按真实时间派发 devicemotion ----------
const tiltOf = (M) => -Math.atan2(M[2][0], M[2][2]) / D2R;   // 和识别代码同一个算法：重力在手机坐标里的方向
class Phone {
  constructor(P, seedWho) {
    this.P = P; this.conv = SIM.CONVS[1]; this.who = seedWho; this.who.hz = 60;
    this.M = this.who.R0; this.queue = []; this.qBase = 0;
    this.mode = 'idle'; this.target = 0; this.gt = 0;   // mode: idle | servo（跟着 target 倾斜）| shake
    this.timer = setInterval(() => this.tick(), 4);
  }
  play(scene, idle) {
    const r = SIM.render(scene, this.who, this.conv, this.M); this.M = r.Mend;
    const start = Math.max(performance.now(), this.qBase);
    for (const s of r.samples) this.queue.push({ at: start + s.t, s, idle });
    this.qBase = start + scene.dur * 1000;
  }
  // 把一段动作安排在指定时刻开始（反应王用）：先丢掉那之后排着的“不动”样本
  playAt(scene, startAt) {
    const r = SIM.render(scene, this.who, this.conv, this.M); this.M = r.Mend;
    this.queue = this.queue.filter((q) => q.at < startAt || !q.idle);
    for (const s of r.samples) this.queue.push({ at: startAt + s.t, s, idle: false });
    this.queue.sort((a, b) => a.at - b.at);
    this.qBase = Math.max(this.qBase, startAt + scene.dur * 1000);
    return r.samples;
  }
  filler() {
    const CH = 0.04;
    if (this.mode === 'servo') {
      const err = this.target - tiltOf(this.M), rate = Math.max(-220, Math.min(220, err * 9));
      return { dur: CH, at: (t, M) => ({ w: [M[0][1] * rate * D2R, M[1][1] * rate * D2R, M[2][1] * rate * D2R] }) };
    }
    if (this.mode === 'shake') {
      const g0 = this.gt; this.gt += CH;
      const f = 4.2, A = 0.45, ph = (t) => 2 * Math.PI * f * (g0 + t);
      return { dur: CH, at: (t) => ({ w: [2.2 * Math.sin(ph(t)), 0.4 * Math.sin(ph(t) * 0.5), 1.4 * Math.sin(ph(t) + 1)], v: [A * Math.sin(ph(t)), 0.15 * Math.cos(ph(t)), 0] }) };
    }
    return { dur: CH, at: () => ({ w: [0, 0, 0] }) };
  }
  tick() {
    const now = performance.now();
    while (now > this.qBase - 100) this.play(this.filler(), this.mode === 'idle');
    while (this.queue.length && this.queue[0].at <= now) {
      const { s } = this.queue.shift();
      const e = new this.P.Event('devicemotion');
      e.acceleration = s.acc; e.accelerationIncludingGravity = s.aig; e.rotationRate = s.rot; e.interval = 16.7;
      this.P.dispatchEvent(e);
    }
  }
}

(async () => {
  const server = PeerServer({ port: 9000, path: '/', host: '127.0.0.1' });
  await sleep(500);
  // 首页入口带 ?g=dodge：建好房间直接进倾斜躲避
  const H = page('host.html', '?g=dodge', 'iPad');
  await until(() => H.document.readyState === 'complete' && H.Peer && H.HOST && H.__games, 5000, 'host 页面加载');
  const tabs = [...H.document.querySelectorAll('#tabs button')].map((b) => b.textContent);
  H.document.getElementById('create').click();
  await until(() => /\d{4}/.test(text(H, 'codeTxt')), 8000, '创建房间');
  const code = text(H, 'codeTxt');
  const tabsNow = [...H.document.querySelectorAll('#tabs button')].map((b) => b.textContent);
  check(H.HOST.mode === 'dodge', `打开 host.html?g=dodge 建房后直接进“倾斜躲避”；标签：${tabsNow.join(' / ')}`);
  void tabs;
  const G = H.__games;

  const phones = [];
  for (const nick of ['小明', '小红']) {
    const P = page('pad.html', '?r=' + code, nick);
    await until(() => P.document.readyState === 'complete' && P.Peer && P.eval('typeof Motion') === 'object', 5000, nick + ' pad 加载');
    P.document.getElementById('nick').value = nick;
    P.document.getElementById('start').click();
    const ph = new Phone(P, SIM.person());
    phones.push(ph);
    await until(() => H.HOST.players().some((p) => p.name === nick), 15000, nick + ' 连上');
  }
  const [A, B] = phones;
  const pA = H.HOST.players().find((p) => p.name === '小明'), pB = H.HOST.players().find((p) => p.name === '小红');
  console.log('  两台手机经真实 WebRTC 连上，都没有任何校准；倾斜读数：', pA.tilt, pB.tilt);
  const ov = () => H.document.getElementById('overlay');
  const click = (id) => { const b = H.document.getElementById(id); if (!b) throw new Error('找不到按钮 ' + id); b.click(); };
  const tab = (k) => [...H.document.querySelectorAll('#tabs button')].find((b) => b.dataset.k === k).click();

  // =================== 倾斜躲避 ===================
  check(/像方向盘一样倾斜|拿稳 1 秒/.test(text(A.P, 'hint2')), `手机进游戏后的提示：“${text(A.P, 'hint2')} / ${text(A.P, 'sub2')}”`);
  await until(() => pA.tilt != null && pB.tilt != null, 8000, '自动快速校准（拿稳 1 秒）');
  const grav = JSON.parse(A.P.localStorage.getItem('tg0-motion-grav'));
  check(grav && grav.sAcc === -1 && !pA.calibrated, `快速校准自动完成：学到重力正负号 ${JSON.stringify(grav)}（喂的是 iPhone 式反号），完整校准状态不变（calibrated=${pA.calibrated}）`);
  const tilt0 = tiltOf(A.M);
  check(Math.abs(pA.tilt - tilt0) < 3, `倾斜读数和手机真实姿态一致：iPad 读到 ${pA.tilt}°，模拟手机实际 ${tilt0.toFixed(1)}°`);
  await sleep(2300);   // 等浮层每 2 秒刷新一次
  check(!/等 \d+ 人拿稳/.test(ov().textContent), '两人都拿稳后“开始”可以点');
  H.document.querySelector('#dlv button[data-v="简单"]').click();
  await sleep(100);
  // 开局前先试着开：A 往右倾 20°，车应该往右
  A.mode = 'servo'; A.target = tilt0 + 20;
  await sleep(1500);
  const xTry = pA.dd0 && pA.dd0.x;
  check(xTry > 0.5, `开局前试开：手机往右倾 20°，车跑到路的右边（x=${xTry && xTry.toFixed(2)}，-1 最左，1 最右）`);
  A.target = tilt0;
  await sleep(1200);
  click('dgo');
  await until(() => G.dg.state === 'play', 6000, '倾斜躲避开局');
  // 会玩的机器人：看着落下来的路障，挑最安全的位置，换算成倾斜角
  const lv = G.DL['简单'];
  const bot = setInterval(() => {
    const d = pA.dd; if (!d) return;
    const now = H.performance.now();
    // 往前看 1.8 秒：按格子算出“哪些时刻、哪些位置会撞”，倒推一条最省力的安全路线
    const STEP = 50, N = 36, XS = [], VMAX = 1.2 * STEP / 1000;   // 规划时只用车横向最快速度的一小部分，留余量
    for (let x = -0.88; x <= 0.881; x += 0.04) XS.push(x);
    const rocks = G.dg.obs.filter((o) => o.kind === 'rock' && !o.hit.has(pA));
    const bad = (x, t) => rocks.some((o) => {
      const y = (t - o.at) / o.fall;
      return Math.abs(y - G.CAR_Y) <= (G.CAR_H + G.OB_H) / 2 + 0.03 && x + G.CAR_W / 2 + 0.06 > o.x0 && x - G.CAR_W / 2 - 0.06 < o.x1;
    });
    const t0 = now;
    let ok = XS.map((x) => !bad(x, t0 + N * STEP));
    const nextOf = [];
    for (let k = N - 1; k >= 0; k--) {
      const t = t0 + k * STEP, nok = [], nxt = [];
      for (let i = 0; i < XS.length; i++) {
        let best = -1;
        if (!bad(XS[i], t)) for (let j = 0; j < XS.length; j++) if (ok[j] && Math.abs(XS[j] - XS[i]) <= VMAX + 1e-9 && (best < 0 || Math.abs(XS[j] - XS[i]) < Math.abs(XS[best] - XS[i]))) best = j;
        nok.push(best >= 0); nxt.push(best);
      }
      ok = nok; nextOf[k] = nxt;
    }
    // 从离车最近的、能活下去的格子出发，顺着路线看 0.2 秒后在哪（抵消手机转动和网络的滞后）
    let i0 = -1;
    for (let i = 0; i < XS.length; i++) if (ok[i] && (i0 < 0 || Math.abs(XS[i] - d.x) < Math.abs(XS[i0] - d.x))) i0 = i;
    let bestX = d.x;
    if (i0 >= 0) { let i = i0; for (let k = 0; k < 4 && nextOf[k][i] >= 0; k++) i = nextOf[k][i]; bestX = XS[i]; }
    A.target = d.neutral + bestX / (1 - G.CAR_W / 2) * lv.range;
    if (process.env.DBG && (++dbgN % 7 === 0)) {
      const near = G.dg.obs.filter((o) => o.kind === 'rock').map((o) => [((now - o.at) / o.fall).toFixed(2), o.x0.toFixed(2), o.x1.toFixed(2)]).filter((r) => r[0] > 0.3 && r[0] < 0.95);
      console.log(`    t=${Math.round(now - G.dg.t0)} 目标x=${bestX.toFixed(2)} 目标角=${A.target.toFixed(1)} 手机角=${tiltOf(A.M).toFixed(1)} iPad角=${pA.tilt} 车x=${d.x.toFixed(2)} 路障=${JSON.stringify(near)}`);
    }
  }, 30);
  let dbgN = 0;
  await until(() => G.dg.state === 'done', 75000, '倾斜躲避结束');
  clearInterval(bot); A.mode = 'idle';
  const rd = (p) => p.dd;
  console.log(`  会玩的：剩 ${rd(pA).lives} 条命，金币 ${rd(pA).coins}${rd(pA).dead != null ? `，第 ${(rd(pA).dead / 1000).toFixed(1)} 秒出局` : ''}；一直不动的：剩 ${rd(pB).lives} 条命${rd(pB).dead != null ? `，第 ${(rd(pB).dead / 1000).toFixed(1)} 秒出局` : ''}`);
  console.log('  会玩的撞到的位置（毫秒、车 x、路障范围）：', JSON.stringify(rd(pA).hits || []));
  const surv = (d) => (d.dead != null ? d.dead : 1e9);
  check(rd(pA).dead == null, '按路障倾斜的机器人（手机转动有约 0.1 秒滞后）在“简单”难度活到了最后');
  check(surv(rd(pA)) > surv(rd(pB)) && rd(pA).lives >= rd(pB).lives, '按路障倾斜的人比一直不动的人撑得久');
  check(/小明 赢了/.test(ov().textContent), `结果页：${ov().textContent.replace(/\s+/g, ' ').slice(0, 120)}`);
  check(/第 \d 名|你赢了/.test(text(A.P, 'rateRes')), `手机上弹出名次和跟手打分：“${text(A.P, 'rateRes')}”`);

  if (process.env.ONLY === 'dodge') process.exit(0);
  // =================== 木头人 ===================
  tab('statue'); await sleep(300);
  check(text(B.P, 'hint2') === '木头人', `切到木头人，手机提示：“${text(B.P, 'hint2')} / ${text(B.P, 'sub2')}”`);
  click('sgo');
  await until(() => G.sg.state === 'play', 6000, '木头人开局');
  const lights = [];
  const sbot = setInterval(() => {
    const L = G.sg.light;
    if (lights[lights.length - 1] !== L) lights.push(L);
    A.mode = G.sg.state === 'play' && L === 'green' ? 'shake' : 'idle';   // 会玩的：只在绿灯摇
    B.mode = G.sg.state === 'play' ? 'shake' : 'idle';                     // 乱来的：一直摇
  }, 20);
  let redSeen = '';
  const watch = setInterval(() => { if (!redSeen && G.sg.light === 'red' && G.sg.state === 'play' && H.performance.now() - G.sg.from > 300) redSeen = text(A.P, 'hint2'); }, 100);
  await until(() => G.sg.state === 'done', 130000, '木头人结束');
  clearInterval(sbot); clearInterval(watch); A.mode = B.mode = 'idle';
  const sm = (p) => p.sm;
  console.log(`  灯的顺序（前 9 个）：${lights.slice(0, 9).join(' → ')}`);
  console.log(`  会玩的：${sm(pA).finish != null ? (sm(pA).finish / 1000).toFixed(1) + ' 秒到终点' : Math.round(sm(pA).x) + ' 米'}，被抓 ${sm(pA).caught} 次；一直摇的：${sm(pB).finish != null ? (sm(pB).finish / 1000).toFixed(1) + ' 秒' : Math.round(sm(pB).x) + ' 米'}，被抓 ${sm(pB).caught} 次`);
  check(sm(pA).caught === 0, '绿灯摇、红灯停的人一次没被抓（停下后有 0.95 秒缓冲）');
  check(sm(pB).caught >= 1, '红灯还在摇的人被抓了');
  check(sm(pA).finish != null && (sm(pB).finish == null || sm(pB).finish > sm(pA).finish), '守规矩的人先到终点');
  check(redSeen === '停！别动', `红灯时手机上显示：“${redSeen}”`);

  // =================== 反应王 ===================
  tab('react'); await sleep(300);
  click('rgo');
  // jsdom 的 iPad 页面有自己的时钟：换算成测试脚本的时钟
  const toNode = (tHost) => tHost - (H.performance.now() - performance.now());
  const plan = { A: 220, B: 350 };
  const truth = [];   // 每轮每人：脚本安排的“转速越过 300°/s”的时刻 − 变色时刻
  let lastRound = 0;
  const rbot = setInterval(() => {
    if (G.rx.state !== 'wait' || G.rx.round === lastRound) return;
    lastRound = G.rx.round;
    const goNode = toNode(G.rx.goAt), row = { round: lastRound };
    for (const [k, ph] of [['A', A], ['B', B]]) {
      const sc = SIM.swingScene('R');
      // 先离线算出这一挥在场景里第几毫秒越过 300°/s，再把场景排到正好的时刻
      const probe = SIM.render(sc, ph.who, ph.conv, ph.M).samples;
      const cross = probe.find((s) => Math.hypot(s.rot.alpha, s.rot.beta, s.rot.gamma) > 300);
      const delay = k === 'B' && lastRound === 1 ? -600 : plan[k];   // 小红第一轮抢跑
      const start = goNode + delay - cross.t;
      if (start < performance.now() + 30) { row[k] = null; continue; }
      const got = ph.playAt(sc, start);
      const c2 = got.find((s) => Math.hypot(s.rot.alpha, s.rot.beta, s.rot.gamma) > 300);
      row[k] = Math.round(start + c2.t - goNode);
    }
    truth.push(row);
  }, 10);
  await until(() => G.rx.state === 'done', 60000, '反应王结束');
  clearInterval(rbot);
  const resA = pA.rx.res, resB = pB.rx.res;
  console.log('  轮次 | 小明：安排 / iPad 算出 | 小红：安排 / iPad 算出');
  let maxErr = 0;
  truth.forEach((t, i) => {
    const a = resA[i], b = resB[i];
    const fmt = (r) => (r.fs ? '抢跑' : r.miss ? '太慢' : r.ms + 'ms');
    if (t.A != null && a.ms != null) maxErr = Math.max(maxErr, Math.abs(a.ms - t.A));
    if (t.B != null && b.ms != null) maxErr = Math.max(maxErr, Math.abs(b.ms - t.B));
    console.log(`  ${t.round}    | ${t.A}ms / ${fmt(a)}        | ${t.B}ms / ${fmt(b)}`);
  });
  check(truth.length === 5 && resA.length === 5, '五轮都跑完');
  check(resB[0] && resB[0].fs, '小红在变色前挥，第一轮判抢跑');
  check(maxErr <= 15, `iPad 算出的反应时间和实际只差 ${maxErr}ms 以内（按手机上挥动的时刻算，经时钟同步换算）`);
  check(/小明 赢了/.test(ov().textContent), `结果页：${ov().textContent.replace(/\s+/g, ' ').slice(0, 140)}`);

  // 记录页能看到三款游戏
  tab('log'); await sleep(300);
  const logTxt = H.document.getElementById('log').textContent;
  check(/倾斜躲避/.test(logTxt) && /木头人/.test(logTxt) && /反应王/.test(logTxt), '记录页有三款新游戏的成绩');
  tab('swing'); await sleep(300);
  check(!!H.document.getElementById('go'), '切回挥拍：开局按钮照常出现');

  phones.forEach((p) => clearInterval(p.timer));
  check(!errors.length, errors.length ? '页面报错：\n' + errors.slice(0, 15).join('\n') : '全程没有页面报错');
  console.log(fails.length ? `\n没通过（${fails.length} 项）` : '\n通过');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('✗', e.message); console.error(errors.slice(0, 20).join('\n')); process.exit(1); });
