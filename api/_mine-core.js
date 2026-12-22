// MINE MAX 抽選ロジック(サーバー専用)
// ファイル名の先頭が _ なので、Vercelでは公開APIにならない(関数の数に入らない。api/cluster.js から import されるだけ)
import { webcrypto } from 'node:crypto';

// 暗号論的乱数(0以上1未満)
const rnd = () => { const a = new Uint32Array(2); webcrypto.getRandomValues(a); return (a[0] * 2 ** 21 + (a[1] >>> 11)) / 2 ** 53; };

/* MINE MAX 抽選エンジン v3
   公式で確認できた仕様（paperclipgaming.com / slotcatalog.com の公開情報）:
     ・上に5列×3段のリール、下に5列×6段のブロック。各列の一番下に宝箱。
     ・ツルハシ：Bronze1 / Iron2 / Gold3 / Diamond5 / Obsidian7 ヒット（自分の列を上から掘る）
     ・ブロック（耐久/配当）：Dirt 1/0x, Stone 2/0.1x, Blast Ore 2/0.5x(爆発), Redstone 4/1x,
                              Mystery 4/2.5x〜100x, Gold 5/3x, Diamond 6/5x, Obsidian 7/25x
     ・TNT：3×3に2ダメージ。Enhance Book：同じリールのツルハシをDiamondに、MAX版はObsidianに。
     ・列を掘り切ると宝箱。開いた宝箱の倍率はすべて掛け算で最終配当に乗る。最大 50,000x。
     ・Ender Eye 3/4/5個 → Block / Super / Epic Block Bonus。4回のフリースピン、ブロックの状態は引き継ぎ。
       ボーナス中に Ender Eye が出るたび +1スピン。
         Block=ツルハシ5種 / Super=Bronzeなし / Epic=Gold・Diamond・Obsidianのみ
     ・購入：Extra Chance 3x / Super Chance 6x / Block Bonus 100x / Diamond Spin 250x /
             Super Block Bonus 300x / Mystery Spin 500x / Obsidian Spin 1000x
             Mystery Spin = 50%なし・40% Super・10% Epic
   公式で未確認の数値は UNVERIFIED に列挙し、仮の値で動かしている（調整つまみ）。
   rng() は 0以上1未満の乱数。本番ではサーバー側で crypto 乱数にする。 */
const MineEngine = (() => {
  const CFG = {
    cols: 5, rows: 6, reelRows: 3,
    maxWin: 15,                                   // 公式
    freeSpins: 4,                                    // 公式
    chestOpenDist: [{ n: 0, w: 40 }, { n: 1, w: 42 }, { n: 2, w: 13 }, { n: 3, w: 4 }, { n: 4, w: 1 }],   // 開ける宝箱の数（0〜4個）
    steerP: 0.85,                                    // ツルハシを開ける列へ寄せる割合
    payScale: 0.041,                                     // ブロック配当の倍率（宝箱が開く回数とのバランス調整つまみ）
    dirtBoost: 0,                                    // 各段に混ぜる土の重み（還元率の調整つまみ）
    guaranteeTiers: ['bronze'],                       // 毎スピン必ず出る1本はブロンズ
    guaranteePick: true,                             // 毎スピン最低1本はツルハシが出る
    baseSpins: 4,                                    // 通常プレイ：購入すると4回転（最初の仕組み）
    pickaxes: [                                      // 公式（ヒット数）
      { k: 'bronze', d: 1 }, { k: 'iron', d: 2 }, { k: 'gold', d: 3 }, { k: 'diamond', d: 5 }, { k: 'obsidian', d: 7 },
    ],
    blocks: {                                        // 公式（耐久 hp / 配当 mult）
      dirt:     { hp: 1, mult: 0 },
      stone:    { hp: 2, mult: 0.1 },
      blast:    { hp: 2, mult: 0.5 },
      redstone: { hp: 4, mult: 1 },
      mystery:  { hp: 4, mult: 0 },                  // 配当は mysteryTable から（2.5x〜100x）
      gold:     { hp: 5, mult: 3 },
      diamond:  { hp: 6, mult: 5 },
      obsidian: { hp: 7, mult: 25 },
    },
    tntDamage: 2, tntSize: 1,                        // 3×3（中心から±1）に2ダメージ（公式）
    buy: {                                           // 公式の購入価格（ベットの倍数）
      base: 1, extra: 3, superchance: 6, bonus: 1, diamondspin: 250, superbonus: 300, mysteryspin: 500, obsidianspin: 1000,
    },
    mysterySpin: { none: 50, super: 40, epic: 10 },  // 公式

    /* ---------- ここから下は公式未確認の仮値（UNVERIFIED） ---------- */
    depth: [
      { dirt: 55, stone: 45, },
      { dirt: 20, stone: 75, redstone: 5 },
      { stone: 82, redstone: 14, gold: 3, diamond: 1 },
      { stone: 70, redstone: 22, gold: 6, diamond: 2 },
      { stone: 60, redstone: 28, gold: 8, diamond: 3, obsidian: 1 },
      { stone: 53, redstone: 30, gold: 10, diamond: 5, obsidian: 2 },
    ],
    mysteryTable: [{ m: 2.5, w: 50 }, { m: 5, w: 25 }, { m: 10, w: 13 }, { m: 25, w: 7 }, { m: 50, w: 3.5 }, { m: 100, w: 1.5 }],
    chestTable: [{ m: 2, w: 40 }, { m: 3, w: 25 }, { m: 4, w: 14 }, { m: 5, w: 9 }, { m: 6, w: 6 }, { m: 7, w: 3 }, { m: 8, w: 2 }, { m: 9, w: 1 }],   // 宝箱は×2〜×9
    blastDamage: 1,                                  // Blast Ore 破壊時の周囲ダメージ
    reelP: { bronze: 0.15, iron: 0.11, gold: 0.06, diamond: 0.03, obsidian: 0.012, tnt: 0.04, book: 0.012, maxbook: 0.003 },   // 1マスあたり（密度1.0のとき）
    density: { base: 0.13, block: 0.5, super: 0.48, epic: 1.4, diamondspin: 2.4, obsidianspin: 2.4 },   // 場面ごとの密度（還元率の調整つまみ）
    eyeP: 0.0085,                                    // 通常スピンのEnder Eye出現率（1マス）
    eyeBonusP: 0.03,                                 // ボーナス中のEnder Eye出現率（+1スピン用）
    eyeBoost: { extra: 1.9, superchance: 1.95 },      // Extra/Super Chance で Ender Eye が出やすくなる倍率
    removed: { diamondspin: 3, obsidianspin: 4 },    // Diamond/Obsidian Spin で最初から消えている上の段数
    enabledBuy: ['extra', 'superchance', 'bonus', 'superbonus', 'mysteryspin'],   // Diamond/Obsidian Spinは仕様未確認で還元率が低いため、いったん非表示
    maxFreeSpins: 30,
    bookScope: 'column',                             // 本は「同じリール（列）」のツルハシを強化
  };
  const UNVERIFIED = ['リール各シンボルの出現率', 'ブロックの段ごとの出現率', '宝箱の倍率と確率', 'Mysteryの配当分布',
    'Blast Oreの爆発範囲とダメージ', 'ツルハシが落ちる順番', 'Extra/Super Chanceの効き方', 'Diamond/Obsidian Spinで消える段数',
    'ボーナス突入時にブロックを引き継ぐか', 'ボーナス中の追加スピン上限'];

  function pickW(list, rng, wf = x => x.w) {
    let t = 0; for (const x of list) t += wf(x);
    let r = rng() * t;
    for (const x of list) { r -= wf(x); if (r < 0) return x; }
    return list[list.length - 1];
  }

  function bonusPool(type) {                         // ボーナスの種類ごとに出るツルハシ
    if (type === 'super') return ['iron', 'gold', 'diamond', 'obsidian'];
    if (type === 'epic') return ['gold', 'diamond', 'obsidian'];
    return ['bronze', 'iron', 'gold', 'diamond', 'obsidian'];
  }

  function genRound(cfg, rng, bet, mode) {
    mode = mode || 'base';
    const C = cfg.cols, R = cfg.rows;
    // ---- ブロック盤面 ----
    const grid = [];
    for (let c = 0; c < C; c++) {
      const col = [];
      for (let r = 0; r < R; r++) {
        const wl = Object.keys(cfg.depth[r]).map(k => ({ k, w: cfg.depth[r][k] + (k === 'dirt' ? 0 : 0) }));
        if (cfg.dirtBoost) { const d = wl.find(x => x.k === 'dirt'); if (d) d.w += cfg.dirtBoost; else wl.push({ k: 'dirt', w: cfg.dirtBoost }); }
        const k = pickW(wl, rng).k, b = cfg.blocks[k];
        col.push({ k, hp: b.hp, max: b.hp, broken: false, pay: 0 });
      }
      col.sort((a, b) => a.hp - b.hp);               // 上ほど柔らかい順
      grid.push(col);
    }
    const nRemoved = cfg.removed[mode] || 0;         // Diamond/Obsidian Spin：上の段が最初から無い
    for (let c = 0; c < C; c++) for (let r = 0; r < nRemoved; r++) grid[c][r].broken = true;
    const grid0 = grid.map(col => col.map(b => ({ k: b.k, hp: b.hp, gone: b.broken })));
    const chestPlan = Array.from({ length: C }, () => pickW(cfg.chestTable, rng).m);
    const chest = Array(C).fill(null);
    // 1回の購入で開ける宝箱の数を先に決め、開けない列は最後の1ブロックを残す（宝箱がいくつも開いて倍率が掛かりすぎるのを防ぐ）
    let openSet = null;
    if (cfg.chestOpenDist) {
      const n = pickW(cfg.chestOpenDist, rng).n;
      const cols = Array.from({ length: C }, (_, i) => i);
      for (let i = cols.length - 1; i > 0; i--) { const j = Math.floor(rng() * (i + 1)); [cols[i], cols[j]] = [cols[j], cols[i]]; }
      openSet = new Set(cols.slice(0, n));
    }

    let sum = 0;
    const spins = [];
    let bonusType = null, spinsLeft = ['base', 'extra', 'superchance'].includes(mode) ? cfg.baseSpins : 1, spinNo = 0, inBonus = false;
    let triggerPending = null;

    const startBonus = (type, ev) => {
      bonusType = type; inBonus = true; spinsLeft += cfg.freeSpins;
      ev.push({ t: 'bonusStart', type, spins: cfg.freeSpins });
    };
    if (mode === 'bonus') bonusType = 'block';
    if (mode === 'superbonus') bonusType = 'super';
    if (mode === 'mysteryspin') {
      const x = pickW([{ r: 'none', w: cfg.mysterySpin.none }, { r: 'super', w: cfg.mysterySpin.super }, { r: 'epic', w: cfg.mysterySpin.epic }], rng);
      bonusType = x.r === 'none' ? null : x.r;
      if (!bonusType) { /* ボーナスなし：通常の1スピン */ }
    }
    const startsInBonus = ['bonus', 'superbonus', 'mysteryspin'].includes(mode) && bonusType;

    const topRow = c => { for (let r = 0; r < R; r++) if (!grid[c][r].broken) return r; return -1; };

    while (spinsLeft > 0 && spinNo < 80) {
      // もう掘れる列が無ければ、そこでフリースピン終了（ツルハシが出ない空回しを防ぐ）
      if (openSet && spinNo > 0) {
        let any = false;
        for (let c = 0; c < C; c++) { const left = grid[c].filter(x => !x.broken).length; if (openSet.has(c) ? (left > 0 && chest[c] === null) : left >= 2) { any = true; break; } }
        if (!any) break;
      }
      const ev = [];
      if (spinNo === 0 && startsInBonus) { inBonus = true; spinsLeft = cfg.freeSpins; ev.push({ t: 'bonusStart', type: bonusType, spins: cfg.freeSpins, bought: true }); }
      spinsLeft--; spinNo++;
      // ---- リール抽選 ----
      const dkey = inBonus ? (bonusType === 'block' ? 'block' : bonusType) : (mode === 'diamondspin' || mode === 'obsidianspin') ? mode : 'base';
      const dens = cfg.density[dkey];
      const P = {};
      for (const k in cfg.reelP) P[k] = cfg.reelP[k] * dens;
      P.eye = inBonus ? cfg.eyeBonusP : cfg.eyeP * (mode === 'extra' ? cfg.eyeBoost.extra : mode === 'superchance' ? cfg.eyeBoost.superchance : 1);
      const allowed = inBonus ? bonusPool(bonusType) : ['bronze', 'iron', 'gold', 'diamond', 'obsidian'];
      for (const k of ['bronze', 'iron', 'gold', 'diamond', 'obsidian']) if (!allowed.includes(k)) P[k] = 0;
      { const sm = Object.keys(P).reduce((s, k) => s + P[k], 0); if (sm > 0.97) for (const k in P) P[k] *= 0.97 / sm; }   // 1マスの確率が100%を超えないように
      P.empty = 1 - Object.keys(P).reduce((s, k) => s + P[k], 0);
      const syms = [];
      const list = Object.keys(P).filter(k => k !== 'empty').map(k => ({ k, w: P[k] }));
      const total = list.reduce((a, x) => a + x.w, 0);
      for (let c = 0; c < C; c++) for (let r = 0; r < cfg.reelRows; r++) {
        if (rng() >= (1 - P.empty)) continue;
        // 空きでなければ、重みに従ってシンボルを選ぶ
        const k = pickW(list, rng).k; syms.push({ c, r, k });
      }
      // 1スピンに必ずツルハシが1本は出る（ツルハシなしを防ぐ）
      if (cfg.guaranteePick && !syms.some(s => cfg.pickaxes.some(p => p.k === s.k))) {
        const pl = allowed.filter(k => (cfg.guaranteeTiers || allowed).includes(k)).map(k => ({ k, w: cfg.reelP[k] || 0.01 }));
        if (!pl.length) allowed.forEach(k => pl.push({ k, w: cfg.reelP[k] || 0.01 }));
        const k = pickW(pl, rng).k;
        const free = []; for (let c = 0; c < C; c++) for (let r = 0; r < cfg.reelRows; r++) if (!syms.some(s => s.c === c && s.r === r)) free.push({ c, r });
        const cell = free[Math.floor(rng() * free.length)];
        if (cell) syms.push({ c: cell.c, r: cell.r, k });
      }
      // 開ける列を決めてあるときは、ツルハシ/TNTの出る列を「まだ掘れる列」へ寄せる。
      // 開けない列の最後の1ブロックは割らないので、そこへは落とさない（落とすと「割れないブロック」に見えてしまう）
      if (openSet) {
        const live = [], liveOpen = [];
        for (let c = 0; c < C; c++) {
          const left = grid[c].filter(x => !x.broken).length;
          if (openSet.has(c)) { if (left > 0 && chest[c] === null) { live.push(c); liveOpen.push(c); } }
          else if (left >= 2) live.push(c);
        }
        const isTool = sy => cfg.pickaxes.some(p => p.k === sy.k) || sy.k === 'tnt';
        for (const sy of syms.slice()) {
          if (!isTool(sy)) continue;
          let tgt = null;
          if (!live.includes(sy.c)) tgt = live;                                           // もう掘れない列 → 別の列へ
          else if (!openSet.has(sy.c) && cfg.steerP > 0 && liveOpen.length && rng() < cfg.steerP) tgt = liveOpen;   // 開けない列 → 開ける列へ寄せる
          if (!tgt) continue;
          if (!tgt.length) { syms.splice(syms.indexOf(sy), 1); continue; }                // 掘る場所が無ければ出さない
          const c2 = tgt[Math.floor(rng() * tgt.length)];
          const freeRows = []; for (let r = 0; r < cfg.reelRows; r++) if (!syms.some(o => o !== sy && o.c === c2 && o.r === r)) freeRows.push(r);
          if (freeRows.length) { sy.c = c2; sy.r = freeRows[Math.floor(rng() * freeRows.length)]; }
          else if (!live.includes(sy.c)) syms.splice(syms.indexOf(sy), 1);
        }
      }
      ev.push({ t: 'land', syms: syms.map(s => ({ ...s })), spinNo, bonus: inBonus });
      // ---- 本：同じリール（列）のツルハシを強化 ----
      const pk = syms.filter(s => cfg.pickaxes.some(p => p.k === s.k));
      for (const bs of syms.filter(s => s.k === 'book' || s.k === 'maxbook')) {
        const to = bs.k === 'book' ? 'diamond' : 'obsidian';
        const tg = pk.filter(p => cfg.bookScope === 'column' ? p.c === bs.c : true);
        for (const p of tg) p.k = to;
        ev.push({ t: 'book', c: bs.c, r: bs.r, kind: bs.k, to, targets: tg.map(p => ({ c: p.c, r: p.r })) });
      }
      // ---- Ender Eye ----
      const eyes = syms.filter(s => s.k === 'eye').length;
      if (inBonus && eyes > 0) {
        const add = Math.min(eyes, Math.max(0, cfg.maxFreeSpins - (spinNo + spinsLeft)));
        if (add > 0) { spinsLeft += add; ev.push({ t: 'extraSpin', add }); }
      }
      if (!inBonus && eyes >= 3) triggerPending = eyes >= 5 ? 'epic' : eyes === 4 ? 'super' : 'block';
      if (!inBonus && mode === 'superchance' && triggerPending === 'block') triggerPending = 'super';

      // ---- ダメージ処理 ----
      function damage(c, r, amount, cause) {
        const b = grid[c][r]; if (b.broken) return;
        if (openSet && !openSet.has(c) && grid[c].filter(x => !x.broken).length === 1) return;   // 開けない列の最後の1個には当てない（割らない）
        b.hp = Math.max(0, b.hp - amount);
        ev.push({ t: 'hit', c, r, hp: b.hp, amount, cause });
        if (b.hp <= 0) breakBlock(c, r);
      }
      function breakBlock(c, r) {
        const b = grid[c][r]; b.broken = true;
        let pay = cfg.blocks[b.k].mult * (cfg.payScale || 1);
        if (b.k === 'mystery') pay = pickW(cfg.mysteryTable, rng).m;
        sum += pay;
        ev.push({ t: 'break', c, r, k: b.k, pay });
        if (b.k === 'blast') {
          const cells = [];
          for (let dc = -1; dc <= 1; dc++) for (let dr = -1; dr <= 1; dr++) {
            if (!dc && !dr) continue; const nc = c + dc, nr = r + dr;
            if (nc >= 0 && nc < C && nr >= 0 && nr < R && !grid[nc][nr].broken) cells.push({ c: nc, r: nr });
          }
          ev.push({ t: 'blast', c, r, cells });
          for (const x of cells) damage(x.c, x.r, cfg.blastDamage, 'blast');
        }
        if (chest[c] === null && grid[c].every(x => x.broken)) {
          chest[c] = chestPlan[c]; ev.push({ t: 'chest', c, m: chest[c] });
        }
      }
      // ---- 落下順：リールの上段・左から ----
      const tnts = syms.filter(s => s.k === 'tnt').map(s => ({ kind: 'tnt', ...s }));
      const acts = [...pk.map(p => ({ kind: 'pick', ...p })), ...tnts].sort((a, b) => a.c - b.c || (a.kind === 'tnt') - (b.kind === 'tnt') || a.r - b.r);
      for (const a of acts) {
        if (a.kind === 'pick') {
          let p = cfg.pickaxes.find(x => x.k === a.k);
          // この列で実際に掘れる回数を数え、足りなければ回数に収まる下位のツルハシに変える（回数が余ったまま消えない）
          { const arr = []; for (let r = 0; r < R; r++) { const x = grid[a.c][r]; if (!x.broken) arr.push(x.hp); }
            let i = 0, avail = 0; while (i < arr.length) { if (openSet && !openSet.has(a.c) && arr.length - i === 1) break; arr[i]--; avail++; if (arr[i] <= 0) i++; }
            if (p.d > avail) {
              const lower = cfg.pickaxes.filter(x => x.d <= avail).pop() || cfg.pickaxes[0];
              p = lower;
              const ld0 = ev.find(e => e.t === 'land'); const sy = ld0 && ld0.syms.find(x => x.c === a.c && x.r === a.r); if (sy) sy.k = p.k;
            } }
          const ti = ev.length; ev.push({ t: 'tool', c: a.c, r: a.r, k: p.k, tier: cfg.pickaxes.indexOf(p), d: p.d, n: p.d });
          let hits = 0;
          for (let h = 0; h < p.d; h++) { const r = topRow(a.c); if (r < 0) break; const before = ev.length; damage(a.c, r, 1, 'pick'); if (ev.length === before) break; hits++; }
          // 実際に当たった回数を表示用の残り回数にする（残り回数が残ったまま消えるのを防ぐ）
          if (hits === 0) { ev.splice(ti, 1); const ld = ev.find(e => e.t === 'land'); if (ld) ld.syms = ld.syms.filter(x => !(x.c === a.c && x.r === a.r)); }   // 当たる所がないツルハシは、リールにも出さない
          else ev[ti].d = hits;
        } else {
          const tr = topRow(a.c); const cells = [];
          if (tr >= 0) for (let dc = -cfg.tntSize; dc <= cfg.tntSize; dc++) for (let dr = -cfg.tntSize; dr <= cfg.tntSize; dr++) {
            const nc = a.c + dc, nr = tr + dr;
            if (nc >= 0 && nc < C && nr >= 0 && nr < R && !grid[nc][nr].broken && !(openSet && !openSet.has(nc) && grid[nc].filter(x => !x.broken).length === 1)) cells.push({ c: nc, r: nr });
          }
          if (tr < 0 || !cells.length) { const ld = ev.find(e => e.t === 'land'); if (ld) ld.syms = ld.syms.filter(x => !(x.c === a.c && x.r === a.r)); continue; }   // 爆破する所がないTNTも出さない
          ev.push({ t: 'tnt', c: a.c, r: a.r, tr, cells });
          for (const x of cells) damage(x.c, x.r, cfg.tntDamage, 'tnt');
        }
      }
      if (triggerPending && !inBonus) { startBonus(triggerPending, ev); triggerPending = null; }
      spins.push(ev);
    }
    // 早めに終わった場合、実際に回せなかったぶんの追加スピン表示を取り除く（11/13で終わる、を防ぐ）
    { let granted = 0; for (const ev of spins) for (const e of ev) { if (e.t === 'bonusStart') granted += e.spins; if (e.t === 'extraSpin') granted += e.add; }
      let excess = granted - spins.length;
      for (let i = spins.length - 1; i >= 0 && excess > 0; i--) for (let j = spins[i].length - 1; j >= 0 && excess > 0; j--) {
        const e = spins[i][j]; if (e.t !== 'extraSpin') continue;
        const cut = Math.min(e.add, excess); e.add -= cut; excess -= cut; if (e.add <= 0) spins[i].splice(j, 1);
      }
      if (excess > 0) for (const ev of spins) for (const e of ev) if (e.t === 'bonusStart' && excess > 0) { const cut = Math.min(e.spins - 1, excess); e.spins -= cut; excess -= cut; } }
    // ---- 配当：ブロックの合計 × 開いた宝箱の倍率の積 ----
    const prod = chest.reduce((a, m) => a * (m || 1), 1);
    let raw = sum * prod, capped = false;
    if (raw > cfg.maxWin) { raw = Math.round(cfg.maxWin * (0.72 + rng() * 0.27) * 100) / 100; capped = true; }   // 上限ぴったりが並ばないよう、上限の7割〜ほぼ上限の間にばらす
    const cost = cfg.buy[mode] * bet;
    return { mode, cost, grid0, chestPlan, spins, chest, sum, chestProd: prod, win: raw * bet, winMult: raw, capped, bonusType, totalSpins: spins.length };
  }

  return { CFG, UNVERIFIED, genRound };
})();


// ===== 設定・配当 =====
export const MINE_DEFAULT = { payScale: 0.041, maxWin: 15 };   // payScale=ブロック配当の倍率(大きいほど還元率が上がる) / maxWin=最大獲得(購入額の何倍まで)
export const MIN_WIN = 100;   // 最低保証(コイン)。獲得がこれ未満でもこの額まで引き上げる(FRUIT MAX・ボムブラストと同じ)
const CAP_MEAN = 0.855;   // 上限に達したときは上限の72〜99%に散らす(平均0.855)
// 管理画面の設定を安全な範囲に丸める
export function mineSettings(s = {}) {
  const p = Number(s.betRate ?? s.payScale), mw = Number(s.maxWin);
  return {
    payScale: Number.isFinite(p) ? Math.min(1, Math.max(0.0005, p)) : MINE_DEFAULT.payScale,
    maxWin: Number.isFinite(mw) ? Math.min(500, Math.max(5, mw)) : MINE_DEFAULT.maxWin,
  };
}
// 1回の購入(=フリースピン一式)を抽選する。結果はここで確定。クライアントは再生するだけ
export function genMine(price, set) {
  const cfg = { ...MineEngine.CFG, payScale: set.payScale, maxWin: set.maxWin };
  // 上限(maxWin)を超えた結果は、払う額だけを切り下げず、引き直す(演出と払う額を一致させる)
  let rd = MineEngine.genRound(cfg, rnd, price, 'bonus');
  for (let t = 0; t < 200 && rd.capped; t++) rd = MineEngine.genRound(cfg, rnd, price, 'bonus');
  const total = Math.max(Math.min(MIN_WIN, set.maxWin * price), Math.round(rd.winMult * price));
  return { round: { ...rd, win: total, cost: price }, total, payScale: set.payScale, maxWin: set.maxWin };
}

// ===== 試算(管理画面) =====
// 配当の倍率(payScale)に関係なく同じ抽選結果を使い回して、倍率だけ変えて還元率を計算する。
// 結果の表は api/_mine-table.js(tools/gen-table.mjs で作成)。抽選の設定(CFG)を変えたら作り直すこと。
export function sampleMineRaw(n) {
  const cfg = { ...MineEngine.CFG, payScale: 1, maxWin: Infinity };
  const a = [];
  for (let i = 0; i < n; i++) { const r = MineEngine.genRound(cfg, rnd, 1, 'bonus'); a.push([r.sum, r.chestProd]); }
  return a;
}
let _tbl = null;
export async function sampleMine() {
  if (_tbl) return _tbl;
  const { N, SUMS, PRODS } = await import('./_mine-table.js');
  const sb = Buffer.from(SUMS, 'base64'), pb = Buffer.from(PRODS, 'base64');
  const f = new Float32Array(sb.buffer.slice(sb.byteOffset, sb.byteOffset + N * 4)), p = new Uint16Array(pb.buffer.slice(pb.byteOffset, pb.byteOffset + N * 2));
  const a = new Array(N); for (let i = 0; i < N; i++) a[i] = [f[i], p[i]];
  return (_tbl = a);
}
export function evalMine(samples, price, scale, maxWin) {
  let sum = 0, max = 0, hit = 0, ge = 0; const floor = Math.min(MIN_WIN, maxWin * price);
  for (const [s, p] of samples) {
    let raw = s * scale * p; if (raw > maxWin) raw = maxWin * CAP_MEAN;
    const c = Math.max(floor, Math.round(raw * price)); sum += c; if (c > max) max = c; if (c > MIN_WIN) hit++; if (c >= price) ge++;
  }
  const n = samples.length;
  return { rtp: sum / (n * price), avg: sum / n, max, hit: hit / n, ge: ge / n };
}
// 目標の還元率(0〜1)になる payScale を求める(二分探索)
export function fitMine(samples, price, maxWin, target) {
  let lo = 0.0005, hi = 1;
  for (let k = 0; k < 40; k++) { const m = (lo + hi) / 2; evalMine(samples, price, m, maxWin).rtp > target ? (hi = m) : (lo = m); }
  return Math.round(((lo + hi) / 2) * 100000) / 100000;
}
