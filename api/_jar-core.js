// JamJamFruit 抽選(サーバー専用)。ファイル名の先頭が _ なので、Vercelでは公開APIにならない(関数の数に入らない)
import { webcrypto } from 'node:crypto';
import { UNITS } from './_jar-units.js';
import { genRound as genRoundE, MIN_WIN } from './_jar-engine.js';
export { CFG } from './_jar-engine.js';
const secureRnd = () => { const a = new Uint32Array(2); webcrypto.getRandomValues(a); return (a[0] * 2 ** 21 + (a[1] >>> 11)) / 2 ** 53; };

export const JAR_PRICES_OK = p => Number.isFinite(p) && p >= 100 && p <= 1000000;
// 還元率(%)・最大獲得(購入額の何倍まで)・倍率(payScale)。payScale は管理画面で「還元率に合わせる」を押すと保存される
export function jarSettings(c) {
  c = c || {};
  const maxWin = Math.min(500, Math.max(2, Number(c.maxWin) || 20));
  const ps = Number(c.payScale) || Number(c.betRate);   // 管理画面は「自動調整値」を betRate に保存する
  return { maxWin, payScale: ps > 0 && ps < 1 ? ps : null, rtp: Math.min(.999, Math.max(.5, (Number(c.rtp) || 90) / 100)) };
}
// 今の倍率で、還元率・当たりやすさがどうなるか(12万回分の表から計算。一瞬で終わる)
// 上限(maxWin)を超える回は抽選時に引き直すので、その回は除いて数える。最低保証(100コイン)も入れる
export function evalJar(price, payScale, maxWin) {
  const cap = Math.floor(maxWin * price), floor = Math.min(MIN_WIN, cap), unit = payScale * price;
  let n = 0, sum = 0, hit = 0, ge1 = 0, ge5 = 0, ge10 = 0, mx = 0;
  for (let i = 0; i < UNITS.length; i++) {
    const raw = UNITS[i] * unit;
    if (raw >= cap) break;               // UNITS は小さい順
    const t = Math.max(floor, Math.round(raw));
    n++; sum += t; if (t > floor) hit++; if (t >= price) ge1++; if (t >= price * 5) ge5++; if (t >= price * 10) ge10++; if (t > mx) mx = t;
  }
  if (!n) return { rtp: 0, hit: 0, ge1: 0, ge5: 0, ge10: 0, max: 0 };
  return { rtp: sum / n / price, hit: hit / n, ge1: ge1 / n, ge5: ge5 / n, ge10: ge10 / n, max: mx / price };
}
// 目標の還元率に合う倍率を探す(二分探索)
export function fitJar(price, rtp, maxWin) {
  let lo = 0.0000001, hi = 0.5;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (evalJar(price, mid, maxWin).rtp < rtp) lo = mid; else hi = mid; }
  return Math.round(((lo + hi) / 2) * 1e7) / 1e7;
}
// 購入時: 設定から倍率を決めて抽選。倍率が保存されていなければ、還元率から求める
export function jarRound(price, config, capX = null) {
  const s = jarSettings(config);
  const payScale = s.payScale || fitJar(price, s.rtp, s.maxWin);
  const maxWin = capX !== null && Number.isFinite(capX) ? Math.max(0.1, Math.min(s.maxWin, capX)) : s.maxWin;   // 回収上限: 倍率が上限を超える回は引き直す
  const round = genRoundE(price, { payScale, maxWin }, secureRnd);
  return { round, payScale, maxWin };
}
// 検証用に保存する軽い記録(盤面は含めない)
export function compactRound(r) {
  return { total: r.total, spins: r.spins.map(sp => ({ free: !!sp.free, win: sp.win, steps: sp.steps.map(st => ({ chain: st.chain, pay: st.pay, n: (st.clusters || []).map(c => c.cells.length), mult: (st.clusters || []).map(c => c.mult), rainbow: st.rainbow ? st.rainbow.n : undefined })) })) };
}
