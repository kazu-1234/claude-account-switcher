// 残量（5時間枠・週枠の使用率）の取得
//
// Claude Code 本体が /usage 表示に使っている非公式 API を、保存済みトークンで呼ぶ。
// BAN・負荷のリスクを下げるための方針:
//   - 読み取り専用の API だけを使う
//   - 取得結果は全ウィンドウ共通のキャッシュファイルに保存し、間隔内は再取得しない
//   - 失敗が続いたら待ち時間を倍々に延ばす（指数バックオフ）
//   - トークンは「読むだけ」。更新（refresh）は Claude Code 本体だけが行う
//     （拡張が Claude Code を名乗ってトークンを取り直すと、外部ツールによる「なりすまし」に見えかねないため）
//   - 使っていないアカウントは、保存済みトークンが期限内のときだけ取得し、切れていれば取得しない
//     （使っていないアカウントの使用量は増えないので、前回の値とリセット時刻から表示できる。applyView を参照）

const C = require('./config');
const A = require('./accounts');

// ---------- キャッシュ ----------
// 形: { "<slot>": { fetchedAt, fiveHour:{pct,resetsAt}, weekly:{pct,resetsAt}, error, failCount, nextTryAt } }

function loadCache() {
  try { return JSON.parse(A.readText(C.USAGE_CACHE_FILE) || '{}'); } catch { return {}; }
}
function saveCache(cache) {
  try { A.writeText(C.USAGE_CACHE_FILE, JSON.stringify(cache, null, 2)); } catch { /* 表示用なので失敗しても続行 */ }
}

// ---------- HTTP ----------

// fetch を 1 回呼ぶ。接続できなかったときの Node の英語メッセージ（"fetch failed" 等）は日本語に置き換える
async function fetchOnce(url, options) {
  try {
    return await fetch(url, { ...options, signal: AbortSignal.timeout(C.HTTP_TIMEOUT_MS) });
  } catch (e) {
    const err = new Error(e?.name === 'TimeoutError' ? '通信タイムアウト' : '通信エラー');
    err.network = true; // サーバーまで届かなかった印（再試行してよい失敗）
    throw err;
  }
}

async function httpJson(url, options) {
  let res;
  try {
    res = await fetchOnce(url, options);
  } catch (e) {
    if (!e.network) throw e;
    // 一時的な切断のことが多いので、少し待って 1 回だけやり直す（それでも駄目なら呼び出し側でバックオフ）
    await new Promise(r => setTimeout(r, C.HTTP_RETRY_DELAY_MS));
    res = await fetchOnce(url, options);
  }
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* JSON でない応答（HTML のエラーページ等） */ }
  return { status: res.status, body };
}

// API の応答から 5h / 1w を取り出す。
// 新形式は limits 配列（kind: "session" = 5時間枠, "weekly_all" = 週枠、percent は 0〜100）。
// 旧形式の five_hour / seven_day（utilization も 0〜100）にも対応しておく。
function parseUsage(body) {
  const pick = (kind, legacyKey) => {
    const lim = Array.isArray(body.limits) ? body.limits.find(l => l && l.kind === kind) : null;
    if (lim && typeof lim.percent === 'number') return { pct: lim.percent, resetsAt: lim.resets_at || null };
    const old = body[legacyKey];
    if (old && typeof old.utilization === 'number') return { pct: old.utilization, resetsAt: old.resets_at || null };
    return null;
  };
  return { fiveHour: pick('session', 'five_hour'), weekly: pick('weekly_all', 'seven_day') };
}

// ---------- トークン ----------

function readCreds(file) {
  try { return JSON.parse(A.readText(file)); } catch { return null; }
}

function isExpired(oauth) {
  return !oauth || !oauth.expiresAt || oauth.expiresAt - C.TOKEN_EXPIRY_MARGIN_MS < Date.now();
}

// スロット 1 つ分の残量を取得する。取得しなかった（使っていないアカウントのトークンが期限切れ）ときは null
async function fetchSlot(slot, isActive) {
  let token;
  if (isActive) {
    // 使用中アカウントは Claude Code 本体のファイルを読むだけ
    const oauth = (readCreds(C.CRED_FILE) || {}).claudeAiOauth;
    if (!oauth) throw new Error('未ログイン');
    if (isExpired(oauth)) throw new Error('トークン期限切れ（Claude を使うと自動更新）');
    token = oauth.accessToken;
  } else {
    const oauth = (readCreds(A.credPath(slot)) || {}).claudeAiOauth;
    if (!oauth) throw new Error('未ログイン');
    // 期限切れなら取得しない（トークンの更新はしない）。表示は前回の値・別 PC の値・リセット時刻からの推定に任せる
    if (isExpired(oauth)) return null;
    token = oauth.accessToken;
  }

  const r = await httpJson(C.USAGE_URL, {
    headers: { Authorization: `Bearer ${token}`, 'anthropic-beta': C.OAUTH_BETA, 'Content-Type': 'application/json' }
  });
  if (r.status !== 200 || !r.body) throw new Error(r.status === 429 ? '取得制限中' : `取得不可 (${r.status})`);
  return parseUsage(r.body);
}

// 全スロットの残量を更新してキャッシュを返す。
//   intervalMin … 定時更新の間隔（分）。失敗時の待ち時間の基準に使う
//   freshMs     … 前回取得からこの時間以内のスロットはキャッシュをそのまま使う（他ウィンドウが取得済みなど）
//   force       … true なら上の判定とバックオフを無視して取得（手動更新ボタン）
let running = null; // 同じウィンドウ内で二重に走らせない
function refreshAll(intervalMin, freshMs, force) {
  if (running) return running;
  running = (async () => {
    const cache = loadCache();
    const cur = A.getCurrent();
    const now = Date.now();
    for (const slot of A.listSavedSlots()) {
      const prev = cache[slot] || {};
      // 他ウィンドウが取得したばかり／バックオフ中ならスキップ
      if (!force && prev.fetchedAt && now - prev.fetchedAt < freshMs) continue;
      if (!force && prev.nextTryAt && now < prev.nextTryAt) continue;
      try {
        const u = await fetchSlot(slot, slot === cur);
        if (!u) {
          // 取得しなかっただけなので失敗扱いにしない（前回の値はそのまま残し、エラー表示だけ消す）
          cache[slot] = { ...prev, error: null, failCount: 0, nextTryAt: null };
          continue;
        }
        // okAt … 実際に取得できた時刻。fetchedAt は失敗時も更新されるので、値の新しさの比較には okAt を使う
        const at = Date.now();
        cache[slot] = { fetchedAt: at, okAt: at, fiveHour: u.fiveHour, weekly: u.weekly, error: null, failCount: 0 };
      } catch (e) {
        const failCount = (prev.failCount || 0) + 1;
        // 失敗するたびに間隔を 2 倍（上限あり）。古い数値は残して「取得不可」と併記する
        const waitMin = Math.min(intervalMin * 2 ** (failCount - 1), C.BACKOFF_MAX_MIN);
        cache[slot] = { ...prev, error: e.message || '取得不可', failCount, fetchedAt: Date.now(), nextTryAt: Date.now() + waitMin * 60000 };
      }
    }
    saveCache(cache);
    return cache;
  })().finally(() => { running = null; });
  return running;
}

// ---------- 表示用の値 ----------

// 1 つの枠（5時間 / 週）について、リセット時刻を過ぎていれば 0% とみなす。
// 使っていない間は使用量が増えないので、前回の値のあとにリセットが来たなら今は 0% のはず（estimated = 推定の印）
function afterReset(u) {
  if (!u || !u.resetsAt) return u;
  const t = new Date(u.resetsAt).getTime();
  return t > Date.now() ? u : { pct: 0, resetsAt: null, estimated: true };
}

// ローカルのキャッシュと別 PC から届いた値（shared … { "<slot>": { okAt, fiveHour, weekly } }）を合わせ、
// スロットごとに「新しく取得できた方」を採用してからリセットを反映した、表示用のキャッシュを返す。
// remoteAt … 別 PC の値を使ったときの取得時刻（画面で「別の PC の値」と示すため）
function applyView(cache, shared) {
  const out = {};
  const slots = new Set([...Object.keys(cache), ...Object.keys(shared || {})]);
  for (const slot of slots) {
    let e = cache[slot] ? { ...cache[slot] } : {};
    const r = shared && shared[slot];
    if (r && r.okAt && r.okAt > (e.okAt || 0)) {
      e = { ...e, fiveHour: r.fiveHour, weekly: r.weekly, okAt: r.okAt, remoteAt: r.okAt, error: null };
    }
    e.fiveHour = afterReset(e.fiveHour);
    e.weekly = afterReset(e.weekly);
    out[slot] = e;
  }
  return out;
}

module.exports = { loadCache, refreshAll, applyView };
