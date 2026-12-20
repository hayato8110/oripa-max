// ランク限定ガチャの判定(サーバー側)。_ で始まるので、APIの関数数には数えられない
const RANKS = [['ランクなし', 0], ['ブロンズ', 100000], ['シルバー', 500000], ['ゴールド', 1500000], ['プラチナ', 2500000], ['ダイヤ', 10000000], ['シークレットVIP', 50000000]];
export function rankIdx(totalSpent, override) {
  const k = override ? RANKS.findIndex(r => r[0] === override) : -1;
  if (k >= 0) return k;
  for (let i = RANKS.length - 1; i >= 0; i--) if ((totalSpent || 0) >= RANKS[i][1]) return i;
  return 0;
}
// 引けない場合はメッセージ、引ける場合は null
export function rankLockMessage(pack, user) {
  if (!pack || !pack.rank_req || (user && user.is_admin)) return null;
  const need = RANKS.findIndex(r => r[0] === pack.rank_req);
  if (need < 0) return null;
  const my = rankIdx(user && user.total_spent, user && user.rank_override);
  const exact = pack.rank_req_mode === 'exact';
  if (exact ? my === need : my >= need) return null;
  return `このガチャは${pack.rank_req}${exact ? 'ランク限定' : 'ランク以上'}の会員さまだけが引けます`;
}
