/* 修理完了アプリ  v1.0.6
 * - 交配舎・分娩舎・離乳舎・肥育舎・別棟・その他 から修理依頼を出す
 * - 受け取った人が「修理依頼を受け取る」を押すと「対応中」、直した人が「修理完了にする」を押すと「修理完了」のマークが出る
 * - どのボタンを押すときも、書くことがあればメモを残せる
 * - スマホ1台でも動く（記録はまず端末内に保存。畜舎の中で電波が無くても入力できる）
 * - 招待リンクで接続すると、全員のスマホが同じDropboxフォルダを介して同期される（在庫アプリ・洗浄アプリと同じ方式）
 *   ・端末ごとに自分の記録ファイル records/<端末ID>.json だけを書くので、同時に使っても上書き事故が起きない
 *   ・名前の選択肢は shared.json（パソコンの tools/shuri_sync.py で更新）。このファイルには名前を書かない
 * - 共通ロジックは core.js（検証・統合・依頼の状態・CSV）。このファイルは画面と保存・同期の制御
 *
 * v1.0.4（2026-12-03）「いつまでに」に「部材が届き次第修理」を追加（○日まで と 時間ができたとき の間）。読めない記録があったら、アプリの更新が出ていないか確かめに行く
 * v1.0.3（2026-11-29）練習の記録などを消せるようにした（パソコンの tools/shuri_sync.py purge → shared.json の purged。全員のスマホから消える）
 * v1.0.2（2026-11-25）対応中と修理完了の間に「応急処置終了（不完全）」を追加。そこから「修理完了」か「一旦終了（不完全のまま）」を押す
 * v1.0.1（2026-11-24）依頼に「いつまでに」を追加：すぐに（緊急）／○日まで（日にちだけ選ぶ）／時間ができたとき。進捗は急ぎの順に並ぶ
 * v1.0.0（2026-11-23）最初の版。Excel「修理完了アプリ」シートのとおり
 */
(() => {
'use strict';

const APP_VERSION = '1.0.6';
const C = window.SRCore;
const { PLACES, STATUS_LABEL, NAME_ROLES, DONE_DAYS, fingerprint, validateEvents, validateShared, emptyShared, mergeEvents, orderEvents,
  buildTickets, countsByPlace, buildCsv, apiArg, b64url, unb64url, placeOf, dueChoices, prioLabel, dueState, cmpUrgency, purgeEvents } = C;
const LS = { events: 'sr_events', cfg: 'sr_cfg', device: 'sr_device', shared: 'sr_shared', revs: 'sr_revs', sent: 'sr_sent', dismiss: 'sr_dismiss', quarantine: 'sr_quarantine' };
const HASH_KEY = 'shuri';                       // 招待リンクの目印（#shuri=…）。在庫アプリ（#setup=…）・洗浄アプリ（#senjo=…）と取り違えないよう別の名前
const DIR = '/records', SHARED_FILE = '/shared.json';

// ---------- 保存まわり ----------
let storageOK = true;
try { localStorage.setItem('sr_test', '1'); localStorage.removeItem('sr_test'); } catch (e) { storageOK = false; }
const load = (k, d) => { try { const v = localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } };
/** 失敗したら例外。呼び出し側が「保存できなかった」と扱えるようにする */
const writeLS = (k, v) => { localStorage.setItem(k, JSON.stringify(v)); };
/** 失敗を通知だけして続ける版（設定など、記録以外に使う） */
const save = (k, v) => { try { writeLS(k, v); return true; } catch (e) { toast('端末への保存に失敗しました: ' + e.message, 4000); return false; } };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SAVE_FAIL_MSG = '端末に保存できませんでした（空き容量を確認してください）。入力はそのまま残しています';

// ---------- 端末の種類（iPhone のホーム画面アプリは Safari と保存領域が別なので扱いを分ける） ----------
const DBG = load('sr_debug', null) || {};      // 検証用の上書き { ios: true, standalone: true }
const UA = navigator.userAgent;
const IS_IOS = DBG.ios != null ? !!DBG.ios : (/iPhone|iPad|iPod/.test(UA) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const IS_STANDALONE = DBG.standalone != null ? !!DBG.standalone : (window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true);
const IS_LINE = /\bLine\//i.test(UA);

let deviceId = load(LS.device, null);
if (!deviceId || !C.ID_RE.test(deviceId)) { deviceId = 'd' + uid(); save(LS.device, deviceId); }

const DBX_DEFAULT = { appKey: '', basePath: '', refreshToken: '', accessToken: '', expiresAt: 0 };
const state = {
  events: [], shared: emptyShared(),
  cfg: Object.assign({ lastName: '', pollSec: 30, revoked: '' }, load(LS.cfg, {})),   // lastName＝このスマホで前回使った名前
  revs: load(LS.revs, {}),                      // Dropbox上のファイルrev（変更のないファイルは再取得しない）
  sent: Object.assign({ fp: '', ids: [], base: null }, load(LS.sent, {})),   // 最後に送信した自分の記録（指紋とID）
  tab: 'home', boardPlace: '', logStatus: '', logLimit: 50,
  sync: { status: 'off', last: 0, msg: '', busy: false },
  installPrompt: null, swWaiting: null, updateRequested: false,
};
state.cfg.dropbox = Object.assign({}, DBX_DEFAULT, state.cfg.dropbox || {});
// 起動時の読み込み（壊れていても落ちないように検証つき。不正な記録だけ隔離して残りを使う）
let eventsDamaged = false;      // 端末に保存した記録を読めなかった（一部でも）
{
  const text = (() => { try { return localStorage.getItem(LS.events); } catch (e) { return null; } })();
  const raw = load(LS.events, []);
  if (text === null ? Object.keys(state.revs).length > 0 : !Array.isArray(load(LS.events, null))) {
    eventsDamaged = true;
    if (text) { try { writeLS(LS.quarantine, load(LS.quarantine, []).concat([{ at: Date.now(), why: '記録の全体を読めない', text }]).slice(-200)); } catch (e2) { } }
  }
  try { state.events = validateEvents(raw); }
  catch (e) {
    console.warn('記録の一部を読めませんでした。不正な記録だけ隔離します', e);
    const good = [], bad = [], seen = new Set();
    for (const x of (Array.isArray(raw) ? raw : [])) {
      try { validateEvents([x]); if (seen.has(x.id)) throw new Error('ID重複'); seen.add(x.id); good.push(x); }
      catch (err) { bad.push({ at: Date.now(), why: err.message, item: x }); }
    }
    state.events = good;
    if (bad.length) eventsDamaged = true;
    if (bad.length) { try { writeLS(LS.quarantine, load(LS.quarantine, []).concat(bad).slice(-200)); } catch (e2) { } }
  }
}
// 壊れた記録のまま送ると、Dropbox にあるこの端末の記録を少ない内容で上書きしてしまう。全部読み直すまで送らない（読み直しは次の同期。通信できるまで覚えておく）
if (eventsDamaged) { state.revs = {}; state.cfg.reread = true; save(LS.revs, state.revs); save(LS.cfg, state.cfg); }
{
  const rawShared = load(LS.shared, {});
  try { state.shared = validateShared(rawShared); } catch (e) { state.shared = emptyShared(); }
  // v1.0.2 以前が保存した共有設定には「消した記録」が入っていない。次の同期で shared.json を取り込み直させる
  if (!rawShared || !Array.isArray(rawShared.purged)) for (const k of Object.keys(state.revs)) if (/\/shared\.json$/i.test(k)) delete state.revs[k];
}
/** 消した記録（共有設定の purged。練習で入れたものなど）を、この端末の記録から除く。除いた件数を返す。保存に失敗したら例外 */
function applyPurge() {
  const m = purgeEvents(state.events, state.shared.purged);
  if (!m.removed) return 0;
  writeLS(LS.events, m.events); state.events = m.events;
  return m.removed;
}
try { applyPurge(); } catch (e) { console.warn('消した記録を端末から除けませんでした', e); }

const persistMeta = () => { save(LS.cfg, state.cfg); save(LS.revs, state.revs); save(LS.sent, state.sent); try { syncAddressBar(); } catch (e) { } };

/** 別タブなどが先に保存した記録を取り込んでから書く（上書き事故の防止） */
function reloadEventsFromStorage() {
  let stored; try { stored = validateEvents(load(LS.events, [])); } catch (e) { return 0; }
  const m = mergeEvents(state.events, purgeEvents(stored, state.shared.purged).events);
  if (m.added) state.events = m.events;
  return m.added;
}
window.addEventListener('storage', (e) => { if (e.key === LS.events && reloadEventsFromStorage()) refreshView(); });

// ---------- 記録から導くもの（記録が変わるまで使い回す） ----------
let derivedCache = null;
function derived() {
  const key = state.events.length + ':' + (state.events.length ? state.events[state.events.length - 1].id : '');
  if (!derivedCache || derivedCache.key !== key) { const tickets = buildTickets(state.events); derivedCache = { key, tickets, byId: new Map(tickets.map((t) => [t.id, t])) }; }
  return derivedCache;
}
const openCount = () => derived().tickets.filter((t) => t.status === 'open').length;
const connected = () => !!state.cfg.dropbox.refreshToken;
const basePath = () => String(state.cfg.dropbox.basePath || '').replace(/\/+$/, '');
const ownEvents = () => orderEvents(state.events.filter((e) => e.dev === deviceId));
/** 送るものがあるか。記録が消されて自分の分が0件になったときも、空のファイルを送り直す */
const eventsPending = () => { const own = ownEvents(); if (!own.length && !(state.sent.ids || []).length) return false; return fingerprint(JSON.stringify(own)) !== state.sent.fp || state.sent.base !== basePath(); };
function unsentIds() {
  const own = state.events.filter((e) => e.dev === deviceId);
  if (!connected() || state.sent.base !== basePath()) return new Set(own.map((e) => e.id));
  const sent = new Set(state.sent.ids || []);
  return new Set(own.filter((e) => !sent.has(e.id)).map((e) => e.id));
}
const unsentCount = () => unsentIds().size;

/** 記録を追加（複数まとめて）。端末に保存できたときだけ state に反映する。失敗時は例外 */
function addEvents(list) {
  const now = Date.now();
  const evs = list.map((ev, i) => Object.assign({ id: uid(), ts: now + i, dev: deviceId }, ev));
  validateEvents(evs);
  reloadEventsFromStorage();
  const next = state.events.concat(evs);
  validateEvents(next);
  writeLS(LS.events, next);               // ← ここで失敗したら例外。state は変えない
  state.events = next;
  scheduleSync(); updateHeader();
  return evs;
}

// ---------- 画面部品 ----------
const $ = (sel, el = document) => el.querySelector(sel);
const view = $('#view');
let toastTimer; let viewStale = false;
function toast(msg, ms = 2400) {
  const t = document.getElementById('toast'); if (!t) return; t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), ms);
}
let S = null;                                  // シートで入力中の操作（受け取り・修理完了・メモ・取消）
function openSheet(html) { const s = $('#sheet'); $('.sheet-body', s).innerHTML = html; s.classList.remove('hidden'); return $('.sheet-body', s); }
function closeSheet() { S = null; $('#sheet').classList.add('hidden'); if (viewStale) setTimeout(() => { if (viewStale && !sheetOpen()) refreshView(); }, 0); }
const sheetOpen = () => !$('#sheet').classList.contains('hidden');
let sheetLocked = false;                       // 送信中は背景タップで閉じない
$('.sheet-bg').addEventListener('click', () => { if (!sheetLocked) closeSheet(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && sheetOpen() && !sheetLocked) closeSheet(); });

const pad = (n) => String(n).padStart(2, '0');
const dateJa = (d) => (d.getMonth() + 1) + '月' + d.getDate() + '日（' + '日月火水木金土'[d.getDay()] + '）';
const fmtTime = (ts) => { const d = new Date(ts); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
/** 例: 11/23 09:15（年が違うときは 2025/12/30 09:15） */
const dt = (ts) => { const d = new Date(ts); return (d.getFullYear() !== new Date().getFullYear() ? d.getFullYear() + '/' : '') + (d.getMonth() + 1) + '/' + d.getDate() + ' ' + fmtTime(ts); };
const todayStr = () => { const d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); };
const MARK = { open: '🆕 依頼中', doing: '🔧 対応中', temp: '△ 応急処置終了', done: '✅ 修理完了', closed: '△ 一旦終了（不完全）', cancel: '取消済み' };
/** 「いつまでに」の札。進行中（依頼中・対応中）でなければ色を落とす。古い依頼（指定なし）は何も出さない */
function prioHtml(t) {
  const r = t.req; if (!r.prio || !prioLabel(r, todayStr())) return '';           // 指定なし（古い版の依頼）・知らない prio は札なし
  const active = t.status === 'open' || t.status === 'doing'; const off = active ? '' : ' off';
  if (r.prio === 'now') return `<span class="prio p-now${off}">🚨 すぐに（緊急）</span>`;
  if (r.prio === 'parts') return `<span class="prio p-parts${off}">📦 部材が届き次第修理</span>`;
  if (r.prio === 'free') return `<span class="prio p-free">🕒 時間ができたとき</span>`;
  const st = active ? dueState(r, todayStr()) : '';
  return `<span class="prio p-day ${st}${off}">📅 ${esc(prioLabel(r, todayStr()))}${st === 'over' ? '（期限すぎ）' : st === 'today' ? '（きょう）' : ''}</span>`;
}

// ---------- 名前（選択肢は共有設定から。リストに無い人は「その他」で入力。前回の名前をこのスマホが覚える） ----------
const namesOf = (role) => (role && state.shared.names && state.shared.names[role]) || [];
function nameState(role) {
  const names = namesOf(role); const last = state.cfg.lastName || '';
  if (!last) return { sel: '', otherOn: !names.length, other: '' };
  return names.includes(last) ? { sel: last, otherOn: false, other: '' } : { sel: '', otherOn: true, other: last };
}
const nameValue = (st) => (st.otherOn || !st.sel ? String(st.other || '').trim() : st.sel);
function nameHtml(role, st, pre) {
  const names = namesOf(role);
  const inp = (mt) => `<input type="text" class="inp" id="${pre}-other" data-f="other" ${mt ? 'style="margin-top:10px"' : ''} maxlength="20" placeholder="名前を入力" autocomplete="off" value="${esc(st.other)}">`;
  if (!names.length) return inp(false);
  return `<div class="wrapbtns">${names.map((nm) => `<button class="pick ${!st.otherOn && st.sel === nm ? 'sel' : ''}" data-act="name" data-nm="${esc(nm)}">${esc(nm)}</button>`).join('')}
    <button class="pick ${st.otherOn ? 'sel' : ''}" data-act="name-other">その他</button></div>${st.otherOn ? inp(true) : ''}`;
}
function rememberName(name) { if (name && name !== state.cfg.lastName) { state.cfg.lastName = name; persistMeta(); } }

// ---------- タブ：依頼（ホーム） ----------
function homeHtml() {
  const n = unsentCount(); const cnt = countsByPlace(derived().tickets, Date.now());
  const tot = PLACES.reduce((a, p) => { a.open += cnt[p.key].open; a.doing += cnt[p.key].doing; a.temp += cnt[p.key].temp; return a; }, { open: 0, doing: 0, temp: 0 });
  const urgent = derived().tickets.filter((t) => t.req.prio === 'now' && (t.status === 'open' || t.status === 'doing')).length;
  return `
  ${storageOK ? '' : '<div class="errmsg">⚠️ このブラウザでは記録を保存できません（プライベートモードなど）。ふつうの画面で開き直してください。</div>'}
  <div class="today">📅 今日は ${dateJa(new Date())}</div>
  <div class="card">
    <h2>🔧 修理してほしい場所をえらぶ</h2>
    <div class="place-btns">${PLACES.map((p) => { const c = cnt[p.key]; return `<button class="place-btn" data-act="start" data-place="${p.key}"><span class="ic">${p.icon}</span><span class="nm">${p.label}</span>
      <span class="sb">${c.open || c.doing || c.temp ? (c.open ? `<span class="mark open">依頼中 ${c.open}</span>` : '') + (c.doing ? `<span class="mark doing">対応中 ${c.doing}</span>` : '') + (c.temp ? `<span class="mark temp">応急 ${c.temp}</span>` : '') : '進行中の依頼なし'}</span></button>`; }).join('')}</div>
  </div>
  <div class="card send-card ${n ? 'has' : ''}">
    <h2>📤 送信</h2>
    <div class="unsent">まだ送っていない記録<b id="unsent-n">${n}</b>件</div>
    <button class="btn green" id="send-btn" data-act="send" ${n ? '' : 'disabled'}>📤 送信する</button>
    <div class="signal">📶 電波が届いていれば<b>自動で送られます</b>。<br>畜舎の中など電波が届かない場所で入力したときは、<b>休憩室など電波の届くところ</b>で「送信する」を押してください。</div>
  </div>
  <div class="card">
    <h2>📊 いまの修理の状況</h2>
    <div class="now"><span class="mark open">依頼中<b>${tot.open}</b>件</span><span class="mark doing">対応中<b>${tot.doing}</b>件</span>${tot.temp ? `<span class="mark temp" id="temp-n">応急処置終了<b>${tot.temp}</b>件</span>` : ''}${urgent ? `<span class="prio p-now" id="urgent-n">🚨 うち緊急 ${urgent}件</span>` : ''}</div>
    <button class="btn outline" data-act="goto-board">進捗を見る（受け取り・修理完了はこちら）</button>
  </div>`;
}

// ---------- 依頼の入力フォーム ----------
let D = null;          // 入力中の下書き
function startEntry(placeKey) {
  if (!placeOf(placeKey)) return;
  D = Object.assign({ place: placeKey, detail: '', prio: '', due: '', err: '', errSec: '' }, nameState('request'));
  state.tab = 'form'; render(); window.scrollTo(0, 0);
}
function leaveForm() {
  if (D && String(D.detail || '').trim() && !confirm('入力した内容は消えます。やめますか？')) return;
  D = null; state.tab = 'home'; render(); window.scrollTo(0, 0);
}
function rerenderKeep() { const y = window.scrollY; render(); window.scrollTo(0, y); }
/** 「○日まで」の日にちえらび：きょうから先のおよそ1か月ぶんを、曜日をそろえて並べる（月は選ばなくてよい） */
function dueGridHtml() {
  const ch = dueChoices(Date.now()); const months = [...new Set(ch.map((c) => c.month))];
  const head = '日月火水木金土'.split('').map((w) => `<span class="wd">${w}</span>`).join('');
  return months.map((m) => {
    const list = ch.filter((c) => c.month === m);
    return `<div class="calm">${m}月</div><div class="cal">${head}${'<span></span>'.repeat(list[0].wdi)}${list.map((c) => `<button class="pick day ${D.due === c.date ? 'sel' : ''}" data-act="due" data-v="${c.date}">${c.day}${c.offset === 0 ? '<small>きょう</small>' : ''}</button>`).join('')}</div>`;
  }).join('');
}
function formHtml() {
  const e = (k) => (D.errSec === k ? ' err' : '');
  const p = (k) => (D.prio === k ? 'sel' : '');
  return `
  <div class="card${e('place')}" id="sec-place">
    <h2><span class="num">1</span>場所</h2>
    <div class="grid g3">${PLACES.map((p) => `<button class="pick wide ${D.place === p.key ? 'sel' : ''}" data-act="place" data-v="${p.key}">${p.label}</button>`).join('')}</div>
  </div>
  <div class="card${e('detail')}" id="sec-detail">
    <h2><span class="num">2</span>修理してほしい内容</h2>
    <textarea class="inp" id="f-detail" data-f="detail" rows="4" maxlength="300" placeholder="どこの・何が・どうなっているか&#10;例：3番の部屋の給水器から水がもれている">${esc(D.detail)}</textarea>
  </div>
  <div class="card${e('prio')}" id="sec-prio">
    <h2><span class="num">3</span>いつまでに</h2>
    <div class="list">
      <button class="pick ${p('now')}" data-act="prio" data-v="now">🚨 すぐに（緊急）</button>
      <button class="pick ${p('day')}" data-act="prio" data-v="day">📅 ${D.prio === 'day' && D.due ? esc(prioLabel(D, todayStr())) : '○日まで（日にちをえらぶ）'}</button>
      ${D.prio === 'day' ? `<div class="duebox" id="duebox"><div class="sublabel">何日までに直してほしいですか</div>${dueGridHtml()}</div>` : ''}
      <button class="pick ${p('parts')}" data-act="prio" data-v="parts">📦 部材が届き次第修理</button>
      <button class="pick ${p('free')}" data-act="prio" data-v="free">🕒 時間ができたとき</button>
    </div>
  </div>
  <div class="card" id="sec-name">
    <h2><span class="num">4</span>名前<span class="opt">書かなくてもOK</span></h2>
    ${nameHtml('request', D, 'f')}
  </div>
  ${D.err ? `<div class="errmsg" id="errmsg">⚠️ ${esc(D.err)}</div>` : ''}
  <button class="btn" id="save-btn" data-act="save">🔧 修理を依頼する</button>
  <button class="btn secondary" data-act="leave">やめる</button>`;
}
function saveEntry() {
  const fail = (sec, msg) => { D.errSec = sec; D.err = msg; render(); const el = document.getElementById('sec-' + sec); if (el) el.scrollIntoView({ block: 'center' }); toast(msg); };
  const p = placeOf(D.place); const detail = String(D.detail || '').trim(); const name = nameValue(D);
  if (!p) return fail('place', '場所をえらんでください');
  if (!detail) return fail('detail', '修理してほしい内容を書いてください');
  if (!D.prio) return fail('prio', 'いつまでに直してほしいかをえらんでください');
  if (D.prio === 'day' && !D.due) return fail('prio', '何日までかをえらんでください');
  if (D.prio === 'day' && D.due < todayStr()) return fail('prio', '日にちをえらび直してください');
  const ev = { type: 'req', place: p.key, detail, prio: D.prio }; if (D.prio === 'day') ev.due = D.due; if (name) ev.name = name;
  try { addEvents([ev]); }
  catch (e) { console.error(e); toast(SAVE_FAIL_MSG + '（' + e.message + '）', 6000); return; }
  rememberName(name);
  D = null; state.tab = 'home'; render(); window.scrollTo(0, 0);
  openSheet(`<h2>✅ 修理を依頼しました</h2>
    <div class="tksum"><b>${p.icon} ${p.label}</b>　${prioHtml({ req: ev, status: 'open' })}<br>${esc(detail)}</div>
    <p class="note" style="margin-top:10px">受け取られると「対応中」、直ると「修理完了」のマークが「進捗」に出ます。</p>
    <button class="btn green" data-act="send">📤 いま送信する</button>
    <div class="signal">📶 電波が届いていれば自動で送られます</div>
    <button class="btn outline" data-act="start" data-place="${p.key}">✏️ 続けて依頼する</button>
    <button class="btn secondary" data-act="close-sheet">閉じる</button>`);
}

// ---------- 修理依頼のカード（進捗・履歴・くわしい内容で共通） ----------
/** 状態を進めるボタン。対応中は「修理完了／応急処置終了」、応急処置終了は「修理完了／一旦終了」の2つが並ぶ */
const STEP_BTN = {
  accept: ['accept', '🔧 修理依頼を受け取る'],
  done: ['green', '✅ 修理完了にする'],
  temp: ['temp', '△ 応急処置終了<small>（不完全）</small>'],
  close: ['closed', '△ 一旦終了<small>（不完全のまま）</small>'],
};
const NEXT_STEPS = { open: ['accept'], doing: ['done', 'temp'], temp: ['done', 'close'], closed: ['done'] };
const stepBtn = (kind, id) => `<button class="btn ${STEP_BTN[kind][0]}" data-act="${kind}" data-id="${id}">${STEP_BTN[kind][1]}</button>`;
const STEP_TEXT = { accept: ['doing', '🔧', 'が受け取り'], temp: ['temp', '△', 'が応急処置終了（不完全）'], done: ['done', '✅', 'が修理完了'], close: ['closed', '△', 'が一旦終了にした（不完全のまま）'] };
const UNDO_TEXT = C.UNDO_TEXT;
function ticketHtml(t, unsent, actions = true) {
  const p = placeOf(t.place); const id = esc(t.id);
  const un = (e) => (unsent.has(e.id) ? ' <span class="tagb un">未送信</span>' : '');
  const memo = (e) => (e.memo ? `<div class="mm">📝 ${esc(e.memo)}</div>` : '');
  const step = (e) => { const s = STEP_TEXT[e.type];
    return s ? `<div class="step ${s[0]}">${s[1]} <b>${esc(e.name)}</b> ${s[2]}　<span class="dt">${dt(e.ts)}</span>${un(e)}${memo(e)}</div>`
      : `<div class="step note">📝 ${e.name ? `<b>${esc(e.name)}</b>　` : ''}<span class="dt">${dt(e.ts)}</span>${un(e)}<div class="mm">${esc(e.memo)}</div></div>`; };
  const line = (e) => (e.type === 'undo' ? `<div class="step note">↩ ${UNDO_TEXT[e.of] || '記録'}を取り消した　<span class="dt">${dt(e.ts)}</span>${un(e)}${memo(e)}</div>` : step(e));
  const steps = (t.undos.length ? C.orderEvents(t.steps.concat(t.undos)) : t.steps).map(line).join('');
  const next = t.status === 'closed' ? [] : NEXT_STEPS[t.status] || [];          // 一旦終了のあとの「修理完了」は、くわしい内容の中から
  const main = next.map((k) => stepBtn(k, id)).join('');
  return `<div class="tk ${t.status}" data-tk="${id}">
    <div class="top"><span class="mark ${t.status}">${MARK[t.status]}</span><span class="pl">${p.icon} ${p.label}</span>${prioHtml(t)}<span class="dt">${dt(t.req.ts)} 依頼</span>${un(t.req)}</div>
    <div class="detail">${esc(t.req.detail)}</div>
    ${t.req.name ? `<div class="meta">依頼した人：${esc(t.req.name)}</div>` : ''}
    ${steps}
    ${t.cancel ? `<div class="step cancel">🗑 この依頼は取り消されました　<span class="dt">${dt(t.cancel.ts)}</span>${un(t.cancel)}${memo(t.cancel)}</div>` : ''}
    ${t.unknown ? '<div class="step newer">ℹ️ この依頼には、新しい版のアプリで入力された記録があります。<b>アプリを更新</b>すると表示されます（右上の ⟳ を押すか、開き直してください）</div>' : ''}
    ${actions && t.status !== 'cancel' ? `<div class="acts${next.length > 1 ? ' two' : ''}">${main}<button class="sbtn" data-act="ticket" data-id="${id}">${main ? 'メモ・取消' : '📝 メモを足す・くわしく'}</button></div>` : ''}
  </div>`;
}
/** くわしい内容（メモを足す・取り消すなどはここから） */
function showTicket(id) {
  const t = derived().byId.get(id); if (!t) return; const i = esc(t.id);
  const undo = (kind, label) => `<button class="btn secondary" data-act="undo" data-kind="${kind}" data-id="${i}">↩ ${label}</button>`;
  const backDone = t.close ? '一旦終了' : t.temp ? '応急処置終了' : t.accept ? '対応中' : '依頼中';       // 修理完了を取り消したあとの状態
  openSheet(`<h2>修理依頼のくわしい内容</h2>
    ${ticketHtml(t, unsentIds(), false)}
    ${(NEXT_STEPS[t.status] || []).map((k) => stepBtn(k, i)).join('')}
    ${t.status !== 'cancel' ? `<button class="btn outline" data-act="note" data-id="${i}">📝 メモを足す</button>` : ''}
    ${t.status === 'doing' ? undo('accept', '受け取りを取り消す（依頼中にもどす）') : ''}
    ${t.status === 'temp' ? undo('temp', '応急処置終了を取り消す（対応中にもどす）') : ''}
    ${t.status === 'closed' ? undo('close', '一旦終了を取り消す（応急処置終了にもどす）') : ''}
    ${t.status === 'done' ? undo('done', `修理完了を取り消す（${backDone}にもどす）`) : ''}
    ${t.status === 'open' || t.status === 'doing' ? `<button class="btn secondary red" data-act="cancel" data-id="${i}">🗑 この依頼を取り消す（まちがえたとき）</button>` : ''}
    <button class="btn secondary" data-act="close-sheet">閉じる</button>`);
}

// ---------- ボタンを押したときのシート（名前とメモ。メモは書かなくてもよい） ----------
const ACTS = {
  accept: { from: ['open'], title: '🔧 修理依頼を受け取る', role: 'repair', nameLabel: '受け取る人の名前', nameReq: true, memoPh: '例：午後に見に行きます／部品を注文します', btn: '🔧 受け取る（対応中にする）', cls: 'accept', ok: '受け取りました（対応中になりました）' },
  done: { from: ['doing', 'temp', 'closed'], title: '✅ 修理完了にする', role: 'repair', nameLabel: '修理した人の名前', nameReq: true, memoPh: '例：パッキンを交換しました', btn: '✅ 修理完了にする', cls: 'green', ok: '修理完了にしました' },
  temp: { from: ['doing'], title: '△ 応急処置終了（不完全）', hint: 'とりあえず使えるが、まだ直しきっていないときに押します。あとで「修理完了にする」か「一旦終了」を押せます。',
    role: 'repair', nameLabel: '応急処置をした人の名前', nameReq: true, memoLabel: 'いまの状態・残っていること', chips: ['パーツを手配中', 'とりあえず使える状態', '様子を見る'],
    memoPh: '例：チェーンで吊って角度をつけた。根本の修理はパーツを発注して交換', btn: '△ 応急処置終了にする', cls: 'temp', ok: '応急処置終了（不完全）にしました' },
  close: { from: ['temp'], title: '△ 一旦終了にする（不完全のまま）', hint: '応急処置のまま、この依頼は終わりにします。あとから「修理完了にする」も押せます。',
    role: 'repair', nameLabel: '終了にする人の名前', nameReq: true, memoPh: '例：パーツが手に入らないので、このまま使う', btn: '△ 不完全のまま一旦終了にする', cls: 'closed', ok: '一旦終了（不完全）にしました' },
  note: { from: ['open', 'doing', 'temp', 'done', 'closed'], title: '📝 メモを足す', role: null, nameLabel: '名前', memoReq: true, memoPh: '例：部品が届くのは来週です', btn: '📝 メモを足す', cls: '', ok: 'メモを足しました' },
  cancel: { from: ['open', 'doing'], title: '🗑 この依頼を取り消す', noName: true, memoLabel: '取り消す理由', memoPh: '例：まちがえて入力した／自分で直した', btn: '🗑 依頼を取り消す', cls: 'danger', ok: '依頼を取り消しました' },
  'undo-accept': { from: ['doing'], title: '↩ 受け取りを取り消す', noName: true, memoPh: '例：まちがえて押した', btn: '↩ 受け取りを取り消す（依頼中にもどす）', cls: '', ok: '受け取りを取り消しました（依頼中にもどりました）' },
  'undo-temp': { from: ['temp'], title: '↩ 応急処置終了を取り消す', noName: true, memoPh: '例：まちがえて押した', btn: '↩ 応急処置終了を取り消す（対応中にもどす）', cls: '', ok: '応急処置終了を取り消しました（対応中にもどりました）' },
  'undo-close': { from: ['closed'], title: '↩ 一旦終了を取り消す', noName: true, memoPh: '例：パーツが届いたので続きをする', btn: '↩ 一旦終了を取り消す（応急処置終了にもどす）', cls: '', ok: '一旦終了を取り消しました（応急処置終了にもどりました）' },
  'undo-done': { from: ['done'], title: '↩ 修理完了を取り消す', noName: true, memoPh: '例：また同じところが壊れた／まちがえて押した', btn: '↩ 修理完了を取り消す', cls: '', ok: '修理完了を取り消しました' },
};
/** 取り消すときに「取消」の記録を付ける相手（その依頼の、有効な記録ぜんぶ） */
const UNDO_LIST = { 'undo-accept': 'accepts', 'undo-temp': 'temps', 'undo-close': 'closes', 'undo-done': 'dones' };
/** 状態が合っているか（同期で、ほかの人が先にボタンを押していることがある） */
function actTicket(kind, id) {
  const t = derived().byId.get(id); const a = ACTS[kind];
  if (!t || !a) return null;
  if (!a.from.includes(t.status)) { closeSheet(); rerenderKeep(); toast('この依頼は、すでに「' + STATUS_LABEL[t.status] + '」になっています', 3500); return null; }
  return t;
}
function openAct(kind, id) {
  if (!actTicket(kind, id)) return;
  const a = ACTS[kind];
  S = Object.assign({ kind, id, memo: '', err: '' }, a.noName ? { sel: '', otherOn: false, other: '' } : nameState(a.role));
  renderAct();
}
function renderAct() {
  const a = ACTS[S.kind]; const t = derived().byId.get(S.id); if (!t) { closeSheet(); return; }
  const p = placeOf(t.place); const keep = S; const body = $('#sheet .sheet-body'); const y = sheetOpen() ? body.scrollTop : 0;
  const opt = '<span class="opt">書かなくてもOK</span>';
  openSheet(`<h2>${a.title}</h2>
    ${a.hint ? `<p class="note" style="margin:-4px 0 10px">${a.hint}</p>` : ''}
    <div class="tksum"><b>${p.icon} ${p.label}</b>　${prioHtml(t)} <span class="dt">${dt(t.req.ts)} 依頼</span><br>${esc(t.req.detail)}</div>
    ${a.noName ? '' : `<div class="sublabel">${a.nameLabel}${a.nameReq ? '' : opt}</div>${nameHtml(a.role, S, 'a')}`}
    <div class="sublabel">${a.memoLabel || 'メモ'}${a.memoReq ? '' : opt}</div>
    ${a.chips ? `<div class="chips">${a.chips.map((c) => `<button class="chip" data-act="memo-chip" data-v="${esc(c)}">＋ ${esc(c)}</button>`).join('')}</div>` : ''}
    <textarea class="inp" id="a-memo" data-f="memo" rows="3" maxlength="300" placeholder="${esc(a.memoPh)}">${esc(S.memo)}</textarea>
    ${S.err ? `<div class="errmsg" id="a-err" style="margin:10px 0 0">⚠️ ${esc(S.err)}</div>` : ''}
    <button class="btn ${a.cls}" id="act-btn" data-act="act-go">${a.btn}</button>
    <button class="btn secondary" data-act="close-sheet">やめる</button>`);
  S = keep; body.scrollTop = y;
}
function actGo() {
  if (!S) return;
  const kind = S.kind; const a = ACTS[kind]; const t = actTicket(kind, S.id); if (!t) return;
  const name = a.noName ? (state.cfg.lastName || '') : nameValue(S); const memo = String(S.memo || '').trim();
  if (a.nameReq && !name) { S.err = S.otherOn ? '名前を入力してください' : '名前をえらんでください'; renderAct(); return; }
  if (a.memoReq && !memo) { S.err = 'メモを書いてください'; renderAct(); return; }
  const ev = (type, ref) => { const x = { type, ref }; if (name) x.name = name; if (memo) x.memo = memo; return x; };
  const list = kind === 'cancel' ? [ev('void', t.id)]
    : UNDO_LIST[kind] ? t[UNDO_LIST[kind]].map((x) => ev('void', x.id))
    : [ev(kind, t.id)];
  try { addEvents(list); }
  catch (e) { console.error(e); S.err = SAVE_FAIL_MSG; renderAct(); return; }
  if (!a.noName) rememberName(name);
  closeSheet(); rerenderKeep(); toast(a.ok, 3000);
}

// ---------- タブ：進捗（各舎の件数と、依頼中・対応中・応急処置終了・修理完了の一覧） ----------
function boardHtml() {
  const { tickets } = derived(); const now = Date.now(); const cnt = countsByPlace(tickets, now); const unsent = unsentIds();
  const f = placeOf(state.boardPlace) ? state.boardPlace : ''; const from = now - DONE_DAYS * 86400e3; const SHOW_DONE = 20;
  const list = tickets.filter((t) => !f || t.place === f);
  // 依頼中・対応中は急ぎの順（すぐに → ○日まで（早い日から）→ 指定なし → 時間ができたとき）。同じなら新しい順
  const open = list.filter((t) => t.status === 'open').sort((a, b) => cmpUrgency(a, b) || b.req.ts - a.req.ts);
  const doing = list.filter((t) => t.status === 'doing').sort((a, b) => cmpUrgency(a, b) || b.accept.ts - a.accept.ts);
  const temp = list.filter((t) => t.status === 'temp').sort((a, b) => b.temp.ts - a.temp.ts);
  // 終わったもの＝修理完了と、一旦終了（不完全）。新しく終わった順
  const done = list.filter((t) => t.finished && t.finished.ts >= from).sort((a, b) => b.finished.ts - a.finished.ts);
  const c = (k, label, n) => `<span class="c ${n ? k : 'zero'}">${label}<b>${n}</b></span>`;
  const sec = (key, arr, sub, empty, more = '') => `<div class="card" id="sec-${key}">
    <h2><span class="mark ${key}">${MARK[key]}</span><span class="opt">${sub}</span><span class="opt">${arr.length}件</span></h2>
    ${arr.length ? arr.map((t) => ticketHtml(t, unsent)).join('') + more : `<p class="note">${empty}</p>`}</div>`;
  return `<div class="card">
    <h2>📊 各舎の修理の進みぐあい${f ? `<span class="opt">${placeOf(f).label}だけ表示中</span>` : ''}</h2>
    <div class="pgrid">${PLACES.map((p) => `<button class="pcell ${f === p.key ? 'sel' : ''}" data-act="board" data-place="${p.key}"><span class="pn">${p.label}</span>
      ${c('open', '依頼中', cnt[p.key].open)}${c('doing', '対応中', cnt[p.key].doing)}${c('temp', '応急', cnt[p.key].temp)}${c('done', '完了', cnt[p.key].done)}</button>`).join('')}</div>
    ${f ? '<button class="pick sub" data-act="board" data-place="">すべての場所を表示する</button>' : ''}
    <p class="note" style="margin-top:10px">場所を押すと、その場所の依頼だけを表示します。「応急」は応急処置終了（不完全）の件数、「完了」は最近${DONE_DAYS}日に終わった件数（一旦終了もふくむ）です。<br>
    依頼中・対応中は、急ぎのものが上に並びます。<br>
    ${connected() ? '全員の依頼が自動で集まります（右上の ⟳ で今すぐ更新）。' : '※まだ共有されていないので、この端末で入力した分だけが表示されます。'}</p>
  </div>
  ${sec('open', open, 'まだ受け取られていない依頼', '依頼中のものはありません。')}
  ${sec('doing', doing, '受け取って、修理しているところ', '対応中のものはありません。')}
  ${sec('temp', temp, 'とりあえず使える・直しきってはいない', '応急処置終了（不完全）のものはありません。')}
  ${sec('done', done.slice(0, SHOW_DONE), `一旦終了（不完全）もここ・最近${DONE_DAYS}日`, `最近${DONE_DAYS}日に終わったものはありません。`, done.length > SHOW_DONE ? `<p class="note" style="margin-top:10px">ほか ${done.length - SHOW_DONE}件 は「履歴」で見られます。</p>` : '')}`;
}

// ---------- タブ：履歴（全部の依頼。取り消したものも残る） ----------
function logHtml() {
  const { tickets } = derived(); const unsent = unsentIds();
  const all = tickets.slice().sort((a, b) => b.req.ts - a.req.ts || (a.id < b.id ? 1 : -1));
  if (!all.length) return `<div class="card"><h2>📋 依頼の履歴</h2><p class="note">まだ依頼がありません。「依頼」から入力してください。</p></div>`;
  const fs = C.STATUS_KEYS.includes(state.logStatus) ? state.logStatus : ''; const list = all.filter((t) => !fs || t.status === fs);
  const chip = (k, label) => `<button class="pick ${fs === k ? 'sel' : ''}" data-act="log-status" data-v="${k}">${label}（${k ? all.filter((t) => t.status === k).length : all.length}）</button>`;
  return `<div class="card"><h2>📋 依頼の履歴<span class="opt">${connected() ? '全員分' : 'この端末の分'}・新しい順</span></h2>
    <div class="filters">${chip('', 'すべて')}${C.STATUS_KEYS.map((k) => chip(k, STATUS_LABEL[k])).join('')}</div>
    ${list.length ? list.slice(0, state.logLimit).map((t) => ticketHtml(t, unsent)).join('') : '<p class="note">この状態の依頼はありません。</p>'}
    ${list.length > state.logLimit ? `<button class="btn secondary" data-act="more">続きを表示（残り ${list.length - state.logLimit}件）</button>` : ''}
  </div>`;
}

// ---------- タブ：設定 ----------
const redirectUri = () => (location.origin + location.pathname).replace(/index\.html$/, '');
function settingsHtml() {
  const dbx = state.cfg.dropbox; const on = connected(); const url = redirectUri(); const n = unsentCount();
  const nameLines = NAME_ROLES.map((r) => `<div>${esc(r.label)}</div><div>${namesOf(r.key).map(esc).join('・') || `<span class="muted">${r.key === 'request' ? '（その場で入力）' : '（未設定）'}</span>`}</div>`).join('');
  return `
    <div class="card">
      <h2>🔄 みんなで共有する</h2>
      <div class="kv">
        <div>状態</div><div><span class="dot ${on ? state.sync.status : 'off'}"></span> ${esc(syncLabel())}</div>
        <div>未送信</div><div>${n}件</div>
        <div>この端末ID</div><div class="mono small">${esc(deviceId)}</div>
      </div>
      <details ${on ? '' : 'open'} style="margin-top:8px"><summary>招待リンクを貼り付けて接続${on ? 'し直す' : 'する'}</summary>
        <p class="note">LINEで届いた修理完了アプリのメッセージ（またはリンク）をコピーして、ここに貼り付けてください。ホーム画面のアプリで「端末のみ（未共有）」と出るときに使います。</p>
        <div class="row" style="margin-top:6px"><input id="paste-link" class="inp grow" placeholder="ここに貼り付け" autocapitalize="off" autocomplete="off"><button class="btn sm" data-act="paste-go">接続</button></div>
      </details>
      <details style="margin-top:8px"><summary>他の人のスマホを設定する（招待リンク）</summary>
        <p class="note">この端末の接続設定を入れたリンクを作ります。LINEで送って開いてもらうと、同じ設定になります。<b>リンクを持っている人はこのアプリの記録を読み書きできる</b>ので、社内の該当者だけに送ってください。</p>
        <button class="btn sm" data-act="invite" ${on ? '' : 'disabled'} style="margin-top:6px">招待リンクを作る</button>
        ${on ? '<button class="btn sm secondary" data-act="disconnect" style="margin-top:6px">この端末の接続を切る</button>' : ''}
      </details>
    </div>

    <div class="card">
      <h2>👤 名前の選択肢<span class="opt">全員共通</span></h2>
      <div class="kv">${nameLines}<div>このスマホの名前</div><div>${state.cfg.lastName ? esc(state.cfg.lastName) + '<span class="muted">（前回使った名前。次も最初から入ります）</span>' : '<span class="muted">（まだありません）</span>'}</div></div>
      <p class="note" style="margin-top:8px">リストに無い人は「その他」で名前を入力できます。追加・変更は管理者へ。</p>
    </div>

    <div class="card">
      <h2>📱 ホーム画面に入れる</h2>
      <p class="note">ホーム画面に入れると、次から1タップで開けます。</p>
      <div class="row wrap" style="margin-top:8px"><button class="btn sm secondary" data-act="copy-url">アプリのURLをコピー／共有</button>${state.installPrompt ? '<button class="btn sm green" data-act="install">この端末にインストール</button>' : ''}</div>
      <details style="margin-top:8px"><summary>ホーム画面への入れ方</summary>
        <b>iPhone（Safari）</b><ol class="steps"><li>画面下の「共有」ボタン（□に↑）をタップ</li><li>「ホーム画面に追加」をタップ</li><li>右上の「追加」</li></ol>
        <b>Android（Chrome）</b><ol class="steps"><li>右上の「⋮」をタップ</li><li>「ホーム画面に追加」または「アプリをインストール」</li></ol>
      </details>
    </div>

    <div class="card">
      <h2>📂 データ</h2>
      <div class="row wrap">
        <button class="btn sm secondary" data-act="csv">CSVで保存（${on ? '全員分' : 'この端末の分'}）</button>
        <button class="btn sm danger" data-act="wipe">この端末のデータを消す</button>
      </div>
      <p class="note" style="margin-top:8px">記録はこの端末のブラウザにも保存されています。ブラウザの「閲覧データの削除」をすると消えるので、その前に必ず送信してください。</p>
    </div>

    <div class="card small muted">
      修理完了アプリ v${APP_VERSION} ／ <button class="sbtn" data-act="check-update" style="padding:4px 10px;font-size:12px">更新を確認</button><br>
      ${on ? '共有中' + (dbx.basePath ? '：' + esc(dbx.basePath) : '') : '未共有：このスマホの中だけに記録されています'}　<span class="mono">${esc(url)}</span>
    </div>`;
}
async function shareText(text, title) {
  try { if (navigator.share) { await navigator.share({ title, text }); return; } } catch (e) { if (e && e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(text); toast('コピーしました。LINEなどに貼り付けて送ってください', 3500); }
  catch (e) { openSheet(`<h2>${esc(title)}</h2><textarea class="inp" rows="8" readonly>${esc(text)}</textarea><button class="btn secondary" data-act="close-sheet">閉じる</button>`); }
}
async function downloadFile(name, text, type) {
  try { const f = new File([text], name, { type }); if (IS_IOS && navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], title: name }); return; } }
  catch (e) { if (e && e.name === 'AbortError') return; }
  const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([text], { type })); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

// ---------- 画面切替 ----------
const VIEWS = { home: homeHtml, board: boardHtml, log: logHtml, settings: settingsHtml };
function render() {
  viewStale = false;
  if (state.tab === 'form' && !D) state.tab = 'home';
  const isForm = state.tab === 'form';
  document.body.classList.toggle('form', isForm);
  $('#back-btn').classList.toggle('hidden', !isForm);
  $('#tabs').classList.toggle('hidden', isForm);
  $('.logo').classList.toggle('hidden', isForm);
  $('#title').textContent = isForm ? placeOf(D.place).label + 'の修理依頼' : '修理完了アプリ';
  document.querySelectorAll('#tabs button').forEach((b) => b.classList.toggle('active', b.dataset.tab === state.tab));
  view.innerHTML = isForm ? formHtml() : VIEWS[state.tab]();
  updateHeader();
}
/** 同期で内容が変わったときの描き直し。入力中（フォーム・設定・シート表示中）は邪魔せず、スクロール位置も保つ */
function refreshView() {
  const a = document.activeElement;
  const typing = a && view.contains(a) && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName);
  if (state.tab === 'form' || state.tab === 'settings' || sheetOpen() || typing) { viewStale = true; updateHeader(); return; }
  rerenderKeep();
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => { state.tab = b.dataset.tab; state.logLimit = 50; render(); window.scrollTo(0, 0); }));
$('#back-btn').addEventListener('click', leaveForm);

// ---------- 操作の受け口（data-act） ----------
/** 名前の選択は、開いているシート（S）か入力フォーム（D）のどちらかに入れる */
const nameTarget = (el) => (el.closest('#sheet') ? S : D);
const redrawName = (st, focusId) => { st.err = ''; if (st === D) { D.errSec = ''; rerenderKeep(); } else renderAct(); if (focusId) { const inp = document.getElementById(focusId); if (inp) inp.focus(); } };
const ACT = {
  start: (d) => { closeSheet(); startEntry(d.place); },
  send: () => sendNow(),
  'close-sheet': () => closeSheet(),
  'goto-settings': () => { closeSheet(); state.tab = 'settings'; render(); window.scrollTo(0, 0); },
  'goto-board': () => { state.tab = 'board'; state.boardPlace = ''; render(); window.scrollTo(0, 0); },
  leave: () => leaveForm(),
  save: () => saveEntry(),
  place: (d) => { D.place = d.v; D.err = ''; D.errSec = ''; rerenderKeep(); },
  prio: (d) => { D.prio = d.v; if (d.v !== 'day') D.due = ''; D.err = ''; D.errSec = ''; rerenderKeep(); if (d.v === 'day') { const el = document.getElementById('duebox'); if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' }); } },
  due: (d) => { D.prio = 'day'; D.due = d.v; D.err = ''; D.errSec = ''; rerenderKeep(); },
  name: (d, el) => { const st = nameTarget(el); if (!st) return; st.sel = !st.otherOn && st.sel === d.nm ? '' : d.nm; st.otherOn = false; redrawName(st); },
  'name-other': (d, el) => { const st = nameTarget(el); if (!st) return; st.otherOn = !st.otherOn; st.sel = ''; redrawName(st, st.otherOn ? (st === D ? 'f-other' : 'a-other') : ''); },
  ticket: (d) => showTicket(d.id),
  accept: (d) => openAct('accept', d.id),
  done: (d) => openAct('done', d.id),
  temp: (d) => openAct('temp', d.id),
  close: (d) => openAct('close', d.id),
  'memo-chip': (d) => { if (!S) return; const cur = String(S.memo || '').trim(); if (!cur.includes(d.v)) S.memo = cur ? cur + '。' + d.v : d.v; S.err = ''; renderAct(); },
  note: (d) => openAct('note', d.id),
  cancel: (d) => openAct('cancel', d.id),
  undo: (d) => openAct('undo-' + d.kind, d.id),
  'act-go': () => actGo(),
  board: (d) => { state.boardPlace = state.boardPlace === d.place ? '' : d.place; rerenderKeep(); },
  'log-status': (d) => { state.logStatus = d.v; state.logLimit = 50; rerenderKeep(); },
  more: () => { state.logLimit += 100; rerenderKeep(); },
  'paste-go': () => {
    const m = $('#paste-link').value.match(new RegExp(HASH_KEY + '=([A-Za-z0-9_-]{20,})'));
    if (!m) { toast('招待リンクが見つかりません。LINEのメッセージをコピーして貼り付けてください', 4000); return; }
    let r; try { r = applySetup(m[1], true); } catch (e) { toast('招待リンクの読み込みに失敗：' + e.message, 5000); return; }
    if (r === 'same') { toast('すでに同じ設定で接続されています'); return; }
    if (r !== 'applied') return;
    toast('接続しました。同期します'); setupBanners(); startPolling();
    syncNow(true, true).then(() => { if (state.tab === 'settings') render(); });
  },
  invite: () => {
    const link = redirectUri() + '?openExternalBrowser=1' + setupHash(false);
    shareText(`修理完了アプリの招待リンクです。タップして開き、「ホーム画面に追加」してください。\n${link}`, '修理完了アプリ 招待リンク');
  },
  disconnect: () => {
    const n = unsentCount();
    if (!confirm('この端末の接続を切りますか？（記録は端末に残ります）' + (n ? `\n※ 未送信が ${n}件 あります。切ると共有されません。` : ''))) return;
    Object.assign(state.cfg.dropbox, { refreshToken: '', accessToken: '', expiresAt: 0 }); state.revs = {}; persistMeta(); setSync('off'); setupBanners(); startPolling(); render();
  },
  'copy-url': () => shareText(`修理完了アプリ\n${redirectUri()}?openExternalBrowser=1\n開いたら「ホーム画面に追加」してください。`, '修理完了アプリ'),
  install: async () => { if (!state.installPrompt) return; state.installPrompt.prompt(); await state.installPrompt.userChoice; state.installPrompt = null; render(); },
  csv: () => {
    if (!state.events.some((e) => e.type === 'req')) { toast('記録がありません'); return; }
    downloadFile(`修理依頼_記録_${todayStr()}.csv`, buildCsv(state.events), 'text/csv'); toast('CSVを保存しました');
  },
  wipe: () => {
    const n = unsentCount();
    if (!confirm('この端末のデータ（記録・設定）を全て消します。送信済みの記録は共有先に残ります。よろしいですか？' + (n ? `\n※ 未送信が ${n}件 あります。消すと共有されません。先に送信してください。` : ''))) return;
    for (const k of Object.values(LS)) localStorage.removeItem(k);
    location.replace(redirectUri());
  },
  'check-update': async () => {
    const reg = navigator.serviceWorker && await navigator.serviceWorker.getRegistration();
    if (reg) { await reg.update(); toast(state.swWaiting ? '新しい版があります。上の「更新」を押してください' : '最新版です'); } else toast('オフライン対応は https で開いたときに有効になります');
  },
};
document.addEventListener('click', (ev) => {
  const el = ev.target.closest('[data-act]'); if (!el || el.disabled) return;
  const fn = ACT[el.dataset.act]; if (fn) fn(el.dataset, el, ev);
});
function onField(ev) {
  const el = ev.target; const f = el && el.dataset && el.dataset.f; if (!f) return;
  const st = nameTarget(el); if (!st) return;
  if (f === 'other' || f === 'memo' || f === 'detail') st[f] = el.value;
  st.err = ''; if (st === D) D.errSec = '';
}
document.addEventListener('input', onField); document.addEventListener('change', onField);

// ---------- 同期の表示 ----------
function syncLabel() {
  const s = state.sync;
  if (!connected()) return '端末のみ（未共有）';
  return { ok: '同期済み ' + (s.last ? fmtTime(s.last) : ''), busy: '同期中…', pending: '未送信あり', err: 'エラー: ' + s.msg, off: eventsPending() ? 'オフライン（未送信あり）' : 'オフライン' }[s.status] || s.status;
}
function setSync(status, msg = '') { state.sync.status = status; state.sync.msg = msg; if (status === 'ok') state.sync.last = Date.now(); updateHeader(); }
function setBadge(tabName, n, cls) {
  const tb = document.querySelector(`#tabs button[data-tab="${tabName}"]`); let badge = tb.querySelector('.badge');
  if (n) { if (!badge) { badge = document.createElement('span'); badge.className = 'badge' + (cls ? ' ' + cls : ''); tb.appendChild(badge); } badge.textContent = n; } else if (badge) badge.remove();
}
function updateHeader() {
  $('#sync-label').textContent = syncLabel();
  $('#sync-dot').className = 'dot ' + (connected() ? state.sync.status : 'off');
  $('#sync-btn').classList.toggle('spin', state.sync.busy);
  const n = unsentCount();
  setBadge('home', n, 'un');                    // 未送信の件数
  setBadge('board', openCount());               // まだ受け取られていない依頼の件数
  // ホームの「未送信 n件」は入力の邪魔にならないので、その場で数字だけ直す
  const un = $('#unsent-n'); if (un && state.tab === 'home') { un.textContent = n; const btn = $('#send-btn'); if (btn) btn.disabled = !n; const card = un.closest('.send-card'); if (card) card.classList.toggle('has', !!n); }
}
/** アプリの新しい版が出ていないかを確かめる（出ていれば画面上に「更新」が出る） */
const checkAppUpdate = () => { try { if (navigator.serviceWorker) navigator.serviceWorker.getRegistration().then((r) => r && r.update()).catch(() => { }); } catch (e) { } };
$('#sync-btn').onclick = () => { if (!connected()) { if (state.tab === 'form') return; state.tab = 'settings'; render(); toast('招待リンクで接続すると全員で共有できます'); } else { syncNow(true); checkAppUpdate(); } };

// ---------- バナー（LINE内ブラウザ／インストール／更新） ----------
function showBanner(html, cls = '') { const b = $('#banner'); b.className = 'banner ' + cls; b.innerHTML = html; }
function hideBanner() { $('#banner').className = 'banner hidden'; }
function setupBanners() {
  const dismissed = load(LS.dismiss, 0);
  if (state.swWaiting) {
    showBanner(`<span>新しいバージョンがあります（入力中の内容は先に記録してください）</span><button id="b-upd">更新</button>`, 'info');
    $('#b-upd').onclick = () => {
      if ((state.tab === 'form' || sheetOpen()) && !confirm('入力画面が開いています。記録していない内容は消えますが、更新しますか？')) return;
      state.updateRequested = true; state.swWaiting.postMessage('SKIP_WAITING');
    };
    return;
  }
  if (!connected()) {
    showBanner(`<span><b>まだ共有されていません。</b>LINEで届いた招待リンクを開くか、設定に貼り付けてください</span><button id="b-setup">設定を開く</button>`);
    $('#b-setup').onclick = () => { if (state.tab === 'form') { leaveForm(); if (state.tab === 'form') return; } state.tab = 'settings'; render(); window.scrollTo(0, 0); };
    return;
  }
  if (IS_STANDALONE || Date.now() - dismissed < 7 * 86400e3) { hideBanner(); return; }
  const dismiss = `<button class="x" id="b-x" aria-label="閉じる">×</button>`;
  if (IS_LINE) {
    const href = redirectUri() + '?openExternalBrowser=1' + setupHash(true);     // 接続設定ごと通常のブラウザへ渡す
    showBanner(`<span>LINEの中では「ホーム画面に追加」ができません。<b>通常のブラウザで開いて</b>ください。</span><a href="${esc(href)}" target="_blank" rel="noopener"><button>ブラウザで開く</button></a>`);
  } else if (state.installPrompt) {
    showBanner(`<span>アプリとしてホーム画面に入れると次から1タップで開けます</span><button id="b-inst">インストール</button>${dismiss}`, 'info');
    $('#b-inst').onclick = async () => { state.installPrompt.prompt(); await state.installPrompt.userChoice; state.installPrompt = null; hideBanner(); };
  } else if (IS_IOS) {
    showBanner(`<span>Safariの <b>共有</b>（□↑）→「<b>ホーム画面に追加</b>」でアプリとして使えます</span>${dismiss}`, 'info');
  } else { hideBanner(); return; }
  const x = $('#b-x'); if (x) x.onclick = () => { save(LS.dismiss, Date.now()); hideBanner(); };
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); state.installPrompt = e; setupBanners(); });

// ---------- Dropbox（アプリ専用フォルダの中だけを読み書きする鍵。招待リンクで受け取る） ----------
class NetError extends Error { }
class DbxError extends Error { constructor(status, body) { let m = body; try { const j = JSON.parse(body); m = j.error_summary || (j.error && j.error['.tag']) || body; } catch (e) { } super(`${status} ${m}`); this.status = status; this.body = body; } }
async function tfetch(url, opt, ms = 30000) {
  const ac = typeof AbortController !== 'undefined' ? new AbortController() : null; const tm = ac ? setTimeout(() => ac.abort(), ms) : null;
  try { return await fetch(url, ac ? Object.assign({}, opt, { signal: ac.signal }) : opt); }
  catch (e) { throw new NetError(e && e.name === 'AbortError' ? '時間内に応答がありませんでした' : 'インターネットにつながりません'); }
  finally { if (tm) clearTimeout(tm); }
}
async function ensureToken() {
  const d = state.cfg.dropbox;
  if (!d.refreshToken) throw new Error('未接続');
  if (d.accessToken && Date.now() < d.expiresAt) return d.accessToken;
  const r = await tfetch('https://api.dropboxapi.com/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: d.refreshToken, client_id: d.appKey }) });
  let j = {}; try { j = await r.json(); } catch (e) { }
  if (!r.ok) {
    if (j.error === 'invalid_grant') {         // 招待リンクが無効にされた：同じリンクを取り込み直さないよう覚えておき、未接続に戻す
      state.cfg.revoked = fingerprint(d.refreshToken); d.refreshToken = ''; d.accessToken = ''; persistMeta(); setupBanners();
      throw new Error('接続が無効になりました。新しい招待リンクをもらってください');
    }
    throw new Error(j.error_description || j.error || '認証の更新に失敗（' + r.status + '）');
  }
  d.accessToken = j.access_token; d.expiresAt = Date.now() + (j.expires_in - 60) * 1000; persistMeta();
  return d.accessToken;
}
// 通信は差し替え可能にしておく（テスト用）
const net = {
  async rpc(path, arg) {
    const token = await ensureToken();
    const r = await tfetch('https://api.dropboxapi.com/2/' + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: JSON.stringify(arg) });
    if (!r.ok) throw new DbxError(r.status, await r.text());
    return r.json();
  },
  async download(path) {
    const token = await ensureToken();
    const r = await tfetch('https://content.dropboxapi.com/2/files/download', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Dropbox-API-Arg': apiArg({ path }) } });
    if (r.status === 409) { const t = await r.text(); if (t.includes('not_found')) return null; throw new DbxError(409, t); }
    if (!r.ok) throw new DbxError(r.status, await r.text());
    const meta = JSON.parse(r.headers.get('dropbox-api-result') || '{}');
    return { text: await r.text(), rev: meta.rev };
  },
  async upload(path, text) {
    const token = await ensureToken();
    const r = await tfetch('https://content.dropboxapi.com/2/files/upload', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/octet-stream', 'Dropbox-API-Arg': apiArg({ path, mode: 'overwrite', autorename: false, mute: true }) }, body: new Blob([text]) });
    if (!r.ok) throw new DbxError(r.status, await r.text());
    return r.json();
  },
};
async function dbxList(path) {
  try {
    let r = await net.rpc('files/list_folder', { path, recursive: false });
    let entries = r.entries;
    while (r.has_more) { r = await net.rpc('files/list_folder/continue', { cursor: r.cursor }); entries = entries.concat(r.entries); }
    return entries.filter((e) => e['.tag'] === 'file');
  } catch (e) { if (e.status === 409 && /not_found/.test(e.body)) return []; throw e; }
}

// ---------- 同期 ----------
let syncTimer, pollTimer;
function scheduleSync() { if (!connected()) return; clearTimeout(syncTimer); syncTimer = setTimeout(() => syncNow(false), 1200); }

/**
 * 同期の本体。戻り値 true = 取込・送信とも完了（エラーなし）。
 * 「同期済み」は「読込・検証・端末保存・必要な送信が全て完了し、未送信がない」ときだけ。
 */
async function syncNow(manual, quiet) {
  if (!connected() || state.sync.busy) return false;
  if (navigator.onLine === false) { setSync('off'); return false; }
  const firstSync = !state.sync.last;             // 開いた直後の取り込みでは「新しい依頼が届きました」を出さない
  state.sync.busy = true; setSync('busy');
  const errors = []; let got = 0, newReq = 0, newUrgent = 0, sharedChanged = false, sentNow = false, purged = 0;
  try {
    const base = basePath();
    reloadEventsFromStorage();
    // 0) 共有設定（名前の選択肢・消した記録）。読むだけ。更新はパソコンのツールから。消した記録は、取り込み・送信の前に除く
    const sharedPath = (base + SHARED_FILE).toLowerCase();
    const meta = (await dbxList(base)).find((f) => f.path_lower === sharedPath);
    if (meta && state.revs[sharedPath] !== meta.rev) {
      try {
        const dl = await net.download(sharedPath);
        if (dl) {
          const v = validateShared(JSON.parse(dl.text));
          writeLS(LS.shared, v);                       // 同じ内容でも保存し直す（古い版が保存した形を新しい形にする）
          if (JSON.stringify(v) !== JSON.stringify(state.shared)) { state.shared = v; sharedChanged = true; }
          state.revs[sharedPath] = dl.rev;
        }
      } catch (e) { if (e instanceof NetError) throw e; errors.push(`shared.json: ${e.message}`); }
    }
    if (sharedChanged) purged = applyPurge();
    // 1) 他端末の記録を取り込む（変更のあったファイルだけ。全件検証して通ったものだけ反映し、rev は保存成功後に進める）
    const files = (await dbxList(base + DIR)).filter((f) => /\.json$/i.test(f.name));
    for (const f of files) {
      if (state.revs[f.path_lower] === f.rev) continue;
      try {
        const dl = await net.download(f.path_lower); if (!dl) continue;
        const arr = purgeEvents(validateEvents(JSON.parse(dl.text)), state.shared.purged).events;      // 消した記録は取り込まない
        const before = state.events.length;
        const m = mergeEvents(state.events, arr);
        if (m.added) {                                                    // 保存できてから反映
          validateEvents(m.events); writeLS(LS.events, m.events); state.events = m.events; got += m.added;
          const fresh = m.events.slice(before).filter((e) => e.type === 'req' && e.dev !== deviceId);
          newReq += fresh.length; newUrgent += fresh.filter((e) => e.prio === 'now').length;
        }
        const nextRevs = Object.assign({}, state.revs, { [f.path_lower]: dl.rev }); writeLS(LS.revs, nextRevs); state.revs = nextRevs;
      } catch (e) { if (e instanceof NetError) throw e; errors.push(`${f.name}: ${e.message}`); }
    }
    // 2) この端末の記録を書く（自分のファイルだけ）。送った内容の指紋とIDを記録し、送信中に増えた分は未送信として残す
    const myPath = `${base}${DIR}/${deviceId}.json`;
    const remoteMine = files.find((f) => f.path_lower === myPath.toLowerCase());
    const own = ownEvents();
    // 端末の記録が壊れていたときは、Dropbox にある自分の記録を読み直せるまで上書きしない
    if (state.cfg.reread && (!remoteMine || state.revs[remoteMine.path_lower] === remoteMine.rev)) state.cfg.reread = false;
    if (!state.cfg.reread && (own.length || (state.sent.ids || []).length) && (eventsPending() || !remoteMine)) {
      const text = JSON.stringify(own);
      const up = await net.upload(myPath, text);
      state.revs[myPath.toLowerCase()] = up.rev; state.sent = { fp: fingerprint(text), ids: own.map((e) => e.id), base }; sentNow = true;
    }
    persistMeta();
    if (errors.length) { setSync('err', errors[0] + (errors.length > 1 ? ` 他${errors.length - 1}件` : '')); checkAppUpdate(); }   // 新しい版の記録かもしれないので、更新が出ていないか確かめる
    else if (eventsPending()) { setSync('pending'); scheduleSync(); }
    else setSync('ok');
    if (manual && !quiet) toast(errors.length ? '一部のファイルを取り込めませんでした：' + errors[0] : (got ? `他の端末の記録 ${got}件 を取り込みました` : (state.sync.status === 'pending' ? '送信待ちがあります。もう一度同期します' : '最新の状態です')), errors.length ? 6000 : 2400);
    else if (!manual && newReq && !firstSync) toast(newUrgent ? `🚨 緊急の修理依頼が ${newUrgent}件 届きました${newReq > newUrgent ? `（ほか ${newReq - newUrgent}件）` : ''}` : `🔧 新しい修理依頼が ${newReq}件 届きました`, newUrgent ? 6000 : 4000);
    if (purged && !(manual && !quiet)) toast(`🗑 消された記録（練習など）${purged}件 を、この端末からも消しました`, 4000);
    if (got || sharedChanged || sentNow) refreshView();        // 変化があったとき・送り終えて「未送信」の札を外すときだけ描き直す（入力中は邪魔しない）
    if (got && derived().tickets.some((t) => t.unknown)) checkAppUpdate();      // 新しい版の記録が届いた：アプリの更新が出ていないか確かめる
    return errors.length === 0 && state.sync.status === 'ok';
  } catch (e) {
    console.warn('同期できませんでした', e);
    if (e instanceof NetError) setSync('off', e.message); else setSync('err', e.message);
    if (manual && !quiet) toast((e instanceof NetError ? '' : '同期エラー：') + e.message, 6000);
    return false;
  } finally { state.sync.busy = false; updateHeader(); }
}
function startPolling() {
  clearInterval(pollTimer);
  if (!connected()) return;
  pollTimer = setInterval(() => { if (document.visibilityState === 'visible') syncNow(false); }, Math.max(10, state.cfg.pollSec) * 1000);
}
/** 開いたまま日付が変わったら、今日の日付で描き直す（入力中なら終わってから） */
let shownDay = todayStr();
function checkDay() { if (document.visibilityState === 'visible' && todayStr() !== shownDay) { shownDay = todayStr(); refreshView(); } }
document.addEventListener('visibilitychange', checkDay);
window.addEventListener('focus', checkDay);
setInterval(checkDay, 60 * 1000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { syncNow(false); if (navigator.serviceWorker) navigator.serviceWorker.getRegistration().then((r) => r && r.update()).catch(() => { }); } });
window.addEventListener('online', () => syncNow(false));
window.addEventListener('offline', () => { if (connected()) setSync('off'); });

/** 「送信する」ボタン：結果をはっきり画面に出す */
const waitIdle = async () => { for (let i = 0; i < 400 && state.sync.busy; i++) await new Promise((r) => setTimeout(r, 100)); };
let sending = false;
async function sendNow() {
  if (sending) return;
  const stay = '記録はこの端末に残っています。';
  const fail = (msg, extra = '') => openSheet(`<h2>📤 送信</h2><div class="errmsg">⚠️ まだ送信できていません</div><p>${msg}</p>${extra}<button class="btn secondary" data-act="close-sheet">閉じる（あとで送信）</button>`);
  if (!connected()) { fail('この端末は、まだ共有の設定がされていません。LINEで届いた<b>招待リンク</b>を開くか、設定に貼り付けてください。' + stay, '<button class="btn" data-act="goto-settings">設定を開く</button>'); return; }
  sending = true; sheetLocked = true;
  try {
    openSheet(`<h2>📤 送信</h2><p>送信しています…</p>`);
    await waitIdle();
    const before = unsentCount();
    await syncNow(true, true);
    const n = unsentCount(); const s = state.sync;
    const retry = '<button class="btn green" data-act="send">📤 もう一度送信する</button>';
    if (n === 0 && s.status !== 'off') {
      openSheet(`<h2>📤 送信</h2><p style="font-size:18px;">✅ <b>送信しました${before ? `（${before}件）` : ''}</b></p><p>全員のスマホに届きます。</p>${s.status === 'err' ? `<p class="note">※ 他の端末の記録の取り込みでエラーがありました：${esc(s.msg)}</p>` : ''}<button class="btn secondary" data-act="close-sheet">閉じる</button>`);
    } else if (!connected()) fail(esc(s.msg || '接続が無効になりました。新しい招待リンクをもらってください') + '。' + stay);
    else if (s.status === 'off') fail('電波が届いていないため、送信できませんでした。休憩室など<b>電波の届くところ</b>で、もう一度「送信」を押してください。' + stay, retry);
    else fail('送信できませんでした（' + esc(s.msg || '原因不明') + '）。少し待って、もう一度「送信」を押してください。' + stay, retry);
    if (state.tab !== 'form') { viewStale = false; const y = window.scrollY; view.innerHTML = VIEWS[state.tab](); window.scrollTo(0, y); updateHeader(); }
  } finally { sending = false; sheetLocked = false; }
}

// ---------- 招待リンク（#shuri=...） ----------
/** 接続設定の中身。personal=true は「同じ人の別の保存領域」へ渡す用（前回の名前も入れる） */
function setupPayload(personal) {
  const d = state.cfg.dropbox;
  const p = { v: 1, app: HASH_KEY, appKey: d.appKey, basePath: d.basePath || '', refreshToken: d.refreshToken, pollSec: state.cfg.pollSec };
  if (personal) p.me = state.cfg.lastName || '';
  return p;
}
const setupHash = (personal) => (connected() ? '#' + HASH_KEY + '=' + b64url(new TextEncoder().encode(JSON.stringify(setupPayload(personal)))) : '');

/** 招待リンクの中身を取り込む。戻り値 'applied'（取り込んだ）/ 'same'（すでに同じ設定）/ 'skipped'（上書きを断った）。不正なら例外 */
function applySetup(encoded, manual) {
  let p; try { p = JSON.parse(new TextDecoder().decode(unb64url(encoded))); } catch (e) { throw new Error('リンクが途中で切れているか、内容が不正です'); }
  if (!p || p.app !== HASH_KEY) throw new Error('修理完了アプリの招待リンクではありません');
  if (typeof p.appKey !== 'string' || typeof p.refreshToken !== 'string' || !p.appKey || !p.refreshToken) throw new Error('リンクの内容が不正です');
  const d = state.cfg.dropbox;
  const base = typeof p.basePath === 'string' && (p.basePath === '' || p.basePath.startsWith('/')) ? p.basePath.replace(/\/+$/, '') : '';
  if (d.refreshToken === p.refreshToken && d.appKey === p.appKey && basePath() === base) return 'same';
  // 無効になったリンクを起動URLから自動で取り込み直さない（手で貼り付けた場合は試せる）
  if (!manual && state.cfg.revoked && state.cfg.revoked === fingerprint(p.refreshToken)) throw new Error('この招待リンクは無効になっています。新しいリンクをもらってください');
  if (d.refreshToken && !confirm('すでに接続があります。招待リンクの設定で上書きしますか？')) return 'skipped';
  Object.assign(d, { appKey: p.appKey, basePath: base, refreshToken: p.refreshToken, accessToken: '', expiresAt: 0 });
  if (Number.isInteger(p.pollSec) && p.pollSec >= 10) state.cfg.pollSec = p.pollSec;
  if (typeof p.me === 'string' && p.me && p.me.length <= 50 && !state.cfg.lastName) state.cfg.lastName = p.me;
  state.cfg.revoked = ''; state.revs = {}; persistMeta();
  return 'applied';
}
function handleSetupLink() {
  const m = location.hash.match(new RegExp('^#' + HASH_KEY + '=([A-Za-z0-9_-]+)')); if (!m) return;
  // iPhone のホーム画面アプリは、起動URLに接続設定が付いたまま毎回開く。接続済みなら何もしない
  if (IS_IOS && IS_STANDALONE && connected()) { history.replaceState(null, '', redirectUri()); return; }
  try { if (applySetup(m[1]) === 'applied') toast('共有の設定を取り込みました', 3500); }
  catch (e) { toast('招待リンクの読み込みに失敗：' + e.message, 5000); }
  history.replaceState(null, '', redirectUri());
}
/**
 * iPhone/iPad の Safari では、接続設定を URL（#shuri=…）に残しておく。
 * 「ホーム画面に追加」で作られるアプリは Safari と保存領域が別なので、起動URLから設定を引き継がせるため。
 * manifest があると起動URLが固定されるので、接続済みのときは外す（＝今のURLがホーム画面に登録される）。
 */
function syncAddressBar() {
  if (!IS_IOS || IS_STANDALONE) return;
  const hash = setupHash(true);
  const want = redirectUri() + hash;
  if (location.href !== want) history.replaceState(null, '', want);
  const link = document.querySelector('link[rel="manifest"]');
  if (hash && link) link.remove();
}

// サービスワーカー（オフライン対応＋更新は「更新」ボタンを押したときだけ）
async function initSW() {
  if (!('serviceWorker' in navigator) || location.protocol === 'file:') return;
  try {
    const hadController = !!navigator.serviceWorker.controller;      // 以前の版がこの画面を制御していたか（初回インストールと更新を区別する）
    const reg = await navigator.serviceWorker.register('sw.js');
    const track = (w) => { if (!w) return; w.addEventListener('statechange', () => { if (w.state === 'installed' && navigator.serviceWorker.controller) { state.swWaiting = w; setupBanners(); } }); };
    if (reg.waiting && navigator.serviceWorker.controller) { state.swWaiting = reg.waiting; setupBanners(); }
    track(reg.installing); reg.addEventListener('updatefound', () => track(reg.installing));
    let reloading = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (reloading) return;
      if (state.updateRequested) { reloading = true; location.reload(); return; }
      if (!hadController) return;                                  // 初めて開いたときのオフライン準備。更新ではないので案内しない
      showBanner(`<span>アプリが更新されました。画面を読み込み直してください</span><button id="b-reload">再読込</button>`, 'info');
      $('#b-reload').onclick = () => { if ((state.tab !== 'form' && !sheetOpen()) || confirm('入力画面が開いています。読み込み直しますか？')) location.reload(); };
    });
    setInterval(() => reg.update().catch(() => { }), 30 * 60 * 1000);
  } catch (e) { console.warn('SW登録失敗', e); }
}

// ---------- 起動 ----------
(function main() {
  handleSetupLink();
  syncAddressBar();
  render();
  setupBanners();
  initSW();
  if (connected()) { syncNow(false); startPolling(); }
})();

// デバッグ・検証用（tools/ のテストとブラウザのコンソールから使う）
window.SR = { state, syncNow, sendNow, addEvents, derived, unsentCount, openCount, eventsPending, net, deviceId, version: APP_VERSION, setupHash, applySetup, env: { IS_IOS, IS_STANDALONE, IS_LINE } };
})();
