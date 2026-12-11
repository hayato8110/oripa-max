// JamJamFruit 抽選エンジン(サーバーで動かす。ブラウザ/Nodeどちらでも動く)
// 8x8の落ちもの。同じ果物が縦横に5個以上つながると消えて配当(連鎖あり)。1回の購入 = 6スピンを自動で進行。
// ・ジャム瓶: ワイルド兼スキャッター。配当に入ると、となりの空いた場所へ動いて倍率が+1(上限なし)。連鎖が終わるまで盤面に残る
// ・レインボー: 当たりのないスピンで、ランダムに巨大果物(3x3か4x4)が落ちてくる。となりの同じ果物もつながる
// ・1回の購入 = フリースピン6回(瓶3個から開始)。瓶はスピンをまたいで残り、倍率は増える一方
export const CFG = {
  N: 8, MINC: 5, SPINS: 6, FREE: 6, MAXFREE: 1, PJAR: 0.001, RB: 0.12, CLUMP: 0.25,
  W: [20, 19, 17, 16, 15, 13],   // 果物(0..5)の出やすさ
  // つながった数 5,6,7,8,9,10-11,12-14,15-19,20-24,25+ の配当。本家の配当表(賭け金に対する倍率)どおり。payScaleで全体を調整
  // 0=ブルーベリー 1=すもも 2=青りんご 3=ラズベリー 4=オレンジ 5=いちご
  PAY: [
    [.1, .15, .2, .3, .6, .8, 1, 3, 4, 10],
    [.15, .2, .4, .6, .8, 1, 3, 5, 10, 25],
    [.15, .2, .4, .6, .8, 1, 3, 5, 10, 25],
    [.25, .5, .75, 1, 1.25, 2, 4, 7.5, 15, 37.5],
    [.5, .75, 1.25, 2, 2.5, 3, 6.25, 10, 25, 62.5],
    [1, 1.5, 2, 2.5, 3, 5, 10, 20, 40, 100],
  ],
};
export const JAR = 6;
export const MIN_WIN = 100;
const bucket = n => n <= 9 ? n - 5 : n <= 11 ? 5 : n <= 14 ? 6 : n <= 19 ? 7 : n <= 24 ? 8 : 9;

export function genRoundOnce(price, set, rnd) {
  const { N, MINC, SPINS, FREE, MAXFREE, W, PAY, PJAR, RB } = CFG;
  const cap = Math.floor(set.maxWin * price), floor = Math.min(MIN_WIN, cap);
  const tw = W.reduce((a, b) => a + b, 0);
  let nid = 1, gidc = 1;
  const pick = () => { let x = rnd() * tw; for (let i = 0; i < W.length; i++) { x -= W[i]; if (x < 0) return i; } return 0; };
  const mk = (s, m) => ({ id: nid++, s, m: m || 0, gid: 0 });
  const newCell = () => (rnd() < PJAR ? mk(JAR, 1) : mk(pick()));
  const snap = g => g.map(row => row.map(x => ({ id: x.id, s: x.s, m: x.m, gid: x.gid, tl: x.tl, n: x.n })));
  const unit = set.payScale * price;
  let total = 0, raw = 0, capped = false;
  const DIRS8 = [[-1, 0], [0, -1], [0, 1], [1, 0]];   // 瓶は上下左右のとなりにだけ動く(斜めには動かない)

  const findClusters = g => {
    const out = [];
    for (let t = 0; t < W.length; t++) {
      const seen = new Set();
      for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) {
        if (g[r][c].s !== t || seen.has(r * N + c)) continue;
        const cells = [], q = [[r, c]], comp = new Set([r * N + c]); let fruit = 0;
        while (q.length) {
          const [a, b] = q.pop(); cells.push([a, b]);
          if (g[a][b].s === t) { fruit++; seen.add(a * N + b); }
          for (const [da, db] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
            const x = a + da, y = b + db;
            if (x < 0 || y < 0 || x >= N || y >= N || comp.has(x * N + y)) continue;
            const s = g[x][y].s; if (s !== t && s !== JAR) continue;
            comp.add(x * N + y); q.push([x, y]);
          }
        }
        if (cells.length >= MINC && fruit >= 1) out.push({ s: t, cells });
      }
    }
    return out;
  };
  const collapse = g => {
    for (let c = 0; c < N; c++) {
      let w = N - 1;
      for (let r = N - 1; r >= -1; r--) {
        if (r < 0 || (g[r][c] && g[r][c].s === JAR)) { for (let k = w; k > r; k--) g[k][c] = newCell(); w = r - 1; continue; }
        const x = g[r][c];
        if (x) { if (w !== r) { g[w][c] = x; g[r][c] = null; } w--; }
      }
    }
  };
  const jarsOf = g => { const a = []; for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (g[r][c].s === JAR) a.push({ id: g[r][c].id, r, c, m: g[r][c].m }); return a; };

  const runSpin = (free, carry) => {
    const g = Array.from({ length: N }, () => Array(N).fill(null));
    (carry || []).forEach(j => { g[j.r][j.c] = { id: j.id, s: JAR, m: j.m, gid: 0 }; });
    for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) if (!g[r][c]) {
      let x = newCell();
      if (x.s !== JAR && rnd() < CFG.CLUMP) { const o = []; if (r && g[r - 1][c].s < JAR) o.push(g[r - 1][c].s); if (c && g[r][c - 1] && g[r][c - 1].s < JAR) o.push(g[r][c - 1].s); if (o.length) x = mk(o[Math.floor(rnd() * o.length)]); }
      g[r][c] = x;
    }
    const spin = { free, grid: snap(g), steps: [], win: 0 };
    let trig = !free && jarsOf(g).length >= 3, chain = 0, rainbowDone = false;
    spin.trig = trig;
    for (let guard = 0; guard < 80; guard++) {
      const clusters = findClusters(g);
      if (!clusters.length) {
        if (chain === 0 && !rainbowDone && rnd() < RB) {
          rainbowDone = true;
          const n = rnd() < 0.7 ? 3 : 4; let placed = null;
          for (let t = 0; t < 40 && !placed; t++) {
            const r0 = Math.floor(rnd() * (N - n + 1)), c0 = Math.floor(rnd() * (N - n + 1)); let ok = true;
            for (let a = 0; a < n && ok; a++) for (let b = 0; b < n; b++) if (g[r0 + a][c0 + b].s === JAR) { ok = false; break; }
            if (ok) placed = [r0, c0];
          }
          if (placed) {
            const s = pick(), gid = gidc++, [r0, c0] = placed, ids = [];
            for (let a = 0; a < n; a++) for (let b = 0; b < n; b++) { const x = mk(s); x.gid = gid; x.tl = a === 0 && b === 0; x.n = n; g[r0 + a][c0 + b] = x; ids.push(x.id); }
            spin.steps.push({ rainbow: { r: r0, c: c0, n, s }, grid: snap(g) });
            continue;
          }
        }
        break;
      }
      chain++;
      const involved = new Map(); let sum = 0;
      for (const cl of clusters) {
        const js = cl.cells.filter(([a, b]) => g[a][b].s === JAR);
        cl.mult = js.reduce((m, [a, b]) => m + g[a][b].m, 0) || 1;
        js.forEach(([a, b]) => involved.set(g[a][b].id, [a, b]));
        cl.base = Math.round(unit * PAY[cl.s][bucket(cl.cells.length)] * 100) / 100; cl.pay = Math.round(cl.base * cl.mult * 100) / 100; sum += cl.pay;   // 画面に出す「元の額 × 倍率 = 配当」がぴったり合うよう、元の額は小数2桁まで
      }
      raw += sum;
      let stepPay = Math.round(sum);
      if (total + stepPay >= cap) { stepPay = cap - total; capped = true; }
      total += stepPay; spin.win += stepPay;
      const rm = new Set();
      clusters.forEach(cl => cl.cells.forEach(([a, b]) => { if (g[a][b].s !== JAR) rm.add(a * N + b); }));
      const removed = [...rm].map(k => g[Math.floor(k / N)][k % N].id);
      const step = { chain, pay: stepPay, clusters: clusters.map(cl => ({ s: cl.s, cells: cl.cells, pay: Math.round(cl.pay), payf: cl.pay, base: cl.base, mult: cl.mult })), removed };
      if (capped) { step.grid = snap(g); spin.steps.push(step); break; }
      // 瓶は、いま消える場所のうち、となりのどこかへ動く。倍率+1
      const moves = [], taken = new Set();
      for (const [id, [a, b]] of involved) {
        const cand = DIRS8.map(([da, db]) => [a + da, b + db]).filter(([x, y]) => x >= 0 && y >= 0 && x < N && y < N && rm.has(x * N + y) && !taken.has(x * N + y));
        const jar = g[a][b]; jar.m += 1;
        if (cand.length) { const [x, y] = cand[Math.floor(rnd() * cand.length)]; taken.add(x * N + y); moves.push({ id, from: [a, b], to: [x, y], m: jar.m }); }
        else moves.push({ id, from: [a, b], to: [a, b], m: jar.m });
      }
      moves.forEach(mv => { if (mv.to[0] !== mv.from[0] || mv.to[1] !== mv.from[1]) { const jar = g[mv.from[0]][mv.from[1]]; g[mv.from[0]][mv.from[1]] = null; g[mv.to[0]][mv.to[1]] = jar; rm.delete(mv.to[0] * N + mv.to[1]); } });
      rm.forEach(k => { g[Math.floor(k / N)][k % N] = null; });
      collapse(g);
      step.moves = moves;
      if (!free && !trig && jarsOf(g).length >= 3) { trig = true; spin.trig = true; step.trig = true; }
      step.grid = snap(g);
      spin.steps.push(step);
    }
    return { spin, trig, carry: jarsOf(g) };
  };

  // 1回の購入 = フリースピン6回。最初のスピンは、瓶3個(倍率×1)から始まり、瓶は6回のあいだ盤面に残る。倍率は増える一方
  const spins = [];
  const cells = []; for (let r = 0; r < N; r++) for (let c = 0; c < N; c++) cells.push([r, c]);
  for (let i = cells.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [cells[i], cells[j]] = [cells[j], cells[i]]; }
  let cj = cells.slice(0, 3).map(([r, c]) => ({ id: nid++, r, c, m: 1 }));
  let jm = null;
  for (let f = 0; f < SPINS && !capped; f++) {
    const r2 = runSpin(true, cj); r2.spin.fi = f; if (jm) r2.spin.jm = jm; spins.push(r2.spin); cj = r2.carry; jm = null;
    // 何もそろわなかったスピンのあとは、瓶がランダムな場所へ移る(倍率はそのまま)
    if (!r2.spin.steps.some(st => st.clusters) && cj.length && f < SPINS - 1) {
      // 上下左右に1マスだけ動く(ほかの瓶がいる場所・盤面の外には行かない。動ける場所がなければその場に残る)
      const occ = new Set(cj.map(j => j.r * N + j.c)); jm = [];
      cj = cj.map(j => {
        const cand = DIRS8.map(([da, db]) => [j.r + da, j.c + db]).filter(([x, y]) => x >= 0 && y >= 0 && x < N && y < N && !occ.has(x * N + y));
        if (!cand.length) return j;
        const [x, y] = cand[Math.floor(rnd() * cand.length)]; occ.delete(j.r * N + j.c); occ.add(x * N + y);
        jm.push({ id: j.id, from: [j.r, j.c], to: [x, y] }); return { ...j, r: x, c: y };
      });
    }
  }
  return { spins, total: total < floor ? floor : total, cap: capped, raw };
}

// 上限に当たって途中で打ち切られる回は作らない。上限を超える結果になったら引き直して、最後まで進む結果だけを返す
export function genRound(price, set, rnd = Math.random) {
  let r;
  for (let i = 0; i < 80; i++) { r = genRoundOnce(price, set, rnd); if (!r.cap && !r.spins.some(sp => sp.steps.length > 60)) return r; }
  return r;
}
