// サイドバーのページ側スクリプト
// 拡張から届いた state を元にカードを描き直し、ボタン操作を拡張へ送る。

(function () {
  const vscode = acquireVsCodeApi(); // 拡張との通信口（1 ページで 1 回だけ取得できる）
  const $ = id => document.getElementById(id);

  // ===== 調整値 =====
  const WARN_PERCENT = 80;
  const ERROR_PERCENT = 95;
  const TICK_MS = 30 * 1000; // 「あと◯時間」表示を描き直す間隔
  const WEEKDAYS = ['日', '月', '火', '水', '木', '金', '土']; // Date.getDay() の 0=日 … 6=土
  const DEFAULT_PERIOD = 30; // トークン使用量の期間の初期値（日数）
  const PERIOD_LABELS = { 1: '今日', 7: '7日', 30: '30日' };
  const TOKEN_KINDS = ['通常入力', 'キャッシュ書き込み（5分）', 'キャッシュ書き込み（1時間）', 'キャッシュ読み取り', '出力'];
  // ==================

  let state = null;
  let period = DEFAULT_PERIOD;
  let tokensDrawn = '';  // 前回描いた内容。同じなら描き直さない（マウスを乗せて出る内訳が消えないように）

  // 時刻を「15:40」の形に（2 桁ゼロ埋め）
  function hhmm(date) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  // リセットまでの残り時間と更新時刻を
  //   5時間枠: 「あと 3時間12分（15:40 更新）」
  //   週枠   : 「あと 2日5時間（金 14:00 更新）」（withWeekday = true のとき曜日を付ける）
  // の形にする。
  function untilText(iso, withWeekday) {
    if (!iso) return '';
    const at = new Date(iso);
    const ms = at.getTime() - Date.now();
    if (!(ms > 0)) return 'まもなくリセット';
    const min = Math.floor(ms / 60000);
    const d = Math.floor(min / 1440), h = Math.floor((min % 1440) / 60), m = min % 60;
    let left;
    if (d > 0) left = `あと ${d}日${h}時間`;
    else if (h > 0) left = `あと ${h}時間${m}分`;
    else left = `あと ${m}分`;
    const when = withWeekday ? `${WEEKDAYS[at.getDay()]} ${hhmm(at)}` : hhmm(at);
    return `${left}（${when} 更新）`;
  }

  function level(pct) {
    if (pct >= ERROR_PERCENT) return 'error';
    if (pct >= WARN_PERCENT) return 'warn';
    return 'ok';
  }

  // 使用率バー 1 本分の要素を作る（textContent を使い、HTML として解釈させない）
  //   withWeekday … true なら更新時刻に曜日を付ける（週枠用）
  function bar(title, u, withWeekday) {
    const row = document.createElement('div');
    row.className = 'bar-row';
    const head = document.createElement('div');
    head.className = 'bar-head';
    const left = document.createElement('span');
    left.textContent = `${title} ${u ? Math.round(u.pct) + '%' : '--'}`;
    const right = document.createElement('span');
    right.className = 'muted';
    // estimated … 前回の取得のあとリセット時刻を過ぎたので 0% とみなした値（使っていない間は増えないため）
    right.textContent = !u ? '' : (u.estimated ? 'リセット済み（推定）' : untilText(u.resetsAt, withWeekday));
    head.append(left, right);

    const track = document.createElement('div');
    track.className = 'track';
    const fill = document.createElement('div');
    fill.className = `fill ${u ? level(u.pct) : ''}`;
    fill.style.width = `${u ? Math.min(100, Math.max(0, u.pct)) : 0}%`;
    track.append(fill);
    row.append(head, track);
    return row;
  }

  // トークン数を「15.8億」「1.2万」の形にする
  function count(n) {
    if (n >= 1e8) return `${(n / 1e8).toFixed(1)}億`;
    if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
    return String(n);
  }
  function monthDay(day) { // "2026-12-10" → "12/10"
    const [, m, d] = day.split('-');
    return `${Number(m)}/${Number(d)}`;
  }
  // 金額。レートが一度も取れていなければドルで出す。単価が分からない分は 0 円にせず書き添える
  function money(total, rate) {
    const known = rate ? `¥${Math.round(total.usd * rate.value).toLocaleString()}` : `$${total.usd.toFixed(2)}`;
    if (!total.unknown) return known;
    const unknown = `単価不明 ${count(total.unknown)}トークン`;
    return total.usd > 0 ? `${known}\n＋${unknown}` : unknown;
  }

  // 使用量の 1 行（名前・金額・トークン数）。内訳はマウスを乗せると出る
  function tokenRow(label, total, rate, isPc) {
    const row = document.createElement('div');
    row.className = 'token-row' + (isPc ? ' pc' : '');
    const cells = [label, total ? money(total, rate) : '--', total ? count(total.t.reduce((a, b) => a + b, 0)) : '--'];
    for (const text of cells) {
      const span = document.createElement('span');
      span.textContent = text;
      row.append(span);
    }
    if (total) row.title = TOKEN_KINDS.map((k, i) => `${k}: ${total.t[i].toLocaleString()}`).join('\n');
    return row;
  }

  function renderTokens() {
    const k = state.tokens || {};
    const drawn = JSON.stringify([k, period]);
    if (drawn === tokensDrawn) return;
    tokensDrawn = drawn;
    const box = $('tokens'), note = $('tokenNote'), buttons = $('periods');
    box.textContent = '';
    buttons.textContent = '';
    if (!k.periods) {
      note.textContent = k.loading ? '集計中…（初回は少し時間がかかります）' : '集計できません';
      return;
    }
    for (const p of k.periods) {
      const b = document.createElement('button');
      b.textContent = PERIOD_LABELS[p.days] || `${p.days}日`;
      b.className = p.days === period ? '' : 'secondary';
      b.setAttribute('aria-pressed', String(p.days === period));
      b.addEventListener('click', () => { period = p.days; renderTokens(); });
      buttons.append(b);
    }
    const p = k.periods.find(x => x.days === period) || k.periods[k.periods.length - 1];
    for (const a of p.accounts) box.append(tokenRow(a.label, a.total, k.rate, false));
    box.append(tokenRow('このパソコン', p.pc, k.rate, true));

    const lines = ['API換算の目安です。請求額ではありません'];
    lines.push(k.rate ? `1ドル=${k.rate.value.toFixed(2)}円（${monthDay(k.rate.date)}）` : 'レートを取得できないためドルで表示');
    lines.push(k.others.count
      ? `登録の行は他のPC ${k.others.count}台を含む（最終 ${new Date(k.others.at).toLocaleString([], { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}）`
      : '他のPCの値はまだなく、このPCの分だけです');
    if (p.since) lines.push(`${monthDay(p.since)}から集計`);
    if (k.slotFull) lines.push('同期は4台までのため、このPCの値は他のPCに送られません');
    if (k.error) lines.push('集計を更新できません（前回の値を表示中）');
    note.textContent = lines.join('\n');
  }

  function render() {
    if (!state) return;
    const list = $('list');
    list.textContent = '';

    if (state.slots.length === 0) {
      const p = document.createElement('p');
      p.className = 'muted';
      p.textContent = 'まだ登録がありません。Claude にログインした状態で「今のアカウントを登録」を押してください。';
      list.append(p);
    }

    for (const s of state.slots) {
      const card = document.createElement('div');
      card.className = 'card' + (s.current ? ' current' : '');

      const head = document.createElement('div');
      head.className = 'card-head';
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = s.label + (s.current ? '（使用中）' : '');
      head.append(name);

      // 切替ボタン: 使用中・未ログイン・切替処理中は押せない
      const switchable = !(s.current || s.pending || state.switching);
      const requestSwitch = () => vscode.postMessage({ type: 'switch', slot: s.slot });
      const btn = document.createElement('button');
      btn.textContent = s.current ? '使用中' : '切替';
      btn.disabled = !switchable;
      btn.addEventListener('click', e => {
        // ボタンのクリックがカード側にも伝わって 2 回送られないよう、ここで止める
        e.stopPropagation();
        requestSwitch();
      });

      // カードの枠のどこを押しても切り替えられるようにする（切替できるカードだけ）
      if (switchable) {
        card.classList.add('clickable');
        card.title = `${s.label} に切り替え`;
        card.addEventListener('click', requestSwitch);
      }
      head.append(btn);
      card.append(head);

      const email = document.createElement('div');
      email.className = 'muted email';
      email.textContent = s.pending ? '未ログイン（Claude パネルでログインしてください）' : (s.email || 'メール不明');
      card.append(email);

      if (state.usageEnabled && !s.pending) {
        card.append(bar('5時間', s.usage?.fiveHour, false), bar('週', s.usage?.weekly, true));
        // 別の PC が取得した値を表示しているときは、いつの値かを示す（「設定の同期」で届いた値）
        if (s.usage?.remoteAt) {
          const note = document.createElement('div');
          note.className = 'muted';
          note.textContent = `別の PC の値（${hhmm(new Date(s.usage.remoteAt))} 取得）`;
          card.append(note);
        }
        if (s.usage?.error) {
          const err = document.createElement('div');
          err.className = 'err';
          err.textContent = s.usage.error;
          card.append(err);
        }
      }
      list.append(card);
    }

    $('busy').hidden = !state.busy;
    $('refresh').hidden = !state.usageEnabled;
    $('refresh').disabled = !!state.refreshing;
    $('updated').textContent = state.updatedAt ? `残量更新: ${new Date(state.updatedAt).toLocaleTimeString()}` : '';

    renderTokens();

    // 設定の枠: チェックボックスは拡張側の設定値に合わせる（settings.json 側で変えた場合も追従）
    $('autoUpdate').checked = !!state.autoUpdate;
    $('resume').checked = !!state.resume;
    $('version').textContent = state.version ? `現在の版: v${state.version}` : '';
  }

  window.addEventListener('message', e => {
    if (e.data?.type === 'state') { state = e.data; render(); }
  });
  $('add').addEventListener('click', () => vscode.postMessage({ type: 'add' }));
  $('register').addEventListener('click', () => vscode.postMessage({ type: 'register' }));
  $('refresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  $('checkUpdate').addEventListener('click', () => vscode.postMessage({ type: 'checkUpdate' }));
  // 切り替えたら拡張へ送って settings.json に保存してもらう
  $('autoUpdate').addEventListener('change', e => vscode.postMessage({ type: 'setAutoUpdate', value: e.target.checked }));
  $('resume').addEventListener('change', e => vscode.postMessage({ type: 'setResume', value: e.target.checked }));

  setInterval(render, TICK_MS);
  vscode.postMessage({ type: 'ready' }); // 準備できたので最初の state を要求
})();
