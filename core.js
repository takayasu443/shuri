/* 修理完了アプリ  共通ロジック（画面に依存しない部分）
 * ブラウザでは window.SRCore、Node では module.exports として使える。tools/test_core.js で単体テストする。
 *
 * 記録は「足していくだけ」。1件の修理依頼は、次の記録の積み重ねで状態が決まる。
 *   req    修理依頼（場所・内容・いつまでに。名前は任意）
 *   accept 受け取り（→ 対応中）
 *   temp   応急処置終了・不完全（→ 応急処置終了）。とりあえず使えるが、パーツ待ちなどで直しきっていない（v1.0.2 で追加）
 *   done   修理完了（→ 修理完了）
 *   close  不完全のまま一旦終了（→ 一旦終了）。応急処置のまま、この依頼は終わりにする（v1.0.2 で追加）
 *   note   メモを足す（状態は変わらない）
 *   void   取消（依頼そのもの、または 受け取り・応急処置終了・修理完了・一旦終了・メモ を取り消す）
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SRCore = api;
})(typeof self !== 'undefined' ? self : globalThis, function () {
  'use strict';

  // ---------- 場所と状態（Excel「修理完了アプリ」シートのとおり） ----------
  const PLACES = [
    { key: 'kohai', label: '交配舎', icon: '🐗' },
    { key: 'bunben', label: '分娩舎', icon: '🐖' },
    { key: 'rinyu', label: '離乳舎', icon: '🐽' },
    { key: 'hiiku', label: '肥育舎', icon: '🐷' },
    { key: 'betto', label: '別棟', icon: '🏠' },
    { key: 'other', label: 'その他', icon: '📍' },
  ];
  /** 状態：依頼中 → 対応中 →（応急処置終了）→ 修理完了。応急処置のまま終わりにするのが「一旦終了（不完全）」 */
  const STATUS_KEYS = ['open', 'doing', 'temp', 'done', 'closed', 'cancel'];
  const STATUS_LABEL = { open: '依頼中', doing: '対応中', temp: '応急処置終了', done: '修理完了', closed: '一旦終了（不完全）', cancel: '取消済み' };
  /** 状態を変える記録の種類（名前は必須・メモは任意）と、その置き場所 */
  const STEP_LIST = { accept: 'accepts', temp: 'temps', done: 'dones', close: 'closes' };
  /** あとの版で足されるかもしれない記録の種類の名前（英小文字で始まる短い名前）。v1.0.2 から、知らない種類でも同期をエラーにしない */
  const UNKNOWN_TYPE_RE = /^[a-z][a-z0-9_]{0,19}$/;
  /** 名前の選択肢の種類。repair＝修理を受け取る人・修理した人、request＝依頼する人（空なら入力欄だけ） */
  const NAME_ROLES = [{ key: 'repair', label: '修理を受け取る人' }, { key: 'request', label: '依頼する人' }];
  const DONE_DAYS = 30;                 // 進捗に「修理完了」を出しておく日数
  const MAX_DETAIL = 500, MAX_MEMO = 500, MAX_NAME = 50, MAX_PURGED = 5000;

  const ID_RE = /^[A-Za-z0-9_-]{1,100}$/;
  const isId = (v) => typeof v === 'string' && ID_RE.test(v);
  const isInt = (v) => Number.isSafeInteger(v);
  const isStr = (v, max) => typeof v === 'string' && v.length <= max;

  const placeOf = (k) => PLACES.find((p) => p.key === k) || null;
  const placeLabel = (k) => { const p = placeOf(k); return p ? p.label : String(k || ''); };

  // ---------- いつまでに（v1.0.1 で追加。それより前の依頼・古い版のスマホからの依頼には無い） ----------
  /**
   * prio: now＝すぐに（緊急）／day＝○日まで（due に YYYY-MM-DD。画面では日にちだけ選ぶ）／parts＝部材が届き次第修理（v1.0.4 で追加）／free＝時間ができたとき
   * v1.0.4 から、この版が知らない prio（あとの版で足されたもの）が届いても同期をエラーにせず、札なし・「指定なし」の順で扱う
   */
  const PRIOS = [{ key: 'now', label: 'すぐに（緊急）', csv: 'すぐに（緊急）' }, { key: 'day', label: '○日まで', csv: '日にち指定' },
    { key: 'parts', label: '部材が届き次第修理', csv: '部材が届き次第修理' }, { key: 'free', label: '時間ができたとき', csv: '時間ができたとき' }];
  const prioOf = (k) => PRIOS.find((p) => p.key === k) || null;
  const pad = (n) => String(n).padStart(2, '0');
  const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  function dateOK(s) {
    if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
    const d = new Date(s + 'T00:00:00Z'); return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
  }
  /**
   * 「○日まで」で選べる日：きょうから、同じ日にちがもう一度出てくる手前まで（およそ1か月ぶん）。
   * 日にちの数字が1回ずつしか出ないので、日にちを選ぶだけで月が決まる。
   */
  function dueChoices(now) {
    const out = []; const base = new Date(now); const seen = new Set();
    for (let i = 0; i < 31; i++) {
      const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
      if (seen.has(d.getDate())) break;
      seen.add(d.getDate());
      out.push({ date: ymd(d), day: d.getDate(), month: d.getMonth() + 1, wdi: d.getDay(), wd: '日月火水木金土'[d.getDay()], offset: i });
    }
    return out;
  }
  /** 依頼の「いつまでに」の表示。例: すぐに（緊急）／28日まで（今月でないときは 12/3まで）／部材が届き次第修理／時間ができたとき。無い・知らないものは '' */
  function prioLabel(req, today) {
    if (!req || !req.prio) return '';
    if (req.prio !== 'day') { const p = prioOf(req.prio); return p ? p.label : ''; }
    if (!dateOK(req.due)) return '';
    const other = !!today && req.due.slice(0, 7) !== today.slice(0, 7);
    return other ? (+req.due.slice(5, 7)) + '/' + (+req.due.slice(8)) + 'まで' : (+req.due.slice(8)) + '日まで';
  }
  /** 期限の状態（○日まで のときだけ）：over＝過ぎた／today＝きょうまで／''。today は YYYY-MM-DD */
  function dueState(req, today) { if (!req || req.prio !== 'day') return ''; return req.due < today ? 'over' : req.due === today ? 'today' : ''; }
  /** 急ぎの順：すぐに（緊急）→ ○日まで（早い日から）→ 部材が届き次第修理 → 指定なし（古い版の依頼・知らない prio）→ 時間ができたとき。同じなら 0 */
  const PRIO_RANK = { now: 0, day: 1, parts: 2, free: 4 };
  const prioRank = (req) => (req && Object.prototype.hasOwnProperty.call(PRIO_RANK, req.prio) ? PRIO_RANK[req.prio] : 3);
  function cmpUrgency(a, b) {
    const ra = prioRank(a.req), rb = prioRank(b.req);
    if (ra !== rb) return ra - rb;
    return ra === 1 && a.req.due !== b.req.due ? (a.req.due < b.req.due ? -1 : 1) : 0;
  }

  /** 文字列の指紋（FNV-1a 32bit + 長さ）。送信済み内容と現在値の比較に使う */
  function fingerprint(str) {
    let h = 0x811c9dc5;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, '0') + ':' + str.length;
  }

  /** 記録ファイル全体を検証。1件でも不正なら全体を拒否する（部分反映しない） */
  function validateEvents(value) {
    if (!Array.isArray(value)) throw new Error('記録の形式が不正です（配列ではありません）');
    const seen = new Set();
    value.forEach((e, i) => {
      const bad = (why) => { throw new Error(`記録 ${i + 1}件目が不正です：${why}`); };
      if (!e || typeof e !== 'object') bad('空');
      if (!isId(e.id)) bad('ID');
      if (seen.has(e.id)) bad('ID重複 ' + e.id);
      if (!isId(e.dev)) bad('端末ID');
      if (!isInt(e.ts) || e.ts < 0) bad('日時');
      const name = (need) => { if (need ? !(isStr(e.name, MAX_NAME) && e.name.trim()) : !(e.name == null || isStr(e.name, MAX_NAME))) bad('名前'); };
      const memo = (need) => { if (need ? !(isStr(e.memo, MAX_MEMO) && e.memo.trim()) : !(e.memo == null || isStr(e.memo, MAX_MEMO))) bad('メモ'); };
      if (e.type === 'req') {
        if (!placeOf(e.place)) bad('場所');
        if (!isStr(e.detail, MAX_DETAIL) || !e.detail.trim()) bad('依頼の内容');
        name(false);
        // 知らない prio（あとの版で足されたもの）は、名前の形が正しければ通す。期限は ○日まで のときだけ必ず要る
        if (e.prio != null && !prioOf(e.prio) && !(typeof e.prio === 'string' && UNKNOWN_TYPE_RE.test(e.prio))) bad('いつまでに');
        if (e.prio === 'day' ? !dateOK(e.due) : e.due != null && (e.prio == null || prioOf(e.prio) || !dateOK(e.due))) bad('期限');
      } else if (Object.prototype.hasOwnProperty.call(STEP_LIST, e.type)) {
        if (!isId(e.ref)) bad('依頼の参照先'); name(true); memo(false);
      } else if (e.type === 'note') {
        if (!isId(e.ref)) bad('依頼の参照先'); name(false); memo(true);
      } else if (e.type === 'void') {
        if (!isId(e.ref)) bad('取消の参照先'); name(false); memo(false);
      } else if (typeof e.type === 'string' && UNKNOWN_TYPE_RE.test(e.type)) {
        // この版が知らない種類＝あとの版で足された記録。エラーにせず持っておき、状態には使わない（画面で「更新してください」と知らせる）
        if (e.ref != null && !isId(e.ref)) bad('参照先');
      } else bad('種類');
      seen.add(e.id);
    });
    return value;
  }

  /**
   * 共有設定（名前の選択肢・消した記録）。欠けている項目は空で補う
   *   purged: パソコンの tools/shuri_sync.py purge で消した依頼のID（練習で入れたものなど）。v1.0.3 から
   */
  function validateShared(value) {
    const v = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const bad = (why) => { throw new Error('共有設定が不正です：' + why); };
    const strList = (a, max, why) => {
      if (a == null) return [];
      if (!Array.isArray(a) || a.length > 100) bad(why);
      const out = []; for (const s of a) { if (!isStr(s, max) || !s.trim()) bad(why); if (!out.includes(s.trim())) out.push(s.trim()); }
      return out;
    };
    const names = {}; const src = v.names && typeof v.names === 'object' ? v.names : {};
    for (const r of NAME_ROLES) names[r.key] = strList(src[r.key], MAX_NAME, r.label + 'の名前');
    let purged = [];
    if (v.purged != null) {
      if (!Array.isArray(v.purged) || v.purged.length > MAX_PURGED || v.purged.some((x) => !isId(x))) bad('消した記録');
      purged = [...new Set(v.purged)];
    }
    return { names, purged, updatedAt: v.updatedAt == null ? 0 : (isInt(v.updatedAt) && v.updatedAt >= 0 ? v.updatedAt : bad('更新日時')) };
  }
  const emptyShared = () => validateShared({});

  /**
   * 消す記録のID。指定したIDと、それを参照する記録（受け取り・メモ・取消など）を、参照をたどって全部集める
   * （取消の取消のように何段でも。指定したIDが無くてもエラーにしない）
   */
  function purgeSet(events, ids) {
    const drop = new Set(ids || []); if (!drop.size) return drop;
    for (let grew = true; grew;) {
      grew = false;
      for (const e of events) if (!drop.has(e.id) && e.ref != null && drop.has(e.ref)) { drop.add(e.id); grew = true; }
    }
    return drop;
  }
  /** 記録から、消した依頼とそれにつながる記録を除く。新しい配列と除いた件数を返す（元の配列は変更しない） */
  function purgeEvents(events, ids) {
    const drop = purgeSet(events, ids); if (!drop.size) return { events, removed: 0 };
    const kept = events.filter((e) => !drop.has(e.id));
    return { events: kept.length === events.length ? events : kept, removed: events.length - kept.length };
  }

  /** 全端末で同じ順になる並べ方（時刻→ID） */
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  function orderEvents(events) { return [...events].sort((a, b) => a.ts - b.ts || cmp(a.id, b.id)); }

  /** 記録の統合（IDで重複排除）。新しい配列と追加件数を返す。元の配列は変更しない */
  function mergeEvents(local, remote) {
    const ids = new Set(local.map((e) => e.id));
    const added = [];
    for (const e of remote) if (!ids.has(e.id)) { ids.add(e.id); added.push(e); }
    return { events: added.length ? local.concat(added) : local, added: added.length };
  }

  /** 取り消された記録のID */
  function voidedSet(events) { const s = new Set(); for (const e of events) if (e.type === 'void') s.add(e.ref); return s; }

  /**
   * 記録から「修理依頼の一覧」を組み立てる。全端末で同じ結果になる（時刻→ID の順で読む）。
   *   status: open（依頼中）／doing（対応中）／temp（応急処置終了）／done（修理完了）／closed（一旦終了・不完全）／cancel（取消済み）
   *           強い順に 取消 ＞ 修理完了 ＞ 一旦終了 ＞ 応急処置終了 ＞ 対応中 ＞ 依頼中
   *   accept・temp・done・close: それぞれ有効な記録のうち、いちばん早いもの（取り消されたものは数えない）
   *   steps: 有効な 受け取り・応急処置終了・メモ・修理完了・一旦終了 を時刻順に
   *   finished: 修理完了 または 一旦終了 になった記録（進捗の「最近○日」の判定に使う）
   *   undos: 途中の取り消し（完了の取り消しなど）のうち、メモのあるもの。of＝取り消した記録の種類
   *   unknown: この版が知らない種類の記録の数（あとの版で足されたもの。0 でなければ「アプリを更新してください」と出す）
   */
  function buildTickets(events) {
    const ord = orderEvents(events); const voided = voidedSet(events);
    const map = new Map(); const owner = new Map(); const types = new Map();
    for (const e of ord) if (e.type === 'req') map.set(e.id, { id: e.id, req: e, place: e.place, cancel: null, accepts: [], temps: [], dones: [], closes: [], notes: [], steps: [], undos: [], accept: null, temp: null, done: null, close: null, finished: null, unknown: 0, status: 'open', updated: e.ts });
    for (const e of ord) {
      if (e.type === 'req' || e.type === 'void') continue;
      const t = map.get(e.ref); if (!t) continue;               // 依頼がまだ届いていない（別の端末のファイル待ち）
      owner.set(e.id, t); types.set(e.id, e.type);
      if (voided.has(e.id)) continue;
      const list = e.type === 'note' ? 'notes' : STEP_LIST[e.type];
      if (!list) { t.unknown++; continue; }                    // この版が知らない種類（あとの版の記録）。状態には使わない
      t[list].push(e); t.steps.push(e);
      if (e.ts > t.updated) t.updated = e.ts;
    }
    for (const e of ord) {
      if (e.type !== 'void') continue;
      const t = map.get(e.ref) || owner.get(e.ref); if (!t) continue;
      if (map.has(e.ref) && !t.cancel) t.cancel = e;
      // 途中の取り消しに書いたメモ。同じ操作で2件以上取り消したとき（2人が押していたとき）は1つにまとめる
      if (!map.has(e.ref) && e.memo && !t.undos.some((u) => u.of === types.get(e.ref) && u.dev === e.dev && u.memo === e.memo && e.ts - u.ts < 1000)) t.undos.push({ id: e.id, ts: e.ts, dev: e.dev, type: 'undo', of: types.get(e.ref), memo: e.memo });
      if (e.ts > t.updated) t.updated = e.ts;
    }
    for (const t of map.values()) {
      t.accept = t.accepts[0] || null; t.temp = t.temps[0] || null; t.done = t.dones[0] || null; t.close = t.closes[0] || null;
      t.status = t.cancel ? 'cancel' : t.done ? 'done' : t.close ? 'closed' : t.temp ? 'temp' : t.accept ? 'doing' : 'open';
      t.finished = t.status === 'done' ? t.done : t.status === 'closed' ? t.close : null;
    }
    return [...map.values()];
  }

  /** 場所ごとの件数。done は最近 DONE_DAYS 日に終わった分（修理完了＋一旦終了）だけ */
  function countsByPlace(tickets, now) {
    const from = now - DONE_DAYS * 86400e3; const c = {};
    for (const p of PLACES) c[p.key] = { open: 0, doing: 0, temp: 0, done: 0 };
    for (const t of tickets) {
      const x = c[t.place]; if (!x) continue;
      if (t.status === 'open') x.open++; else if (t.status === 'doing') x.doing++; else if (t.status === 'temp') x.temp++;
      else if (t.finished && t.finished.ts >= from) x.done++;
    }
    return c;
  }

  // ---------- CSV（1行＝1件の依頼。Excelでそのまま開ける） ----------
  const CSV_HEAD = ['依頼ID', '状態', '場所', '修理してほしい内容', 'いつまでに', '期限', '依頼した人', '依頼日時', '受け取った人', '受け取り日時', '受け取りメモ',
    '応急処置した人', '応急処置日時', '応急処置メモ', '修理した人', '完了日時', '完了メモ', '一旦終了にした人', '一旦終了日時', '一旦終了メモ', '完了までの時間(時間)', '途中のメモ', '取消メモ', '端末ID'];
  function fmtStamp(ts) { const d = new Date(ts); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; }
  function csvCell(v) {
    let s = String(v == null ? '' : v);
    if (/^[=+\-@\t\r]/.test(s) && isNaN(Number(s))) s = "'" + s;      // Excelで式として動かないようにする
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const UNDO_TEXT = { accept: '受け取り', temp: '応急処置終了', close: '一旦終了', done: '修理完了' };
  function toRows(events) {
    return buildTickets(events).sort((a, b) => a.req.ts - b.req.ts || cmp(a.id, b.id)).map((t) => {
      const d = t.done; const pr = prioOf(t.req.prio);
      const who = (e) => (e ? [e.name, fmtStamp(e.ts), e.memo || ''] : ['', '', '']);
      return [t.id, STATUS_LABEL[t.status], placeLabel(t.place), t.req.detail, pr ? pr.csv : '', t.req.prio === 'day' ? t.req.due : '', t.req.name || '', fmtStamp(t.req.ts),
        ...who(t.accept), ...who(t.temp), ...who(d), ...who(t.close),
        d ? Math.round((d.ts - t.req.ts) / 360000) / 10 : '',
        orderEvents(t.notes.concat(t.undos)).map((n) => fmtStamp(n.ts).slice(5, 16) + ' ' + (n.type === 'undo' ? (UNDO_TEXT[n.of] || '記録') + 'の取り消し：' : n.name ? n.name + '：' : '') + n.memo).join(' ／ '),
        t.cancel ? t.cancel.memo || '' : '', t.req.dev];
    });
  }
  function buildCsv(events) { return '﻿' + [CSV_HEAD].concat(toRows(events)).map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n'; }

  /** Dropbox-API-Arg ヘッダ用：非ASCIIを \uXXXX に */
  const apiArg = (o) => JSON.stringify(o).replace(/[\u007f-￿]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  const b64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const unb64url = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

  return { PLACES, STATUS_KEYS, STATUS_LABEL, STEP_LIST, NAME_ROLES, PRIOS, UNDO_TEXT, DONE_DAYS, MAX_DETAIL, MAX_MEMO, MAX_NAME, ID_RE, CSV_HEAD,
    placeOf, placeLabel, prioOf, dateOK, ymd, dueChoices, prioLabel, dueState, prioRank, cmpUrgency, fingerprint, validateEvents, validateShared, emptyShared, purgeSet, purgeEvents,
    orderEvents, mergeEvents, voidedSet, buildTickets, countsByPlace, toRows, buildCsv, fmtStamp, apiArg, b64url, unb64url };
});
