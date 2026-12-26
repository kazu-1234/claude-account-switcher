// 調整値まとめ
//
// 後から変えそうな値（間隔・しきい値・パス・URL・表示文言の書式など）はすべてここに置き、
// 各処理ファイルでは直書きしない。ユーザー設定（settings.json）で上書きできるものは
// extension.js 側で読み取って、ここの値を既定値として使う。

const path = require('path');
const os = require('os');

// ===== モデル別の単価（トークン使用量の API 換算に使う） =====
// 100 万トークンあたりのドル。並びは [通常入力, キャッシュ書き込み5分, 同1時間, キャッシュ読み取り, 出力]。
// 値は公式の料金ページのもの（2026-12-27 に確認）。新しいモデルが出たらここに 1 行足す。
//   https://platform.claude.com/docs/en/about-claude/pricing
// ここに無いモデルは 0 円にせず「単価不明」と表示する
const MODEL_PRICES = {
  'claude-fable-5-2':  [8, 10, 16, 0.20, 40],
  'claude-mythos-5-2': [8, 10, 16, 0.20, 40],
  'claude-fable-5-1':  [10, 12.5, 20, 0.25, 50],
  'claude-mythos-5-1': [10, 12.5, 20, 0.25, 50],
  'claude-fable-5':    [10, 12.5, 20, 1, 50],
  'claude-mythos-5':   [10, 12.5, 20, 1, 50],
  'claude-opus-5-6':   [4, 5, 8, 0.20, 20],
  'claude-opus-5-5':   [4, 5, 8, 0.20, 20],
  'claude-opus-5':     [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-8':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-7':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-6':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-5':   [5, 6.25, 10, 0.50, 25],
  'claude-opus-4-1':   [15, 18.75, 30, 1.50, 75],
  'claude-opus-4':     [15, 18.75, 30, 1.50, 75],
  'claude-sonnet-5-6': [2, 2.5, 4, 0.10, 10],
  'claude-sonnet-5-5': [2, 2.5, 4, 0.10, 10],
  'claude-sonnet-5':   [2, 2.5, 4, 0.20, 10],
  'claude-sonnet-4-6': [3, 3.75, 6, 0.30, 15],
  'claude-sonnet-4-5': [3, 3.75, 6, 0.30, 15],
  'claude-sonnet-4':   [3, 3.75, 6, 0.30, 15],
  'claude-haiku-5-5':  [0.10, 0.125, 0.20, 0.01, 0.50],
  'claude-haiku-4-5':  [1, 1.25, 2, 0.10, 5]
};
// 入力（キャッシュ分も含む）がこのトークン数を超えた応答は割高になるモデルと、その倍率
const LONG_PROMPT = { 'claude-haiku-5-5': { over: 100000, times: 5 } };
// 高速モード（usage.speed が "fast"）の倍率。ここに無いモデルの高速モードは「単価不明」にする
const FAST_TIMES = {
  'claude-fable-5-2': 2, 'claude-mythos-5-2': 2, 'claude-opus-5-6': 2, 'claude-opus-5-5': 2, 'claude-opus-5': 2
};
const US_ONLY_TIMES = 1.1;            // 米国内だけでの処理（usage.inference_geo が "us"）の倍率

// ===== パス（Claude Code 本体のログイン情報の置き場所） =====
// Claude Code は Windows では次の 2 か所にログイン情報を持つ。
//   .credentials.json … OAuth トークン本体（accessToken / refreshToken / 期限）
//   .claude.json の "oauthAccount" … メールや組織 ID などの表示用情報
const HOME = os.homedir();
const CLAUDE_DIR = path.join(HOME, '.claude');
const CRED_FILE = path.join(CLAUDE_DIR, '.credentials.json');
const STATE_FILE = path.join(HOME, '.claude.json');
// セッション記録（会話ログ）の置き場所。処理中かどうかの判定に使う
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');

// ===== 保存先（switch-account.ps1 と同じ形式・同じ場所にして互換を保つ） =====
const ACCOUNTS_DIR = path.join(CLAUDE_DIR, 'accounts');
const CURRENT_FILE = path.join(ACCOUNTS_DIR, 'current.txt');
// 残量の取得結果を全ウィンドウで共有するキャッシュ（同じ API を何度も叩かないため）
const USAGE_CACHE_FILE = path.join(ACCOUNTS_DIR, 'usage-cache.json');
// 切替の合図ファイル。他ウィンドウはこれの変化を見て再読み込みする
const SWITCH_EVENT_FILE = path.join(ACCOUNTS_DIR, 'switch-event.json');

// ===== 表示 =====
const LABEL_PREFIX = '登録';          // スロット "1" → 「登録1」
const STATUS_PRIORITY = 1000;         // ステータスバー右側での並び順（大きいほど左寄り）
const WARN_PERCENT = 80;              // この使用率以上で警告色
const ERROR_PERCENT = 95;             // この使用率以上でエラー色
// 残り時間は時間とともに減るので、ステータスバーをこの間隔で描き直す（キャッシュを読むだけで API は叩かない）
const STATUS_TICK_MS = 60 * 1000;
// 週枠のリセット曜日の表記（Date.getDay() の 0=日 … 6=土 に対応）
const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土'];

// ===== 残量 API（非公式。Claude Code 本体が使っているもの） =====
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const OAUTH_BETA = 'oauth-2025-04-20';
const HTTP_TIMEOUT_MS = 15000;
// 接続そのものの失敗（再読み込み直後の一時的な切断など。Node では "fetch failed" になる）のときだけ、
// この時間待って 1 回だけ再試行する。サーバーが応答を返した失敗（401・429 など）は再試行しない
const HTTP_RETRY_DELAY_MS = 3000;
// 取得タイミング: 起動中は「毎時、分がこの値の倍数になる時刻」（既定 10 → :00, :10, :20 …）に取得する。
// きっちり同じ秒に揃うと機械的なアクセスに見えるので、毎回 ±JITTER 秒の範囲でランダムにずらす。
const USAGE_INTERVAL_MIN_DEFAULT = 10; // 既定の間隔（分）。API への問い合わせを減らすため 10 分
const USAGE_INTERVAL_MIN_FLOOR = 2;   // これより短くはしない（サーバー負荷・BAN リスク対策）
const SCHEDULE_JITTER_SEC = 20;       // 定時からのずらし幅（±秒）
// 他のウィンドウがこの秒数以内に取得済みなら、定時になっても取得しない（複数ウィンドウでの重複防止）。
// ずらし幅の 2 倍（最大 40 秒差）より長く、間隔（既定 10 分）より十分短い値にする
const SHARED_FRESH_SEC = 120;
const BACKOFF_MAX_MIN = 60;           // 失敗が続いたときの最大待ち（分）
const TOKEN_EXPIRY_MARGIN_MS = 60 * 1000; // 期限の 1 分前から「切れた」とみなす

// ===== 別 PC との残量の共有（VS Code の「設定の同期」を使う） =====
// globalState に「アカウントの ID ごと」のキーで残量を置き、setKeysForSync で同期対象にする。
// 登録番号（登録1・登録2）は PC ごとに違うことがあるので、どの PC でも同じアカウント ID（accountUuid）をキーにする。
// アカウントごとに別キーにするのは、2 台が別々のアカウントの値を書いても互いに上書きし合わないようにするため。
// 置くのは使用率・リセット時刻・取得時刻だけ（トークンやメールアドレスは置かない）
const SHARE_KEY_PREFIX = 'claudeAccount.sharedUsage.';

// ===== トークン使用量（会話の記録から集計） =====
// 集計の保存先。ログイン情報のある accounts とは分ける。VS Code・Cursor の全ウィンドウで共通
const TOKEN_DIR = path.join(CLAUDE_DIR, 'account-usage');
const TOKEN_LEDGER_FILE = path.join(TOKEN_DIR, 'ledger.json');     // 読み終えた位置と日ごとの集計
const TOKEN_LOCK_FILE = path.join(TOKEN_DIR, 'ledger.lock');       // 同時に集計するのを 1 つだけにする目印
const TOKEN_SWITCH_LOG = path.join(TOKEN_DIR, 'switch-log.json');  // ログイン中のアカウントが変わった時刻の控え
const TOKEN_PC_FILE = path.join(TOKEN_DIR, 'pc.json');             // この PC のランダムな ID
const TOKEN_RATE_FILE = path.join(TOKEN_DIR, 'rate.json');         // ドル円レート
const TOKEN_PERIODS = [1, 7, 30];                 // 画面で選べる期間（今日を含む直近の日数）
const TOKEN_KEEP_DAYS = 40;                       // 日ごとの集計と応答 ID を残す日数（30 日表示に余裕を足した値）
const TOKEN_TICK_MS = 60 * 1000;                  // 記録の増えた分を読む間隔
const TOKEN_READ_CHUNK = 1024 * 1024;             // 1 回に読む大きさ。小さく区切って他の処理を止めないようにする
const TOKEN_LOCK_STALE_MS = 3 * 60 * 1000;        // 更新がこの時間止まったロックは、落ちたウィンドウの残りとみなす
const TOKEN_SWITCH_LOG_MAX = 500;                 // 控えに残す件数
const DAY_OFFSET_MS = 9 * 60 * 60 * 1000;         // 日の区切りを日本時間の 0 時にするためのずれ（UTC+9）
// 同期するキー。1 台の PC が 1 つを使う（最大 4 台）。固定の名前にする理由は tokenShare.js の説明を参照
const TOKEN_SLOT_KEYS = [1, 2, 3, 4].map(n => `claudeAccount.tokenUsage.${n}`);
const TOKEN_SHARE_DAYS = 30;                      // 同期する日数
const TOKEN_SHARE_INTERVAL_MS = 10 * 60 * 1000;   // 同期用の値を書く間隔の下限
const TOKEN_SLOT_EXPIRE_MS = 30 * 24 * 60 * 60 * 1000; // この期間更新の無い PC の場所は再利用する
// ドル円レート（無料・登録不要）。通貨名以外は送らない
const RATE_URL = 'https://api.frankfurter.dev/v2/rate/usd/jpy';
const RATE_RETRY_MS = 60 * 60 * 1000;             // 取得に失敗したとき、次に試すまでの時間

// ===== 自動更新（GitHub Releases） =====
// 最新リリースの情報を返す GitHub API。tag_name（例 "v0.3.0"）と assets（.vsix の URL）を使う
const UPDATE_API_URL = 'https://api.github.com/repos/kazu-1234/claude-account-switcher/releases/latest';
// GitHub API は User-Agent ヘッダが無いと拒否するので、拡張名を名乗る
const UPDATE_USER_AGENT = 'claude-account-switcher';
// 起動時の自動確認はこの時間に 1 回まで（複数ウィンドウでの重複と、無認証 API の 60 回/時 制限対策）
const UPDATE_CHECK_INTERVAL_HOURS = 6;

// ===== 処理中判定 =====
// 会話ログ（*.jsonl）が直近 BUSY_SECONDS 秒以内に書き込まれていれば「Claude が処理中」とみなす
const BUSY_SECONDS = 8;
// 「処理が終わってから」を選んだとき、ログ更新が IDLE_SECONDS 秒止まったら終わったとみなす
// （ツール実行中は数秒ログが止まることがあるので BUSY より長め）
const IDLE_SECONDS = 15;
const WAIT_POLL_MS = 1000;            // 待機中の確認間隔
const SCAN_DEPTH = 3;                 // projects 配下を何階層まで探すか（サブエージェントのログ用）

// ===== 会話の引継ぎ（切替後に直前の会話を開き直す） =====
// Claude Code 拡張の ID。activate() で起動を待ってから会話を開く
const CLAUDE_CODE_EXT_ID = 'anthropic.claude-code';
// 過去の会話を開く Claude Code のコマンド（引数: 会話 ID）。公式の URI ハンドラ（…/open?session=<ID>）も中でこれを呼んでいる。
// 以前は URI を openExternal で開いていたが、OS を経由するためブラウザなどが開くことがあったので、
// コマンドを直接呼んで VS Code の中だけで開く
const RESUME_OPEN_COMMAND = 'claude-vscode.primaryEditor.open';
// Claude 拡張の起動後、会話を開くまで待つ時間。
// 開いてから約 3 秒以内に再読み込みされると「開けなかった」と記録される仕様なので、起動直後の混雑を避けて余裕を持たせる
const RESUME_DELAY_MS = 4000;
// 切替前に保存した「開き直す会話」の有効期限。これより古い情報では開かない（関係ない起動で勝手に開かないため）
const RESUME_MAX_AGE_MS = 2 * 60 * 1000;
// 会話ログの先頭からこのバイト数だけ読み、作業フォルダ（cwd）がこのワークスペースか確かめる
const RESUME_HEAD_BYTES = 64 * 1024;

// ===== 監視 =====
const WATCH_INTERVAL_MS = 1500;       // ファイル変化の確認間隔（fs.watchFile のポーリング）

module.exports = {
  MODEL_PRICES, LONG_PROMPT, FAST_TIMES, US_ONLY_TIMES,
  TOKEN_DIR, TOKEN_LEDGER_FILE, TOKEN_LOCK_FILE, TOKEN_SWITCH_LOG, TOKEN_PC_FILE, TOKEN_RATE_FILE,
  TOKEN_PERIODS, TOKEN_KEEP_DAYS, TOKEN_TICK_MS, TOKEN_READ_CHUNK, TOKEN_LOCK_STALE_MS, TOKEN_SWITCH_LOG_MAX, DAY_OFFSET_MS,
  TOKEN_SLOT_KEYS, TOKEN_SHARE_DAYS, TOKEN_SHARE_INTERVAL_MS, TOKEN_SLOT_EXPIRE_MS, RATE_URL, RATE_RETRY_MS,
  CLAUDE_DIR, CRED_FILE, STATE_FILE, PROJECTS_DIR,
  ACCOUNTS_DIR, CURRENT_FILE, USAGE_CACHE_FILE, SWITCH_EVENT_FILE,
  LABEL_PREFIX, STATUS_PRIORITY, WARN_PERCENT, ERROR_PERCENT, STATUS_TICK_MS, WEEKDAYS,
  UPDATE_API_URL, UPDATE_USER_AGENT, UPDATE_CHECK_INTERVAL_HOURS,
  USAGE_URL, OAUTH_BETA, HTTP_TIMEOUT_MS, HTTP_RETRY_DELAY_MS,
  USAGE_INTERVAL_MIN_DEFAULT, USAGE_INTERVAL_MIN_FLOOR, SCHEDULE_JITTER_SEC, SHARED_FRESH_SEC, BACKOFF_MAX_MIN,
  TOKEN_EXPIRY_MARGIN_MS, SHARE_KEY_PREFIX,
  BUSY_SECONDS, IDLE_SECONDS, WAIT_POLL_MS, SCAN_DEPTH,
  CLAUDE_CODE_EXT_ID, RESUME_OPEN_COMMAND, RESUME_DELAY_MS, RESUME_MAX_AGE_MS, RESUME_HEAD_BYTES,
  WATCH_INTERVAL_MS
};
