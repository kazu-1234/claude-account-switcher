// トークン使用量の PC 間の共有（VS Code の「設定の同期」を利用）
//
// 固定の 4 つのキー（TOKEN_SLOT_KEYS）を用意し、1 台の PC が 1 つを使う。書くのは自分のキーだけなので、
// 複数の PC が同時に書いても、VS Code がキーごとに合わせてくれて互いの値は消えない。
//
// キー名に PC の ID を入れないのは、VS Code の同期が次のように動くため:
//   - setKeysForSync に登録したキーしか受け取れない → 知らない PC のキーは存在にも気づけない
//   - 前回同期したキーを登録から外すと、同期先からも消える → 他の PC の値を消してしまう
// 4 つとも全 PC が常に登録しておけば、どちらも起きない（登録は share.js の updateSyncKeys）。
//
// 2 台が同じキーを取ったら同期で片方の値が残るので、残らなかった PC は「自分の ID が無い」ことに気づき、
// 空いているキーへ書き直す。元の集計は各 PC の ledger.json にあるので失われない。
//
// 置くもの: { pc: ランダムな ID, at, since, acc: { アカウント ID: { 日: [5 種類のトークン数, ドル, 単価不明のトークン数] } } }
// 会話・ログイン情報・メール・フォルダ名・PC 名は置かない。

const C = require('./config');
const T = require('./tokens');

const USD_DIGITS = 1e4; // ドルは小数 4 桁に丸めて置く（同期するデータを小さくするため）

let ctx = null;
function init(context) { ctx = context; }

function slots() {
  return C.TOKEN_SLOT_KEYS.map((key, i) => {
    const v = ctx.globalState.get(key);
    return { key, no: i + 1, v: v && v.pc && v.acc ? v : null };
  });
}

// この PC の集計を書く。戻り値: 4 台分が埋まっていて書けなければ false
async function publish(ledger) {
  if (!ctx || !ledger.scannedAt) return true;
  const pc = T.pcId();
  if (!pc) return true;
  const now = Date.now();
  const all = slots();
  const [mine, ...extra] = all.filter(s => s.v && s.v.pc === pc);
  // 2 つのウィンドウが同時に別のキーを取ったときなど、余分に持っていたら空ける
  for (const s of extra) await ctx.globalState.update(s.key, undefined);

  const acc = {};
  for (const [id, days] of Object.entries(T.byAccount(ledger, T.firstDay(C.TOKEN_SHARE_DAYS)))) {
    if (id === T.UNKNOWN) continue; // アカウント不明の分は「このデバイス」だけに出すので送らない
    acc[id] = {};
    for (const [day, x] of Object.entries(days)) acc[id][day] = [...x.t, Math.round(x.usd * USD_DIGITS) / USD_DIGITS, x.unknown];
  }
  const value = { pc, at: ledger.scannedAt, since: ledger.since, acc };

  if (mine) {
    if (now - mine.v.at < C.TOKEN_SHARE_INTERVAL_MS || mine.v.at >= value.at) return true;
    await ctx.globalState.update(mine.key, value);
    return true;
  }
  const free = all.filter(s => !s.v || now - s.v.at > C.TOKEN_SLOT_EXPIRE_MS);
  if (!free.length) return false;
  // 複数の PC が同時に始めても重なりにくいよう、空きの中から無作為に選ぶ
  await ctx.globalState.update(free[Math.floor(Math.random() * free.length)].key, value);
  return true;
}

// 他の PC の値（no … 場所の番号 1〜4）。同じ PC の値が 2 つあれば新しい方だけを使う
function others() {
  if (!ctx) return [];
  const me = T.pcId(), byPc = new Map();
  for (const { v, no } of slots()) {
    if (!v || v.pc === me) continue;
    const old = byPc.get(v.pc);
    if (!old || old.at < v.at) byPc.set(v.pc, { ...v, no });
  }
  return [...byPc.values()];
}

// 他の PC の値から、アカウント 1 つの from 日以降の合計を出す
function totalFrom(v, accountId, from) {
  const out = T.zero();
  for (const [day, x] of Object.entries(v.acc[accountId] || {})) {
    if (day >= from) T.add(out, { t: x.slice(0, 5), usd: x[5], unknown: x[6] });
  }
  return out;
}

module.exports = { init, publish, others, totalFrom };
