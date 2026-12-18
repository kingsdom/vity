// 回放动作实验室的原始数据文件：把真机录下的传感器读数重新喂给 js/motion.js，按当时的提示时间段统计认对率。
// 改了识别代码或阈值后，用同一份真人数据马上看效果，不用每次都让人拿手机重测。
// 用法：node replay.js 文件.json [--map spec|legacy] [--cal 重新按文件里的校准]
//   --map  强行用某种转速轴读法（默认用文件里手机当时的校准）
// 输出：每种动作认对多少、认错成什么，休息时乱认几次，自由活动乱认几次；以及和当时实验室结果一致的比例（检查回放是否可信）。
'use strict';
const fs = require('fs');
const path = require('path');
const Motion = require(path.join(__dirname, '..', 'js', 'motion.js'));

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
if (!file) { console.error('用法：node replay.js 文件.json [--map spec|legacy]'); process.exit(2); }
const mapArg = args.includes('--map') ? args[args.indexOf('--map') + 1] : null;
const J = JSON.parse(fs.readFileSync(file, 'utf8'));
if (J.kind !== 'tg0-lab-raw') { console.error('不是实验室原始数据文件'); process.exit(2); }
const res = J.res, ph = J.phone;
const cal = Object.assign({}, ph.cal || {});
if (mapArg) cal.map = mapArg;
// 12 月 19 日前录的文件里是旧格式校准（没记四种挥法的样子）：照样回放，挥的方向按后备规则（上下/左右要一方明显占优）认
if (!Motion.Recognizer.validCal(cal, true)) { console.error('文件里的校准无效：', JSON.stringify(ph.cal)); process.exit(2); }
const off = res.off || 0; // 手机时钟 = iPad 时钟 + off

const ev = [];
let nowT = 0; // 发出动作时的时刻（和实验室按“收到时刻”归段一致；静止的 t 是开始静止的时刻，要等 0.7 秒才发出）
const rec = new Motion.Recognizer({ cal, calLoose: true, onAction: (a) => ev.push(Object.assign({}, a, { at: nowT })) });
const v = (x, y, z, k) => (x == null ? null : { x: x / k, y: y / k, z: z / k });
for (const s of J.samples) {
  nowT = ph.t0 + s[0];
  rec.feed({ t: ph.t0 + s[0], acc: v(s[1], s[2], s[3], 100), aig: v(s[4], s[5], s[6], 100) || { x: 0, y: 0, z: 0 }, rot: { alpha: s[7] / 10, beta: s[8] / 10, gamma: s[9] / 10 } });
}
const NAME = (a) => (a ? Motion.label(a) : '没认出');
const match = (k, a) => { const [type, dir] = k.split('·'); return a.type === type && (type !== 'swing' || a.dir === dir); };
const inW = (t, a, b) => t >= a + off && t < b + off;

const per = {}; let restN = 0, restFalse = 0, agree = 0, cmp = 0;
for (const tr of res.trials) {
  if (!tr.w) continue;
  const [w0, w1, w2] = tr.w;
  restN++;
  if (ev.some((a) => a.type !== 'still' && inW(a.at, w0, w1))) restFalse++;
  if (tr.k === 'tilt') continue;
  const got = ev.filter((a) => inW(a.at, w1, w2 + 1) && (tr.k === 'still') === (a.type === 'still'));
  const first = got[0];
  const ok = !!first && match(tr.k, first) && got.length === 1;
  const s = (per[tr.k] = per[tr.k] || { n: 0, ok: 0, got: {} });
  s.n++; if (ok) s.ok++;
  else { const g = NAME(first) + (got.length > 1 ? '（多认出 ' + (got.length - 1) + ' 个）' : ''); s.got[g] = (s.got[g] || 0) + 1; }
  cmp++; if (ok === tr.ok) agree++;
}
let free = null;
if (res.freeW) free = ev.filter((a) => a.type !== 'still' && inW(a.at, res.freeW[1], res.freeW[2])).map(NAME);
const disc = Object.values(per).reduce((x, s) => [x[0] + s.ok, x[1] + s.n], [0, 0]);
console.log(`回放 ${path.basename(file)}：${J.samples.length} 帧，${((J.samples[J.samples.length - 1][0] - J.samples[0][0]) / 1000).toFixed(0)} 秒，校准 ${JSON.stringify(cal)}`);
for (const [k, s] of Object.entries(per)) console.log(`  ${k.padEnd(8)} ${s.ok}/${s.n}  ${Object.entries(s.got).map(([g, n]) => g + ' ' + n).join('，')}`);
console.log(`  合计认对 ${disc[1] ? Math.round(100 * disc[0] / disc[1]) : '—'}%；休息时乱认 ${restFalse}/${restN} 段${free ? `；自由活动 ${free.length} 个（${free.join('、')}）` : ''}`);
console.log(`  和当时实验室判定一致：${agree}/${cmp}${mapArg || JSON.stringify(cal) !== JSON.stringify(ph.cal) ? '（换了校准，不一致是正常的）' : ''}`);
module.exports = { per, restFalse, restN, free, agree, cmp };
