// 端到端验证：真 PeerJS 信令服务器（本机）+ 真 WebRTC（libwebrtc）+ jsdom 里跑 host.html / pad.html 原样代码
const path = require('path');
const { JSDOM, ResourceLoader, VirtualConsole } = require('jsdom');
const wrtc = require('@roamhq/wrtc');
const { PeerServer } = require('peer');
const D = process.argv[2];
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = [];

function page(file, query, name) {
  const vc = new VirtualConsole();
  vc.on('jsdomError', (e) => errors.push(`[${name}] ${e.message}`));
  vc.on('error', (...a) => errors.push(`[${name}] console.error ${a.join(' ')}`));
  const dom = new JSDOM(require('fs').readFileSync(path.join(D, file), 'utf8'), {
    url: 'file://' + path.join(D, file) + (query || ''),
    runScripts: 'dangerously', resources: new ResourceLoader({ userAgent: UA }), pretendToBeVisual: true, virtualConsole: vc,
    beforeParse(w) {
      // 每个页面一个子类，避免两个页面的 adapter 补丁叠在同一个原型上；ICE 事件换成可改属性的普通对象（adapter 会重定义 candidate）
      class PC extends wrtc.RTCPeerConnection { dispatchEvent(ev) { if (ev && ev.type === 'icecandidate') ev = { type: 'icecandidate', candidate: ev.candidate, target: this }; return super.dispatchEvent(ev); } }
      Object.assign(w, { RTCPeerConnection: PC, RTCSessionDescription: wrtc.RTCSessionDescription, RTCIceCandidate: wrtc.RTCIceCandidate });
      w.fetch = (...a) => fetch(...a); w.TextEncoder = TextEncoder; const _ls = {}; Object.defineProperty(w, 'localStorage', { configurable: true, value: { getItem: (k) => (k in _ls ? _ls[k] : null), setItem: (k, v) => { _ls[k] = String(v); }, removeItem: (k) => { delete _ls[k]; } } }); w.TextDecoder = TextDecoder; Object.defineProperty(w, 'isSecureContext', { value: true, configurable: true });
      w.ResizeObserver = class { constructor(f) { this.f = f; } observe() { setTimeout(() => this.f([]), 0); } disconnect() {} };
      const noop = new Proxy(function () {}, { get: (t, k) => (k === 'measureText' ? () => ({ width: 10 }) : noop), apply: () => noop, set: () => true });
      w.HTMLCanvasElement.prototype.getContext = () => noop;
      w.AudioContext = class { constructor() { this.currentTime = 0; this.destination = {}; } resume() {} createOscillator() { return { frequency: {}, connect: (x) => x, start() {}, stop() {} }; } createGain() { const g = { gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }, connect: (x) => x }; return g; } };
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
const until = async (f, ms, what) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { if (f()) return true; } catch (_) {} await sleep(50); } throw new Error('超时：' + what); };
const text = (w, id) => (w.document.getElementById(id) || { textContent: '' }).textContent.replace(/\s+/g, ' ').trim();
const html = (w, id) => (w.document.getElementById(id) || { innerHTML: '' }).innerHTML.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
const tab = (w, k) => [...w.document.querySelectorAll('#tabs button,[data-k]')].find((b) => b.dataset.k === k).click();

(async () => {
  const server = PeerServer({ port: 9000, path: '/', host: '127.0.0.1' });
  await sleep(500);
  const H = page('host.html', '', 'iPad');
  await until(() => H.document.readyState === 'complete' && H.Peer, 5000, 'host 页面加载');
  H.document.getElementById('create').click();
  await until(() => /\d{4}/.test(text(H, 'codeTxt')), 8000, '创建房间');
  const code = text(H, 'codeTxt');
  console.log('✓ 房间已创建，房间码', code, '二维码链接', text(H, 'padUrl').replace(/^.*motion-phase0\//, ''));

  const pads = [];
  for (let k = 0; k < 2; k++) {
    const P = page('pad.html', '?r=' + code, '手机' + (k + 1));
    await until(() => P.document.readyState === 'complete' && P.Peer, 5000, 'pad 加载');
    if (k === 0) P.document.getElementById('nick').value = '小明';   // 手机 1 填名字，手机 2 不填
    P.document.getElementById('start').click();
    pads.push(P);
  }
  await until(() => /小明/.test(html(H, 'players')) && /蓝队/.test(html(H, 'players')), 15000, '两台手机连上');
  console.log('✓ 两台手机经真实 WebRTC 连上：', html(H, 'players'));
  await sleep(2500);
  tab(H, 'latency'); await sleep(300);
  const motion = (P, a, r) => { const e = new P.Event('devicemotion'); e.acceleration = { x: a, y: 0, z: 0 }; e.rotationRate = { alpha: r, beta: 0, gamma: 0 }; P.dispatchEvent(e); };
  // 60Hz 传感器流 + 每 500ms 一次猛动
  let stop = false;
  const feed = (fn) => { (async () => { let t = 0; while (!stop) { pads.forEach((P, i) => fn(P, i, t)); t += 16.7; await sleep(16); } })(); };
  feed((P, i, t) => motion(P, (t % 500) < 17 ? 9 : 0.2, 0));
  await sleep(4000); stop = true; await sleep(300);
  console.log('✓ 延迟页（手机1）：', html(H, 'tb0').slice(0, 330));
  console.log('  延迟页（手机2）：', html(H, 'tb1').slice(0, 120));
  console.log('  手机1 状态：', text(pads[0], 'stats') || html(pads[0], 'info') || '(无)');

  // ===== 挥拍：选“简单”，手机 1 照着球到达时刻挥（应打出完美和连击），手机 2 乱挥 =====
  const G = H.__tg0;
  tab(H, 'swing'); await sleep(300);
  [...H.document.querySelectorAll('#lvl button')].find((b) => b.dataset.v === '简单').click();
  await sleep(100);
  H.document.getElementById('go').click();
  const seen1 = new Set(), seen2 = new Set();
  const watch = setInterval(() => { seen1.add(text(pads[0], 'hint2')); seen2.add(text(pads[1], 'hint2')); }, 40);
  await until(() => G.swing.state === 'count', 2000, '开局倒数');
  console.log('✓ 开局有 3 秒倒数，难度', G.swing.level, '，每人', G.swing.lv.balls, '球');
  stop = false;
  feed((P, i, t) => motion(P, 0.3, i === 1 && ((t + 300) % 900) < 17 ? 520 : 20));
  const aim = setInterval(() => {
    for (const b of G.swing.balls) {
      if (b._aim || b.state !== 'fly' || b.p.i !== 0) continue;
      b._aim = true;
      setTimeout(() => motion(pads[0], 0.3, 520), Math.max(0, b.tArr - H.performance.now() - 4));
    }
  }, 30);
  await until(() => G.swing.state === 'done', 90000, '挥拍一局结束');
  stop = true; clearInterval(aim); clearInterval(watch);
  const ps = G.players();
  const golds = ps[0].served;
  console.log(`✓ 挥拍结束：${html(H, 'overlay').slice(0, 200)}`);
  console.log(`  小明 ${ps[0].score} 分，完美 ${ps[0].perfect}，最高连击 ${ps[0].maxCombo}；蓝队 ${ps[1].score} 分，最高连击 ${ps[1].maxCombo}`);
  console.log('  手机 1 上出现过的提示：', [...seen1].filter(Boolean).slice(0, 8).join(' | '));
  console.log('  手机 2 上出现过的提示：', [...seen2].filter(Boolean).slice(0, 6).join(' | '));
  const okSwing = /小明 赢了/.test(html(H, 'overlay')) && /新纪录/.test(html(H, 'overlay')) && ps[0].maxCombo >= 10 && [...seen1].some((x) => /完美/.test(x));
  console.log(okSwing ? '✓ 冠军、新纪录、连击 ×3、手机即时判定都对' : '✗ 挥拍结果不对');
  await until(() => !pads[0].document.getElementById('rate').classList.contains('hide'), 3000, '手机弹出评分');
  console.log('✓ 手机 1 结算页：', html(pads[0], 'rateRes'), '｜手机 2：', html(pads[1], 'rateRes'));
  pads[0].document.querySelector('#rate [data-v="5"], #rateBtns button:last-of-type').click();
  pads[1].document.getElementById('rateSkip').click();
  await sleep(600);
  const log = JSON.parse(H.localStorage.getItem('tg0-log'));
  console.log('✓ 记录：', log.map((r) => [r.game, r.name, r.result, '偏差', r.offset, '按收到', r.raw, '单程', r.oneWay, r.path, '往返', r.rtt, '评分', r.rate].join(' ')).join('\n   '));

  // ===== 加 40–80ms 网络延迟，A2 补偿是否把判定拉回来（两人都乱挥，只看偏差） =====
  pads.forEach((P) => P.eval("{ const orig = NET.send; NET.send = (l, a) => { if (a[0] === 3) return orig(l, a); setTimeout(() => orig(l, a), 40 + Math.random() * 40); return 'fast'; }; }"));
  await sleep(3000);
  H.document.getElementById('go').click();
  stop = false; feed((P, i, t) => motion(P, 0.3, ((t + i * 300) % 900) < 17 ? 520 : 20));
  await until(() => JSON.parse(H.localStorage.getItem('tg0-log')).length >= 4, 90000, '加延迟后的挥拍局'); stop = true;
  const l2 = JSON.parse(H.localStorage.getItem('tg0-log')).slice(-2);
  console.log('✓ 加 40–80ms 延迟后（补偿开）：', l2.map((r) => `${r.name} 判定偏差 ${r.offset}ms，按收到时刻 ${r.raw}ms，差 ${r.raw - r.offset}ms，事件单程 ${r.oneWay}ms`).join('；'));
  console.log('  第二局结算（应有本次战绩）：', html(H, 'overlay').slice(0, 220));
  pads.forEach((P) => P.document.getElementById('rateSkip').click());

  // ===== 摇晃竞速：短程；手机 2 倒数时猛摇（抢跑），之后两人摇得一样猛，手机 1 应该赢 =====
  tab(H, 'race'); await sleep(300);
  [...H.document.querySelectorAll('#dist button')].find((b) => b.dataset.v === '短程').click(); await sleep(100);
  H.document.getElementById('go').click();
  const rs2 = new Set(); const w2 = setInterval(() => rs2.add(text(pads[1], 'hint2') + ' ' + text(pads[1], 'sub2')), 40);
  stop = false; feed((P, i) => motion(P, G.race.state === 'count' ? (i ? 14 : 0.3) : 12, 0));
  await until(() => G.race.state === 'done', 90000, '竞速结束'); stop = true; clearInterval(w2);
  const rp = G.players();
  console.log('✓ 竞速结束：', html(H, 'overlay').slice(0, 220));
  console.log('  手机 2 上出现过：', [...rs2].filter((x) => x.trim()).slice(0, 6).join(' | '));
  const okRace = rp[1].falseStart && !rp[0].falseStart && rp[0].finish < rp[1].finish && /小明 赢了/.test(html(H, 'overlay')) && [...rs2].some((x) => /抢跑/.test(x));
  console.log(okRace ? `✓ 抢跑判定和惩罚生效：小明 ${(rp[0].finish / 1000).toFixed(2)} 秒，蓝队 ${(rp[1].finish / 1000).toFixed(2)} 秒（晚 ${((rp[1].finish - rp[0].finish) / 1000).toFixed(2)} 秒）` : '✗ 抢跑不对');
  pads.forEach((P) => P.document.getElementById('rateSkip').click());

  // ===== 记录页：历史最佳 =====
  tab(H, 'log'); await sleep(200);
  console.log('✓ 记录页历史最佳：', html(H, 'log').match(/历史最佳.*?清空最佳纪录/)?.[0] || '（没有）');
  tab(H, 'race'); await sleep(200);

  // 掉线：关掉手机 2
  pads[1].eval('NET.send = () => null'); const tLock = Date.now(); await until(() => !/蓝队/.test(html(H, 'players')), 15000, '手机 2 锁屏后被移除'); console.log('  （手机 2 停止发包后', ((Date.now() - tLock) / 1000).toFixed(1), '秒被移除）');
  console.log('✓ 手机 2 模拟锁屏（不再发任何包）后 iPad 自动移除');
  // iPad 消失：手机应提示收不到信号
  H.close(); await sleep(4500);
  console.log('✓ iPad 关掉后手机 1 显示：', text(pads[0], 'net'));
  console.log(errors.length ? '页面报错：\n' + errors.slice(0, 15).join('\n') : '✓ 全程没有页面报错');
  process.exit(0);
})().catch((e) => { console.error('✗', e.message); console.error(errors.slice(0, 20).join('\n')); process.exit(1); });
