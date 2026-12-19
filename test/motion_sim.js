// 用物理模拟生成“手机传感器读数”，测动作识别（js/motion.js）的认对率、误触发和认出时刻。
// 模拟：手机的朝向和位置按动作随时间变化（1 毫秒一步），再按 W3C 约定换算成手机读到的加速度、含重力加速度和转速，
// 加上噪声、采样抖动、每个人不同的拿法、预摆和回摆、轴间串扰；还分别模拟“正负号反着”的手机（比如 iPhone）和转速轴按老规范命名的浏览器。
// 这是模拟，不是真人数据：它能查出逻辑错误、坐标和正负号错误，真实认对率要用动作实验室在真机上量。
// 用法：node motion_sim.js [每种动作每个变体的次数，默认 60] [随机种子]
'use strict';
const path = require('path');
// MOTION_JS=别的识别代码文件：拿同一批模拟数据比较新旧识别（比如改动前的版本）
const Motion = require(process.env.MOTION_JS ? path.resolve(process.env.MOTION_JS) : path.join(__dirname, '..', 'js', 'motion.js'));

const N = (require.main === module && +process.argv[2]) || 60;
let seed = (require.main === module && +process.argv[3]) || 12345;
const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const U = (a, b) => a + (b - a) * rnd();
const gauss = () => { let u = 0, v = 0; while (!u) u = rnd(); v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v); };
const sgn = () => (rnd() < 0.5 ? -1 : 1);
const D2R = Math.PI / 180, G = 9.81;

// ---------- 3x3 矩阵 ----------
const mul = (A, B) => A.map((r) => [0, 1, 2].map((j) => r[0] * B[0][j] + r[1] * B[1][j] + r[2] * B[2][j]));
const mv = (A, v) => A.map((r) => r[0] * v[0] + r[1] * v[1] + r[2] * v[2]);
const tr = (A) => [0, 1, 2].map((i) => [A[0][i], A[1][i], A[2][i]]);
const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const sc = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
function rotAxis(ax, ang) { // 罗德里格斯公式
  const [x, y, z] = ax, c = Math.cos(ang), s = Math.sin(ang), C = 1 - c;
  return [[c + x * x * C, x * y * C - z * s, x * z * C + y * s], [y * x * C + z * s, c + y * y * C, y * z * C - x * s], [z * x * C - y * s, z * y * C + x * s, c + z * z * C]];
}
function orthonorm(M) { // 防止数值误差累积
  let x = [M[0][0], M[1][0], M[2][0]], y = [M[0][1], M[1][1], M[2][1]];
  const n = (v) => sc(v, 1 / Math.hypot(...v));
  x = n(x); y = n(sub(y, sc(x, x[0] * y[0] + x[1] * y[1] + x[2] * y[2]))); const z = cross(x, y);
  return [[x[0], y[0], z[0]], [x[1], y[1], z[1]], [x[2], y[2], z[2]]];
}
const bell = (t, T) => (t < 0 || t > T ? 0 : Math.sin(Math.PI * t / T) ** 2);

// ---------- 一个“人”：拿法和噪声 ----------
function person() {
  const R0 = mul(rotAxis([0, 0, 1], U(-15, 15) * D2R), mul(rotAxis([0, 1, 0], U(-15, 15) * D2R), rotAxis([1, 0, 0], U(-30, 45) * D2R)));
  // 一半人是“真人式”挥法（12 月 19 日真机数据里看到的）：挥之前先往反方向蓄力（主挥的 35–75%，多数超过挥动门槛，蓄力后可能停顿 0–0.06 秒），
  // 上挑下劈还顺带很大的左右转（达到主挥的 30–80%），而且侧向那一下比主挥早一点。每个人有自己固定的习惯，每次再有些出入。
  const human = rnd() < 0.5;
  const style = {};
  for (const d of ['R', 'L', 'U', 'D']) {
    const ud = d === 'U' || d === 'D';
    style[d] = human
      ? { backRel: U(0.35, ud ? 0.75 : 0.5), pause: U(0, 0.06), xt: [U(ud ? 0.3 : 0.05, ud ? 0.8 : 0.4) * sgn(), U(0.05, 0.3) * sgn()], shift: U(-0.06, 0.02) }
      : { backPk: U(70, 160), pause: U(0.05, 0.15), xt: [U(0.05, 0.3) * sgn(), U(0.05, 0.25) * sgn()], shift: 0 };
  }
  return { R0, human, style, gyroN: U(1.5, 3.5), accN: U(0.08, 0.2), gyroB: [gauss() * 0.8, gauss() * 0.8, gauss() * 0.8], hz: rnd() < 0.8 ? 60 : 100 };
}

// 场景：按毫秒给出世界坐标下的角速度（rad/s）、绕哪个支点转、额外平移速度（m/s）
// 返回 { dur, at(t, M) -> { w, pivot|null, v } }
// st：这个人这种挥法的习惯（person().style[dir]）；不给就按“干净”的挥法随机
function swingScene(dir, st) {
  const jit = (x) => x * U(0.8, 1.2);
  st = st || { backPk: U(70, 160), pause: U(0.05, 0.15), xt: [U(0.05, 0.3) * sgn(), U(0.05, 0.25) * sgn()], shift: 0 };
  const pk = U(450, 950) * D2R, T = U(0.16, 0.30), back = U(0.15, 0.3), pause = st.pause;
  const backPk = (st.backRel ? Math.min(0.85, jit(st.backRel)) * pk : jit(st.backPk) * D2R), r = U(0.3, 0.55), xt = [jit(st.xt[0]), jit(st.xt[1])], shift = st.shift;
  // 左右挥绕竖直轴；上挑下劈绕“右”轴（世界 x）；向右挥 = 从上往下看顺时针 = 绕 +z 负转
  const axis = dir === 'L' || dir === 'R' ? [0, 0, 1] : [1, 0, 0];
  const others = dir === 'L' || dir === 'R' ? [[1, 0, 0], [0, 1, 0]] : [[0, 0, 1], [0, 1, 0]];
  const s = dir === 'L' || dir === 'U' ? 1 : -1;
  const t1 = 0.4 + back + pause;
  const prof = (t) => {
    if (t >= 0.4 && t < 0.4 + back) return -s * backPk * bell(t - 0.4, back);
    if (t >= t1 && t < t1 + T) return s * pk * bell(t - t1, T);
    if (t >= t1 + T && t < t1 + T + 0.25) return -s * pk * 0.12 * bell(t - t1 - T, 0.25);
    return 0;
  };
  return {
    dur: t1 + T + 0.6, onset: t1, peak: t1 + T / 2,
    at(t) {
      const k = prof(t), kx = prof(t - shift);
      let w = sc(axis, k);
      w = add(w, sc(others[0], xt[0] * kx)); w = add(w, sc(others[1], xt[1] * k));
      return { w, pivotBack: r };
    },
  };
}
function twistScene(dir) {
  const pk = U(350, 750) * D2R, T = U(0.15, 0.28), s = dir === 'R' ? 1 : -1, // 绕长轴正转 = 右边缘往下 = 向右扭
    xt = [U(0.05, 0.3) * sgn(), U(0.05, 0.3) * sgn()];
  return {
    dur: 0.4 + T + 0.7, onset: 0.4, peak: 0.4 + T / 2, twist: true,
    at(t, M) {
      const yDev = [M[0][1], M[1][1], M[2][1]], xDev = [M[0][0], M[1][0], M[2][0]], zDev = [M[0][2], M[1][2], M[2][2]];
      let k = 0;
      if (t >= 0.4 && t < 0.4 + T) k = s * pk * bell(t - 0.4, T);
      else if (t >= 0.4 + T && t < 0.4 + T + 0.3) k = -s * pk * 0.5 * bell(t - 0.4 - T, 0.3); // 扭完转回来
      const w = add(add(sc(yDev, k), sc(xDev, xt[0] * Math.abs(k))), sc(zDev, xt[1] * Math.abs(k)));
      return { w, pivotBack: 0.0 };
    },
  };
}
// 出拳：沿手机头方向往前推再收回。一半的拳像 12 月 19 日真机那样手腕往上翻（转速 300–520°/s，超过挥动门槛），还带一点绕前后轴的转
function punchScene(turn) {
  if (turn == null) turn = rnd() < 0.5;
  const vpk = U(2, 4), T = U(0.14, 0.24), ret = U(0.25, 0.4), wob = U(20, 90) * D2R, ang = U(-15, 15) * D2R;
  const dirv = [Math.sin(ang), Math.cos(ang), U(-0.15, 0.15)];
  const rpk = turn ? U(300, 520) * D2R : 0, rollK = U(0, 0.6) * sgn(), lag = U(-0.03, 0.05);
  return {
    dur: 0.4 + T + ret + 0.6, onset: 0.4, peak: 0.4 + T / 2, turn,
    at(t) {
      let v = 0;
      if (t >= 0.4 && t < 0.4 + T) v = vpk * bell(t - 0.4, T);
      else if (t >= 0.4 + T && t < 0.4 + T + ret) v = -vpk * 0.7 * bell(t - 0.4 - T, ret);
      const k = wob * bell(t - 0.4, T + ret);
      // 手腕上翻：随出拳翻上去，收拳时翻回来（慢一些）
      let r = 0;
      if (t >= 0.4 + lag && t < 0.4 + lag + T) r = rpk * bell(t - 0.4 - lag, T);
      else if (t >= 0.4 + lag + T && t < 0.4 + lag + T + ret) r = -rpk * 0.5 * bell(t - 0.4 - lag - T, ret);
      return { w: [k * gauss() * 0.3 + r, k * 0.5 + r * rollK, k * 0.5 * Math.sin(t * 30)], v: sc(dirv, v) };
    },
  };
}
function jumpScene() {
  const v0 = U(1.6, 2.6), push = U(0.2, 0.32), fl = 2 * v0 / G, land = U(0.08, 0.15), arm = U(0.5, 2.0), aw = U(10, 50) * D2R;
  const t0 = 0.4;
  return {
    dur: t0 + push + fl + land + 0.6, onset: t0, peak: t0 + push,
    at(t) {
      let vz = 0;
      if (t >= t0 && t < t0 + push) vz = v0 * Math.sin(Math.PI / 2 * (t - t0) / push) ** 2;
      else if (t >= t0 + push && t < t0 + push + fl) vz = v0 - G * (t - t0 - push);
      else if (t >= t0 + push + fl && t < t0 + push + fl + land) vz = -v0 * (1 - (t - t0 - push - fl) / land);
      const am = t > t0 && t < t0 + push + fl + land ? arm : 0;
      return { w: [aw * Math.sin(t * 9), aw * 0.5 * Math.sin(t * 7), aw * 0.3 * Math.sin(t * 5)], v: [am * 0.05 * Math.sin(t * 20), am * 0.05 * Math.cos(t * 17), vz + am * 0.04 * Math.sin(t * 23)] };
    },
  };
}
function tiltScene(target) {
  const T = U(0.5, 0.9);
  return {
    dur: 0.3 + T + 1.2, onset: 0.3, tiltTarget: target,
    at(t, M) {
      const yDev = [M[0][1], M[1][1], M[2][1]];
      // 向右倾（右边缘往下）= 绕手机长轴正转；平滑转过 target 度
      const k = t >= 0.3 && t < 0.3 + T ? target * D2R * 2 / T * bell(t - 0.3, T) : 0;
      return { w: sc(yDev, k) };
    },
  };
}
// 重新对准：人做完动作会把手机重新指向 iPad。从姿态 M 平滑转回 Mtarget，转速不超过约 120°/s（低于挥动门槛）
function aimScene(M, Mtarget) {
  const Rr = mul(Mtarget, tr(M));
  const ang = Math.acos(Math.max(-1, Math.min(1, (Rr[0][0] + Rr[1][1] + Rr[2][2] - 1) / 2)));
  if (ang < 1e-3) return { dur: 0.05, at: () => ({ w: [0, 0, 0] }) };
  const ax = [Rr[2][1] - Rr[1][2], Rr[0][2] - Rr[2][0], Rr[1][0] - Rr[0][1]];
  const axn = sc(ax, 1 / (Math.hypot(...ax) || 1));
  const T = Math.max(0.5, ang / D2R / 60);
  return { dur: T + 0.1, at: (t) => ({ w: t < T ? sc(axn, ang * 2 / T * bell(t, T)) : [0, 0, 0] }) };
}
// 不该被认成动作的日常动作
function distractor(kind) {
  if (kind === 'idle') return { dur: 20, at: (t) => ({ w: [0.02 * Math.sin(t * 7), 0.02 * Math.sin(t * 5), 0.015 * Math.sin(t * 3)] }) };
  if (kind === 'walk') {
    const f = U(1.6, 2.2);
    return { dur: 20, at: (t) => ({ w: [0.5 * Math.sin(2 * Math.PI * f * t), 0.3 * Math.sin(Math.PI * f * t), 0.6 * Math.sin(Math.PI * f * t + 1)], v: [0.15 * Math.sin(Math.PI * f * t), 1.1 + 0.05 * Math.sin(2 * Math.PI * f * t), 0.12 * Math.sin(2 * Math.PI * f * t)] }) };
  }
  if (kind === 'gesture') { // 说话时比划：慢速转动，每段 0.4–0.9 秒，转速 60–160°/s
    const segs = []; let t0 = 0.3;
    while (t0 < 19) { const T = U(0.4, 0.9); segs.push({ t0, T, w: [U(-1, 1), U(-1, 1), U(-1, 1)].map((x) => x * U(60, 160) * D2R / Math.sqrt(3)) }); t0 += T + U(0.2, 0.8); }
    return { dur: 20, at: (t) => { const s = segs.find((q) => t >= q.t0 && t < q.t0 + q.T); return { w: s ? sc(s.w, bell(t - s.t0, s.T)) : [0, 0, 0], v: s ? [0.3 * bell(t - s.t0, s.T) * Math.sign(s.w[0]), 0, 0] : [0, 0, 0] }; } };
  }
  if (kind === 'turn') { // 转身看人：1–1.5 秒转 90°
    const T = U(1.0, 1.5), s = sgn();
    return { dur: 3, at: (t) => ({ w: [0, 0, s * 90 * D2R * 2 / T * bell(t - 0.5, T)] }) };
  }
  throw new Error(kind);
}

// ---------- 把场景变成传感器样本 ----------
function render(scene, who, conv, Mstart) {
  const h = 0.001, steps = Math.ceil(scene.dur / h);
  let M = Mstart.map((r) => r.slice()), p = [0, 0, 1.2];
  const P = [], Ms = [], W = [];
  for (let i = 0; i <= steps + 1; i++) {
    const t = i * h, c = scene.at(t, M);
    const w = c.w || [0, 0, 0];
    let vel = c.v || [0, 0, 0];
    if (c.pivotBack) { // 绕手机后方（手肘/肩膀）转：手机本身也在画弧
      const F = [M[0][1], M[1][1], M[2][1]];
      vel = add(vel, cross(w, sc(F, c.pivotBack)));
    }
    P.push(p); Ms.push(M); W.push(w);
    p = add(p, sc(vel, h));
    const wn = Math.hypot(...w);
    if (wn > 0) M = orthonorm(mul(rotAxis(sc(w, 1 / wn), wn * h), M));
  }
  const out = []; let ts = 0;
  const dtS = 1 / who.hz;
  while (ts < scene.dur - 0.002) {
    const i = Math.max(1, Math.min(steps, Math.round(ts / h)));
    const a = sc(add(sub(P[i + 1], sc(P[i], 2)), P[i - 1]), 1 / (h * h));
    const Mt = tr(Ms[i]);
    const acc = mv(Mt, a), aig = mv(Mt, add(a, [0, 0, G]));
    const wd = mv(Mt, W[i]).map((x, k) => x / D2R + who.gyroB[k] + gauss() * who.gyroN);
    const n = () => gauss() * who.accN;
    const A = acc.map((x) => conv.sAcc * (x + n())), AG = aig.map((x) => conv.sAcc * (x + n()));
    out.push({ t: ts * 1000, acc: { x: A[0], y: A[1], z: A[2] }, aig: { x: AG[0], y: AG[1], z: AG[2] }, rot: conv.map === 'legacy' ? { alpha: conv.sRot * wd[2], beta: conv.sRot * wd[0], gamma: conv.sRot * wd[1] } : { alpha: conv.sRot * wd[0], beta: conv.sRot * wd[1], gamma: conv.sRot * wd[2] }, M: Ms[i] });
    ts += dtS + gauss() * 0.0015 * (who.hz === 60 ? 1 : 0.5);
  }
  return { samples: out, Mend: M };
}

// ---------- 跑测试 ----------
const ITEMS = [['swing', 'R'], ['swing', 'L'], ['swing', 'U'], ['swing', 'D'], ['punch', null], ['jump', null], ['twist', 'L'], ['twist', 'R']];
// 转速轴：现行 W3C 规范和 iOS Safari、安卓 Chrome 都是 alpha = 绕 x、beta = 绕 y、gamma = 绕 z（WebKit 源码 DeviceMotionClientIOS.mm 依次填 CoreMotion 的 x、y、z）。
// 最早的模拟器照老规范写成 alpha = 绕 z，和识别代码犯了同一个错，所以模拟全过、真机全错。现在默认按现行规范，另加一个“老写法”的手机，验证校准能自己认出来。
const CONVS = [
  { sAcc: 1, sRot: 1, map: 'spec', name: '安卓约定' }, { sAcc: -1, sRot: 1, map: 'spec', name: '加速度反号（iPhone 式）' },
  { sAcc: 1, sRot: -1, map: 'spec', name: '转速反号' }, { sAcc: -1, sRot: -1, map: 'spec', name: '都反号' },
  { sAcc: -1, sRot: 1, map: 'legacy', name: '转速按老规范命名的浏览器' },
];
const key = (t, d) => t + (d ? '·' + d : '');

let feedT = 0; // 最近喂进去的样本时刻：动作发出时手机已经读到哪一帧（算“认出要等多久”）
function makeRec() {
  const ev = [];
  const rec = new Motion.Recognizer({ onAction: (a) => ev.push(Object.assign({ at: feedT }, a)) });
  return { rec, ev };
}
function play(rec, samples, tOff) { for (const s of samples) { feedT = s.t + tOff; rec.feed({ t: s.t + tOff, acc: s.acc, aig: s.aig, rot: s.rot }); } }
// 校准：拿稳 1.4 秒，然后按提示依次向右挥、向左挥、往上挑、往下劈（每个人用自己的挥法习惯）
function calibrate(rec, who, conv) {
  const calEv = [];
  rec.onCal = (c) => calEv.push(c);
  rec.startCal();
  const hold = render({ dur: 1.4, at: () => ({ w: [0, 0, 0] }) }, who, conv, who.R0);
  play(rec, hold.samples, 0);
  let t = 1400;
  // 照手机的提示做：提示哪一步就挥哪一下（被要求重做、或从头再来都照做），最多挥 12 下
  for (let k = 0; k < 12 && rec.calibrating; k++) {
    const last = calEv[calEv.length - 1];
    const d = (last && last.step) || 'R';
    if (k && last.retry) calEv.retries = (calEv.retries || 0) + 1;
    const sw = render(swingScene(d, who.style[d]), who, conv, who.R0);
    play(rec, sw.samples, t);
    t += sw.samples[sw.samples.length - 1].t + 300;
  }
  return calEv;
}

module.exports = { aimScene, person, calibrate, play, swingScene, twistScene, punchScene, jumpScene, tiltScene, distractor, render, CONVS, setSeed: (x) => { seed = x; } };
if (require.main === module) main();
function main() {
const result = { conv: {}, confusion: {}, latency: {}, wait: {}, tilt: [], still: { ok: 0, n: 0 }, falsePerMin: {}, calFail: 0, calRetry: 0, calN: 0, style: { human: { ok: 0, n: 0 }, clean: { ok: 0, n: 0 } } };
let t = 0;
for (const conv of CONVS) {
  const cr = (result.conv[conv.name] = { ok: 0, n: 0 });
  for (const [type, dir] of ITEMS) {
    const k = key(type, dir);
    result.confusion[k] = result.confusion[k] || {};
    result.latency[k] = result.latency[k] || [];
    for (let i = 0; i < N; i++) {
      const who = person();
      const { rec, ev } = makeRec();
      const cal = calibrate(rec, who, conv);
      result.calN++; result.calRetry += cal.retries || 0;
      if (!rec.cal || rec.cal.sAcc !== conv.sAcc || rec.cal.sRot !== conv.sRot || rec.cal.map !== conv.map) { result.calFail++; continue; }
      rec.reset(); ev.length = 0;
      const sc0 = type === 'swing' ? swingScene(dir, who.style[dir]) : type === 'twist' ? twistScene(dir) : type === 'punch' ? punchScene() : jumpScene();
      const r = render(sc0, who, conv, who.R0);
      play(rec, r.samples, 10000);
      const got = ev.filter((a) => a.type !== 'still');
      const first = got[0];
      const gk = first ? key(first.type, first.dir) : '没认出';
      result.confusion[k][gk] = (result.confusion[k][gk] || 0) + 1;
      if (got.length > 1) { const xk = '多认出 ' + got.slice(1).map((a) => key(a.type, a.dir)).join('+'); result.confusion[k][xk] = (result.confusion[k][xk] || 0) + 1; }
      cr.n++; if (gk === k && got.length === 1) cr.ok++;
      const sty = result.style[who.human ? 'human' : 'clean']; sty.n++; if (gk === k && got.length === 1) sty.ok++;
      if (first && gk === k) { result.latency[k].push(first.t - 10000 - sc0.peak * 1000); (result.wait[k] = result.wait[k] || []).push(first.at - first.t); }
      // 动作做完后静止：应在 1.2 秒内报“静止”
      const tail = render({ dur: 1.6, at: (tt) => ({ w: [0.01 * Math.sin(tt * 7), 0.01 * Math.sin(tt * 5), 0] }) }, who, conv, r.Mend);
      const before = ev.length;
      play(rec, tail.samples, 10000 + sc0.dur * 1000 + 50);
      result.still.n++; if (ev.slice(before).some((a) => a.type === 'still')) result.still.ok++;
    }
  }
  // 倾斜：目标角 ±10–40°，转到后读数和真实倾角的差
  for (let i = 0; i < N / 2; i++) {
    const who = person(); const { rec } = makeRec();
    calibrate(rec, who, conv); if (!rec.cal) continue;
    const target = U(10, 40) * sgn();
    const r = render(tiltScene(target), who, conv, who.R0);
    play(rec, r.samples, 10000);
    const last = r.samples[r.samples.length - 1].M;
    // 真实方向盘角：重力在手机坐标里的方向（绕长轴转了多少），手机头朝上/朝下拿也不变
    const uD = [last[2][0], last[2][1], last[2][2]];
    const trueTilt = -Math.atan2(uD[0], uD[2]) / D2R;
    result.tilt.push(Math.abs(rec.state.tilt - trueTilt));
  }
  // 误触发：日常动作各 20 秒
  for (const kind of ['idle', 'walk', 'gesture', 'turn']) {
    let evs = 0, secs = 0;
    for (let i = 0; i < (kind === 'turn' ? 20 : 3); i++) {
      const who = person(); const { rec, ev } = makeRec();
      calibrate(rec, who, conv); if (!rec.cal) continue;
      rec.reset(); ev.length = 0;
      const sc0 = distractor(kind); const r = render(sc0, who, conv, who.R0);
      play(rec, r.samples, 10000);
      evs += ev.filter((a) => a.type !== 'still').length; secs += sc0.dur;
    }
    result.falsePerMin[kind] = result.falsePerMin[kind] || { ev: 0, secs: 0 };
    result.falsePerMin[kind].ev += evs; result.falsePerMin[kind].secs += secs;
  }
}

// ---------- 输出 ----------
let ok = 0, n = 0;
console.log(`每种动作每种正负号约定 ${N} 次，共 ${CONVS.length} 种约定；随机拿法、噪声、预摆和回摆\n`);
console.log('认对率（只认出一个且认对）：');
for (const [k, c] of Object.entries(result.confusion)) {
  const tot = Object.entries(c).filter(([g]) => !g.startsWith('多')).reduce((s, [, v]) => s + v, 0);
  const right = c[k] || 0; ok += right; n += tot;
  const wrong = Object.entries(c).filter(([g]) => g !== k).map(([g, v]) => `${g} ${v}`).join('，');
  const lat = result.latency[k].sort((a, b) => a - b), med = lat.length ? Math.round(lat[lat.length >> 1]) : NaN;
  const wt = (result.wait[k] || []).sort((a, b) => a - b), wmed = wt.length ? Math.round(wt[wt.length >> 1]) : NaN;
  console.log(`  ${k.padEnd(8)} ${(100 * right / tot).toFixed(1).padStart(5)}%  ${wrong ? '（' + wrong + '）' : ''}  动作开始时刻比最猛那一刻 ${med <= 0 ? '早' : '晚'} ${Math.abs(med)} 毫秒；从开始到认出 ${wmed} 毫秒`);
}
console.log(`  合计 ${(100 * ok / n).toFixed(1)}%`);
for (const [name, c] of Object.entries(result.conv)) console.log(`  ${name}：${(100 * c.ok / c.n).toFixed(1)}%`);
console.log(`  真人式挥法（先蓄力、带侧向）：${(100 * result.style.human.ok / result.style.human.n).toFixed(1)}%；干净挥法：${(100 * result.style.clean.ok / result.style.clean.n).toFixed(1)}%`);
console.log(`校准失败 ${result.calFail} 次；${result.calN} 次校准里被要求重挥 ${result.calRetry} 下`);
const tl = result.tilt.sort((a, b) => a - b);
console.log(`倾斜读数误差：中位数 ${tl[tl.length >> 1].toFixed(1)}°，最大 ${tl[tl.length - 1].toFixed(1)}°`);
console.log(`动作后静止 1.2 秒内认出“静止”：${result.still.ok}/${result.still.n}`);
console.log('日常动作误触发（每分钟）：');
for (const [k, v] of Object.entries(result.falsePerMin)) console.log(`  ${({ idle: '拿着不动', walk: '走路', gesture: '说话比划', turn: '转身' })[k]} ${(v.ev / v.secs * 60).toFixed(2)} 次/分（${v.ev} 次 / ${Math.round(v.secs)} 秒）`);
const acc = ok / n;
const fpm = Object.values(result.falsePerMin).reduce((s, v) => s + v.ev, 0) / Object.values(result.falsePerMin).reduce((s, v) => s + v.secs, 0) * 60;
console.log(`\n结论：认对率 ${(100 * acc).toFixed(1)}%（目标 ≥90%），日常动作误触发 ${fpm.toFixed(2)} 次/分`);
// 校准：极少数“真人式”挥法上下和左右混得太厉害，挥 12 下还分不清，允许 1% 以内
process.exitCode = acc >= 0.9 && result.calFail <= 0.01 * result.calN ? 0 : 1;
}
