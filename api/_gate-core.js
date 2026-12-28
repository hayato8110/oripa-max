// 雷神GATE 抽選ロジック(サーバー専用)
// ファイル名の先頭が _ なので、Vercelでは公開APIにならない(関数の数に入らない。api/cluster.js から import されるだけ)
// 6列×5段の落ちもの。同じ絵が8個以上(場所は問わない)で消えて配当。消えたあとに上から落ちて、連鎖する。
// 倍率の宝珠(×2〜×500)は配当にならず、連鎖が終わったときに盤面の宝珠を全部足して、そのスピンの配当に掛ける。
// 1回の購入 = 10スピン。落雷の門(スキャッター)が4個以上でフリースピン10回。フリースピン中は、出た宝珠の倍率がたまり続ける。
import { webcrypto } from 'node:crypto';
import { UNITS } from './_gate-units.js';
const secureRnd = () => { const a = new Uint32Array(2); webcrypto.getRandomValues(a); return (a[0] * 2 ** 21 + (a[1] >>> 11)) / 2 ** 53; };

export const CFG = {
  COLS: 6, ROWS: 5, SPINS: 10, MINC: 8,
  FS: 10, FS_RETRIG: 5, FS_MAX: 30, SC_BASE: 4, SC_FREE: 3,
  // 絵(0..8)の出やすさ。0が一番配当の高い絵
  W: [3, 5, 7, 9, 11, 13, 15, 17, 20],
  P_SC: 0.016,           // 1マスがスキャッター(落雷の門)になる確率
  P_ORB: 0.014,          // 1マスが倍率の宝珠になる確率(通常)
  P_ORB_FREE: 0.018,     // 同(フリースピン中)
  // 宝珠の倍率と出やすさ
  ORBS: [[2, 42], [3, 26], [4, 15], [5, 8], [6, 4], [8, 2.2], [10, 1.2], [12, 0.8], [15, 0.5], [20, 0.3], [25, 0.15], [50, 0.07], [100, 0.03], [250, 0.015], [500, 0.008]],
  // 同じ絵の数 8-9 / 10-11 / 12以上 の配当(1スピンの基準額に対する倍率。payScaleで全体を調整)
  PAY: [
    [10, 25, 50], [2.5, 10, 25], [2, 5, 15], [1.5, 2, 12], [1, 1.5, 10],
    [0.8, 1.2, 8], [0.5, 1, 5], [0.4, 0.9, 4], [0.25, 0.75, 2],
  ],
};
const SC = 9, ORB0 = 1000;   // 盤面の値: 0..8=絵 / 9=スキャッター / 1000+倍率=宝珠
export const MIN_WIN = 100;
const bucket = n => n <= 9 ? 0 : n <= 11 ? 1 : 2;
const ORB_TW = CFG.ORBS.reduce((a, [, w]) => a + w, 0), SYM_TW = CFG.W.reduce((a, b) => a + b, 0);

// 1回の購入を最後まで進める。record=false のときは盤面を残さず、配当の素(unit=1あたり)だけ返す(試算表づくり用)
function runRound(rnd, unit, record) {
  const { COLS, ROWS, SPINS, MINC, FS, FS_RETRIG, FS_MAX, SC_BASE, SC_FREE } = CFG;
  const pickSym = () => { let x = rnd() * SYM_TW; for (let i = 0; i < CFG.W.length; i++) { x -= CFG.W[i]; if (x < 0) return i; } return CFG.W.length - 1; };
  const pickOrb = () => { let x = rnd() * ORB_TW; for (const [v, w] of CFG.ORBS) { x -= w; if (x < 0) return v; } return 2; };
  const newCell = free => { const x = rnd(); if (x < CFG.P_SC) return SC; if (x < CFG.P_SC + (free ? CFG.P_ORB_FREE : CFG.P_ORB)) return ORB0 + pickOrb(); return pickSym(); };
  const spins = [];
  let total = 0, gm = 0, baseDone = 0, freeLeft = 0, freeAll = 0, safety = 0;
  while ((baseDone < SPINS || freeLeft > 0) && safety++ < 80) {
    const free = freeLeft > 0;
    if (free) freeLeft--; else baseDone++;
    const g = Array.from({ length: ROWS }, () => Array.from({ length: COLS }, () => newCell(free)));
    const spin = record ? { type: free ? 'free' : 'base', grid: g.map(r => r.slice()), steps: [] } : null;
    let baseUnits = 0, basePay = 0, steps = 0;
    for (; steps < 60; steps++) {
      const cnt = Array(9).fill(0);
      for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) { const v = g[r][c]; if (v < 9) cnt[v]++; }
      const wins = [];
      for (let s = 0; s < 9; s++) if (cnt[s] >= MINC) wins.push(s);
      if (!wins.length) break;
      let stepUnits = 0; const clusters = [];
      for (const s of wins) {
        const u = CFG.PAY[s][bucket(cnt[s])]; stepUnits += u;
        if (record) { const cells = []; for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) if (g[r][c] === s) cells.push([r, c]); clusters.push({ s, cells, u }); }
      }
      baseUnits += stepUnits;
      // 消して、上から落として、新しい絵を足す
      const fill = [];
      for (let c = 0; c < COLS; c++) {
        const keep = []; for (let r = 0; r < ROWS; r++) { const v = g[r][c]; if (!(v < 9 && wins.includes(v))) keep.push(v); }
        const add = ROWS - keep.length, nw = Array.from({ length: add }, () => newCell(free));
        fill.push(nw);
        const col = nw.concat(keep); for (let r = 0; r < ROWS; r++) g[r][c] = col[r];
      }
      if (record) {
        const pay = Math.round(stepUnits * unit); basePay += pay;
        spin.steps.push({ clusters: clusters.map(cl => ({ s: cl.s, cells: cl.cells, pay: Math.round(cl.u * unit) })), pay, fill });
      }
    }
    // 盤面の宝珠・スキャッターを数える
    let orbSum = 0, scN = 0;
    for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) { const v = g[r][c]; if (v >= ORB0) orbSum += v - ORB0; else if (v === SC) scN++; }
    let mult;
    if (baseUnits > 0) gm += orbSum;   // 配当が出たスピンの宝珠だけ、合計の倍率に足す(最初のスピンから最後まで引き継ぐ)
    mult = (baseUnits > 0 && orbSum > 0) ? gm : 1;   // 倍率をかけるのは「配当が出て、かつ宝珠も出た」スピンだけ(引き継ぎ分だけではかからない)
    const win = record ? basePay * mult : baseUnits * mult;
    total += win;
    // スキャッター: 通常は4個以上でフリースピン開始 / フリースピン中は3個以上で追加
    let trig = 0;
    if (!free && scN >= SC_BASE) { trig = FS; freeLeft += FS; freeAll += FS; }
    else if (free && scN >= SC_FREE && freeAll < FS_MAX) { trig = Math.min(FS_RETRIG, FS_MAX - freeAll); freeLeft += trig; freeAll += trig; }
    if (record) { Object.assign(spin, { end: g.map(r => r.slice()), orbSum, sc: scN, mult, gm, base: basePay, win, trig }); spins.push(spin); }
  }
  return { spins, total };
}

// 上限を超える結果は払う額を切り下げず、引き直す(演出と払う額を必ず一致させる)
export function genRound(price, set, rnd = secureRnd) {
  const cap = Math.floor(set.maxWin * price), floor = Math.min(MIN_WIN, cap), unit = set.payScale * price;
  for (let i = 0; i < 300; i++) {
    const r = runRound(rnd, unit, true);
    if (r.total <= cap) {
      const t = Math.max(floor, r.total);
      return { spins: r.spins, total: t, floor: t > r.total ? t - r.total : 0 };
    }
  }
  return { spins: [], total: 0, failed: true };
}

// 配当の素(試算表づくり用)。1回の購入で、payScale=1・購入額=1のときの配当
export function sampleUnits(n, rnd = secureRnd) { const a = []; for (let i = 0; i < n; i++) a.push(runRound(rnd, 1, false).total); return a.sort((x, y) => x - y); }

// ===== 管理画面の設定 → 抽選に使う値 =====
export const GATE_PRICES_OK = p => Number.isFinite(p) && p >= 100 && p <= 1000000;
// 還元率(%)・最大獲得(購入額の何倍まで)・倍率(payScale)。payScale は管理画面で「還元率に合わせる」を押すと保存される(betRate に入る)
export function gateSettings(c) {
  c = c || {};
  const maxWin = Math.min(500, Math.max(2, Number(c.maxWin) || 50));
  const ps = Number(c.payScale) || Number(c.betRate);
  return { maxWin, payScale: ps > 0 && ps < 5 ? ps : null, rtp: Math.min(.999, Math.max(.5, (Number(c.rtp) || 90) / 100)) };
}
// 今の倍率で、還元率・当たりやすさがどうなるか(試算表から計算。一瞬で終わる)
// 上限(maxWin)を超える回は抽選時に引き直すので、その回は除いて数える。最低保証(100コイン)も入れる
export function evalGate(price, payScale, maxWin) {
  const cap = Math.floor(maxWin * price), floor = Math.min(MIN_WIN, cap), k = payScale * price;
  let n = 0, sum = 0, hit = 0, ge1 = 0, ge5 = 0, ge10 = 0, mx = 0;
  for (let i = 0; i < UNITS.length; i++) {
    const raw = UNITS[i] * k;
    if (raw > cap) break;               // UNITS は小さい順
    const t = Math.max(floor, Math.round(raw));
    n++; sum += t; if (t > floor) hit++; if (t >= price) ge1++; if (t >= price * 5) ge5++; if (t >= price * 10) ge10++; if (t > mx) mx = t;
  }
  if (!n) return { rtp: 0, hit: 0, ge1: 0, ge5: 0, ge10: 0, max: 0 };
  return { rtp: sum / n / price, hit: hit / n, ge1: ge1 / n, ge5: ge5 / n, ge10: ge10 / n, max: mx / price };
}
// 目標の還元率に合う倍率を探す(二分探索)
export function fitGate(price, rtp, maxWin) {
  let lo = 0.0005, hi = 2;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (evalGate(price, mid, maxWin).rtp < rtp) lo = mid; else hi = mid; }
  return Math.round(((lo + hi) / 2) * 1e5) / 1e5;
}
// 購入時: 設定から倍率を決めて抽選。倍率が保存されていなければ、還元率から求める
export function gateRound(price, config, capX = null) {
  const s = gateSettings(config);
  const payScale = s.payScale || fitGate(price, s.rtp, s.maxWin);
  const maxWin = capX !== null && Number.isFinite(capX) ? Math.max(0.1, Math.min(s.maxWin, capX)) : s.maxWin;   // 回収上限: 倍率が上限を超える回は引き直す
  const round = genRound(price, { payScale, maxWin });
  return { round, payScale, maxWin };
}
// 検証用に保存する軽い記録(盤面は含めない)
export function compactRound(r) {
  return { total: r.total, floor: r.floor || 0, spins: r.spins.map(sp => ({ t: sp.type, win: sp.win, mult: sp.mult, base: sp.base, sc: sp.sc, orb: sp.orbSum, steps: sp.steps.map(st => st.pay) })) };
}
