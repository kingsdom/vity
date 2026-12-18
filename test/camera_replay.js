// 用真实模型输出的关键点回放 camera.js 的判定逻辑（摄像头和模型推理换成回放数据，其他代码原样运行）
const fs = require('fs'), path = require('path');
const { JSDOM, VirtualConsole } = require('jsdom');
const D = process.argv[2];
const frames = JSON.parse(fs.readFileSync(path.join(__dirname, 'frames.json'), 'utf8'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 合成一次挥拍：静止全身数据的第 20–25 帧，右手腕相对身体快速划出一段弧（约每秒 12 个肩宽）
const swing = JSON.parse(JSON.stringify(frames.still_full));
{ const f0 = swing[0].poses[0]; const sw = Math.hypot((f0[11].x - f0[12].x) * swing[0].w, (f0[11].y - f0[12].y) * swing[0].h) / swing[0].w;
  for (let i = 20; i < 26; i++) { const k = i - 20; swing[i].poses[0][16].x += sw * 0.4 * (k + 1); swing[i].poses[0][16].y -= sw * 0.15 * (k + 1); } }
const scenes = { '全身静止': frames.still_full, '全身整体横移（手臂不动）': frames.moving_full, '半身入镜静止': frames.still_half, '全身 + 一次快速挥手': swing };

(async () => {
  const errors = [];
  const results = {};
  for (const [name, seq] of Object.entries(scenes)) {
    const vc = new VirtualConsole(); vc.on('jsdomError', (e) => errors.push(name + ': ' + e.message));
    const src = fs.readFileSync(path.join(D, 'js/camera.js'), 'utf8').replace(/^import .*$/m, '');
    const html = fs.readFileSync(path.join(D, 'camera.html'), 'utf8').replace('<script type="module" src="js/camera.js"></script>', '');
    const dom = new JSDOM(html, { runScripts: 'dangerously', pretendToBeVisual: true, virtualConsole: vc });
    const w = dom.window; let cur = { landmarks: [] }, nextCb = null;
    const noop = new Proxy(function () {}, { get: () => noop, apply: () => noop, set: () => true });
    w.HTMLCanvasElement.prototype.getContext = () => noop;
    w.ResizeObserver = class { observe() {} };
    w.navigator.mediaDevices = { getUserMedia: async () => ({}) };
    const vid = w.document.getElementById('vid');
    Object.defineProperty(vid, 'videoWidth', { get: () => seq[0].w }); Object.defineProperty(vid, 'videoHeight', { get: () => seq[0].h });
    vid.play = async () => {}; vid.requestVideoFrameCallback = (cb) => { nextCb = cb; };
    w.FilesetResolver = { forVisionTasks: async () => ({}) };
    w.PoseLandmarker = { POSE_CONNECTIONS: [{ start: 11, end: 12 }], createFromOptions: async () => ({ detectForVideo: () => cur }) };
    w.eval(src.replace(/import\.meta\.url/g, "'file:///x/js/camera.js'") + ';window.__t = () => ({ swings, lanes });');
    w.document.getElementById('start').click();
    for (let i = 0; i < 50 && !nextCb; i++) await sleep(10);
    [...w.document.querySelectorAll('#tabs button')].find((b) => b.dataset.k === 'latency').click();
    for (const f of seq) { cur = { landmarks: f.poses }; const cb = nextCb; nextCb = null; if (cb) cb(0); await sleep(33); }
    { const t = w.__t(); results[name] = { 挥拍次数: t.swings, 判为全身入镜: t.lanes.some((l) => l.full) }; }
    w.close();
  }
  console.table(results);
  console.log(errors.length ? errors.slice(0, 5) : '没有页面报错');
})();
