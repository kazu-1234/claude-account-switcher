// トークン使用量の集計
//
// Claude Code の会話の記録（~/.claude/projects 以下の .jsonl）を読み、日 × アカウント × モデルごとに足し合わせる。
//
//   - 毎回全部は読まない: ファイルごとに「読み終えた位置」を覚え、増えた分だけ読む
//   - 二重に数えない: 同じ応答は何行にも、fork や再開では別ファイルにも写るので、数えた message.id を覚えて除く
//   - 複数ウィンドウ: ロックファイルを取れた 1 つだけが集計し、他は結果（ledger.json）を読む
//   - 位置・ID・集計は 1 つのファイルにまとめて一度に置き換える。別々に保存すると、途中で落ちたときに食い違うため
//
// アカウントの分け方: 記録の "session-owner" 行（会話のアカウント ID）と、この拡張が控えたログインの変化
// （switch-log.json）のうち、応答の時点で「後から変わった方」を使う。session-owner は非公式の形式で、
// 会話の途中で切り替えたときに追従するとは限らないので、控えと組み合わせている。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const C = require('./config');
const A = require('./accounts');
const cost = require('./cost');

const LEDGER_VERSION = 1;
const UNKNOWN = '?'; // アカウントが分からない分。「このデバイス」の合計にだけ入れる
const DAY_MS = 24 * 60 * 60 * 1000;
const NEWLINE = 10;  // '\n' の文字コード
// 行を JSON として読む前のふるい分け。大きな行の大半は関係ないので、これで読む量を減らす
const MARK_ASSISTANT = Buffer.from('"type":"assistant"');
const MARK_OWNER = Buffer.from('"type":"session-owner"');

// ---------- 日付（日本時間） ----------

function dayOf(ms) { return new Date(ms + C.DAY_OFFSET_MS).toISOString().slice(0, 10); }
// 今日を含む直近 n 日の最初の日
function firstDay(n, now = Date.now()) { return dayOf(now - (n - 1) * DAY_MS); }

// ---------- 保存 ----------

// 一時ファイルに書いてから名前を変える。書きかけのファイルを他のウィンドウに読ませないため
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    A.writeText(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch { /* 作れていなければ何もしない */ }
    throw e;
  }
}

function emptyLedger() { return { v: LEDGER_VERSION, scannedAt: 0, since: '', files: {}, ids: {}, days: {} }; }

// 無ければ空。読めない（使用中など）ときは例外にして、空の集計で上書きしてしまうのを防ぐ
function readLedger() {
  let text;
  try { text = fs.readFileSync(C.TOKEN_LEDGER_FILE, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return emptyLedger();
    throw e;
  }
  try {
    const l = JSON.parse(text);
    if (l && l.v === LEDGER_VERSION && l.files && l.ids && l.days) return l;
  } catch { /* 壊れている → 下で退避して作り直す */ }
  try { fs.renameSync(C.TOKEN_LEDGER_FILE, `${C.TOKEN_LEDGER_FILE}.broken`); } catch { /* 他のウィンドウが退避済み */ }
  return emptyLedger();
}

// 表示用。ファイルが変わったときだけ読み直す
let cached = null, cachedMtime = -1;
function load() {
  let mtime = 0;
  try { mtime = fs.statSync(C.TOKEN_LEDGER_FILE).mtimeMs; } catch { /* まだ無い */ }
  if (!cached || mtime !== cachedMtime) { cached = readLedger(); cachedMtime = mtime; }
  return cached;
}

// ---------- ロック ----------

// 取れたら自分の印（文字列）、他のウィンドウが集計中なら null
function acquireLock() {
  fs.mkdirSync(C.TOKEN_DIR, { recursive: true });
  const id = crypto.randomUUID();
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(C.TOKEN_LOCK_FILE, id, { flag: 'wx' }); // wx … すでにあれば失敗する（同時に作れるのは 1 つだけ）
      return id;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    try {
      if (Date.now() - fs.statSync(C.TOKEN_LOCK_FILE).mtimeMs < C.TOKEN_LOCK_STALE_MS) return null;
      fs.unlinkSync(C.TOKEN_LOCK_FILE); // 落ちたウィンドウが残したもの
    } catch { /* ちょうど外れた → もう一度試す */ }
  }
  return null;
}
function ownsLock(id) { return A.readText(C.TOKEN_LOCK_FILE) === id; }
function touchLock(id) {
  if (!ownsLock(id)) throw new Error('集計のロックを失いました');
  const now = new Date();
  fs.utimesSync(C.TOKEN_LOCK_FILE, now, now);
}
function releaseLock(id) {
  try { if (ownsLock(id)) fs.unlinkSync(C.TOKEN_LOCK_FILE); } catch { /* 期限切れで外れる */ }
}

// ---------- 切り替えの控え ----------
// 形: [{ at: 時刻, id: アカウント ID }]（変わったときだけ 1 件足す）

function readSwitchLog() {
  try {
    const v = JSON.parse(A.readText(C.TOKEN_SWITCH_LOG));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function noteAccount(id) {
  if (!id) return; // 追加の途中など、まだ誰かわからないとき
  const log = readSwitchLog();
  if (log.length && log[log.length - 1].id === id) return;
  log.push({ at: Date.now(), id });
  writeAtomic(C.TOKEN_SWITCH_LOG, JSON.stringify(log.slice(-C.TOKEN_SWITCH_LOG_MAX)));
}

// 応答の時刻 ts のアカウント。own … その会話の [[変わった時刻, ID], …]（古い順）
function accountAt(ts, own, log) {
  const s = log.findLast(x => x.at <= ts);
  // 最初の session-owner より前の応答は、同じ会話の最初の持ち主のものとみなす
  const h = own.findLast(x => x[0] <= ts) || own[0];
  if (h && (!s || h[0] >= s.at)) return h[1];
  return s ? s.id : UNKNOWN;
}

// ---------- 記録を読む ----------

async function listLogs(dir, out = []) {
  let entries;
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (e) {
    if (e.code === 'ENOENT') return out; // まだ会話が無い、または途中で消えた
    throw e;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) await listLogs(p, out);
    else if (e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

// サブエージェントの記録（<会話>/subagents/…）には session-owner が無いので、親の会話のファイルを見る
function ownerFileOf(rel) {
  const parts = rel.split(path.sep);
  const i = parts.indexOf('subagents');
  return i > 0 ? `${parts.slice(0, i).join(path.sep)}.jsonl` : rel;
}

// 1 行を読み、応答なら rows に足す
function readLine(line, rel, state, rows) {
  const isOwner = line.includes(MARK_OWNER);
  if (!isOwner && !line.includes(MARK_ASSISTANT)) return;
  let r;
  try { r = JSON.parse(line.toString('utf8')); } catch { return; } // 壊れた行は飛ばす
  if (r.type === 'session-owner') {
    if (typeof r.accountUuid === 'string' && r.accountUuid) state.owner = r.accountUuid;
    return;
  }
  const m = r.message, u = m && m.usage;
  const ts = Date.parse(r.timestamp);
  // "<synthetic>" は Claude Code が作ったエラー文などで、API は使っていない
  if (r.type !== 'assistant' || !u || !Number.isFinite(ts) || !m.model || m.model === '<synthetic>') return;
  const last = state.own[state.own.length - 1];
  if (state.owner && (!last || last[1] !== state.owner)) state.own.push([ts, state.owner]);
  const n = v => (Number.isFinite(v) && v > 0 ? v : 0);
  const cc = u.cache_creation;
  // 5分・1時間の内訳が無い古い形式は、既定の 5 分として数える
  const t = [n(u.input_tokens), cc ? n(cc.ephemeral_5m_input_tokens) : n(u.cache_creation_input_tokens),
    cc ? n(cc.ephemeral_1h_input_tokens) : 0, n(u.cache_read_input_tokens), n(u.output_tokens)];
  rows.push({ id: m.id || r.uuid, ts, rel, copy: !!r.forkedFrom, key: cost.modelKey(m.model, u, t), t });
}

// ファイルの続き（state.off から）を読む。書きかけの最後の行は、改行が付く次回に回す
async function readNew(file, size, rel, state, rows, onChunk) {
  const fh = await fs.promises.open(file, 'r');
  try {
    let pos = state.off, parts = []; // parts … まだ改行が来ていない行の断片
    while (pos < size) {
      const buf = Buffer.allocUnsafe(Math.min(C.TOKEN_READ_CHUNK, size - pos));
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      onChunk();
      const chunk = buf.subarray(0, bytesRead);
      let start = 0, nl;
      while ((nl = chunk.indexOf(NEWLINE, start)) >= 0) {
        const piece = chunk.subarray(start, nl);
        readLine(parts.length ? Buffer.concat([...parts, piece]) : piece, rel, state, rows);
        parts = [];
        start = nl + 1;
        state.off = pos + start;
      }
      if (start < bytesRead) parts.push(chunk.subarray(start));
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
}

// ---------- 集計 ----------

// 増えた分を集計して保存する。他のウィンドウが集計中なら何もしない
async function scan() {
  const lock = acquireLock();
  if (!lock) return;
  try {
    const ledger = readLedger();
    const now = Date.now();
    const cutoff = firstDay(C.TOKEN_KEEP_DAYS, now);
    const cutoffMs = Date.parse(`${cutoff}T00:00:00Z`) - C.DAY_OFFSET_MS;
    const rows = [], files = {};
    let changed = false, touchedAt = now;
    // 長い集計（初回）の間、ロックが期限切れとみなされないよう時々更新する
    const keepLock = () => {
      if (Date.now() - touchedAt > C.TOKEN_LOCK_STALE_MS / 10) { touchLock(lock); touchedAt = Date.now(); }
    };

    for (const file of await listLogs(C.PROJECTS_DIR)) {
      const rel = path.relative(C.PROJECTS_DIR, file);
      let st;
      try { st = await fs.promises.stat(file); } catch { continue; } // 途中で消えた
      const old = ledger.files[rel];
      if (!old && st.mtimeMs < cutoffMs) continue; // 残す期間より古い応答しか入っていない
      const state = old ? { ...old, own: [...old.own] } : { off: 0, owner: '', own: [] };
      if (st.size < state.off) { state.off = 0; state.owner = ''; state.own = []; } // 作り直された → 最初から（数えた分は ID で除く）
      files[rel] = state;
      if (st.size === state.off) continue;
      const before = state.off;
      try {
        await readNew(file, st.size, rel, state, rows, keepLock);
      } catch (e) {
        if (e.message.includes('ロック')) throw e;
        continue; // 使用中など。読めた所までを数え、続きは次回
      }
      if (state.off !== before) changed = true;
    }
    if (Object.keys(ledger.files).some(rel => !files[rel])) changed = true; // 消えたファイルの位置を忘れる

    // 写し（fork）は元の応答より後に、同じ応答の行は早い順に数える。日とアカウントが元の応答のものになる
    rows.sort((a, b) => (a.copy - b.copy) || (a.ts - b.ts));
    const log = readSwitchLog();
    for (const r of rows) {
      const day = dayOf(r.ts);
      if (day < cutoff || Object.hasOwn(ledger.ids, r.id)) continue;
      ledger.ids[r.id] = day;
      const acc = accountAt(r.ts, (files[ownerFileOf(r.rel)] || files[r.rel]).own, log);
      const sum = (((ledger.days[day] ??= {})[acc] ??= {})[r.key] ??= [0, 0, 0, 0, 0]);
      r.t.forEach((v, i) => { sum[i] += v; });
    }

    // 古い日の集計と ID を消す
    for (const day of Object.keys(ledger.days)) if (day < cutoff) { delete ledger.days[day]; changed = true; }
    for (const id of Object.keys(ledger.ids)) if (ledger.ids[id] < cutoff) { delete ledger.ids[id]; changed = true; }

    if (!changed && ledger.scannedAt) return;
    ledger.files = files;
    ledger.scannedAt = now;
    ledger.since ||= Object.keys(ledger.days).sort()[0] || dayOf(now);
    touchLock(lock); // 保存の直前に、まだ自分のロックかを確かめる
    writeAtomic(C.TOKEN_LEDGER_FILE, JSON.stringify(ledger));
  } finally {
    releaseLock(lock);
  }
}

// ---------- 合計 ----------
// 合計の形: { t: [5 種類のトークン数], usd: 単価が分かる分のドル, unknown: 単価不明のトークン数 }

function zero() { return { t: [0, 0, 0, 0, 0], usd: 0, unknown: 0 }; }
function add(a, b) {
  b.t.forEach((v, i) => { a.t[i] += v; });
  a.usd += b.usd;
  a.unknown += b.unknown;
  return a;
}
// { モデル: [5 種類] } を合計にする
function totalOf(models) {
  const out = zero();
  for (const [key, t] of Object.entries(models)) {
    const usd = cost.usdOf(key, t);
    add(out, { t, usd: usd ?? 0, unknown: usd === null ? t.reduce((a, b) => a + b, 0) : 0 });
  }
  return out;
}
// from 日以降を { アカウント ID: { 日: 合計 } } にする
function byAccount(ledger, from) {
  const out = {};
  for (const [day, accs] of Object.entries(ledger.days)) {
    if (day < from) continue;
    for (const [acc, models] of Object.entries(accs)) (out[acc] ??= {})[day] = totalOf(models);
  }
  return out;
}

// この PC のランダムな ID（PC 名などからは作らない）
function pcId() {
  const read = () => { try { return JSON.parse(A.readText(C.TOKEN_PC_FILE)).id || ''; } catch { return ''; } };
  const id = read();
  if (id) return id;
  fs.mkdirSync(C.TOKEN_DIR, { recursive: true });
  // wx で作る。他のウィンドウが先に作っていたら、そちらを使う
  try { fs.writeFileSync(C.TOKEN_PC_FILE, JSON.stringify({ id: crypto.randomUUID() }), { flag: 'wx' }); } catch { /* 作成済み */ }
  return read();
}

module.exports = { UNKNOWN, dayOf, firstDay, load, scan, noteAccount, accountAt, zero, add, byAccount, pcId };
