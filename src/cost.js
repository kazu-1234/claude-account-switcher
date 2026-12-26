// トークン数 → 金額（API 換算の目安）
//
// 単価は config.js の MODEL_PRICES。ドルで計算し、表示するときに 1 日 1 回取得したレートで円に直す。

const C = require('./config');
const A = require('./accounts');

// ---------- 単価 ----------

// 記録のモデル名を単価表の名前にそろえる（"claude-haiku-4-5-20251001" のような日付付きの名前から日付を外す）
function baseModel(model) { return String(model || '').replace(/-\d{8}$/, ''); }

// 集計で使うモデルの名前を作る。同じモデルでも単価が変わる条件（長い入力・高速・米国内）は印を付けて分けて数える。
// 応答ごとに決まる条件なので、日ごとに足し合わせたあとでは区別できないため
function modelKey(model, usage, tokens) {
  const base = baseModel(model);
  const long = C.LONG_PROMPT[base];
  let key = base;
  if (long && tokens[0] + tokens[1] + tokens[2] + tokens[3] > long.over) key += '#long';
  if (usage.speed === 'fast') key += '#fast';
  if (usage.inference_geo === 'us') key += '#us';
  return key;
}

// 1 つのモデルのトークン数（5 種類）をドルにする。単価が分からなければ null
function usdOf(key, tokens) {
  const [base, ...marks] = key.split('#');
  const price = Object.hasOwn(C.MODEL_PRICES, base) ? C.MODEL_PRICES[base] : null;
  if (!price) return null;
  let times = 1;
  if (marks.includes('long')) times *= C.LONG_PROMPT[base]?.times || 1;
  if (marks.includes('fast')) {
    if (!C.FAST_TIMES[base]) return null;
    times *= C.FAST_TIMES[base];
  }
  if (marks.includes('us')) times *= C.US_ONLY_TIMES;
  return tokens.reduce((sum, n, i) => sum + n * price[i], 0) * times / 1e6;
}

// ---------- ドル円レート ----------
// 形: { date: レートの日付, rate, okDay: 取得できた日（日本時間）, triedAt: 最後に試した時刻 }

function loadRate() {
  try {
    const r = JSON.parse(A.readText(C.TOKEN_RATE_FILE));
    return r && typeof r === 'object' ? r : {};
  } catch { return {}; }
}

// 今日まだ取得していなければ取りに行く。失敗したら前回の値を残し、しばらく（RATE_RETRY_MS）試さない
async function ensureRate(today) {
  const prev = loadRate();
  if (prev.okDay === today || Date.now() - (prev.triedAt || 0) < C.RATE_RETRY_MS) return;
  // 先に「試した時刻」を書き、他のウィンドウが同時に取りに行くのを防ぐ
  const next = { ...prev, triedAt: Date.now() };
  A.writeText(C.TOKEN_RATE_FILE, JSON.stringify(next));
  try {
    const res = await fetch(C.RATE_URL, { signal: AbortSignal.timeout(C.HTTP_TIMEOUT_MS) });
    const body = res.ok ? await res.json() : null;
    if (!body || body.quote !== 'JPY' || !(Number.isFinite(body.rate) && body.rate > 0)) return;
    A.writeText(C.TOKEN_RATE_FILE, JSON.stringify({ ...next, date: String(body.date || today), rate: body.rate, okDay: today }));
  } catch { /* 通信できないときは前回の値を使う */ }
}

module.exports = { modelKey, usdOf, loadRate, ensureRate };
