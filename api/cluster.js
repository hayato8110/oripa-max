import { createClient } from '@supabase/supabase-js';
import { CFG, genSet, simulate, applySettings, sanitizePrices } from './_cluster-core.js';
import { genBlast, bombSettings, bombCoin, sampleUnits, evalBomb, fitBomb } from './_bomb-core.js';
import { mineSettings, genMine, sampleMine, evalMine, fitMine } from './_mine-core.js';
import { reactSettings, evalReact, fitReact, reactRound, compactRound } from './_react-core.js';
import { rankLockMessage } from './_rank.js';
import { jarSettings, evalJar, fitJar, jarRound, compactRound as compactJar } from './_jar-core.js';
import { gateSettings, evalGate, fitGate, gateRound, compactRound as compactGate } from './_gate-core.js';

const supabase = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY);

// 結果の検証用に残す(後から「この結果は本当にこの内容だった」と確認できる)
async function saveSession(row) {
  try { await supabase.from('cluster_sessions').insert(row); } catch (e) { console.error('cluster_sessions insert failed', e); }
}


// ---- IPアドレスの記録(管理画面の「IP管理」用) ----
// Cloudflare経由のとき、サーバーに見えるIPはCloudflareのもの。本当のお客さんのIPは cf-connecting-ip に入っている
const CF4 = ['173.245.48.0/20','103.21.244.0/22','103.22.200.0/22','103.31.4.0/22','141.101.64.0/18','108.162.192.0/18','190.93.240.0/20','188.114.96.0/20','197.234.240.0/22','198.41.128.0/17','162.158.0.0/15','104.16.0.0/13','104.24.0.0/14','172.64.0.0/13','131.0.72.0/22'];
const CF6 = ['2400:cb00:','2606:4700:','2803:f800:','2405:b500:','2405:8100:','2a06:98c','2c0f:f248:'];
function inCidr(ip, cidr) {
  const [base, bits] = cidr.split('/'), n = x => x.split('.').reduce((a, v) => a * 256 + (+v), 0);
  const m = bits === '0' ? 0 : (0xFFFFFFFF << (32 - +bits)) >>> 0;
  return ((n(ip) & m) >>> 0) === ((n(base) & m) >>> 0);
}
function isCloudflare(ip) {
  if (ip.includes(':')) return CF6.some(p => ip.toLowerCase().startsWith(p));
  return /^\d+\.\d+\.\d+\.\d+$/.test(ip) && CF4.some(c => inCidr(ip, c));
}
function clientIp(req) {
  const h = req.headers || {};
  const first = v => String(v || '').split(',')[0].trim().replace(/^::ffff:/, '').slice(0, 64);
  const edge = first(h['x-vercel-forwarded-for'] || h['x-forwarded-for'] || h['x-real-ip'] || (req.socket && req.socket.remoteAddress));
  const cf = first(h['cf-connecting-ip']);
  // Cloudflare から来た通信のときだけ cf-connecting-ip を信用する(直接アクセスでの偽装を防ぐ)
  if (cf && isCloudflare(edge)) return cf;
  return edge;
}
function ipKey(ip) {   // IPv4はそのまま、IPv6は上位64bitでまとめる
  if (!ip.includes(':')) return ip;
  const [a, b] = ip.split('::');
  const ha = a ? a.split(':') : [];
  const hb = b ? b.split(':') : [];
  const full = b === undefined ? ha : [...ha, ...Array(Math.max(0, 8 - ha.length - hb.length)).fill('0'), ...hb];
  return full.slice(0, 4).map(x => x.toLowerCase()).join(':') + '::/64';
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { packId, userId, userToken, action, price: reqPrice } = req.body || {};

  // IPアドレスの記録(ログイン中のユーザーが画面を開いたときに呼ばれる。同じIPは6時間に1回だけ記録)
  if (action === 'log_ip') {
    if (!userId || !userToken) return res.status(400).json({ error: 'Missing required fields' });
    const { data: { user }, error: aErr } = await supabase.auth.getUser(userToken);
    if (aErr || !user || user.id !== userId) return res.status(403).json({ error: '認証エラー' });
    try {
      const ip = clientIp(req);
      if (ip) {
        const key = ipKey(ip);
        const since = new Date(Date.now() - 6 * 3600 * 1000).toISOString();
        const { data: ex } = await supabase.from('ip_logs').select('id').eq('user_id', userId).eq('ip_key', key).gte('created_at', since).limit(1);
        if (!ex || !ex.length) {
          await supabase.from('ip_logs').insert({ user_id: userId, ip, ip_key: key, event: String((req.body || {}).event || 'visit').slice(0, 20), ua: String(req.headers['user-agent'] || '').slice(0, 200) });
        }
      }
    } catch (e) { console.error('log_ip failed', e); }
    return res.status(200).json({ ok: true });
  }

  // 管理画面の「試算」(Vercel無料プランの関数数上限のため、このファイルに同居)
  if (action === 'admin_sim') {
    const { settings } = req.body || {};
    if (!userId || !userToken) return res.status(400).json({ error: 'Missing required fields' });
    const [{ data: { user }, error: aErr }, { data: u }] = await Promise.all([
      supabase.auth.getUser(userToken),
      supabase.from('users').select('is_admin').eq('id', userId).single(),
    ]);
    if (aErr || !user || user.id !== userId || !u?.is_admin) return res.status(403).json({ error: '権限がありません' });
    // ボムブラスト(settings.game==='bomb'): 還元率に合わせる(fit)/今の設定で試算
    if ((settings || {}).game === 'bomb') {
      const pr = Math.round(Number(settings.price)), price = (pr >= 100 && pr <= 1000000) ? pr : 1000;
      const bs = bombSettings(settings), units = sampleUnits(20000);
      let D = bs.D;
      if (settings.fit) { const t = Number(settings.rtp) / 100; D = fitBomb(units, price, bs.maxWin, (t >= .5 && t <= .999) ? t : .92); }
      const r = evalBomb(units, price, D, bs.maxWin);
      return res.status(200).json({ ...r, max: r.max / price * 1000, betRate: D, maxWin: bs.maxWin });   // max は管理画面の表示に合わせて「購入1000あたり」に換算
    }
    // MonstoonZ(settings.game==='react'): 還元率に合わせる(fit)/今の設定で試算(12万回分の表から計算するので一瞬)
    if ((settings || {}).game === 'react') {
      const pr = Math.round(Number(settings.price)), price = (pr >= 100 && pr <= 1000000) ? pr : 1000;
      const rs = reactSettings(settings);
      const ps = settings.fit ? fitReact(price, rs.rtp, rs.maxWin) : (rs.payScale || fitReact(price, rs.rtp, rs.maxWin));
      const r = evalReact(price, ps, rs.maxWin);
      return res.status(200).json({ rtp: r.rtp, avg: r.rtp * price, max: r.max * 1000, hit: r.hit, ge: r.ge1, ge5: r.ge5, ge10: r.ge10, betRate: ps, maxWin: rs.maxWin });   // max は管理画面の表示に合わせて「購入1000あたり」に換算
    }
    // JamJamFruit(settings.game==='jar'): 還元率に合わせる(fit)/今の設定で試算(12万回分の表から計算するので一瞬)
    if ((settings || {}).game === 'jar') {
      const pr = Math.round(Number(settings.price)), price = (pr >= 100 && pr <= 1000000) ? pr : 1000;
      const js = jarSettings(settings);
      const ps = settings.fit ? fitJar(price, js.rtp, js.maxWin) : (js.payScale || fitJar(price, js.rtp, js.maxWin));
      const r = evalJar(price, ps, js.maxWin);
      return res.status(200).json({ rtp: r.rtp, avg: r.rtp * price, max: r.max * 1000, hit: r.hit, ge: r.ge1, ge5: r.ge5, ge10: r.ge10, betRate: ps, maxWin: js.maxWin });
    }
    // 雷神GATE(settings.game==='gate'): 還元率に合わせる(fit)/今の設定で試算(10万回分の表から計算するので一瞬)
    if ((settings || {}).game === 'gate') {
      const pr = Math.round(Number(settings.price)), price = (pr >= 100 && pr <= 1000000) ? pr : 1000;
      const gs = gateSettings(settings);
      const ps = settings.fit ? fitGate(price, gs.rtp, gs.maxWin) : (gs.payScale || fitGate(price, gs.rtp, gs.maxWin));
      const r = evalGate(price, ps, gs.maxWin);
      return res.status(200).json({ rtp: r.rtp, avg: r.rtp * price, max: r.max * 1000, hit: r.hit, ge: r.ge1, ge5: r.ge5, ge10: r.ge10, betRate: ps, maxWin: gs.maxWin });
    }
    // MINE MAX(settings.game==='mine'): 還元率に合わせる(fit)/今の設定で試算
    if ((settings || {}).game === 'mine') {
      const pr = Math.round(Number(settings.price)), price = (pr >= 100 && pr <= 1000000) ? pr : 1000;
      const ms = mineSettings(settings), samples = await sampleMine();
      let scale = ms.payScale;
      if (settings.fit) { const t = Number(settings.rtp) / 100; scale = fitMine(samples, price, ms.maxWin, (t >= .5 && t <= .999) ? t : .92); }
      const r = evalMine(samples, price, scale, ms.maxWin);
      return res.status(200).json({ ...r, max: r.max / price * 1000, betRate: scale, maxWin: ms.maxWin });   // max は管理画面の表示に合わせて「購入1000あたり」に換算
    }
    applySettings(settings || {});
    { const pr = Math.round(Number((settings || {}).price)); CFG.price = (pr >= 100 && pr <= 1000000) ? pr : 1000; }   // 最低保証の影響は購入額で変わるので、一番安い購入額で試算
    const r = simulate(7000);
    return res.status(200).json({ ...r, betRate: CFG.betRate, maxWin: CFG.maxWin });
  }
  // 獲得商品の演出を見返す(商品が出た回だけ、盤面ごと保存してある)
  if (action === 'replay') {
    const { sessionId } = req.body || {};
    if (!userId || !userToken || !sessionId) return res.status(400).json({ error: 'Missing required fields' });
    const { data: { user }, error: aErr } = await supabase.auth.getUser(userToken);
    if (aErr || !user || user.id !== userId) return res.status(401).json({ error: '認証に失敗しました' });
    const { data: rows } = await supabase.from('cluster_sessions').select('price,total_win,result').eq('user_id', userId).eq('result->item->>sessionId', String(sessionId)).limit(1);
    const row = rows && rows[0], r = (row && row.result) || {};
    const out = { price: row && row.price, total: row && row.total_win };
    if (r.gate && r.gate.spins && r.gate.spins[0] && r.gate.spins[0].grid) { out.game = 'gate'; out.round = r.gate; }
    else if (r.jar && r.jar.spins && r.jar.spins[0] && r.jar.spins[0].grid) { out.game = 'jar'; out.round = r.jar; }
    else if (r.react && r.react.spins && r.react.spins[0] && r.react.spins[0].grid) { out.game = 'react'; out.round = r.react; }
    else if (r.round) { out.game = 'mine'; out.round = r.round; }
    else if (r.blast) { out.game = 'bomb'; out.blast = r.blast; out.D = r.D; }
    else if (r.spins && r.spins.length) { out.game = 'fruit'; out.spins = r.spins; }
    else return res.status(404).json({ error: 'この商品の演出データは残っていません' });
    return res.status(200).json(out);
  }
  // 商品をコインに交換(結果画面から)。交換済みの印とコイン加算を、どちらもサーバーで行う
  if (action === 'convert') {
    const { sessionId } = req.body || {};
    if (!userId || !userToken || !sessionId) return res.status(400).json({ error: 'Missing required fields' });
    const [{ data: { user }, error: aErr }, firstCur] = await Promise.all([
      supabase.auth.getUser(userToken),
      supabase.from('users').select('coin_points').eq('id', userId).single(),
    ]);
    if (aErr || !user || user.id !== userId) return res.status(401).json({ error: '認証に失敗しました' });
    const { data: claim, error: cErr } = await supabase.rpc('claim_draw_item', {
      p_session_id: sessionId, p_item_index: 0, p_user_id: userId, p_action: 'convert',
    });
    if (cErr || !claim || !claim.ok) {
      return res.status(400).json({ error: claim?.reason === 'already_processed' ? 'すでに処理済みです' : '交換できませんでした' });
    }
    const bonus = Number(claim.bonus) || 0;
    let balance = null;
    const txP = supabase.from('transactions').insert({ user_id: userId, type: 'convert', amount: bonus, currency: 'coin', description: `${claim.prize_name} ポイント還元` }).then(() => {}, () => {});
    let known = firstCur && firstCur.data ? firstCur.data.coin_points : null;   // 最初の1回は先に読んだ残高を使う(読み直さない)
    for (let i = 0; i < 8 && balance === null; i++) {
      let curPts = known; known = null;
      if (curPts === null || curPts === undefined) { const { data: cur } = await supabase.from('users').select('coin_points').eq('id', userId).single(); curPts = cur.coin_points; }
      const { data: ok } = await supabase.from('users').update({ coin_points: curPts + bonus })
        .eq('id', userId).eq('coin_points', curPts).select('coin_points').single();
      if (ok) balance = ok.coin_points;
    }
    await txP;
    if (balance === null) {
      console.error('fruitmax convert credit failed', { userId, sessionId, bonus });
      return res.status(500).json({ error: 'コインの反映に失敗しました。サポートにお問い合わせください' });
    }
    return res.status(200).json({ ok: true, bonus, coin: balance });
  }

  if (!packId) return res.status(400).json({ error: 'Missing required fields' });

  // パック(管理画面で作ったFRUIT MAX)の設定を読む
  const { data: pack, error: packErr } = await supabase
    .from('packs').select('id, name, is_active, starts_at, game_type, game_config').eq('id', packId).maybeSingle();
  if (packErr || !pack || pack.game_type !== 'fruit_max') return res.status(404).json({ error: 'ゲームが見つかりません' });
  const config = pack.game_config || {};
  const prices = sanitizePrices(config.prices);
  const startsAtMs = pack.starts_at ? new Date(pack.starts_at).getTime() : 0;
  const notYet = startsAtMs > Date.now();

  // 画面表示用(価格など)。ログイン不要
  if (action === 'info') {
    return res.status(200).json({ name: pack.name, prices, game: config.game === 'gate' ? 'gate' : config.game === 'bomb' ? 'bomb' : config.game === 'mine' ? 'mine' : config.game === 'react' ? 'react' : config.game === 'jar' ? 'jar' : 'fruit', ...(config.game === 'jar' ? (() => { const r = jarSettings(config); return { payScale: r.payScale || fitJar(prices[0], r.rtp, r.maxWin), maxWin: r.maxWin }; })() : {}), ...(config.game === 'gate' ? (() => { const r = gateSettings(config); return { payScale: r.payScale || fitGate(prices[0], r.rtp, r.maxWin), maxWin: r.maxWin }; })() : {}), ...(config.game === 'react' ? (() => { const r = reactSettings(config); return { payScale: r.payScale || fitReact(prices[0], r.rtp, r.maxWin), maxWin: r.maxWin }; })() : {}), ...(config.game === 'bomb' ? (() => { const b = bombSettings(config); return { D: b.D }; })() : {}), tries: CFG.tries, enabled: pack.is_active !== false && !notYet, startsAt: pack.starts_at || null });
  }

  if (!userId || !userToken) return res.status(400).json({ error: 'Missing required fields' });

  // 認証 + ユーザー情報
  const [{ data: { user }, error: authErr }, { data: userData, error: userErr }] = await Promise.all([
    supabase.auth.getUser(userToken),
    supabase.from('users').select('coin_points, is_banned, is_admin, total_spent, rank_override').eq('id', userId).single(),
  ]);
  if (authErr || !user || user.id !== userId) return res.status(401).json({ error: '認証エラー' });
  if (userErr || !userData) return res.status(404).json({ error: 'ユーザーが見つかりません' });
  if (userData.is_banned) return res.status(403).json({ error: 'お客様のアカウントは制限されています' });
  { const lockMsg = rankLockMessage(pack, userData); if (lockMsg) return res.status(403).json({ error: lockMsg }); }

  // 公開前・停止中は、管理者だけ遊べる(テスト用)
  if ((pack.is_active === false || notYet) && !userData.is_admin) {
    return res.status(403).json({ error: notYet ? 'まだ販売開始前です' : '現在このゲームは停止中です' });
  }

  // 連打防止(request_locks の (user_id, window_key) UNIQUE を利用)
  const { error: rlErr } = await supabase
    .from('request_locks')
    .insert({ user_id: userId, window_key: `cluster_${Math.floor(Date.now() / 1000)}` });
  if (rlErr) return res.status(429).json({ error: 'リクエストが速すぎます。少し待ってから再度お試しください' });

  const price = Number(reqPrice);
  if (!prices.includes(price)) return res.status(400).json({ error: '不正なリクエストです' });
  if (userData.coin_points < price) return res.status(400).json({ error: 'コインが不足しています' });

  // 購入額を引く(読み取った残高と一致する場合のみ成功する条件付き更新)
  const { data: paid, error: payErr } = await supabase
    .from('users')
    .update({ coin_points: userData.coin_points - price })
    .eq('id', userId).eq('coin_points', userData.coin_points)
    .select('coin_points').single();
  if (payErr || !paid) return res.status(400).json({ error: '処理が混み合っています。もう一度お試しください' });

  // 抽選(結果はここで確定。クライアントは再生するだけ)。パックの設定を反映して、すぐ同期的に抽選する
  const isBomb = config.game === 'bomb', isMine = config.game === 'mine', isReact = config.game === 'react', isJar = config.game === 'jar', isGate = config.game === 'gate';
  // 回収上限(全パック適用。game_config.profitCapFromで下限額を変更、0で無効): 対象の購入額では、そのパック・その購入額での累計の儲け(購入額-獲得)を超える獲得は出さない
  // 儲けが貯まるまでは、1回の獲得は購入額未満。回収(儲け)が購入額を超えて貯まったぶんだけ上限が解除される
  // 儲けの確認と枠の確保を、データベース側で1人ずつ順番に行う(同時購入でも、同じ儲けを二重に使わない)
  // 確保した枠(上限額)は、抽選の結果が出るまで「獲得した扱い」で記録され、結果が出たら実際の額に書き換える
  let capX = null, rid = null;
  const capFrom = config.profitCapFrom == null ? 1 : Number(config.profitCapFrom);   // 未設定=全購入額が対象 / 0=そのパックだけ無効
  if (Number.isFinite(capFrom) && capFrom > 0 && price >= capFrom) {
    let capCoins = Math.floor(price * 0.99);   // 照会に失敗しても、購入額未満のままで安全側
    try {
      const limX = isGate ? gateSettings(config).maxWin : isJar ? jarSettings(config).maxWin : isReact ? reactSettings(config).maxWin : isMine ? mineSettings(config).maxWin : isBomb ? bombSettings(config).maxWin : (applySettings(config), CFG.maxWin);
      const { data: rv, error: re } = await supabase.rpc('game_reserve', { p_pack: String(pack.id), p_price: price, p_user: userId, p_limit: Math.round(limX * price) });
      if (!re && rv && Number.isFinite(Number(rv.cap))) { capCoins = Number(rv.cap); rid = rv.id || null; } else console.error('game_reserve failed', re);
    } catch (e) { console.error('game_reserve failed', e); }
    capX = capCoins / price;   // 最大獲得(購入額の何倍まで)
  }
  let set;
  try {
    if (isGate) {
      const gr = gateRound(price, config, capX);   // 回収上限(capX)があれば、その倍率を超える結果は引き直す
      set = { round: gr.round, total: gr.round.total, payScale: gr.payScale, failed: !!gr.round.failed };
    } else if (isJar) {
      const jr = jarRound(price, config, capX);   // 回収上限(capX)があれば、その倍率を超える結果は引き直す
      set = { round: jr.round, total: jr.round.total, payScale: jr.payScale };
    } else if (isReact) {
      const rr = reactRound(price, config, capX);   // 回収上限(capX)があれば、その倍率を超える結果は引き直す
      set = { round: rr.round, total: rr.round.total, payScale: rr.payScale };
    } else if (isMine) {
      const ms = mineSettings(config); if (capX !== null) ms.maxWin = Math.min(ms.maxWin, capX);
      set = genMine(price, ms);
    } else if (isBomb) {
      const bs = bombSettings(config); if (capX !== null) bs.maxWin = Math.min(bs.maxWin, capX);
      // 上限を超える結果は、払う額だけを切り下げず、引き直す(演出と払う額を一致させる)
      let blast = genBlast(); for (let t = 0; t < 200 && Math.round(price * blast.units / bs.D) > bs.maxWin * price; t++) blast = genBlast();
      set = { blast, D: bs.D, maxWin: bs.maxWin, total: bombCoin(blast.units, price, bs.D, bs.maxWin), spins: [] };
    } else { applySettings(config); CFG.price = price; if (capX !== null) CFG.maxWin = Math.min(CFG.maxWin, capX); set = genSet(); }
  } catch (e) { set = null; }
  if (!set || set.failed) {
    for (let i = 0; i < 5; i++) {   // 払い戻し
      const { data: cur } = await supabase.from('users').select('coin_points').eq('id', userId).single();
      const { data: ok } = await supabase.from('users').update({ coin_points: cur.coin_points + price })
        .eq('id', userId).eq('coin_points', cur.coin_points).select('coin_points').single();
      if (ok) break;
    }
    if (rid) { try { await supabase.from('cluster_sessions').update({ total_win: price, credited: true, result: { failed: true } }).eq('id', rid); } catch (e) {} }   // 確保した枠を戻す
    return res.status(500).json({ error: '抽選に失敗しました。コインは返却しました' });
  }

  // 商品設定(game_config.items): 獲得コインが範囲に入ったら、コインの代わりに商品(アイテム)を付与する
  // 付与した商品は通常のガチャ同様「アイテム」に入り、保持/コイン交換(claim_draw_item)を選べる
  const items = Array.isArray(config.items) ? config.items : [];
  const hit = set.total > 0 ? items.find(it => set.total >= Number(it.min) && set.total <= Number(it.max)) : null;
  let item = null;
  let balance = null;
  if (hit) {
    const expiresAt = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString();
    const { data: sess, error: sErr } = await supabase.from('draw_sessions').insert({
      user_id: userId, pack_id: packId, draw_count: 1, total_cost: price, currency: 'coin',
      results: [{ prize_name: hit.name, prize_tier: 'c', tier_label: isGate ? '雷神GATE' : isJar ? 'JamJamFruit' : isReact ? 'MonstoonZ' : isMine ? 'MINE MAX' : isBomb ? 'ボムブラスト' : 'FRUIT MAX', value_jp: set.total,
        exchange_type: hit.exchange_type || 'both', image_url: hit.image_url || null, is_converted: false, is_shipped: false }],
      expires_at: expiresAt,
    }).select('id').single();
    if (!sErr && sess) {
      item = { name: hit.name, image_url: hit.image_url || null, value: set.total, exchange_type: hit.exchange_type || 'both', sessionId: sess.id };
      balance = paid.coin_points;
    } else console.error('fruitmax item insert failed', sErr);
  }
  // 商品にならなかった場合(範囲外・商品設定なし・付与失敗)は、これまで通りコインを加算
  if (!item) {
    if (set.total > 0) {
      let known = paid.coin_points;   // 最初の1回は、購入時に確定した残高を使う(読み直さない)
      for (let i = 0; i < 8 && balance === null; i++) {
        let curPts = known; known = null;
        if (curPts === null || curPts === undefined) { const { data: cur } = await supabase.from('users').select('coin_points').eq('id', userId).single(); curPts = cur.coin_points; }
        const { data: ok } = await supabase.from('users').update({ coin_points: curPts + set.total })
          .eq('id', userId).eq('coin_points', curPts).select('coin_points').single();
        if (ok) balance = ok.coin_points;
      }
    } else {
      balance = paid.coin_points;
    }
  }

  const sessRow = {
    user_id: userId, pack_id: String(pack.id), price, total_win: set.total,
    credited: balance !== null,
    result: { ...(isGate ? { gate: item ? set.round : compactGate(set.round), payScale: set.payScale } : isJar ? { jar: item ? set.round : compactJar(set.round), payScale: set.payScale } : isReact ? { react: item ? set.round : compactRound(set.round), payScale: set.payScale } : isMine ? { round: set.round } : isBomb ? { blast: set.blast, D: set.D } : { spins: set.spins }), item: item ? { name: item.name, sessionId: item.sessionId } : null },
  };
  if (rid) {   // 確保済みの記録を、実際の結果に書き換える
    let upOk = false;
    try { const { error: ue } = await supabase.from('cluster_sessions').update({ total_win: sessRow.total_win, credited: sessRow.credited, result: sessRow.result }).eq('id', rid); upOk = !ue; } catch (e) {}
    if (!upOk) console.error('cluster_sessions reserve update failed', { rid, total: set.total });
  } else await saveSession(sessRow);

  if (balance === null) {
    return res.status(500).json({ error: '獲得コインの反映に失敗しました。サポートにお問い合わせください' });
  }
  return res.status(200).json({ set: (isMine || isReact || isJar || isGate) ? { round: set.round, total: set.total } : isBomb ? { blast: set.blast, D: set.D, total: set.total } : { spins: set.spins, total: set.total }, coin: balance, price, item });
}
