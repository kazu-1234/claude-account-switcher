// 別 PC との残量の共有（VS Code の「設定の同期」を利用）
//
// 各 PC は自分が実際に取得できた残量だけを globalState に書き、setKeysForSync で同期対象にする。
// 別の PC でそのアカウントを使っていれば、その PC が取得した値が「設定の同期」で届くので、
// この PC で使っていないアカウントの残量も、トークンを更新せずに正しく表示できる。
//
// 注意:
//   - 「設定の同期」がオフ、または同期の対象から「拡張機能」を外していると届かない（その場合はローカルの値だけで表示）
//   - 同期は数分おきなので、別 PC の値は少し遅れて届く
//   - 置くのは使用率・リセット時刻・取得時刻だけ。トークン・メールアドレスは置かない

const C = require('./config');
const A = require('./accounts');

let ctx = null; // activate で受け取る ExtensionContext（globalState を使うため）

// アカウント ID（accountUuid）から globalState のキーを作る
function keyOf(uuid) { return `${C.SHARE_KEY_PREFIX}${uuid}`; }

// この PC に登録されているスロットと、そのアカウント ID の組。ID が読めないスロットは共有しない
function slotUuids() {
  return A.listSavedSlots().map(slot => ({ slot, uuid: A.slotUuid(slot) })).filter(x => x.uuid);
}

// 同期するキーを VS Code に伝える。登録が増えたときにも呼び直す必要があるので、書き込みのたびに呼ぶ。
// setKeysForSync は毎回「全部のキー」で置き換わり、外したキーは同期先からも消える。
// そのため、トークン使用量のキー（tokenShare.js が読み書きする）も必ずここで一緒に渡す
function updateSyncKeys() {
  if (!ctx) return;
  ctx.globalState.setKeysForSync([...slotUuids().map(x => keyOf(x.uuid)), ...C.TOKEN_SLOT_KEYS]);
}

function init(context) {
  ctx = context;
  updateSyncKeys();
}

// ローカルのキャッシュのうち、共有済みの値より新しく取得できたものを globalState に書く。
// 古い値で新しい値を上書きしないよう、okAt（実際に取得できた時刻）を比べる
async function publish(cache) {
  if (!ctx) return;
  updateSyncKeys();
  for (const { slot, uuid } of slotUuids()) {
    const e = cache[slot];
    if (!e || !e.okAt) continue;
    const old = ctx.globalState.get(keyOf(uuid));
    if (old && old.okAt >= e.okAt) continue;
    try {
      await ctx.globalState.update(keyOf(uuid), { okAt: e.okAt, fiveHour: e.fiveHour || null, weekly: e.weekly || null });
    } catch { /* 表示用なので書けなくても続行 */ }
  }
}

// 共有されている値を、この PC のスロット番号で引ける形 { "<slot>": { okAt, fiveHour, weekly } } で返す
function bySlot() {
  const out = {};
  if (!ctx) return out;
  for (const { slot, uuid } of slotUuids()) {
    const v = ctx.globalState.get(keyOf(uuid));
    if (v && v.okAt) out[slot] = v;
  }
  return out;
}

module.exports = { init, publish, bySlot };
