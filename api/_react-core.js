// REACT MAX 抽選ロジック(サーバー専用)
// ファイル名の先頭が _ なので、Vercelでは公開APIにならない(関数の数に入らない。api/cluster.js から import されるだけ)
import { webcrypto } from 'node:crypto';
import { UNITS } from './_react-units.js';
const secureRnd = () => { const a = new Uint32Array(2); webcrypto.getRandomValues(a); return (a[0] * 2 ** 21 + (a[1] >>> 11)) / 2 ** 53; };
// REACT MAX 抽選エンジン v2(サーバーで動かす想定。ブラウザ/Nodeどちらでも動く)
// 7x7の落ちもの。同じ絵が縦横に5つ以上つながると消えて配当(連鎖あり)。1回の購入 = 6スピンを自動で進行。
// ・2x2に同じ絵が並ぶと「ジャイアント」に合体(ワイルド扱い、それを含む配当が2倍)
// ・11個以上消すと電気ワイルドが最大3個出現
// ・25個消すごとにクォンタムチャージ: 切断/破壊/破裂/変換のどれか。5回たまると「ガーガートゥーン」(3x3→2x2→1x1のワイルド)
export const CFG = {
  N: 7, MINC: 5, SPINS: 6, CHARGE: 25, GAUGES: 5, CLUMP: 0.22, INSTAB: 0.15, CUTW: 0.12,
  W: [18, 18, 14, 14, 11, 10, 8, 7],   // 絵(0..7)の出やすさ。0〜3は目が1つの低配当
  // つながった数 5,6,7,8,9,10-11,12-14,15+ の配当(購入額に対する倍率の基準値。payScaleで全体を調整)
  PAY: [
    [.1, .15, .2, .3, .6, .8, 1, 3], [.1, .15, .2, .3, .6, .8, 1, 3],
    [.15, .2, .4, .6, .8, 1, 3, 10], [.15, .2, .4, .6, .8, 1, 3, 10],
    [.3, .4, .6, .8, 1, 2, 10, 25], [.6, .8, 1, 1.5, 2, 4, 25, 150],
    [.8, 1, 2, 3, 4, 10, 25, 300], [1, 2, 3, 5, 8, 20, 50, 750],
  ],
};
const WILD = 8, GIANT = 9, GWILD = 10;
export const MIN_WIN = 100;
const bucket = n => n <= 9 ? n - 5 : n <= 11 ? 5 : n <= 14 ? 6 : 7;

function genRoundOnce(price, set, rnd) {
  const { N, MINC, SPINS, CHARGE, GAUGES, W, PAY } = CFG;
  const cap = Math.floor(set.maxWin * price), floor = Math.min(MIN_WIN, cap);
  const tw = W.reduce((a, b) => a + b, 0);
  let nid = 1;
  const pick = () => { let x = rnd() * tw; for (let i = 0; i < W.length; i++) { x -= W[i]; if (x < 0) return i; } return 0; };
  const mk = s => ({ id: nid++, s, o: s });
  const snap = g => g.map(row => row.map(x => ({ id: x.id, s: x.s, o: x.o, gid: x.gid, tl: x.tl })));
  const nb = (r, c) => [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]].filter(([a, b]) => a >= 0 && b >= 0 && a < N && b < N);
  const rc = () => [Math.floor(rnd() * N), Math.floor(rnd() * N)];
  const unit = set.payScale * price;
  let total = 0, charge = 0, segs = 0, capped = false, gstage = 0;
  const queue = [], TYPES = ['alter', 'implode', 'cut', 'destroy'];
  const spins = [];
  for (let sp = 0; sp < SPINS && !capped; sp++) {
    let g = Array.from({ length: N }, () => Array(N).fill(null));
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
      let s = pick();
      if (rnd() < CFG.CLUMP) { const o = []; if (r) o.push(g[r - 1][c].s); if (c) o.push(g[r][c - 1].s); if (o.length) s = o[Math.floor(rnd() * o.length)]; }
      g[r][c] = mk(s);
    }
    const fluct = Math.floor(rnd() * 4);   // 揺らぎ: このスピンで光る低配当の絵
    const spin = { grid: snap(g), fluct, steps: [], win: 0 };
    let chain = 0;
    const litOf = () => { const a = Array(GAUGES).fill(null); queue.forEach(q => { a[q.slot] = q.t; }); return a; };
    // 消えたマスを詰める。ジャイアント(2x2)は1つの塊として落ちる
    const settle = (rm) => {
      rm.forEach(k => { g[Math.floor(k / N)][k % N] = null; });
      let moved = true;
      while (moved) {
        moved = false;
        for (let r = N - 1; r >= 0; r--) for (let c = 0; c < N; c++) {
          const x = g[r][c]; if (!x) continue;
          if (x.gid) {
            if (!x.tl) continue;
            if (r + 2 < N && c + 1 < N && !g[r + 2][c] && !g[r + 2][c + 1]) {
              g[r + 2][c] = g[r + 1][c]; g[r + 2][c + 1] = g[r + 1][c + 1];
              g[r + 1][c] = g[r][c]; g[r + 1][c + 1] = g[r][c + 1]; g[r][c] = null; g[r][c + 1] = null; moved = true;
            }
          } else if (r + 1 < N && !g[r + 1][c]) { g[r + 1][c] = x; g[r][c] = null; moved = true; }
        }
      }
      for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (!g[r][c]) g[r][c] = mk(pick());
    };
    const toWild = (r, c, conv, k = WILD) => { if (g[r][c].s < WILD) { g[r][c].s = k; conv.push(g[r][c].id); return true; } return false; };
    const runFeature = (type) => {
      const conv = [], destroy = [], alter = [], blocks = [];
      if (type === 'garg') {
        const r0 = Math.floor(rnd() * (N - 2)), c0 = Math.floor(rnd() * (N - 2));
        for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) toWild(r0 + a, c0 + b, conv, GWILD);
        blocks.push({ r: r0, c: c0, n: 3 }); gstage = 2;
      } else if (type === 'cut') {
        const m = (N - 1) / 2, ns = Math.floor(rnd() * 8);
        for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
          if (r === m && c === m) toWild(r, c, conv);
          else if (r === c || r + c === N - 1) { if (g[r][c].s < WILD) { if (rnd() < CFG.CUTW) toWild(r, c, conv); else { g[r][c].s = ns; g[r][c].o = ns; alter.push({ id: g[r][c].id, s: ns }); } } }
        }
      } else if (type === 'destroy') {
        for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (g[r][c].s <= 3) destroy.push(g[r][c].id);
      } else if (type === 'implode') {
        const n = 3 + Math.floor(rnd() * 4), ws = []; for (let i = 0; i < n; i++) ws.push(rc());
        const ds = new Set(); ws.forEach(([r, c]) => { toWild(r, c, conv); nb(r, c).forEach(([a, b]) => { if (g[a][b].s < WILD) ds.add(a * N + b); }); });
        ws.forEach(([r, c]) => ds.delete(r * N + c)); ds.forEach(k2 => { const a = Math.floor(k2 / N), b = k2 % N; if (g[a][b].s < WILD) destroy.push(g[a][b].id); });
      } else {
        const t = Math.floor(rnd() * 4); let ns = Math.floor(rnd() * 7); if (ns >= t) ns++;
        for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (g[r][c].s === t) { g[r][c].s = ns; g[r][c].o = ns; alter.push({ id: g[r][c].id, s: ns }); }
      }
      if (destroy.length) {
        const ds = new Set(destroy), rm2 = new Set();
        for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (ds.has(g[r][c].id)) rm2.add(r * N + c);
        settle(rm2);
      }
      return { type, ids: conv, destroy, alter, blocks };
    };
    for (let guard = 0; guard < 400; guard++) {
      const merge = [], used = new Set();
      for (let r = 0; r < N - 1; r++) for (let c = 0; c < N - 1; c++) {
        const t = g[r][c].s; if (t > 7) continue;
        const q = [[r, c], [r + 1, c], [r, c + 1], [r + 1, c + 1]];
        if (q.every(([a, b]) => g[a][b].s === t && !used.has(a * N + b))) {
          const gid = nid++;
          q.forEach(([a, b], i) => { used.add(a * N + b); const x = g[a][b]; x.s = GIANT; x.o = t; x.gid = gid; x.tl = i === 0; });
          merge.push({ s: t, ids: q.map(([a, b]) => g[a][b].id) });
        }
      }
      const clusters = [], eff = x => (x.s === GIANT ? x.o : x.s), isW = x => x.s === WILD || x.s === GWILD;
      for (let t = 0; t < 8; t++) {
        const seen = new Set();
        for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
          if (eff(g[r][c]) !== t || seen.has(r * N + c)) continue;
          const q = [[r, c]], cells = [], loc = new Set([r * N + c]);
          while (q.length) {
            const [a, b] = q.pop(); cells.push([a, b]);
            for (const [x, y] of nb(a, b)) { const k = x * N + y; if (loc.has(k)) continue; if (eff(g[x][y]) === t || isW(g[x][y])) { loc.add(k); q.push([x, y]); } }
          }
          cells.forEach(([a, b]) => { if (eff(g[a][b]) === t) seen.add(a * N + b); });
          if (cells.length >= MINC) clusters.push({ s: t, cells });
        }
      }
      if (!clusters.length) {
        const quiet = { chain, pay: 0, clusters: [], removed: [], merge };
        let acted = false;
        if (guard === 0 && !merge.length && rnd() < CFG.INSTAB) {   // 不安定: 最初が外れのとき、ワイルドが4〜8個
          const n = 4 + Math.floor(rnd() * 5), ids = [];
          for (let i = 0, t = 0; i < n && t < 200; t++) { const [r, c] = rc(); if (toWild(r, c, ids)) i++; }
          quiet.ability = { type: 'instab', ids, destroy: [], alter: [], blocks: [] }; acted = true;
        } else if (gstage > 0) {
          const ids = [], blocks = [];
          if (gstage === 2) { for (let k = 0, tr = 0; k < 2; tr++) { const r0 = Math.floor(rnd() * (N - 1)), c0 = Math.floor(rnd() * (N - 1)); if (tr < 200 && blocks.some(o => Math.abs(o.r - r0) < 2 && Math.abs(o.c - c0) < 2)) continue; k++; blocks.push({ r: r0, c: c0, n: 2 }); for (let a = 0; a < 2; a++) for (let b = 0; b < 2; b++) toWild(r0 + a, c0 + b, ids, GWILD); } }   // 2体は重ならない位置に
          else { for (let k = 0, tr = 0; k < 9 && tr < 500; tr++) { const [r, c] = rc(); if (!toWild(r, c, ids, GWILD)) continue; blocks.push({ r, c, n: 1 }); k++; } }
          gstage--;
          quiet.ability = { type: 'gsplit', ids, destroy: [], alter: [], blocks }; acted = true;
        } else if (queue.length) {
          const t = queue.shift().t; quiet.ability = runFeature(t); acted = true;
          if (t === 'garg') segs = 0;
        }
        if (acted || merge.length) {
          quiet.charge = charge; quiet.gauge = Math.min(GAUGES, queue.length); quiet.lit = litOf(); quiet.segs = segs; quiet.grid = snap(g); spin.steps.push(quiet);
          if (acted) continue;
        }
        break;
      }
      chain++;
      let sum = 0;
      for (const cl of clusters) {
        const giant = cl.cells.some(([a, b]) => g[a][b].s === GIANT);
        cl.pay = unit * PAY[cl.s][bucket(cl.cells.length)] * (giant ? 2 : 1); sum += cl.pay;
      }
      let stepPay = Math.round(sum);
      if (total + stepPay >= cap) { stepPay = cap - total; capped = true; }
      total += stepPay; spin.win += stepPay;
      const rm = new Set(); clusters.forEach(cl => cl.cells.forEach(([a, b]) => rm.add(a * N + b)));
      const removed = [...rm].map(k => g[Math.floor(k / N)][k % N].id);
      const cleared = rm.size;
      const step = { chain, pay: stepPay, clusters: clusters.map(cl => ({ s: cl.s, cells: cl.cells, pay: Math.round(cl.pay) })), removed, merge };
      if (capped) { spin.steps.push(step); break; }
      settle(rm);
      // 揺らぎ: 光っている絵が配当に入ると、ワイルドを2つ残す
      const wilds = [];
      for (const cl of clusters) if (cl.s === fluct) for (let i = 0, t = 0; i < 2 && t < 40; t++) { const [a, b] = cl.cells[Math.floor(rnd() * cl.cells.length)]; if (toWild(a, b, wilds)) i++; }
      step.wilds = wilds;
      charge += cleared;
      while (charge >= CHARGE) {
        charge -= CHARGE; if (segs >= GAUGES) continue; segs++;   // 5本たまったあとの分は、ガルガントゥーンを重ねない
        if (segs >= GAUGES) queue.push({ t: 'garg', slot: GAUGES - 1 });
        else queue.push({ t: TYPES[segs - 1], slot: segs - 1 });   // 技は電池の順番どおり(1本目から 変換→IMPLOSION→INCISION→DEMOLITION、5本目がガーガートゥーン)
      }
      step.charge = charge; step.gauge = Math.min(GAUGES, queue.length); step.lit = litOf(); step.segs = segs;
      step.grid = snap(g);
      spin.steps.push(step);
    }
    spins.push(spin);
  }
  let t = total;
  if (t < floor) t = floor;
  return { spins, total: t, cap: capped };
}

// 上限に当たって途中で打ち切られる回は作らない。上限を超える結果になったら引き直して、6スピン最後まで進む結果だけを返す
export function genRound(price, set, rnd = secureRnd) {
  let r;
  for (let i = 0; i < 80; i++) { r = genRoundOnce(price, set, rnd); if (!r.cap && !r.spins.some(sp => sp.steps.length > 60)) return r; }
  return r;
}

// ===== 管理画面の設定 → 抽選に使う値 =====
export const REACT_PRICES_OK = p => Number.isFinite(p) && p >= 100 && p <= 1000000;
// 還元率(%)・最大獲得(購入額の何倍まで)・倍率(payScale)。payScale は管理画面で「還元率に合わせる」を押すと保存される
export function reactSettings(c) {
  c = c || {};
  const maxWin = Math.min(500, Math.max(2, Number(c.maxWin) || 20));
  const ps = Number(c.payScale) || Number(c.betRate);   // 管理画面は「自動調整値」を betRate に保存する
  return { maxWin, payScale: ps > 0 && ps < 1 ? ps : null, rtp: Math.min(.999, Math.max(.5, (Number(c.rtp) || 90) / 100)) };
}
// 今の倍率で、還元率・当たりやすさがどうなるか(12万回分の表から計算。一瞬で終わる)
// 上限(maxWin)を超える回は抽選時に引き直すので、その回は除いて数える。最低保証(100コイン)も入れる
export function evalReact(price, payScale, maxWin) {
  const cap = Math.floor(maxWin * price), floor = Math.min(100, cap), unit = payScale * price;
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
export function fitReact(price, rtp, maxWin) {
  let lo = 0.001, hi = 0.5;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (evalReact(price, mid, maxWin).rtp < rtp) lo = mid; else hi = mid; }
  return Math.round(((lo + hi) / 2) * 1e5) / 1e5;
}
// 購入時: 設定から倍率を決めて抽選。倍率が保存されていなければ、還元率から求める
export function reactRound(price, config, capX = null) {
  const s = reactSettings(config);
  const payScale = s.payScale || fitReact(price, s.rtp, s.maxWin);
  const maxWin = capX !== null && Number.isFinite(capX) ? Math.max(0.1, Math.min(s.maxWin, capX)) : s.maxWin;   // 回収上限: 倍率が上限を超える回は引き直す
  const round = genRound(price, { payScale, maxWin });
  return { round, payScale, maxWin };
}
// 検証用に保存する軽い記録(盤面は含めない)
export function compactRound(r) {
  return { total: r.total, spins: r.spins.map(sp => ({ win: sp.win, steps: sp.steps.map(st => ({ chain: st.chain, pay: st.pay, n: (st.clusters || []).map(c => c.cells.length), ab: st.ability ? st.ability.type : undefined })) })) };
}
