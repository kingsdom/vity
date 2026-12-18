// 方案 C：iPad 前置摄像头 + MediaPipe 姿态识别，手腕快速挥动即“挥拍”。不需要任何手柄。
// MediaPipe tasks-vision 1.4.0 和姿态模型都放在仓库里（lib/mediapipe），不依赖外部 CDN
import { FilesetResolver, PoseLandmarker } from '../lib/mediapipe/vision_bundle.mjs';

const $ = (id) => document.getElementById(id);
const WASM = new URL('../lib/mediapipe/wasm', import.meta.url).href;
const MODEL = new URL('../lib/mediapipe/pose_landmarker_lite.task', import.meta.url).href;
const SWING_T = 4.5;           // 手腕速度阈值：每秒移动几个“肩宽”
const GAP = 350;               // 两次挥动最短间隔（毫秒）
const COLORS = ['#ffd23f', '#4cc9f0'];
const WIN = 250;
// 难度：摄像头比手机手柄慢一截，窗口比手柄版放宽一些。每局里球越来越快，最后一个球只剩 D 的 75%。
const LEVELS = {
  简单: { D: 1600, gap: [1900, 2800], perfect: 100, good: 180, balls: 16 },
  普通: { D: 1300, gap: [1400, 2300], perfect: 80, good: 150, balls: 20 },
  困难: { D: 1050, gap: [1000, 1700], perfect: 65, good: 125, balls: 24 },
};
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (_) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (_) {} },
};
let level = store.get('tg0-cam-level', '简单'); if (!LEVELS[level]) level = '简单';
let lv = LEVELS[level], t0 = 0, lastCount = 0, lastRes = null;
const best = store.get('tg0-cam-best', {});   // 每个难度的本机最高分
const wins = [0, 0];                          // 本次胜场（左、右）

const vid = $('vid'), cv = $('cv'), ctx = cv.getContext('2d');
let W = 0, H = 0, landmarker = null, mode = 'swing', lastVideoTime = -1;
const fps = [], infer = [], lanes = [0, 1].map((i) => ({ i, color: COLORS[i], prev: null, armed: true, lastSwing: -1e9, seen: -1e9, swingAt: -1e9, score: 0, offs: [], left: 0, next: 0, perfect: 0, good: 0, bad: 0, miss: 0, combo: 0, maxCombo: 0, served: 0, played: false }));
const sideName = (l) => (l.i ? '右边' : '左边');
let balls = [], state = 'idle', endAt = 0, poses = [], lastFrameAt = 0, swings = 0;

function resize() { const d = devicePixelRatio || 1; W = cv.clientWidth; H = cv.clientHeight; cv.width = W * d; cv.height = H * d; ctx.setTransform(d, 0, 0, d, 0, 0); }
const ro = new ResizeObserver(resize); ro.observe(cv);

function pushCap(a, v, n) { a.push(v); if (a.length > n) a.shift(); }
function median(a) { if (!a.length) return NaN; const s = a.slice().sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; }

async function start() {
  $('err').textContent = '';
  if (!audio) { try { audio = new (window.AudioContext || window.webkitAudioContext)(); audio.resume(); } catch (_) {} }
  $('start').disabled = true; $('start').textContent = '正在打开摄像头…';
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 60 } }, audio: false });
    vid.srcObject = stream; await vid.play();
    $('start').textContent = '正在加载识别模型…';
    const fileset = await FilesetResolver.forVisionTasks(WASM);
    landmarker = await PoseLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL, delegate: 'GPU' }, runningMode: 'VIDEO', numPoses: 2,
      minPoseDetectionConfidence: 0.5, minTrackingConfidence: 0.5,
    });
    showReady();
    if (vid.requestVideoFrameCallback) vid.requestVideoFrameCallback(onFrame); else requestAnimationFrame(rafFrame);
    requestAnimationFrame(draw);
  } catch (e) {
    $('err').textContent = '失败：' + (e.message || e) + '。需要 HTTPS 页面，并允许使用摄像头。';
    $('start').disabled = false; $('start').textContent = '打开摄像头';
  }
}

function rafFrame() { if (vid.currentTime !== lastVideoTime) { lastVideoTime = vid.currentTime; detect(performance.now()); } requestAnimationFrame(rafFrame); }
function onFrame(now) { detect(performance.now()); vid.requestVideoFrameCallback(onFrame); }

function detect(now) {
  if (lastFrameAt) pushCap(fps, now - lastFrameAt, 60);
  lastFrameAt = now;
  const t0 = performance.now();
  const res = landmarker.detectForVideo(vid, t0);
  const t1 = performance.now();
  pushCap(infer, t1 - t0, 60);
  poses = res.landmarks || [];
  const vw = vid.videoWidth, vh = vid.videoHeight;
  for (const lm of poses) {
    const nose = lm[0], ls = lm[11], rs = lm[12];
    if (!nose || !ls || !rs) continue;
    const lane = lanes[(1 - nose.x) < 0.5 ? 0 : 1]; // 画面是镜像的
    lane.seen = t1;
    // 只拍到半身时，手腕位置是模型“猜”的，帧间抖动很大会误判挥拍（实测半身照静止时抖动可达阈值 3 倍）。
    // 所以要求髋部清楚可见（全身入镜）才判定。
    lane.full = Math.min(lm[23]?.visibility ?? 0, lm[24]?.visibility ?? 0) >= 0.8;
    if (!lane.full) { lane.prev = null; lane.above = 0; lane.speed = 0; continue; }
    const sw = Math.hypot((ls.x - rs.x) * vw, (ls.y - rs.y) * vh) || 1;
    const mx = (ls.x + rs.x) / 2 * vw, my = (ls.y + rs.y) / 2 * vh;
    // 手腕相对两肩中点的位置：人整体走动、跨步不会被当成挥拍
    const wr = [lm[15], lm[16]].map((p) => ({ x: p.x * vw - mx, y: p.y * vh - my, v: p.visibility ?? 1 }));
    if (lane.prev) {
      const dt = (t1 - lane.prev.t) / 1000;
      let sp = 0;
      wr.forEach((p, k) => { const q = lane.prev.wr[k]; if (p.v > 0.5 && q.v > 0.5) sp = Math.max(sp, Math.hypot(p.x - q.x, p.y - q.y) / sw / dt); });
      lane.speed = sp;
      // 连续两帧都超过阈值才算（单帧尖刺多半是识别抖动）；判定时刻取第一帧超阈值的时间，不吃掉这一帧的等待
      if (sp > SWING_T) { if (!lane.above) lane.aboveAt = lane.prev.t; lane.above = (lane.above || 0) + 1; } else lane.above = 0;
      if (lane.above === 2 && lane.armed && t1 - lane.lastSwing > GAP) { lane.armed = false; lane.lastSwing = t1; onSwing(lane, lane.aboveAt); }
      if (sp < SWING_T * 0.5) lane.armed = true;
    }
    lane.prev = { t: t1, wr };
  }
}

function onSwing(lane, now) {
  lane.swingAt = now; swings++;
  if (mode === 'latency') { const f = $('flash'); f.style.transition = 'none'; f.style.opacity = '1'; requestAnimationFrame(() => requestAnimationFrame(() => { f.style.transition = 'opacity .15s'; f.style.opacity = '0'; })); return; }
  if (state !== 'play') return;
  let best = null;
  for (const b of balls) if (b.lane === lane && b.state === 'fly' && Math.abs(now - b.tArr) <= WIN && (!best || Math.abs(now - b.tArr) < Math.abs(now - best.tArr))) best = b;
  if (!best) return;
  const off = now - best.tArr, ab = Math.abs(off);
  best.hitAt = now; best.off = off; lane.offs.push(off);
  if (ab <= lv.good) {
    best.state = 'hit';
    lane.combo++; lane.maxCombo = Math.max(lane.maxCombo, lane.combo);
    const mult = lane.combo >= 10 ? 3 : lane.combo >= 5 ? 2 : 1;
    const perfect = ab <= lv.perfect;
    best.pts = (perfect ? 3 : 1) * mult * (best.gold ? 2 : 1); lane.score += best.pts;
    if (perfect) { best.judge = '完美'; lane.perfect++; } else { best.judge = '不错'; lane.good++; }
  } else { best.state = 'bad'; best.judge = off < 0 ? '太早' : '太晚'; lane.bad++; lane.combo = 0; }
}

function startRound() {
  const now = performance.now();
  lv = LEVELS[level]; t0 = now + 3000; lastCount = 0;
  state = 'count'; balls = []; endAt = 0;
  lanes.forEach((l, k) => Object.assign(l, { score: 0, offs: [], perfect: 0, good: 0, bad: 0, miss: 0, combo: 0, maxCombo: 0, served: 0, played: false, left: lv.balls, next: t0 + 600 + k * 300 }));
  $('ov').classList.add('hide');
}

function endRound() {
  state = 'done';
  const ps = lanes.filter((l) => l.played);
  const top = Math.max(0, ...ps.map((l) => l.score));
  const winners = ps.length > 1 ? ps.filter((l) => l.score === top) : [];
  if (winners.length === 1) wins[winners[0].i]++;
  const pb = top > 0 && top > (best[level] || 0);
  if (pb) { best[level] = top; store.set('tg0-cam-best', best); }
  lastRes = { ps, winners, pb };
  showReady(true);
}

function update(now) {
  if (state === 'count') {
    const c = Math.ceil((t0 - now) / 1000);
    if (c !== lastCount && c > 0) { beep(440, 0.15); lastCount = c; }
    if (now >= t0) { state = 'play'; beep(880, 0.25); }
    return;
  }
  if (state !== 'play') return;
  for (const l of lanes) {
    const active = now - l.seen < 2500 && l.full;
    if (l.left > 0 && active && now >= l.next) {
      const k = l.served, D = lv.D * (1 - 0.25 * k / Math.max(1, lv.balls - 1));
      balls.push({ lane: l, t0: now, tArr: now + D, state: 'fly', gold: k >= 2 && Math.random() < 0.17 });
      l.left--; l.served++; l.played = true;
      l.next = now + lv.gap[0] + Math.random() * (lv.gap[1] - lv.gap[0]);
    }
  }
  for (const b of balls) if (b.state === 'fly' && now > b.tArr + WIN) { b.state = 'miss'; b.hitAt = now; b.judge = '漏'; b.lane.miss++; b.lane.combo = 0; }
  balls = balls.filter((b) => !(b.hitAt && now - b.hitAt > 900));
  // 有人入镜开始打之后，球打完就结算；一直没人入镜时不会自己结束
  const busy = lanes.some((l) => l.left > 0 && (now - l.seen < 2500 && l.full || !lanes.some((x) => x.played))) || balls.some((b) => b.state === 'fly');
  if (!busy) { if (!endAt) endAt = now + 900; else if (now > endAt) endRound(); }
}

// 声音：第一次点按钮时才能创建（iOS 要求）
let audio = null;
function beep(freq, dur) {
  if (!audio) return;
  try {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime;
    o.type = 'triangle'; o.frequency.value = freq;
    g.gain.setValueAtTime(0.25, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g).connect(audio.destination); o.start(t); o.stop(t + dur);
  } catch (_) {}
}

function draw(now) {
  update(now);
  const vw = vid.videoWidth || 640, vh = vid.videoHeight || 480;
  const s = Math.max(W / vw, H / vh), dw = vw * s, dh = vh * s, dx = (W - dw) / 2, dy = (H - dh) / 2;
  ctx.save(); ctx.translate(W, 0); ctx.scale(-1, 1); ctx.globalAlpha = 0.55; ctx.drawImage(vid, W - dx - dw, dy, dw, dh); ctx.restore();
  ctx.globalAlpha = 1;
  const P = (p) => [dx + (1 - p.x) * dw, dy + p.y * dh];
  // 骨架
  ctx.lineWidth = 4; ctx.strokeStyle = 'rgba(255,255,255,.7)';
  for (const lm of poses) for (const c of PoseLandmarker.POSE_CONNECTIONS) { const a = lm[c.start], b = lm[c.end]; if (!a || !b || (a.visibility ?? 1) < 0.5 || (b.visibility ?? 1) < 0.5) continue; const [x1, y1] = P(a), [x2, y2] = P(b); ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); }
  if (mode === 'swing') {
    const lw = W / 2, hitY = H * 0.8, top = -20, speed = (hitY - top) / lv.D;
    ctx.fillStyle = 'rgba(255,255,255,.16)'; ctx.fillRect(0, hitY - lv.perfect * speed, W, lv.perfect * speed * 2);
    ctx.fillStyle = '#e9f2e4'; ctx.fillRect(0, hitY - 2, W, 4); ctx.fillRect(lw - 1, 0, 2, H);
    lanes.forEach((l, k) => {
      const cx = lw * k + lw / 2;
      ctx.fillStyle = l.color; ctx.font = '800 22px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
      ctx.fillText(`${sideName(l)}  ${l.score} 分`, cx, 34);
      if (l.combo >= 2 && state === 'play') { const m = l.combo >= 10 ? 3 : l.combo >= 5 ? 2 : 1; ctx.font = '900 20px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = m > 1 ? '#ffd23f' : '#fff'; ctx.fillText(`连击 ${l.combo}${m > 1 ? '  ×' + m : ''}`, cx, 84); }
      ctx.font = '15px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = '#fff';
      const md = median(l.offs);
      ctx.fillText(now - l.seen < 2500 && !l.full ? '请后退一点，全身入镜' : now - l.seen < 2500 ? (isNaN(md) ? `剩 ${l.left} 球` : `平均${md < 0 ? '早' : '晚'} ${Math.abs(md).toFixed(0)}ms · 剩 ${l.left} 球`) : '没看到人', cx, 58);
      if (now - l.swingAt < 200) { ctx.fillStyle = l.color; ctx.globalAlpha = 1 - (now - l.swingAt) / 200; ctx.fillRect(lw * k, hitY - 6, lw, 12); ctx.globalAlpha = 1; }
    });
    for (const b of balls) {
      const cx = lw * b.lane.i + lw / 2, bs = (hitY - top) / (b.tArr - b.t0);
      let y = top + (now - b.t0) * bs, r = b.gold ? 21 : 18, a = 1;
      if (b.state === 'hit') { const t = now - b.hitAt; y = hitY - t * 1.4; r *= Math.max(0.3, 1 - t / 900); }
      if (b.state === 'miss' || b.state === 'bad') a = Math.max(0, 1 - (now - b.hitAt) / 600);
      ctx.globalAlpha = a;
      if (b.gold) { ctx.fillStyle = 'rgba(255,210,63,.35)'; ctx.beginPath(); ctx.arc(cx, y, r + 9 + Math.sin(now / 90) * 3, 0, Math.PI * 2); ctx.fill(); }
      ctx.fillStyle = b.gold ? '#ffc21a' : '#d8f23a'; ctx.beginPath(); ctx.arc(cx, y, r, 0, Math.PI * 2); ctx.fill(); ctx.globalAlpha = 1;
      if (b.judge && now - b.hitAt < 700) { ctx.font = '900 26px Nunito, PingFang SC, sans-serif'; ctx.fillStyle = b.state === 'hit' ? '#ffd23f' : '#ff6b5a'; ctx.fillText(b.judge + (b.pts ? ` +${b.pts}` : '') + (b.off != null ? ` ${b.off < 0 ? '早' : '晚'}${Math.abs(b.off).toFixed(0)}ms` : ''), cx, hitY - 70); }
    }
    if (state === 'count') { ctx.fillStyle = 'rgba(0,0,0,.3)'; ctx.fillRect(0, 0, W, H); ctx.fillStyle = '#ffd23f'; ctx.font = '900 120px Nunito, sans-serif'; ctx.textAlign = 'center'; ctx.fillText(String(Math.max(1, Math.ceil((t0 - now) / 1000))), W / 2, H / 2 + 40); }
  } else {
    ctx.fillStyle = '#fff'; ctx.font = '800 26px Nunito, PingFang SC, sans-serif'; ctx.textAlign = 'center';
    ctx.fillText(`快速挥手，整个屏幕会闪白（已触发 ${swings} 次）`, W / 2, 50);
  }
  const f = median(fps), inf = median(infer);
  $('stats').textContent = `摄像头 ${isNaN(f) ? '–' : (1000 / f).toFixed(0)} 帧/秒 · 识别 ${isNaN(inf) ? '–' : inf.toFixed(0)} ms/帧 · 手腕速度 ${lanes.map((l) => (l.speed || 0).toFixed(1)).join(' / ')}`;
  requestAnimationFrame(draw);
}

function showReady(done) {
  const ov = $('ov'); ov.classList.remove('hide');
  let title = '准备好了', res = '';
  if (done && lastRes) {
    const { ps, winners, pb } = lastRes;
    title = winners.length === 1 ? `${sideName(winners[0])}赢了！` : ps.length > 1 ? '平局！' : pb ? '新纪录！' : '本局结束';
    res = `<div class="results">${ps.slice().sort((a, b) => b.score - a.score).map((l) => `<div><span class="dot" style="background:${l.color}"></span><b>${sideName(l)}</b> ${l.score} 分（完美 ${l.perfect} / 不错 ${l.good} / 偏差大 ${l.bad} / 漏 ${l.miss}，最高连击 ${l.maxCombo}，平均偏差 ${isNaN(median(l.offs)) ? '–' : median(l.offs).toFixed(0) + 'ms'}）</div>`).join('')}</div>
      <div class="dim">${level}难度本机最高分 ${best[level] || 0}${pb ? '（刚刚刷新）' : ''}${wins[0] + wins[1] ? ` · 本次战绩：左边 ${wins[0]} 胜 · 右边 ${wins[1]} 胜` : ''}</div>`;
  }
  ov.innerHTML = `<div class="big">${title}</div>${res}<div class="dim" style="max-width:34em">站到画面里，球落到白色击球带时快速挥手。左右两边各一人。连续打中有连击加倍，金色球分数翻倍，球会越来越快。</div>
    <div class="seg" id="lvl">${Object.keys(LEVELS).map((k) => `<button data-v="${k}" class="${k === level ? 'on' : ''}">${k}</button>`).join('')}</div>
    <button id="go" class="primary" style="font-size:20px">${done ? '再来一局' : '开始一局'}</button>`;
  $('go').addEventListener('click', startRound);
  $('lvl').addEventListener('click', (e) => { const b = e.target.closest('button'); if (!b) return; level = b.dataset.v; store.set('tg0-cam-level', level); showReady(done); });
}

$('start').addEventListener('click', start);
$('tabs').addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  mode = b.dataset.k;
  [...$('tabs').children].forEach((x) => x.classList.toggle('on', x === b));
  if (mode === 'latency') { state = 'idle'; balls = []; $('ov').classList.add('hide'); }
  else if (landmarker) showReady();
});
