// 动作实验室端到端验证：本机 PeerJS 信令 + 真 WebRTC（libwebrtc）+ jsdom 里原样跑 host.html / pad.html，
// 手机端按真实时间喂“物理模拟”出来的传感器读数（motion_sim.js，iPhone 式正负号），
// 走一遍：实验室页 → 校准两步 → 全部动作各 3 次 + 倾斜 + 自由活动 → 结果页 → 复制数据 → 挥拍游戏照常能玩。
// 用法：node lab_e2e.js <motion-phase0 目录的绝对路径>
'use strict';
const path = require('path');
const fs = require('fs');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');
const wrtc = require('@roamhq/wrtc');
const { PeerServer } = require('peer');
const D = process.argv[2];
const SIM = require(path.join(D, 'test', 'motion_sim.js'));
SIM.setSeed(777);
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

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
      // 手机上留着一份旧格式（v1，没核对转速轴）的校准：新代码应当作废，要求重新校准
      if (name === '手机') _ls['tg0-motion-cal'] = JSON.stringify({ sAcc: -1, sRot: -1, v: 1 });
      Object.defineProperty(w, 'localStorage', { configurable: true, value: { getItem: (k) => (k in _ls ? _ls[k] : null), setItem: (k, v) => { _ls[k] = String(v); }, removeItem: (k) => { delete _ls[k]; } } });
      Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
      w.ResizeObserver = class { constructor(f) { this.f = f; } observe() { setTimeout(() => this.f([]), 0); } disconnect() {} };
      const noop = new Proxy(function () {}, { get: (t, k) => (k === 'measureText' ? () => ({ width: 10 }) : noop), apply: () => noop, set: () => true });
      w.HTMLCanvasElement.prototype.getContext = () => noop;
      w.AudioContext = class { constructor() { this.currentTime = 0; this.destination = {}; } resume() {} createOscillator() { return { frequency: {}, connect: (x) => x, start() {}, stop() {} }; } createGain() { return { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (x) => x }; } };
      w.URL.createObjectURL = (blob) => { w.__blob = blob; return 'blob:test'; }; w.URL.revokeObjectURL = () => {};
      const _click = w.HTMLAnchorElement.prototype.click;   // jsdom 不会真的下载：记下文件名
      w.HTMLAnchorElement.prototype.click = function () { if (this.download) { w.__download = this.download; return; } return _click.call(this); };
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

// ---------- 按真实时间给手机喂传感器读数 ----------
const conv = SIM.CONVS[1];                 // 加速度反号（iPhone 式），校准要学出来
const who = SIM.person(); who.hz = 60;
let M = who.R0, queue = [], qBase = 0, busy = false, moveEnd = 0;   // moveEnd：最近一个非静止动作播完的时刻
const tilt0 = -Math.atan2(who.R0[2][0], who.R0[2][2]) * 180 / Math.PI;   // 正常拿法时的方向盘角
function act(scene) { play(scene); play(SIM.aimScene(M, who.R0)); }   // 做完动作把手机重新指向 iPad
function play(scene) {                     // 把一个场景排进队列，返回它播完的时刻
  const r = SIM.render(scene, who, conv, M); M = r.Mend;
  const start = Math.max(performance.now(), qBase);
  for (const s of r.samples) queue.push({ at: start + s.t, s });
  qBase = start + scene.dur * 1000; busy = true;
  if (!scene.idle) moveEnd = qBase;
  return qBase;
}
const idle = () => ({ dur: 0.5, idle: true, at: () => ({ w: [0, 0, 0] }) });
function startFeeder(P) {
  let lastIdleEnd = 0;
  return setInterval(() => {
    const now = performance.now();
    if (now > qBase - 100) { play(idle()); }   // 没排动作时一直“拿着不动”，传感器照样在发
    while (queue.length && queue[0].at <= now) {
      const { s } = queue.shift();
      const e = new P.Event('devicemotion');
      e.acceleration = s.acc; e.accelerationIncludingGravity = s.aig; e.rotationRate = s.rot; e.interval = 16.7;
      P.dispatchEvent(e);
    }
  }, 4);
}

(async () => {
  const server = PeerServer({ port: 9000, path: '/', host: '127.0.0.1' });
  await sleep(500);
  const H = page('host.html', '', 'iPad');
  await until(() => H.document.readyState === 'complete' && H.Peer && H.HOST, 5000, 'host 页面加载');
  H.document.getElementById('create').click();
  await until(() => /\d{4}/.test(text(H, 'codeTxt')), 8000, '创建房间');
  const code = text(H, 'codeTxt');
  const P = page('pad.html', '?r=' + code, '手机');
  await until(() => P.document.readyState === 'complete' && P.Peer && P.eval('typeof Motion') === 'object', 5000, 'pad 加载');
  P.document.getElementById('nick').value = '小明';
  P.document.getElementById('start').click();
  const feeder = startFeeder(P);
  await until(() => H.HOST.players().length === 1, 15000, '手机连上');
  const p = H.HOST.players()[0];
  console.log('✓ 手机经真实 WebRTC 连上；手机上存的旧格式校准已作废，calibrated =', p.calibrated);
  if (p.calibrated) throw new Error('旧格式（v1）校准应该作废，要求重新校准');

  // 收集 iPad 收到的动作
  const acts = []; H.HOST.on('act', (a) => acts.push(a));
  const lab = () => H.document.getElementById('labv');
  const labTxt = () => lab().textContent.replace(/\s+/g, ' ');
  const btn = (id) => H.document.getElementById(id);
  [...H.document.querySelectorAll('#tabs button')].find((b) => b.dataset.k === 'lab').click();
  await sleep(200);
  console.log('✓ 实验室页：', labTxt().slice(0, 90), '…；开始按钮可点 =', !btn('labGo').disabled);
  if (!btn('labGo').disabled) throw new Error('没校准时“开始测试”应该点不了');

  // ---------- 校准 ----------
  btn('labCal').click();
  await until(() => /向右挥一下/.test(labTxt()), 6000, '校准第 1 步（拿稳）通过');
  console.log('✓ 校准第 1 步拿稳通过，iPad 显示：', labTxt().match(/向右挥一下[^ ]*/)[0]);
  // 之后照手机提示依次向右挥、向左挥、往上挑、往下劈（每一步提示出来再做；被要求重做也照做）
  const SAY = { R: /向右挥一下/, L: /向左挥一下/, U: /往上挑一下/, D: /往下劈一下/ };
  const calSteps = []; let calMsgs = 0; H.HOST.on('cal', () => calMsgs++);
  for (let k = 0; k < 10 && !p.calibrated; k++) {
    const d = Object.keys(SAY).find((x) => SAY[x].test(labTxt()));
    if (!d) throw new Error('校准提示看不懂：' + labTxt().slice(0, 80));
    calSteps.push(d);
    await sleep(300); act(SIM.swingScene(d, who.style[d]));
    const before = calMsgs;
    await until(() => p.calibrated || calMsgs > before, 6000, '校准这一步（' + d + '）有回应');
    await sleep(200);
  }
  await until(() => p.calibrated, 6000, '校准挥动几步');
  console.log('✓ 校准挥动按提示做了', calSteps.join(' → '), `（这个模拟的人是${who.human ? '真人式挥法：先蓄力、带侧向' : '干净挥法'}）`);
  await sleep(300);
  const cal = JSON.parse(P.localStorage.getItem('tg0-motion-cal'));
  console.log('✓ 校准完成，学到的正负号', JSON.stringify(cal), '（喂的是 iPhone 式：加速度反号）；iPad：', labTxt().match(/校准好了[^ ]*/)?.[0]);
  if (!cal || cal.sAcc !== -1 || cal.sRot !== 1 || cal.map !== 'spec' || cal.v !== 3 || !cal.protos || !cal.protos.D) throw new Error('校准学错了正负号、转速轴，或没记下四种挥法');

  // ---------- 试一试：随便挥一下，应出现在“试一试”里 ----------
  acts.length = 0; act(SIM.swingScene('L', who.style.L));
  await until(() => acts.some((a) => a.type === 'swing'), 4000, '试一试：向左挥');
  await sleep(1500);
  await sleep(200);
  console.log('✓ 试一试：认出', acts.map((a) => H.eval('Motion').label(a)).join('、'), '；iPad 显示', H.document.querySelector('.labLive').textContent.trim().slice(0, 40));

  // ---------- 正式测试：全部动作各 5 次 ----------
  [...H.document.querySelectorAll('#labReps button')].find((b) => b.dataset.n === '5').click();
  await sleep(100);
  if (process.env.ONLY) for (const b of [...H.document.querySelectorAll('#labItems button')]) if (!new RegExp('^(' + process.env.ONLY + ')').test(b.dataset.k) && b.classList.contains('on')) { H.document.querySelector(`#labItems button[data-k="${b.dataset.k}"]`).click(); await sleep(30); }
  btn('labGo').click();
  const did = new Set(); let stepsSeen = 0; const t0 = Date.now();
  await until(() => {
    const t = labTxt();
    if (!/第 \d+\/\d+ 步/.test(t)) return /认对 (\d+%|—)/.test(t);    // 回到首页且有结果 → 结束
    const step = t.match(/第 (\d+)\/(\d+) 步/)[0];
    if (/准备… 别动/.test(t)) return false;
    if (did.has(step)) {                       // 倾斜：像人一样看着指针微调，差 3° 以上就再转一点
      const say = (H.document.querySelector('.labPrompt') || {}).textContent || '';
      if (/倾斜/.test(say) && performance.now() > moveEnd + 250 && p.tilt != null) {
        const target = (/向右/.test(say) ? 1 : -1) * +say.match(/(\d+)°/)[1];
        if (process.env.DBG) console.log('    tilt', target, p.tilt, say);
        if (Math.abs(target - p.tilt) > 3) play(SIM.tiltScene(target - p.tilt));
      }
      return false;
    }
    did.add(step); stepsSeen++;
    const say = (H.document.querySelector('.labPrompt') || {}).textContent || '';
    if (/向右挥/.test(say)) act(SIM.swingScene('R', who.style.R));
    else if (/向左挥/.test(say)) act(SIM.swingScene('L', who.style.L));
    else if (/往上挑/.test(say)) act(SIM.swingScene('U', who.style.U));
    else if (/往下劈/.test(say)) act(SIM.swingScene('D', who.style.D));
    else if (/出拳/.test(say)) act(SIM.punchScene());
    else if (/跳/.test(say)) act(SIM.jumpScene());
    else if (/扭手腕/.test(say)) act(SIM.twistScene(stepsSeen % 2 ? 'L' : 'R'));
    else if (/晃一下/.test(say)) play({ dur: 0.6, at: (t) => ({ w: [0.5 * Math.sin(2 * Math.PI * t / 0.3), 0.8 * Math.sin(2 * Math.PI * t / 0.3), 0] }) });   // 轻轻晃两下，然后别动
    else if (/倾斜/.test(say)) {
      const target = (/向右/.test(say) ? 1 : -1) * +say.match(/(\d+)°/)[1];
      play(SIM.aimScene(M, who.R0)); play(SIM.tiltScene(target - (tilt0)));
    } else if (/自由活动/.test(say)) { act(SIM.distractor('walk')); }
    else throw new Error('不认识的提示：' + say);
    return false;
  }, 400000, '实验室测试跑完');
  console.log(`✓ 测试跑完：${stepsSeen} 步，用时 ${Math.round((Date.now() - t0) / 1000)} 秒`);
  const res = H.document.querySelector('.labRes');
  console.log('  结果页：', res.textContent.replace(/\s+/g, ' ').trim());

  btn('labCopy').click(); await sleep(200);
  const data = JSON.parse(H.__copied);
  console.log(`✓ 复制的数据：认对 ${(data.acc * 100).toFixed(0)}%，休息时乱认 ${data.restFalse} 次/${data.restN} 段，自由活动认出 ${data.freeEv.length} 个，延迟中位数 ${data.delayMed}ms p95 ${data.delayP95}ms，共 ${data.trials.length} 条试次，带特征 ${data.trials.filter((t) => t.f).length} 条`);
  console.log('  休息时乱认：', JSON.stringify(data.restEv), '；各动作延迟中位数：', Object.entries(data.per).map(([k, v]) => `${k} ${v.delayMed ?? '—'}`).join('，'));
  // ---------- 原始数据：手机传回 → 保存文件 → 用 replay.js 回放，结果应和当时一致 ----------
  await until(() => btn('labRaw'), 15000, '原始数据传回、出现“保存原始数据文件”');
  btn('labRaw').click(); await sleep(100);
  if (!/^tg0-lab-\d{8}-\d{4}\.json$/.test(H.__download || '')) throw new Error('保存原始数据文件没触发下载：' + H.__download);
  const rawTxt = H.__tg0lab.rawFile();
  const rawJ = JSON.parse(rawTxt);
  const rawPath = path.join(require('os').tmpdir(), 'tg0-lab-raw-e2e.json');
  fs.writeFileSync(rawPath, rawTxt);
  const secs = (rawJ.samples[rawJ.samples.length - 1][0] - rawJ.samples[0][0]) / 1000;
  console.log(`✓ 原始数据：${rawJ.samples.length} 帧 / ${secs.toFixed(0)} 秒（约 ${Math.round(rawJ.samples.length / secs)} 帧/秒），文件 ${(rawTxt.length / 1024).toFixed(0)} KB，手机校准 ${JSON.stringify(rawJ.phone.cal)}`);
  const out = require('child_process').execFileSync(process.execPath, [path.join(D, 'test', 'replay.js'), rawPath], { encoding: 'utf8' });
  console.log('  ' + out.trim().split('\n').join('\n  '));
  const ag = out.match(/一致：(\d+)\/(\d+)/);
  if (!ag || +ag[1] / +ag[2] < 0.9) throw new Error('回放结果和实验室当时的判定差太多，回放不可信');
  const hist = JSON.parse(H.localStorage.getItem('tg0-lab'));
  console.log('✓ 历史记录存了', hist.length, '次');

  // ---------- 换回挥拍游戏，旧协议照常 ----------
  acts.length = 0;
  [...H.document.querySelectorAll('#tabs button')].find((b) => b.dataset.k === 'swing').click();
  await sleep(200);
  const G = H.__tg0;
  console.log('✓ 切回挥拍：实验室隐藏 =', lab().classList.contains('hide'), '，画布显示 =', !H.document.getElementById('cv')?.classList.contains('hide'));
  H.document.getElementById('go').click();
  await until(() => G.swing.state === 'play' || G.swing.state === 'count', 3000, '挥拍开局');
  let hits = 0;
  const aim = setInterval(() => {
    for (const b of G.swing.balls) {
      if (b._aim || b.state !== 'fly') continue;
      b._aim = true; hits++;
      const lead = b.tArr - performance.now() - 330;   // 场景开始到挥动最猛约 0.35–0.7 秒
      setTimeout(() => act(SIM.swingScene('R', who.style.R)), Math.max(0, lead));
    }
  }, 30);
  await sleep(12000); clearInterval(aim);
  await sleep(5000);   // 让排着队的挥动做完
  const swingActs = acts.filter((a) => a.type === 'swing').length;
  console.log(`✓ 切回挥拍后手机照常发动作：挥了 ${hits} 次，iPad 收到识别出的挥动 ${swingActs} 个，挥拍游戏得 ${G.players()[0].score} 分（只验证信号通路，计时没对准球，分数不代表准度）`);

  clearInterval(feeder);
  console.log(errors.length ? '✗ 页面报错：\n' + errors.slice(0, 15).join('\n') : '✓ 全程没有页面报错');
  const ok = data.acc >= 0.9 && !errors.length;
  console.log(ok ? '\n通过' : '\n没通过');
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('✗', e.message); console.error(errors.slice(0, 20).join('\n')); process.exit(1); });
