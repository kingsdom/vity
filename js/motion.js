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
// 拿法和挥法也因人而异。校准五步：屏幕朝上拿稳 1 秒（定出“上”是哪边），向右挥（定出旋转方向，并核对转速轴），
// 再向左挥、往上挑、往下劈各一下，记下这个人每种挥法的“样子”（转动方向的组合），之后按最像哪一种来认。
//
// 怎么认挥的方向（12 月 19 日真机第二次测试后改）：
//   以前只看挥动开始后约 50 毫秒。真人往上挑之前常先往下压一下（蓄力），而且会顺带左右转，
//   开头这一小段的方向一半对一半反，于是上挑、下劈认反，别的动作也容易被认成左右挥。
//   现在等整个挥动做完（转速降下来再等约 0.15 秒，期间又挥起来算同一下；最多约 0.7 秒），只取和最快那一刻同方向的“主挥”那段
//   （蓄力、回收、扭完转回来都和主挥方向相反，自动排除），按转速加权累加，
//   再和校准时记下的四种挥法比，最像的那个要明显比第二像的更像才算；分不清就不认，宁可漏也不认错。
//   报出的“动作开始时刻”取主挥真正起来的那一刻，判定时机不受影响；只是显示比以前晚约 0.2–0.4 秒。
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
    strokeMin: 80,     // 毫秒，一次挥/扭至少看这么久
    strokeQuiet: 30,   // 毫秒，转速低于 rearmRot 持续这么久就算这一下做完了
    strokeMax: 450,    // 毫秒，一口气最多看这么久（一直在转也到此为止）
    strokeMerge: 150,  // 毫秒，做完后再等这么久：期间又转起来（先蓄力、停一下再挥）就接着算同一下
    strokeCap: 700,    // 毫秒，连蓄力带主挥最多看这么久
    protoMin: 0.55,    // 和校准时最像的那种挥法的相似度（余弦）至少要这么高
    protoMargin: 0.12, // 而且要比第二像的高出这么多，否则分不清，不认
    axisDom: 1.3,      // 没有校准样子时的后备规则：上下和左右要一方比另一方大这么多倍
    protoSame: 0.8,    // 校准时：新记的挥法和已有的某种太像（相似度超过这个）就请他重做
    protoOpp: 0.2,     // 校准时：左和右、上和下这两对的相似度要低于这个（方向要明显相反）
    punchSwingRot: 70, // °/s，出拳候选里挥动方向的转速超过这个且在变大，就当成挥
    punchOn: 13,       // m/s²，向前的线加速度
    punchRotMax: 170,  // °/s，出拳时手机基本不转；转得多就是挥（只用于“转得很少”的出拳；转了的出拳见下面三个）
    // 12 月 19 日真机：真人出拳手腕会往上翻，转速 350–490°/s，超过挥动门槛，被当成挥认成了“往上挑”。
    // 所以挥/扭做完时先看直线加速度：向前的加速度够大、比向上/左右的都大、先向前冲再刹车，而且转得不算猛，就是出拳。
    // 挥动绕手肘/手腕画弧，直线加速度是向上或向左右（切向）和向后（指向手肘的向心），不会是“先向前冲”。
    punchDom: 1.3,     // 向前的峰值要比向上、左右的峰值大这么多倍
    punchStrokeRot: 700, // °/s，转得比这还猛就不当出拳（真机出拳 350–490，挥 550–1600）
    punchQuiet: 5, punchQuietMs: 90, // 出拳前前后方向要先安静一会儿；收拳停住时的反向加速度不算第二拳
    pushUp: 7,         // m/s²，起跳时向上的推力
    freeFall: 3.5,     // m/s²，腾空时手机读数接近 0（失重）
    freeFallMs: 100,   // 连续失重这么久才算跳（真跳腾空 250 毫秒以上；挥动甩出的失重很短）
    jumpRotMax: 150,   // 腾空时手机基本不转；转得快是挥动甩出来的失重
    pushWin: 600,      // 失重前这么久之内要有起跳推力
    stillRot: 12, stillAcc: 0.5, stillMs: 700,
    classifyN: 3,      // 出拳起点后再看几帧确认（约 50 毫秒）
    refr: { swing: 350, twist: 450, punch: 450, jump: 700 },
  };
  const NAMES = { swing: { L: '向左挥', R: '向右挥', U: '往上挑', D: '往下劈' }, punch: '出拳', jump: '跳', twist: { L: '向左扭腕', R: '向右扭腕' }, still: '静止' };
  function label(a) { const n = NAMES[a.type]; return typeof n === 'string' ? n : (n && n[a.dir]) || a.type; }

  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const len = (a) => Math.hypot(a[0], a[1], a[2]);
  const sc = (a, k) => [a[0] * k, a[1] * k, a[2] * k];
  const add = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = len(a) || 1; return sc(a, 1 / l); };
  const clamp1 = (x) => Math.max(-1, Math.min(1, x));
  const deg = (r) => r * 180 / Math.PI;
  const r3 = (a) => a.map((x) => Math.round(x * 1000) / 1000);
  const v3 = (o) => (o && o.x != null ? [+o.x || 0, +o.y || 0, +o.z || 0] : null);
  // 两帧间隔（毫秒），用来按时间加权；第一帧和异常间隔按 60 帧/秒算
  const dtOf = (t, prev) => (prev == null ? 16 : Math.max(4, Math.min(50, t - prev)));
  // 把 rotationRate 的 alpha/beta/gamma 排成 [绕 x, 绕 y, 绕 z]（°/s）
  const MAPS = {
    spec: (r) => [+r.alpha || 0, +r.beta || 0, +r.gamma || 0],   // 现行规范和主流浏览器
    legacy: (r) => [+r.beta || 0, +r.gamma || 0, +r.alpha || 0], // 老规范写法，留着给可能还这样实现的浏览器
  };
  // 校准格式版本：v1 没核对转速轴；v2 没记四种挥法的样子（真机上上挑下劈会认反）。旧的都作废重校
  const CAL_V = 3;
  // “拿稳 1 秒”快速校准只学重力正负号，格式没变，旧的照用
  const GRAV_V = 2;
  const DIRS = ['R', 'L', 'U', 'D'];
  const OPP = { R: 'L', L: 'R', U: 'D', D: 'U' };
  const CAL_SAY = {
    R: '向右挥一下（手机头从左扫到右）',
    L: '向左挥一下（手机头从右扫到左）',
    U: '往上挑一下（手腕往上翻，手机头抬起来）',
    D: '往下劈一下（手机头往下砍）',
  };
  const validProtos = (p) => !!(p && DIRS.every((d) => Array.isArray(p[d]) && p[d].length === 3 && p[d].every((x) => Number.isFinite(x)) && len(p[d]) > 0.5));

  // 一次挥/扭：从起点开始把每帧记下来，做完后只取“主挥那一段”来判方向。
  // 主挥那一段 = 和转得最快那一帧方向相同（夹角小于 90°）的所有帧：先往反方向蓄力、挥完往回收、扭完转回来，都和主挥方向相反，自动排除；
  // 再按（转速 × 时间）加权累加，快的帧占大头。
  function newStroke(t) { return { t0: t, prev: null, quietSince: null, endAt: null, peak: 0, ip: 0, samples: [] }; }
  function strokeAdd(st, t, x) {
    x.t = t; x.k = x.wm * dtOf(t, st.prev) / 1000; st.prev = t;
    if (st.samples.length < 120) { if (x.wm > st.peak) { st.peak = x.wm; st.ip = st.samples.length; } st.samples.push(x); }
    if (x.wm < P.rearmRot) { if (st.quietSince == null) st.quietSince = t; } else st.quietSince = null;
    const age = t - st.t0;
    if (st.endAt == null) {
      if ((age >= P.strokeMin && st.quietSince != null && t - st.quietSince >= P.strokeQuiet) || age >= P.strokeMax) st.endAt = t;
    } else if (x.wm > P.swingOn && age < P.strokeCap) st.endAt = null; // 停一下又挥起来：蓄力后的主挥，接着算
    return st.endAt != null && (t - st.endAt >= P.strokeMerge || age >= P.strokeCap);
  }
  // 主挥那一段的加权和：V（绕上 / 绕右 / 绕前），rd/w0/w2（绕手机长轴 / x / z），per（校准时两种转速读法各一份）
  function strokeSum(st) {
    const pv = st.samples[st.ip].v, out = { V: [0, 0, 0], rd: 0, w0: 0, w2: 0, k: 0, lF: 0, n: 0, per: null, lobe: [] };
    for (const x of st.samples) {
      if (dot(x.v, pv) <= 0) continue;
      out.V = add(out.V, sc(x.v, x.k)); out.rd += (x.rd || 0) * x.k; out.w0 += (x.w0 || 0) * x.k; out.w2 += (x.w2 || 0) * x.k;
      out.k += x.k; out.lF += x.lF || 0; out.n++; out.lobe.push(x);
      if (x.per) { out.per = out.per || {}; for (const key of Object.keys(x.per)) out.per[key] = add(out.per[key] || [0, 0, 0], sc(x.per[key], x.k)); }
    }
    return out;
  }

  // 转了的出拳：一次挥/扭里，向前的加速度先冲到够大、比向上和左右都大，之后才是最大的向后（刹车），而且转得不算猛
  function punchOf(st) {
    if (st.peak > P.punchStrokeRot) return null;
    let iF = -1, iB = -1, maxF = 0, minF = 0, side = 0;
    // 连同起点前约 0.15 秒一起看：手腕往上翻常比往前推晚，转速过门槛时往前冲的那一下可能已经过去了
    const all = (st.pre || []).filter((x) => x.t >= st.t0 - 150).concat(st.samples);
    all.forEach((x, i) => {
      const lf = x.lF || 0;
      if (lf > maxF) { maxF = lf; iF = i; }
      if (lf < minF) { minF = lf; iB = i; }
      side = Math.max(side, Math.abs(x.lU || 0), Math.abs(x.lR || 0));
    });
    if (maxF < P.punchOn || maxF < P.punchDom * side || (iB >= 0 && iB < iF && -minF > maxF)) return null;
    const on = all.find((x) => (x.lF || 0) > P.punchOn * 0.5);
    return { f: maxF, side, t: on ? on.t : st.t0 };
  }

  class Recognizer {
    // opt.onAction(a)：a = { type, dir, t, strength, f }；opt.cal：之前保存的校准结果
    // opt.calLoose：回放旧数据用，接受没有四种挥法样子的校准（按后备规则认方向）
    constructor(opt = {}) {
      this.onAction = opt.onAction || (() => {});
      this.onCal = opt.onCal || (() => {});
      this.cal = Recognizer.validCal(opt.cal, opt.calLoose) ? opt.cal : null;
      this.onGrav = opt.onGrav || (() => {});
      // 只知道“重力读数的正负号”也够算倾斜、抬头和静止（这三样只看重力方向和转速大小，和转速轴怎么命名无关）。
      // 所以倾斜类游戏只要“拿稳 1 秒”的快速校准，不必过挥动那几步。
      this.grav = this.cal ? { sAcc: this.cal.sAcc, v: GRAV_V } : Recognizer.validGrav(opt.grav) ? opt.grav : null;
      this.state = { tilt: null, pitch: null, still: false, calibrated: !!this.cal, grav: !!this.grav };
      this.R = [1, 0, 0];
      this.gLP = null;
      this.reset();
    }
    static validGrav(g) { return !!(g && g.v === GRAV_V && (g.sAcc === 1 || g.sAcc === -1)); }
    static validCal(c, loose) {
      return !!(c && (c.v === CAL_V || (loose && c.v === 2)) && MAPS[c.map] && (c.sAcc === 1 || c.sAcc === -1) && (c.sRot === 1 || c.sRot === -1) && (validProtos(c.protos) || (loose && !c.protos)));
    }
    reset() {
      this.pending = null; this.stroke = null; this.block = -1e9; this.armRot = true; this.riseOk = false; this.qF = null;
      this.ff = 0; this.ffT = 0; this.pushT = -1e9; this.stillSince = null; this.prevT = null; this.hist = [];
    }

    // ---------- 校准 ----------
    // opt.quick：只做“拿稳”这一步，学到重力正负号就结束（倾斜类游戏用）
    startCal(opt = {}) { this.cal = null; this.state.calibrated = false; this.reset(); this.calRun = { phase: 'hold', quick: !!opt.quick, since: null, sum: [0, 0, 0], n: 0 }; this.onCal({ phase: 'hold', text: '屏幕朝上拿稳，别动', quick: !!opt.quick }); }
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
        this.grav = { sAcc: c.sAcc, v: GRAV_V }; this.state.grav = true; this.onGrav(this.grav);
        if (c.quick) { this.calRun = null; this.reset(); this.onCal({ phase: 'grav', text: '拿稳好了', grav: this.grav }); return; }
        c.phase = 'swing'; c.st = null; c.armed = false;
        this.onCal({ phase: 'swing', step: 'R', text: CAL_SAY.R });
        return;
      }
      if (c.phase === 'swing') {
        // 向右挥：两种转速读法各算一份“绕上 / 绕右 / 绕前”，等整个挥动做完再比
        const U = c.U, R = norm(sub([1, 0, 0], sc(U, U[0]))), F = cross(U, R);
        if (!c.armed) { if (len(w) < P.rearmRot) c.armed = true; return; }
        if (!c.st) { if (len(w) <= P.swingOn) return; c.st = newStroke(s.t); }
        const st = c.st, per = {};
        for (const key of Object.keys(MAPS)) { const v = MAPS[key](s.rr); per[key] = [dot(v, U), dot(v, R), dot(v, F)]; }
        // 判“同一段”用哪种读法都一样（两种读法只是轴的排列不同，夹角不变）
        if (!strokeAdd(st, s.t, { v: per.spec, per, wm: len(w) })) return;
        c.st = null; c.armed = false;
        const sum0 = strokeSum(st);
        // 取让这一挥最“水平”（绕竖直轴的份额最大）的读法
        let best = null;
        for (const key of Object.keys(MAPS)) {
          const sum = sum0.per[key];
          const share = Math.abs(sum[0]) / (len(sum) || 1);
          if (!best || share > best.share) best = { k: key, sum, share };
        }
        const [Y, Pt, Rl] = best.sum.map(Math.abs);
        if (Y < P.axisDom * Math.max(Pt, Rl)) { this.onCal({ phase: 'swing', step: 'R', retry: true, text: '要水平地左右挥，再' + CAL_SAY.R }); return; }
        // 按右手定则，从上往下看顺时针转（向右扫）时绕“上”轴的转速为负
        const sRot = best.sum[0] < 0 ? 1 : -1;
        // 之后几步用正式识别的流程（每帧按重力重算坐标）来记样子；向右挥的样子用这次的数据
        c.prov = { sAcc: c.sAcc, sRot, map: best.k, v: CAL_V, protos: { R: r3(norm(sc(best.sum, sRot))) } };
        c.phase = 'proto'; c.need = ['L', 'U', 'D'];
        this.reset(); this.block = s.t + 300;
        this.onCal({ phase: 'swing', step: 'L', ok: 'R', text: CAL_SAY.L });
      }
    }

    // 校准后几步：一次挥动做完了，记成这种挥法的样子
    _calProto(u, isTwist) {
      const c = this.calRun, d = c.need[0], pr = c.prov.protos;
      const again = (why) => {
        // 同一步连着 3 次不过，多半是前面哪一步只录到了蓄力：从向右挥重新来（拿稳那步不用重做）
        c.fails = (c.fails || 0) + 1;
        if (c.fails >= 3) { c.phase = 'swing'; c.st = null; c.armed = false; c.prov = null; c.fails = 0; this.reset(); this.onCal({ phase: 'swing', step: 'R', retry: true, restart: true, text: '换个顺序再来一遍：' + CAL_SAY.R }); return; }
        this.onCal({ phase: 'swing', step: d, retry: true, text: why + '，再' + CAL_SAY[d] });
      };
      if (isTwist) return again('这一下像扭手腕');
      for (const e of Object.keys(pr)) {
        const cs = dot(u, pr[e]);
        if (e === OPP[d] ? cs > P.protoOpp : cs > P.protoSame) return again(`和“${NAMES.swing[e]}”分不清`);
      }
      pr[d] = r3(u); c.need.shift(); c.fails = 0;
      if (c.need.length) { this.onCal({ phase: 'swing', step: c.need[0], ok: d, text: CAL_SAY[c.need[0]] }); return; }
      this.cal = c.prov; this.calRun = null; this.state.calibrated = true; this.reset();
      this.onCal({ phase: 'done', text: '校准好了', cal: this.cal });
    }

    // ---------- 每个传感器样本 ----------
    // s = { t: 毫秒, acc: {x,y,z}|null（去掉重力的）, aig: {x,y,z}（含重力）, rot: {alpha,beta,gamma} °/s }
    feed(s) {
      const aigRaw = v3(s.aig) || [0, 0, 0];
      const accRaw = v3(s.acc);
      const rr = s.rot || {};
      const cal = this.cal || (this.calRun && this.calRun.prov) || null;
      const wRaw = MAPS[(cal && cal.map) || 'spec'](rr); // [绕 x, 绕 y, 绕 z]
      const t = s.t;
      if (this.calRun && this.calRun.phase !== 'proto') {
        this._calStep({ t, aig: aigRaw, w: wRaw, rr });
        return this.state;
      }
      if (!this.grav) return this.state;
      const sA = this.grav.sAcc, sR = cal ? cal.sRot : 1;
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
      const rollD = w[1];
      const lR = dot(lin, R), lF = dot(lin, F), lU = dot(lin, U);
      const wm = len(w), am = len(a);

      // 连续量
      // 方向盘角：绕手机长轴转了多少，用 atan2 让手机头朝上/朝下拿时读数也准
      this.state.tilt = Math.round(-deg(Math.atan2(U[0], U[2])) * 10) / 10;
      this.state.pitch = Math.round(deg(Math.asin(clamp1(U[1]))) * 10) / 10;
      if (wm < P.stillRot && Math.abs(am - G) < P.stillAcc) {
        if (this.stillSince == null) this.stillSince = t;
        if (!this.state.still && t - this.stillSince >= P.stillMs) { this.state.still = true; if (!this.calRun) this.onAction({ type: 'still', t: this.stillSince, strength: 0 }); }
      } else { this.stillSince = null; this.state.still = false; }
      if (!cal) return this.state; // 只有快速校准：连续量照算，下面这些分方向的动作要完整校准

      // 起跳：先有向上推力，随后连续几帧失重
      if (lU > P.pushUp) this.pushT = t;
      if (am < P.freeFall && wm < P.jumpRotMax) { if (this.ff === 0) { this.ffT = t; this.ffDone = false; } this.ff++; } else this.ff = 0;
      if (this.ff > 0 && !this.ffDone && t - this.ffT >= P.freeFallMs && t >= this.block && this.ffT - this.pushT < P.pushWin) {
        const t0 = this.pushT;
        this.ffDone = true;
        this._emit({ type: 'jump', t: t0, strength: Math.round(t - this.ffT), f: [] }, t);
        this.pending = null; this.stroke = null;
      }

      // 挥 / 扭：从起点开始累加，等这一下做完再判；出拳：起点后再看几帧确认
      if (wm < P.rearmRot) this.armRot = true;
      if (Math.abs(lF) < P.punchQuiet) { if (this.qF == null) this.qF = t; }
      else { if (this.qF != null) this.riseOk = lF > 0 && t - this.qF >= P.punchQuietMs; this.qF = null; }
      const v = [yaw, pitch, roll];
      const hist = this.hist || (this.hist = []);
      if (!this.stroke) { hist.push({ t, lF, lU, lR }); if (hist.length > 15) hist.shift(); }
      if (this.stroke) {
        if (strokeAdd(this.stroke, t, { v, rd: rollD, w0: w[0], w2: w[2], lF, lU, lR, wm })) { const st = this.stroke; this.stroke = null; this._decideStroke(st, cal, t); }
      } else if (this.pending) {
        const pd = this.pending;
        pd.buf.push({ t, yaw, pitch, roll, rollD, w0: w[0], w2: w[2], lF, lU, lR, wm });
        // 出拳确认期间转速冲过挥动门槛：其实是挥，改成按挥来累加（起点沿用）
        if (Math.hypot(yaw, pitch) > P.swingOn && this.armRot) {
          // 前几帧（含向前的加速度）也算进这一下，出拳判断要用
          this.pending = null; this.armRot = false; this.stroke = newStroke(pd.t0); this.stroke.pre = hist.filter((x) => x.t < pd.t0);
          for (const b of pd.buf) strokeAdd(this.stroke, b.t, { v: [b.yaw, b.pitch, b.roll], rd: b.rollD, w0: b.w0, w2: b.w2, lF: b.lF, lU: b.lU, lR: b.lR, wm: b.wm });
        }
        else if (pd.buf.length >= P.classifyN) { this.pending = null; this._decidePunch(pd, t); }
      } else if (t >= this.block) {
        const perp = Math.hypot(yaw, pitch);
        if (this.armRot && (perp > P.swingOn || Math.abs(rollD) > P.twistOn)) {
          this.armRot = false;
          this.stroke = newStroke(t); this.stroke.pre = hist.slice(0, -1);
          strokeAdd(this.stroke, t, { v, rd: rollD, w0: w[0], w2: w[2], lF, lU, lR, wm });
        } else if (!this.calRun && this.riseOk && lF > P.punchOn && lF > 1.4 * Math.max(Math.abs(lR), Math.abs(lU)) && wm < P.punchRotMax) {
          this.riseOk = false;
          this.pending = { t0: t, buf: [{ t, yaw, pitch, roll, rollD, w0: w[0], w2: w[2], lF, lU, lR, wm }] };
        }
      }
      this.prevT = t;
      return this.state;
    }

    _decidePunch(pd, now) {
      const n = pd.buf.length;
      const S = pd.buf.reduce((x, b) => ({ yaw: x.yaw + b.yaw, pitch: x.pitch + b.pitch, lF: x.lF + b.lF, wm: Math.max(x.wm, b.wm) }), { yaw: 0, pitch: 0, lF: 0, wm: 0 });
      // 起点后几帧里转得多，说明是挥动带出来的加速度，不算出拳
      if (S.wm > P.punchRotMax * 1.3) return;
      // 手机头朝上拿时往下劈，一开始也有向前的加速度；转速还在往上涨就是挥，不是出拳（放过它，挥的起点照常认）
      const b0 = pd.buf[0], bl = pd.buf[n - 1];
      if (Math.hypot(bl.yaw, bl.pitch) > P.punchSwingRot && bl.wm > b0.wm) return;
      this._emit({ type: 'punch', t: pd.t0, strength: Math.round(S.lF / n), f: [Math.round(S.yaw / n), Math.round(S.pitch / n), 0, Math.round(S.lF / n)] }, now);
    }

    // 一次挥/扭做完：按整段加权后的转动方向判是哪种
    _decideStroke(st, cal, now) {
      this.block = now + P.refr.swing; // 不管认不认，紧跟着的回摆都不算新动作
      const S = strokeSum(st), k = S.k || 1;
      const f = [S.V[0] / k, S.V[1] / k, S.V[2] / k, S.lF / (S.n || 1)].map(Math.round); // 加权平均转速（绕上 / 绕右 / 绕前）和平均向前加速度
      const strength = Math.round(st.peak);
      const isTwist = Math.abs(S.rd) > P.twistRatio * Math.hypot(S.w0, S.w2);
      const u = norm(S.V);
      if (this.calRun) { this._calProto(u, isTwist); return; }
      const pu = punchOf(st);
      if (pu) { this._emit({ type: 'punch', t: pu.t, strength: Math.round(pu.f), f: [f[0], f[1], f[2], Math.round(pu.f), Math.round(pu.side), -1] }, now); return; }
      if (isTwist) {
        // 绕手机长轴正转（右手定则，长轴朝前）= 右边缘往下 = 向右扭（和 W3C 的 gamma 向右为正一致）
        this._emit({ type: 'twist', dir: S.rd > 0 ? 'R' : 'L', t: st.t0, strength, f }, now);
        return;
      }
      let dir = null, axis = null;
      if (cal.protos) {
        const sc2 = DIRS.map((d) => ({ d, s: dot(u, cal.protos[d]) })).sort((x, y) => y.s - x.s);
        if (sc2[0].s >= P.protoMin && sc2[0].s - sc2[1].s >= P.protoMargin) { dir = sc2[0].d; axis = cal.protos[dir]; }
        f.push(Math.round(sc2[0].s * 100), Math.round(sc2[1].s * 100)); // 最像和第二像的相似度（%），实验室数据里看得到
      } else {
        const Y = Math.abs(S.V[0]), Pt = Math.abs(S.V[1]);
        if (Y >= P.axisDom * Pt) { dir = S.V[0] < 0 ? 'R' : 'L'; axis = [Math.sign(S.V[0]), 0, 0]; }
        else if (Pt >= P.axisDom * Y) { dir = S.V[1] > 0 ? 'U' : 'D'; axis = [0, Math.sign(S.V[1]), 0]; }
      }
      if (!dir) return; // 分不清，宁可不认
      // 动作开始时刻：主挥方向上的转速第一次够大的那一刻（不算先往反方向蓄力的那段）
      const on = S.lobe.find((x) => dot(x.v, axis) > P.swingOn * 0.8);
      this._emit({ type: 'swing', dir, t: on ? on.t : st.t0, strength, f }, now);
    }

    _emit(a, now) {
      this.block = Math.max(this.block, now + (P.refr[a.type] || 300));
      if (!this.calRun) this.onAction(a);
    }
  }

  return { Recognizer, P, label, NAMES, MAPS, CAL_V, GRAV_V, CAL_SAY };
})();
if (typeof module !== 'undefined') module.exports = Motion;
