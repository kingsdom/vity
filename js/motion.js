// 手机端动作识别：把手机的动作传感器数据认成具体动作。
// 不碰页面，手机页面和测试脚本（Node）都直接用它。
//
// 拿法：像遥控器一样拿，屏幕朝上，手机头朝前（朝 iPad）。
// 认得出的动作：
//   连续量  tilt   左右倾斜角（度，右倾为正，可当方向盘）
//           pitch  手机头上下角（度，抬头为正）
//           still  是否举着不动
//   一次性  swing  挥动，dir = L 左 / R 右 / U 上挑 / D 下劈
//           punch  向前出拳
//           jump   拿着手机跳起
//           twist  快速扭手腕，dir = L / R
//           still  从动变成静止（保持约 0.7 秒）
// 每个一次性动作都带“动作开始的那一刻”（手机时钟），iPad 用 A2 的时钟同步换算，判定不受网络延迟影响。
//
// 为什么要校准：不同手机对传感器正负号的约定不一样（iPhone 和安卓的重力方向读数正好相反），
// 拿法也因人而异。校准两步：屏幕朝上拿稳 1 秒（定出“上”是哪边），再向右挥一下（定出旋转方向，并核对转速轴）。
//
// 转速的三个名字对应哪根轴（12 月 18 日真机实测后改正）：
//   W3C 现行规范和 iOS Safari、安卓 Chrome 的实际实现都是 alpha = 绕 x 轴、beta = 绕 y 轴、gamma = 绕 z 轴
//   （x 向右、y 朝手机头、z 垂直屏幕朝外）。WebKit 源码 DeviceMotionClientIOS.mm 直接把 CoreMotion 的 x、y、z 依次填进 alpha、beta、gamma。
//   老版本规范曾写成 alpha = 绕 z 轴，最早这个文件照老写法读，真机上就把“往上挑”认成左右挥、把扭腕认成上挑/下劈。
//   为了不再被浏览器差异坑：校准时把向右挥的数据按两种读法都算一遍，取让这一挥最“水平”的读法，存进校准结果（cal.map）。
'use strict';
const Motion = (() => {
  const G = 9.81;
  // 阈值：阶段 0 的起始值，用动作实验室的真机数据再调
  const P = {
    swingOn: 220,      // °/s，挥动起点（绕竖直轴或左右轴的转速）
    twistRatio: 1.6,   // 扭腕：绕手机长轴的转速要比另两个轴合起来大这么多倍（手机头朝上 45° 时，左右挥在长轴上的分量和另两轴一样大）
    twistOn: 300,      // °/s，扭腕起点（绕手机长轴的转速）
    rearmRot: 90,      // °/s，转速降到这以下才允许下一次挥/扭
    punchSwingRot: 70, // °/s，出拳候选里挥动方向的转速超过这个且在变大，就当成挥
    punchOn: 13,       // m/s²，向前的线加速度
    punchRotMax: 170,  // °/s，出拳时手机基本不转；转得多就是挥
    punchQuiet: 5, punchQuietMs: 90, // 出拳前前后方向要先安静一会儿；收拳停住时的反向加速度不算第二拳
    pushUp: 7,         // m/s²，起跳时向上的推力
    freeFall: 3.5,     // m/s²，腾空时手机读数接近 0（失重）
    freeFallMs: 100,   // 连续失重这么久才算跳（真跳腾空 250 毫秒以上；挥动甩出的失重很短）
    jumpRotMax: 150,   // 腾空时手机基本不转；转得快是挥动甩出来的失重
    pushWin: 600,      // 失重前这么久之内要有起跳推力
    stillRot: 12, stillAcc: 0.5, stillMs: 700,
    classifyN: 3,      // 挥/扭起点后再看几帧决定方向（约 33 毫秒）
    refr: { swing: 350, twist: 450, punch: 450, jump: 700 },
  };
  const NAMES = { swing: { L: '向左挥', R: '向右挥', U: '往上挑', D: '往下劈' }, punch: '出拳', jump: '跳', twist: { L: '向左扭腕', R: '向右扭腕' }, still: '静止' };
  function label(a) { const n = NAMES[a.type]; return typeof n === 'string' ? n : (n && n[a.dir]) || a.type; }

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len = (a) => Math.hypot(a[0], a[1], a[2]);
  const sc = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = len(a) || 1; return sc(a, 1 / l); };
  const clamp1 = (x) => Math.max(-1, Math.min(1, x));
  const deg = (r) => r * 180 / Math.PI;
  const v3 = (o) => (o && o.x != null ? [+o.x || 0, +o.y || 0, +o.z || 0] : null);
  // 把 rotationRate 的 alpha/beta/gamma 排成 [绕 x, 绕 y, 绕 z]（°/s）
  const MAPS = {
    spec: (r) => [+r.alpha || 0, +r.beta || 0, +r.gamma || 0],   // 现行规范和主流浏览器
    legacy: (r) => [+r.beta || 0, +r.gamma || 0, +r.alpha || 0], // 老规范写法，留着给可能还这样实现的浏览器
  };
  const CAL_V = 2; // 校准格式版本：v1 没核对转速轴，真机上可能是错的，作废重校

  class Recognizer {
    // opt.onAction(a)：a = { type, dir, t, strength, f }；opt.cal：之前保存的校准结果
    constructor(opt = {}) {
      this.onAction = opt.onAction || (() => {});
      this.onCal = opt.onCal || (() => {});
      this.cal = Recognizer.validCal(opt.cal) ? opt.cal : null;
      this.onGrav = opt.onGrav || (() => {});
      // 只知道“重力读数的正负号”也够算倾斜、抬头和静止（这三样只看重力方向和转速大小，和转速轴怎么命名无关）。
      // 所以倾斜类游戏只要“拿稳 1 秒”的快速校准，不必过挥动那一步。
      this.grav = this.cal ? { sAcc: this.cal.sAcc, v: CAL_V } : Recognizer.validGrav(opt.grav) ? opt.grav : null;
      this.state = { tilt: null, pitch: null, still: false, calibrated: !!this.cal, grav: !!this.grav };
      this.R = [1, 0, 0];
      this.gLP = null;
      this.reset();
    }
    static validGrav(g) { return !!(g && g.v === CAL_V && (g.sAcc === 1 || g.sAcc === -1)); }
    static validCal(c) { return !!(c && c.v === CAL_V && MAPS[c.map] && (c.sAcc === 1 || c.sAcc === -1) && (c.sRot === 1 || c.sRot === -1)); }
    reset() {
      this.pending = null; this.block = -1e9; this.armRot = true; this.riseOk = false; this.qF = null;
      this.ff = 0; this.ffT = 0; this.pushT = -1e9; this.stillSince = null; this.prevT = null;
    }

    // ---------- 校准 ----------
    // opt.quick：只做“拿稳”这一步，学到重力正负号就结束（倾斜类游戏用）
    startCal(opt = {}) { this.calRun = { phase: 'hold', quick: !!opt.quick, since: null, sum: [0, 0, 0], n: 0 }; this.onCal({ phase: 'hold', text: '屏幕朝上拿稳，别动', quick: !!opt.quick }); }
    get calibrating() { return !!this.calRun; }

    _calStep(s) {
      const c = this.calRun, a = s.aig, w = s.w;
      if (c.phase === 'hold') {
        const quiet = len(w) < P.stillRot * 1.5 && Math.abs(len(a) - G) < 0.8;
        if (!quiet) { c.since = null; c.sum = [0, 0, 0]; c.n = 0; return; }
        if (c.since == null) c.since = s.t;
        c.sum = [c.sum[0] + a[0], c.sum[1] + a[1], c.sum[2] + a[2]]; c.n++;
        if (s.t - c.since < 900) return;
        const m = sc(c.sum, 1 / c.n);
        // 按 W3C 约定，屏幕朝上静止时 z ≈ +9.8；读到 −9.8 说明这台手机正负号反着
        if (Math.abs(m[2]) < 0.55 * len(m)) { c.since = null; c.sum = [0, 0, 0]; c.n = 0; this.onCal({ phase: 'hold', text: '屏幕要朝上，再拿稳一次' }); return; }
        c.sAcc = m[2] > 0 ? 1 : -1;
        c.U = norm(sc(m, c.sAcc));
        this.grav = { sAcc: c.sAcc, v: CAL_V }; this.state.grav = true; this.onGrav(this.grav);
        if (c.quick) { this.calRun = null; this.reset(); this.onCal({ phase: 'grav', text: '拿稳好了', grav: this.grav }); return; }
        c.phase = 'swing'; c.buf = null; c.armed = false; c.sinceQuiet = s.t;
        this.onCal({ phase: 'swing', text: '向右挥一下（手机头从左扫到右）' });
        return;
      }
      if (c.phase === 'swing') {
        const U = c.U, R = norm(sub([1, 0, 0], sc(U, U[0]))), F = cross(U, R);
        if (!c.armed) { if (len(w) < P.rearmRot) c.armed = true; return; }
        // 两种读法各算一份“绕上 / 绕右 / 绕前”的转速（转速大小和读法无关，起点判断只用大小）
        const comps = {};
        for (const k of Object.keys(MAPS)) { const v = MAPS[k](s.rr); comps[k] = [dot(v, U), dot(v, R), dot(v, F)]; }
        if (!c.buf) { if (len(w) > P.swingOn) c.buf = [comps]; return; }
        c.buf.push(comps);
        if (c.buf.length < P.classifyN) return;
        const buf = c.buf; c.buf = null; c.armed = false;
        // 取让这一挥最“水平”（绕竖直轴的份额最大）的读法
        let best = null;
        for (const k of Object.keys(MAPS)) {
          const sum = buf.reduce((x, b) => [x[0] + b[k][0], x[1] + b[k][1], x[2] + b[k][2]], [0, 0, 0]);
          const share = Math.abs(sum[0]) / (len(sum) || 1);
          if (!best || share > best.share) best = { k, sum, share };
        }
        const [Y, Pt, Rl] = best.sum.map(Math.abs);
        if (Y < 1.3 * Math.max(Pt, Rl)) { this.onCal({ phase: 'swing', text: '要水平地左右挥，再向右挥一次' }); return; }
        // 按右手定则，从上往下看顺时针转（向右扫）时绕“上”轴的转速为负
        const sRot = best.sum[0] < 0 ? 1 : -1;
        this.cal = { sAcc: c.sAcc, sRot, map: best.k, v: CAL_V };
        this.state.calibrated = true; this.calRun = null; this.reset();
        this.onCal({ phase: 'done', text: '校准好了', cal: this.cal });
      }
    }

    // ---------- 每个传感器样本 ----------
    // s = { t: 毫秒, acc: {x,y,z}|null（去掉重力的）, aig: {x,y,z}（含重力）, rot: {alpha,beta,gamma} °/s }
    feed(s) {
      const aigRaw = v3(s.aig) || [0, 0, 0];
      const accRaw = v3(s.acc);
      const rr = s.rot || {};
      const wRaw = MAPS[(this.cal && this.cal.map) || 'spec'](rr); // [绕 x, 绕 y, 绕 z]
      const t = s.t;
      if (this.calRun) {
        this._calStep({ t, aig: aigRaw, w: wRaw, rr });
        return this.state;
      }
      if (!this.grav) return this.state;
      const sA = this.grav.sAcc, sR = this.cal ? this.cal.sRot : 1;
      const a = sc(aigRaw, sA), w = sc(wRaw, sR);
      let g, lin;
      if (accRaw) { lin = sc(accRaw, sA); g = sub(a, lin); }
      else { // 有的安卓只给含重力的读数：用低通滤波估重力
        this.gLP = this.gLP ? this.gLP.map((v, i) => v + 0.08 * (a[i] - v)) : a.slice();
        g = this.gLP; lin = sub(a, g);
      }
      const gm = len(g);
      if (gm < 1) return this.state; // 失重时重力方向不可信，沿用上一帧的坐标
      const U = sc(g, 1 / gm);
      const rp = sub([1, 0, 0], sc(U, U[0]));
      if (len(rp) > 0.35) this.R = norm(rp);
      const R = this.R, F = cross(U, R);
      const yaw = dot(w, U), pitch = dot(w, R), roll = dot(w, F);
      // 扭腕按“绕手机自己的长轴（y）转”来判，和手机头朝上还是朝下无关；挥的方向仍按地面坐标（左右 = 绕竖直轴）
      const rollD = w[1], perpD = Math.hypot(w[0], w[2]);
      const lR = dot(lin, R), lF = dot(lin, F), lU = dot(lin, U);
      const wm = len(w), am = len(a);

      // 连续量
      // 方向盘角：绕手机长轴转了多少，用 atan2 让手机头朝上/朝下拿时读数也准
      this.state.tilt = Math.round(-deg(Math.atan2(U[0], U[2])) * 10) / 10;
      this.state.pitch = Math.round(deg(Math.asin(clamp1(U[1]))) * 10) / 10;
      if (wm < P.stillRot && Math.abs(am - G) < P.stillAcc) {
        if (this.stillSince == null) this.stillSince = t;
        if (!this.state.still && t - this.stillSince >= P.stillMs) { this.state.still = true; this.onAction({ type: 'still', t: this.stillSince, strength: 0 }); }
      } else { this.stillSince = null; this.state.still = false; }
      if (!this.cal) return this.state; // 只有快速校准：连续量照算，下面这些分方向的动作要完整校准

      // 起跳：先有向上推力，随后连续几帧失重
      if (lU > P.pushUp) this.pushT = t;
      if (am < P.freeFall && wm < P.jumpRotMax) { if (this.ff === 0) { this.ffT = t; this.ffDone = false; } this.ff++; } else this.ff = 0;
      if (this.ff > 0 && !this.ffDone && t - this.ffT >= P.freeFallMs && t >= this.block && this.ffT - this.pushT < P.pushWin) {
        const t0 = this.pushT;
        this.ffDone = true;
        this._emit({ type: 'jump', t: t0, strength: Math.round(t - this.ffT), f: [] }, t);
        this.pending = null;
      }

      // 挥 / 扭 / 出拳：起点后再看几帧决定是哪种、哪个方向
      if (wm < P.rearmRot) this.armRot = true;
      if (Math.abs(lF) < P.punchQuiet) { if (this.qF == null) this.qF = t; }
      else { if (this.qF != null) this.riseOk = lF > 0 && t - this.qF >= P.punchQuietMs; this.qF = null; }
      if (this.pending) {
        const pd = this.pending;
        pd.buf.push({ yaw, pitch, roll, rollD, w0: w[0], w2: w[2], lR, lF, lU, wm });
        if (pd.buf.length >= P.classifyN) { this.pending = null; this._decide(pd, t); }
      } else if (t >= this.block) {
        const perp = Math.hypot(yaw, pitch);
        if (this.armRot && (perp > P.swingOn || Math.abs(rollD) > P.twistOn)) {
          this.armRot = false;
          this.pending = { kind: 'rot', t0: t, buf: [{ yaw, pitch, roll, rollD, w0: w[0], w2: w[2], lR, lF, lU, wm }] };
        } else if (this.riseOk && lF > P.punchOn && lF > 1.4 * Math.max(Math.abs(lR), Math.abs(lU)) && wm < P.punchRotMax) {
          this.riseOk = false;
          this.pending = { kind: 'punch', t0: t, buf: [{ yaw, pitch, roll, rollD, w0: w[0], w2: w[2], lR, lF, lU, wm }] };
        }
      }
      this.prevT = t;
      return this.state;
    }

    _decide(pd, now) {
      const S = pd.buf.reduce((x, b) => ({ yaw: x.yaw + b.yaw, pitch: x.pitch + b.pitch, roll: x.roll + b.roll, rollD: x.rollD + b.rollD, w0: x.w0 + b.w0, w2: x.w2 + b.w2, lF: x.lF + b.lF, wm: Math.max(x.wm, b.wm) }), { yaw: 0, pitch: 0, roll: 0, rollD: 0, w0: 0, w2: 0, lF: 0, wm: 0 });
      const n = pd.buf.length;
      const f = [S.yaw / n, S.pitch / n, S.roll / n, S.lF / n].map(Math.round);
      if (pd.kind === 'punch') {
        // 起点后几帧里转得多，说明是挥动带出来的加速度，不算出拳
        if (S.wm > P.punchRotMax * 1.3) return;
        // 手机头朝上拿时往下劈，一开始也有向前的加速度；转速还在往上涨就是挥，不是出拳（放过它，挥的起点照常认）
        const b0 = pd.buf[0], bl = pd.buf[n - 1];
        if (Math.hypot(bl.yaw, bl.pitch) > P.punchSwingRot && bl.wm > b0.wm) return;
        this._emit({ type: 'punch', t: pd.t0, strength: Math.round(S.lF / n), f }, now);
        return;
      }
      const Y = Math.abs(S.yaw), Pt = Math.abs(S.pitch);
      if (Math.abs(S.rollD) > P.twistRatio * Math.hypot(S.w0, S.w2)) {
        // 绕手机长轴正转（右手定则，长轴朝前）= 右边缘往下 = 向右扭（和 W3C 的 gamma 向右为正一致）
        this._emit({ type: 'twist', dir: S.rollD > 0 ? 'R' : 'L', t: pd.t0, strength: Math.round(S.wm), f }, now);
      } else if (Y >= Pt) {
        this._emit({ type: 'swing', dir: S.yaw < 0 ? 'R' : 'L', t: pd.t0, strength: Math.round(S.wm), f }, now);
      } else {
        this._emit({ type: 'swing', dir: S.pitch > 0 ? 'U' : 'D', t: pd.t0, strength: Math.round(S.wm), f }, now);
      }
    }

    _emit(a, now) {
      this.block = now + (P.refr[a.type] || 300);
      this.onAction(a);
    }
  }

  return { Recognizer, P, label, NAMES, MAPS, CAL_V };
})();
if (typeof module !== 'undefined') module.exports = Motion;
