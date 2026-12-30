// الواجهة: كل الشاشات تُرسم من الحالة S ثم تُربط الأزرار بـ data-act.
import * as db from './store.js';
import { compute, settle, memberUsed, opInvolves, splitBy, currencyUsed, toC, sharers, statement, partsOf, exParts, sharesOf } from './calc.js';
import { money, parseAmount, dateTime, today, esc, uid, copyText, saveFile, code, flag, isoCode, curName, localInput, fromLocalInput } from './util.js';
import * as sync from './sync.js';

const DEFAULT_CURRENCIES = ['ر.س', '$', '€', 'دج', 'د.ت'];
const DEFAULT_CATS = ['🍽️ أكل', '🏨 سكن', '🚕 نقل', '✈️ تذاكر', '🛍️ تسوق', '🎁 هدايا', '🎡 ترفيه', '💊 صحة', '📦 أخرى'];
const TYPES = {
  expense: 'مصروف',
  receipt: 'استلام',
  exchange: 'صرف عملة',
  transfer: 'نقل بين حسابين',
  payout: 'دفع لفرد',
  adv_return: 'إرجاع عُهدة',
  convert: 'تحويل رصيد',
  count: 'جرد النقد',
  settle: 'تسوية',
  zero: 'تصفير الأرصدة',
  trust_in: 'أمانة مستلمة',
  trust_out: 'دفع من أمانة',
  trust_add: 'استلام لأمانة',
};

const S = {
  trips: [], trip: null, tab: 'home', filter: 'all',
  q: '', fCur: '', fMem: '', fCat: '', fDays: '', showF: false, showDel: false, // البحث والتصفية في «العمليات»
  open: null,     // العملية المفتوحة في القائمة
  confirm: null,  // ما ينتظر تأكيد الحذف
  edit: null,     // ما يُعدَّل داخل الصفحة (اسم فرد/رحلة)
  sheet: null,    // النموذج المفتوح {type, op}
  importData: null,
  sync: null,     // إعدادات النسخ إلى GitHub
  lock: null,     // {salt, hash} رمز إظهار الأرصدة، أو null
  unlocked: false,
};

const $ = (s, root = document) => root.querySelector(s);
const main = $('#main');
const sheetEl = $('#sheet');

// ---------- البيانات ----------
function newTrip(name) {
  return {
    id: uid(), name, createdAt: Date.now(),
    currencies: [...DEFAULT_CURRENCIES], defaultCurrency: 'دج',
    acct: 'دج', curOrder1: true, baseCurrency: 'ر.س', rates: {}, members: [], ops: [], last: {}, deleted: [], cats: [...DEFAULT_CATS],
  };
}

// ترتيب العملات مرة واحدة (طلب المالك): الريال ثم الدولار ثم الأورو، ثم الباقي كما هو
function orderCurrencies(list) {
  const first = ['ر.س', '$', '€'].filter((c) => list.includes(c));
  return [...first, ...list.filter((c) => !first.includes(c))];
}

function normalizeTrip(t) {
  if (!t.curOrder1 && Array.isArray(t.currencies)) { t.currencies = orderCurrencies(t.currencies); t.curOrder1 = true; }
  return {
    ...newTrip(t.name || 'رحلة'), ...t,
    members: Array.isArray(t.members) ? t.members : [],
    ops: Array.isArray(t.ops) ? t.ops : [],
    currencies: Array.isArray(t.currencies) && t.currencies.length ? t.currencies : [...DEFAULT_CURRENCIES],
    rates: t.rates || {}, last: t.last || {},
    cats: Array.isArray(t.cats) ? t.cats : [...DEFAULT_CATS],
    acct: t.acct || t.defaultCurrency || 'دج',
    deleted: Array.isArray(t.deleted) ? t.deleted : [], // سجل المحذوفات [{id, at, ops?, member?}]
  };
}

async function save() {
  await db.saveTrip(S.trip);
  render();
}

const T = () => S.trip;
const nameOf = (id) => (T().members.find((m) => m.id === id) || { name: '؟' }).name;
const targetLabel = (op) => {
  if (op.mode === 'later') return 'لم يُقسَّم بعد';
  if (op.exCustom) return Object.entries(op.exCustom).map(([id, v]) => `${nameOf(id)} ${money(toC(v))}`).join('، ');
  if (op.custom || op.common) {
    const parts = toC(op.common || 0) ? [`الكل ${money(toC(op.common))}`] : [];
    for (const [id, v] of Object.entries(op.custom || {})) if (toC(v)) parts.push(`${nameOf(id)} ${money(toC(v))}`);
    return parts.join('، ');
  }
  return op.mode === 'all' ? 'الكل' : op.ids.map(nameOf).join('، ');
};
const allLabel = () => `الكل (${sharers(T()).map(nameOf).join('، ') || 'لا أحد'})`;
const cur = (c) => `<span class="cur">${flag(c) ? `<span class="flag">${flag(c)}</span>` : ''}${esc(isoCode(c))}</span>`;

// action = {label, fn}: زر داخل الرسالة (مثل «تراجع») يبقى 7 ثوانٍ
function toast(msg, action) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.toggle('act', !!action);
  if (action) {
    const b = document.createElement('button');
    b.textContent = action.label;
    b.onclick = () => { el.classList.remove('show', 'act'); clearTimeout(toast.t); action.fn(); };
    el.append(' ', b);
  }
  el.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => el.classList.remove('show', 'act'), action ? 7000 : 2200);
}

// ---------- إخفاء الأرصدة ----------
// مقفل: أرصدة الأفراد والتسوية والنسخ لا تُرسم أصلاً (لا علامة تدلّ عليها).
// الفتح: ضغط مطوّل ثانيتين على اسم الرحلة ← الرمز. يعود القفل بعد 5 دقائق خارج البرنامج.
const shown = () => !S.lock || S.unlocked;
async function pinHash(pin, salt) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function lockNow() {
  S.unlocked = false;
  S.open = S.confirm = S.edit = null;
  if (S.sheet) closeSheet();
  render();
}
function openPin() {
  showPanel(`<form class="pin" data-pin="1"><input id="pinIn" type="password" inputmode="numeric" autocomplete="off" maxlength="12" aria-label="الرمز">
    <button type="button" class="btn" data-act="closeSheet">إغلاق</button></form>`);
  S.sheet.type = 'pin';
  setTimeout(() => $('#pinIn')?.focus(), 60);
}
async function tryPin(v) {
  if (!S.lock || !v || v.length < 4) return;
  if ((await pinHash(v, S.lock.salt)) !== S.lock.hash) return;
  S.unlocked = true;
  closeSheet();
  render();
}
function setupLock() {
  const head = $('header.top');
  const sel = $('#tripSel');
  let timer = null;
  const cancel = () => clearTimeout(timer);
  head.addEventListener('pointerdown', () => {
    cancel();
    timer = setTimeout(() => {
      sel.disabled = true; // لا تُفتح قائمة الرحلات بعد الضغط المطوّل
      setTimeout(() => { sel.disabled = false; }, 1200);
      if (!S.lock) return;
      if (S.unlocked) { lockNow(); toast('تم'); } else openPin();
    }, 800);
  });
  ['pointerup', 'pointercancel', 'pointerleave'].forEach((ev) => head.addEventListener(ev, cancel));
  head.addEventListener('contextmenu', (e) => e.preventDefault());
  let away = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) away = Date.now();
    else if (S.unlocked && away && Date.now() - away > 5 * 60e3) lockNow();
  });
}

// ---------- المحذوفات والتراجع ----------
function trash(rec) {
  const t = T();
  rec = { id: uid(), at: Date.now(), ...rec };
  t.deleted.unshift(rec);
  return rec;
}
async function restore(recId, quiet) {
  const t = T();
  const rec = t.deleted.find((d) => d.id === recId);
  if (!rec) return;
  if (rec.ops) {
    const orphan = rec.ops.find((o) => (o.type === 'trust_out' || o.type === 'trust_add') && !rec.ops.some((x) => x.id === o.trustId) && !t.ops.some((x) => x.id === o.trustId));
    if (orphan) return toast('استرجع الأمانة أولاً');
    for (const o of rec.ops) if (!t.ops.some((x) => x.id === o.id)) t.ops.push(o);
  }
  if (rec.member && !t.members.some((m) => m.id === rec.member.id)) t.members.splice(Math.min(rec.pos ?? 99, t.members.length), 0, rec.member);
  t.deleted = t.deleted.filter((d) => d.id !== recId);
  await save();
  toast(quiet ? 'تم التراجع' : 'استُرجعت');
}
function delTitle(rec, r) {
  if (rec.member) return { title: `الفرد «${rec.member.name}»`, sub: 'فرد', amt: '', cls: 'muted' };
  const main = rec.ops[0];
  const l = opLine(main, r);
  const n = rec.ops.length - 1;
  return { ...l, title: l.raw ? stripTags(l.title) : l.title, sub: [TYPES[main.type], l.raw ? stripTags(l.sub) : l.sub, n ? `ومعها ${n} تسليم` : ''].filter(Boolean).join(' · ') };
}
function viewDeleted() {
  const t = T();
  const r = compute(t);
  const rows = t.deleted.map((d) => {
    const l = delTitle(d, r);
    const main = d.ops ? d.ops[0] : null;
    const ask = S.confirm === 'purge:' + d.id || S.confirm === 'purge2:' + d.id;
    const ask2 = S.confirm === 'purge2:' + d.id;
    return `<li class="op open"><div class="opmain"><span class="grow"><span class="ttl">${esc(l.title)}</span>
        <span class="sub">${esc(l.sub)}${main ? ' · ' + dateTime(main.at) : ''}</span>
        <span class="sub">حُذفت ${dateTime(d.at)}</span></span><span class="num ${l.cls}">${l.amt}</span></div>
      ${ask ? `<div class="confirm">${ask2 ? 'تأكيد أخير: حذف نهائي لا رجعة فيه؟' : 'حذف نهائي لا رجعة فيه؟'}
          <button class="btn ${ask2 ? 'danger' : 'danger-o'}" data-act="${ask2 ? 'purge' : 'askPurge2'}" data-id="${esc(d.id)}">${ask2 ? 'تأكيد الحذف' : 'نعم'}</button>
          <button class="btn" data-act="cancel">إلغاء</button></div>`
        : `<div class="opacts"><button class="btn primary" data-act="restore" data-id="${esc(d.id)}">استرجاع</button>
          <button class="btn danger-o" data-act="askPurge" data-id="${esc(d.id)}">حذف نهائي</button></div>`}</li>`;
  }).join('');
  return `<div class="row"><button class="btn" data-act="showDel">→ رجوع إلى العمليات</button></div>
    <h2>سجل المحذوفات</h2>
    <ul class="list ops">${rows || '<li class="empty">لا محذوفات.</li>'}</ul>
    <p class="hint">كل ما تحذفه يبقى هنا حتى تسترجعه أو تحذفه نهائياً، ويُنسخ مع الرحلة إلى GitHub. المحذوفات لا تدخل في الحسابات.</p>`;
}

// ---------- الرسم ----------
function render() {
  const sel = $('#tripSel');
  sel.innerHTML = S.trips.map((t) =>
    `<option value="${esc(t.id)}" ${t.id === T().id ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
  document.querySelectorAll('#nav button').forEach((b) =>
    b.setAttribute('aria-current', b.dataset.tab === S.tab ? 'page' : 'false'));
  main.innerHTML = isoHtml({ home: viewHome, ops: viewOps, people: viewPeople, more: viewMore }[S.tab]());
}

function balanceCell(b) {
  if (!b) return '<td class="num">0</td>';
  return b > 0
    ? `<td class="num pos">له ${money(b)}</td>`
    : `<td class="num neg">عليه ${money(-b)}</td>`;
}

function viewHome() {
  const t = T();
  const r = compute(t);
  const list = r.used.length ? r.used : [t.defaultCurrency];
  const cards = list.map((c) => {
    const x = r.cash[c] || { total: 0, received: 0, spent: 0, exIn: 0, exOut: 0, trust: 0 };
    const ex = x.exIn - x.exOut;
    return `<section class="cash${c === (t.acct || t.defaultCurrency) ? ' small' : ''}">
      <div class="lbl">في يدي ${cur(c)}<button type="button" class="btn sm cstm" data-act="cashStmt" data-c="${esc(c)}">الحركة ‹</button></div>
      <div class="big ${x.total < 0 ? 'neg' : ''}">${money(x.total)}</div>
      <dl>
        <div><dt>المستلم</dt><dd>${money(x.received)}</dd></div>
        <div><dt>المصروف</dt><dd>${money(x.spent + (x.advSpent || 0))}</dd></div>
        ${x.exIn || x.exOut ? `<div><dt>صرف عملة</dt><dd>${ex >= 0 ? '+' : '−'}${money(Math.abs(ex))}</dd></div>` : ''}
        ${x.paidOut ? `<div><dt>أُعطي للأفراد</dt><dd>${money(x.paidOut)}</dd></div>` : ''}
        ${x.trust ? `<div><dt>منها أمانات</dt><dd>${money(x.trust)}</dd></div>` : ''}
        ${x.advHeld ? `<div><dt>وعند الأفراد عُهَد</dt><dd>${money(x.advHeld)}</dd></div>` : ''}
        ${x.potValue ? `<div><dt>${r.pot.bought[c] ? 'بسعر الشراء' : 'بسعر الخزنة'}</dt><dd>≈ ${money(x.potValue)} ${esc(code(r.pot.acct))}</dd></div>` : ''}
        ${lastCount(c)}
      </dl>
    </section>`;
  }).join('');

  const actions1 = `<div class="actions top3">
    <button class="btn primary" data-act="new" data-type="expense">＋ مصروف</button>
    <button class="btn" data-act="new" data-type="receipt">＋ استلام</button>
    <button class="btn" data-act="new" data-type="payout">دفع لفرد</button></div>`;
  const actions = `<div class="actions three">
    <button class="btn" data-act="new" data-type="exchange">صرف عملة</button>
    <button class="btn" data-act="trustMenu">أمانة</button>
    <button class="btn" data-act="new" data-type="transfer">نقل بين حسابين</button>
    <button class="btn" data-act="new" data-type="convert">تحويل رصيد</button>
    <button class="btn" data-act="count">جرد النقد</button>
    ${shown() ? '<button class="btn" data-act="askZero">تصفير الأرصدة</button>' : ''}
  </div>`;

  const pending = Object.values(r.trusts).filter((x) => x.remaining > 0);
  const trustsHtml = pending.length ? `<h2>أمانات لم تُسلَّم</h2><ul class="list">${pending.map((x) => `
    <li class="row"><div class="grow"><b>${esc(x.op.from || '—')}</b> ← ${esc(x.op.to || '—')}
      ${x.op.note ? `<div class="sub">${esc(x.op.note)}</div>` : ''}</div>
      <div class="num">${money(x.remaining)} ${cur(x.op.currency)}</div>
      <button class="btn sm" data-act="trustOpen" data-id="${esc(x.op.id)}">فتح ‹</button></li>`).join('')}</ul>` : '';

  const advRows = [];
  for (const m of t.members) for (const c in r.adv[m.id] || {}) if (r.adv[m.id][c]) advRows.push([m, c, r.adv[m.id][c]]);
  const advHtml = advRows.length ? `<h2>عُهَد عند الأفراد</h2><ul class="list">${advRows.map(([m, c, v]) => `
    <li class="row"><div class="grow"><b data-member="${esc(m.id)}">${esc(m.name)}</b></div>
      <div class="num ${v < 0 ? 'neg' : ''}">${money(v)} ${cur(c)}</div>
      ${v > 0 ? `<button class="btn sm" data-act="advReturn" data-id="${esc(m.id)}" data-c="${esc(c)}" data-v="${v}">إرجاع</button>` : ''}</li>`).join('')}</ul>
    <p class="hint">حين يصرف منها: مصروف ← «دُفع من: عُهدة فلان».</p>` : '';

  const pendingSplit = r.pending.length ? `<h2>مصاريف لم تُقسَّم بعد</h2><ul class="list">${r.pending.map((op) => `
    <li class="row"><div class="grow"><b>${esc(op.desc || 'مصروف')}</b><span class="sub">${dateTime(op.at)}</span></div>
      <div class="num">${money(toC(op.amount))} ${cur(op.currency)}</div>
      <button class="btn sm primary" data-act="editOp" data-id="${esc(op.id)}">تقسيم</button></li>`).join('')}</ul>` : '';

  const empty = !t.members.length
    ? `<div class="empty">ابدأ بإضافة أفراد العائلة.<button class="btn primary" data-act="tab" data-tab="people">إضافة الأفراد</button></div>`
    : '';

  // قائمة أفقية: كل قسم في صفحته بدل صفحة طويلة
  const tabs = [['sum', 'الملخص'], ['cash', 'الخزنة'], ...(shown() && t.members.length ? [['mem', 'الأفراد'], ['cost', 'التكلفة']] : []),
    ...(t.ops.some((o) => o.type === 'expense' && o.cat) ? [['cats', 'التصنيفات']] : [])];
  let h = localStorage.getItem('homeTab') || 'sum';
  if (!tabs.some(([k]) => k === h)) h = 'sum';
  const bar = `<nav class="htabs">${tabs.map(([k, l]) => `<button type="button" class="htab" data-act="hTab" data-h="${k}" aria-pressed="${k === h}">${l}${k === 'cash' && (pending.length || advRows.length) ? ' •' : ''}</button>`).join('')}</nav>`;
  const open = (x) => x.replace('<details', '<details open');
  let body;
  if (h === 'cash') body = `${cards}${advHtml}${trustsHtml}`;
  else if (h === 'mem') body = membersTables(r);
  else if (h === 'cost') body = open(costHtml(r)) || '<p class="hint">لا مصاريف بعد.</p>';
  else if (h === 'cats') body = open(catsHtml());
  else body = `${actions1}${treasuryCard(r)}${membersCard(r)}${crossPayouts(T(), r).length ? `<button type="button" class="btn wide" data-act="unify">⚠️ ${crossPayouts(T(), r).length} مبلغ أُخذ بعملة وخُصم بأخرى — توحيد ‹</button>` : ''}${actions}${empty}${pendingSplit}
    ${pending.length ? `<button type="button" class="btn wide" data-act="hTab" data-h="cash">أمانات لم تُسلَّم (${pending.length}) ‹</button>` : ''}
    ${t.ops.length ? `<div class="actions three"><button class="btn" data-act="copy">نسخ الملخص (واتساب)</button>
      <button class="btn" data-act="viewCard" data-id="__sum">👁️ فتح PDF</button>
      <button class="btn" data-act="savePdf" data-id="__sum">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="__sum">📤 مشاركة PDF</button></div>${imgBtn('__sum')}` : ''}`;
  return bar + body;
}

// المصاريف حسب التصنيف لكل عملة: [{c, total, rows:[[cat, cents]]}]
function catTotals() {
  const by = {};
  for (const o of T().ops) {
    if (o.type !== 'expense') continue;
    const k = o.cat || 'بلا تصنيف';
    (by[o.currency] ||= {})[k] = (by[o.currency][k] || 0) + toC(o.amount);
  }
  return Object.entries(by).map(([c, m]) => {
    const rows = Object.entries(m).sort((a, b) => b[1] - a[1]);
    return { c, total: rows.reduce((s, x) => s + x[1], 0), rows };
  });
}
function catsHtml() {
  const all = catTotals();
  if (!T().ops.some((o) => o.type === 'expense' && o.cat)) return '';
  return `<details class="cats" ${S.catsOpen ? 'open' : ''}><summary>المصاريف حسب التصنيف</summary>${all.map(({ c, total, rows }) => `
    <h3>${cur(c)} <span class="sub">المجموع ${money(total)}</span></h3>
    <ul class="list">${rows.map(([k, v]) => `<li class="row catrow" data-act="catGo" data-f="${esc(k === 'بلا تصنيف' ? '-' : k)}">
      <span class="grow">${esc(k)}<span class="cbar" style="width:${Math.round(v * 100 / total)}%"></span></span>
      <span class="sub">${Math.round(v * 100 / total)}%</span><b class="num">${money(v)}</b></li>`).join('')}</ul>`).join('')}
    <p class="hint">اضغط تصنيفاً لترى مصاريفه في «العمليات».</p></details>`;
}

// تكلفة الرحلة لكل فرد: نصيبه من المشترك + الخاص (مصاريفه الخاصة والنقد الذي أخذه لنفسه)، بالدينار
// لا يهم من دفع ولا هل سُوّي؛ الاستلام والنقل والتسوية والصرف والأمانات ليست تكلفة
function costRows(r, id) {
  const t = T(), acct = r.pot.acct, rate = r.pot.rate;
  const toA = (c, v) => (c === acct ? v : rate[c] ? Math.round((v * rate[c]) / 10) * 10 : null);
  const shr = sharers(t);
  const idsOfOp = (op) => op.mode === 'all' ? shr : op.ids || [];
  const rows = [];
  for (const op of t.ops) {
    if (op.type === 'expense') {
      if (op.mode === 'later') continue;
      // «المشترك» = ما كان على «الكل» فقط (فيتساوى للجميع)؛ ما كان على بعض الأفراد أو على واحد = «الخاص»
      const all = op.mode === 'all' || (op.mode !== 'custom' && !op.common && (op.ids || []).length === shr.length && shr.every((x) => op.ids.includes(x)));
      for (const p of partsOf(t, op)) {
        if (p.id !== id) continue;
        const key = p.key === 'shared' && (all || op.common) ? 'shared' : p.key === 'shared' ? 'some' : 'personal';
        rows.push({ op, key, c: op.currency, v: p.cents, d: toA(op.currency, p.cents), title: op.desc || 'مصروف', with: key === 'some' ? idsOfOp(op).filter((x) => x !== id).map(nameOf).join('، ') : '' });
      }
    } else if (op.type === 'payout' && op.purpose !== 'advance' && op.to === id) {
      const a = toC(op.amount);
      const [mc, mv] = op.dCur ? [op.dCur, toC(op.dAmount)] : [op.currency, a];
      rows.push({ op, key: 'cash', c: op.currency, v: a, d: toA(mc, mv), title: 'نقد أخذه لنفسه' + (op.note ? ' — ' + op.note : '') });
    }
  }
  return rows.sort((a, b) => b.op.at - a.op.at);
}
function costTable(r) {
  const t = T(); const out = [];
  for (const m of t.members) {
    const rows = costRows(r, m.id);
    if (!rows.some((x) => x.key !== 'cash')) continue; // من لا مصاريف عليه (كالمحل) لا يظهر
    const x = { m, shared: 0, own: 0, miss: {} };
    for (const w of rows) {
      if (w.d == null) { x.miss[w.c] = (x.miss[w.c] || 0) + w.v; continue; }
      if (w.key === 'shared') x.shared += w.d; else x.own += w.d;
    }
    x.total = x.shared + x.own; out.push(x);
  }
  return out;
}
const missText = (miss) => Object.entries(miss).map(([c, v]) => `${money(v)} ${code(c)}`).join('، ');
function costHtml(r) {
  if (!shown()) return '';
  const tb = costTable(r);
  if (!tb.length) return '';
  const S1 = tb.reduce((a, x) => ({ shared: a.shared + x.shared, own: a.own + x.own, total: a.total + x.total }), { shared: 0, own: 0, total: 0 });
  const miss = tb.filter((x) => Object.keys(x.miss).length);
  const pend = T().ops.filter((o) => o.type === 'expense' && o.mode === 'later');
  const pendT = {}; for (const o of pend) pendT[o.currency] = (pendT[o.currency] || 0) + toC(o.amount);
  return `<details class="cats fold" data-fold="cost" ${S.fold?.cost ? 'open' : ''}><summary>تكلفة الرحلة على كل فرد</summary>
    <p class="hint">كل ما صُرف عليه بالدينار، دفعه من دفع، سُجّل في المحل أم لا. «المشترك» = نصيبه مما كان على «الكل»، وهو نفسه للجميع. «الخاص» = ما كان عليه وحده أو مع بعض الأفراد فقط، والنقد الذي أخذه لنفسه.</p>
    <table class="ctbl"><thead><tr><th>الفرد</th><th>نصيبه المشترك</th><th>الخاص</th><th>المجموع</th></tr></thead><tbody>
    ${tb.map((x) => `<tr data-act="costGo" data-id="${esc(x.m.id)}"><td>${esc(x.m.name)} ‹</td><td class="num">${money(x.shared)}</td><td class="num">${money(x.own)}</td><td class="num"><b>${money(x.total)}</b></td></tr>`).join('')}
    </tbody><tfoot><tr><td>المجموع</td><td class="num">${money(S1.shared)}</td><td class="num">${money(S1.own)}</td><td class="num"><b>${money(S1.total)}</b></td></tr></tfoot></table>
    ${miss.length ? `<p class="mc-miss">لم تُحسب (بلا سعر): ${miss.map((x) => `${esc(x.m.name)} ${esc(missText(x.miss))}`).join(' · ')}</p>` : ''}
    ${pend.length ? `<p class="hint">مصاريف لم تُقسَّم بعد (لا تُنسب لأحد حتى تقسّمها): ${esc(missText(pendT))}</p>` : ''}
    <p class="hint">اضغط اسم فرد لترى مصاريفه واحداً واحداً.</p>
    ${costBtns('__all')}</details>`;
}
// حركة الخزنة لعملة واحدة: كل ما دخل وخرج من النقد في يدي، والرصيد بعد كل عملية (للقراءة فقط)
// القسمة تحت المصروف: «على 3 · لكل واحد 103.3 (نبيل 103.4)»، أو نصيب كل فرد إن اختلف
function splitNote(t, op, label) {
  const ps = {}; for (const p of partsOf(t, op)) ps[p.id] = (ps[p.id] || 0) + p.cents;
  const vs = Object.entries(ps);
  if (vs.length < 2) return label;
  const mn = Math.min(...vs.map(([, v]) => v)), mx = Math.max(...vs.map(([, v]) => v));
  const odd = vs.filter(([, v]) => v !== mn);
  const same = mx - mn <= 10 && odd.length < vs.length / 2 + 1;
  return nb(/^على الكل/.test(label) ? `على ${vs.length}` : label) + nb(same ? ` · لكل واحد ${money(mn)}${odd.length ? ` (${odd.map(([id, v]) => `${nameOf(id)} ${money(v)}`).join('، ')})` : ''}` : ': ' + vs.map(([id, v]) => `${nameOf(id)} ${money(v)}`).join('، '));
}
function cashMoves(c) {
  const t = T(), r = compute(t);
  const out = [];
  for (const op of [...t.ops].sort((a, b) => a.at - b.at)) {
    const A = (x) => toC(x);
    let v = 0, title = opLine(op, r).title, note = '';
    switch (op.type) {
      case 'receipt': if (op.currency === c) { v = A(op.amount); title = 'استلام من ' + (nameOf(op.from) || '—'); } break;
      case 'expense':
        if (op.currency !== c) break;
        note = 'على ' + stripTags(targetLabel(op));
        note = splitNote(t, op, note);
        if (op.paidBy) note += ' · من جيب ' + nameOf(op.paidBy) + ' — لا يمس الخزنة';
        else if (op.fromAdv) note += ' · من عُهدة ' + nameOf(op.fromAdv) + ' — لا يمس الخزنة';
        else v = -A(op.amount);
        title = (op.desc || 'مصروف');
        break;
      case 'exchange':
        if (op.fromCurrency === c) { v -= A(op.fromAmount); title = `صرف ${money(A(op.fromAmount))} ${code(c)} ← ${money(A(op.toAmount))} ${code(op.toCurrency)}`; }
        if (op.toCurrency === c) { v += A(op.toAmount); title = `صرف ${money(A(op.fromAmount))} ${code(op.fromCurrency)} ← ${money(A(op.toAmount))} ${code(c)}`; }
        break;
      case 'payout': if (op.currency === c) {
        v = -A(op.amount); title = (op.purpose === 'advance' ? 'عُهدة لـ ' : 'دفع لـ ') + nameOf(op.to);
        if (op.dCur && op.dCur !== op.currency) note = `أخذ ${money(A(op.amount))} ${code(op.currency)} نقداً · خُصم من رصيده ${money(toC(op.dAmount))} ${code(op.dCur)}`;
      } break;
      case 'adv_return': if (op.currency === c) { v = A(op.amount); title = 'إرجاع عُهدة من ' + nameOf(op.from); } break;
      case 'trust_in': if (op.currency === c) { v = A(op.amount); title = 'أمانة من ' + (op.from || '—'); } break;
      case 'trust_add': {
        const tr = t.ops.find((x) => x.id === op.trustId);
        if ((tr ? tr.currency : op.currency) === c) { v = A(op.amount); title = 'استلام لأمانة ' + (tr?.from || '—'); }
        break;
      }
      case 'trust_out': {
        const tr = t.ops.find((x) => x.id === op.trustId);
        if ((tr ? tr.currency : op.currency) === c) { v = -A(op.amount); title = 'دفع من أمانة ' + (tr?.from || '—') + (op.note ? ' — ' + op.note : ''); }
        break;
      }
      case 'count': if (op.currency === c) { out.push({ op, count: A(op.counted) }); } continue;
      default: continue;
    }
    if (!v && !note) continue;
    // غير المصروف: نوع العملية أولاً ثم الملاحظة في العنوان
    if (op.type !== 'expense' && op.note && !title.includes(op.note)) title += ' — ' + op.note;
    out.push({ op, v, title, note });
  }
  let bal = 0;
  for (const x of out) { if (x.count != null) { x.diff = x.count - bal; x.bal = bal; } else { bal += x.v; x.bal = bal; } }
  return out;
}
// حركة الخزنة كبيانات للنسخ وPDF: عملة واحدة، أو كل العملات بالتاريخ والرصيد التراكمي بالدينار
function cashData(c) {
  const t = T();
  if (c === '__all') {
    const list = [];
    for (const cc of t.currencies) cashMoves(cc).forEach((x, i) => list.push({ ...x, c: cc, i }));
    list.sort((a, b) => b.op.at - a.op.at || b.i - a.i);
    const ac = addCum(list, (x) => x.op.at, (x) => (x.count != null ? 0 : x.v));
    return { head: 'كل العملات بالتاريخ', rows: list.map((x) => ({ x, bal: cumTxt(x, ac), amt: x.count != null ? '' : `${x.v ? (x.v > 0 ? '+' : '−') + money(Math.abs(x.v)) : '0'} ${code(x.c)}` })), total: list.length ? `المجموع ≈ ${cumTxt(list[0], ac, true)}` : '' };
  }
  const rows = cashMoves(c);
  const last = rows.length ? rows[rows.length - 1].bal : 0;
  return { head: `${flag(c)} ${curName(c)}`, rows: [...rows].reverse().map((x) => ({ x, bal: `${x.bal < 0 ? '−' : ''}${money(Math.abs(x.bal))} ${code(c)}`, amt: x.count != null ? '' : `${x.v ? (x.v > 0 ? '+' : '−') + money(Math.abs(x.v)) : '0'} ${code(c)}` })), total: `الرصيد الآن: ${money(last)} ${code(c)}` };
}
const cashRowTitle = (x) => (x.count != null ? `جرد ${code(x.c || '')}: عددتُ ${money(x.count)}`.replace('جرد : ', 'جرد: ') : x.title);
const cashRowInfo = (x) => [dateTime(x.op.at).slice(5), x.count != null ? (x.diff ? (x.diff > 0 ? 'زائد ' : 'ناقص ') + money(Math.abs(x.diff)) : 'مطابق ✓') : '', x.op.note && x.op.type === 'expense' ? x.op.note : '', x.note || ''].filter(Boolean).join(' · ');
function cashText(c) {
  const d = cashData(c);
  const L = [`💰 حركة الخزنة — ${T().name}`, `${d.head} · حتى ${dateTime(Date.now())}`, d.total ? `*${d.total}*` : '', '_الأحدث أولاً_', ''];
  for (const { x, amt, bal } of d.rows) L.push(x.count != null ? [`▫️ *${cashRowTitle(x)}*`, cashRowInfo(x), `الرصيد: ${bal}`, ''].join('\n') : waCard(cashRowTitle(x), cashRowInfo(x), amt, bal));
  return isoT(L.join('\n'));
}
function cashSpec(c) {
  const d = cashData(c);
  return { title: 'حركة الخزنة', sub: `${T().name} · ${dateTime(Date.now())}`, badge: c === '__all' ? 'كل العملات' : isoCode(c), total: null, notes: [d.total].filter(Boolean),
    sections: [{ head: `${d.head} — الأحدث أولاً`, headVal: '', headColor: '', rows: d.rows.map(({ x, amt, bal }) => ({ label: cashRowTitle(x), sub: cashRowInfo(x), value: amt || '—', color: x.v < 0 ? 'neg' : x.v > 0 ? 'pos' : '', bal })) }] };
}
const cashBtns = (c) => `<div class="actions three"><button class="btn primary" data-act="cashCopy" data-c="${esc(c)}">نسخ (واتساب)</button>
    <button class="btn" data-act="viewCard" data-id="__cash" data-c="${esc(c)}">👁️ فتح PDF</button>
    <button class="btn" data-act="savePdf" data-id="__cash" data-c="${esc(c)}">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="__cash" data-c="${esc(c)}">📤 مشاركة PDF</button></div>${imgBtn('__cash', c)}`;
function openCashStmt(c) {
  const all = localStorage.getItem('cashAll') === '1';
  const chips = `<div class="chips"><button class="chip" data-act="cashAll" data-c="${esc(c)}" data-v="0" aria-pressed="${!all}">${cur(c)} وحدها</button>
    <button class="chip" data-act="cashAll" data-c="${esc(c)}" data-v="1" aria-pressed="${all}">بالتاريخ (كل العملات)</button></div>`;
  if (all) {
    // كل عملات الخزنة معاً بالتاريخ، الأحدث أولاً؛ كل مبلغ بعملته ورصيد تلك العملة بعده
    const t = T(), list = [], lastBy = {};
    for (const cc of t.currencies) cashMoves(cc).forEach((x, i) => { list.push({ ...x, c: cc, i }); lastBy[cc] = x.bal; });
    list.sort((a, b) => b.op.at - a.op.at || b.i - a.i);
    const ac = addCum(list, (x) => x.op.at, (x) => (x.count != null ? 0 : x.v));
    showPanel(`<h2>حركة الخزنة — كل العملات</h2>${chips}
      <div class="mc-sum cashall">${Object.entries(lastBy).map(([cc, v]) => `<bdi>${cur(cc)} ${money(v)}</bdi>`).join('') || '—'}</div>
      ${list.length ? `<p class="cumtot">المجموع ≈ <b>${esc(cumTxt(list[0], ac, true))}</b></p>` : ''}
      <p class="sub">كل العمليات بكل العملات، الأحدث أولاً. كل مبلغ بعملته، والرصيد التراكمي ب${curName(ac)} بسعر الخزنة. للقراءة فقط.</p>
      <ul class="list">${list.map((x) => x.count != null
        ? `<li class="st carry" data-act="opOpen" data-id="${esc(x.op.id)}"><div class="grow"><div class="st-title">جرد ${esc(code(x.c))}: عددتُ ${money(x.count)}</div>
            <div class="sub">${dateTime(x.op.at).slice(5)} · ${x.diff ? (x.diff > 0 ? 'زائد ' : 'ناقص ') + money(Math.abs(x.diff)) : 'مطابق ✓'}</div></div>
            <div class="st-amt"><div class="sub">الرصيد</div><div class="num">${esc(cumTxt(x, ac))}</div></div></li>`
        : `<li class="st" data-act="opOpen" data-id="${esc(x.op.id)}"><div class="grow"><div class="st-title">${esc(x.title)}</div>
            <div class="sub">${dateTime(x.op.at).slice(5)}${x.op.note && x.op.type === 'expense' ? ' · ' + esc(x.op.note) : ''}${x.note ? ' · ' + esc(x.note) : ''}</div></div>
            <div class="st-amt"><div class="num ${x.v < 0 ? 'neg' : x.v > 0 ? 'pos' : 'sub'}">${x.v ? (x.v > 0 ? '+' : '−') + money(Math.abs(x.v)) : '0'} <small>${esc(code(x.c))}</small></div>
            <div class="sub num">الرصيد ${esc(cumTxt(x, ac))}</div></div></li>`).join('') || '<li class="empty">لا توجد حركة.</li>'}</ul>
      ${cashBtns('__all')}
      <button class="btn" data-act="closeSheet">إغلاق</button>`);
    return;
  }
  const rows = cashMoves(c);
  const ins = rows.reduce((s, x) => s + (x.v > 0 ? x.v : 0), 0), outs = rows.reduce((s, x) => s + (x.v < 0 ? -x.v : 0), 0);
  const last = rows.length ? rows[rows.length - 1].bal : 0;
  showPanel(`<h2>حركة الخزنة ${cur(c)}</h2>${chips}
    <div class="mc-sum">الرصيد الآن: ${money(last)}</div>
    <p class="sub">دخل ${money(ins)} · خرج ${money(outs)} · الأحدث أولاً. للقراءة فقط.</p>
    <ul class="list">${[...rows].reverse().map((x) => x.count != null
      ? `<li class="st carry" data-act="opOpen" data-id="${esc(x.op.id)}"><div class="grow"><div class="st-title">جرد: عددتُ ${money(x.count)}</div>
          <div class="sub">${dateTime(x.op.at).slice(5)} · ${x.diff ? (x.diff > 0 ? 'زائد ' : 'ناقص ') + money(Math.abs(x.diff)) : 'مطابق ✓'}</div></div>
          <div class="st-amt"><div class="sub">الرصيد</div><div class="num">${money(x.bal)}</div></div></li>`
      : `<li class="st" data-act="opOpen" data-id="${esc(x.op.id)}"><div class="grow"><div class="st-title">${esc(x.title)}</div>
          <div class="sub">${dateTime(x.op.at).slice(5)}${x.op.note && x.op.type === 'expense' ? ' · ' + esc(x.op.note) : ''}${x.note ? ' · ' + esc(x.note) : ''}</div></div>
          <div class="st-amt"><div class="num ${x.v < 0 ? 'neg' : x.v > 0 ? 'pos' : 'sub'}">${x.v ? (x.v > 0 ? '+' : '−') + money(Math.abs(x.v)) : '0'}</div>
          <div class="sub num">الرصيد ${money(x.bal)}</div></div></li>`).join('')}</ul>
    ${cashBtns(c)}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}

// زر «أمانة»: أمانة جديدة (استلام)، أو اختيار أمانة مفتوحة للدفع منها أو الاستلام الإضافي لها
function openTrustMenu() {
  const r = compute(T());
  const open = Object.values(r.trusts).filter((x) => x.remaining > 0).sort((a, b) => b.op.at - a.op.at);
  showPanel(`<h2>الأمانات</h2>
    <button class="btn primary wide" data-act="newTrust">＋ استلام أمانة جديدة</button>
    ${open.length ? `<p class="hint">أو اختر أمانة لـ«دفع منها» أو «استلام لها»:</p>
    <button class="btn sm dlink" data-act="trustAll" data-id="" data-v="all">حركة كل الأمانات بالتاريخ ‹</button>
    <ul class="list">${open.map((x) => `<li class="st" data-act="trustOpen" data-id="${esc(x.op.id)}"><div class="grow">
      <div class="st-title">من ${esc(x.op.from || '—')} إلى ${esc(x.op.to || '—')}</div>
      <div class="sub">${dateTime(x.op.at).slice(5)}${x.op.note && x.op.type === 'expense' ? ' · ' + esc(x.op.note) : ''}</div></div>
      <div class="st-amt"><div class="sub">الباقي</div><div class="num">${money(x.remaining)} ${cur(x.op.currency)}</div></div></li>`).join('')}</ul>` : '<p class="hint">لا توجد أمانات مفتوحة.</p>'}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}
// فتح أمانة: ملخصها وحركتها، و«دفع منها» و«استلام لها»
// كل الأمانات معاً بالتاريخ، الأحدث أولاً؛ كل مبلغ بعملته وباقي أمانته بعده
// حركة الأمانة للنسخ وPDF: أمانة واحدة (id) أو كل الأمانات ('__all')
const trTitle = (o) => { const t0 = o.type === 'trust_in' ? 'استلام (أول مرة)' : o.type === 'trust_add' ? 'استلام لها' : 'دفع منها'; return o.note && !t0.includes(o.note) ? `${t0} — ${o.note}` : t0; };
function trustData(id) {
  const t = T(), r = compute(t), list = [];
  for (const tid in r.trusts) {
    if (id !== '__all' && tid !== id) continue;
    const tr = r.trusts[tid];
    let bal = 0;
    [tr.op, ...t.ops.filter((o) => o.trustId === tid)].sort((a, b) => a.at - b.at).forEach((o, i) => {
      const v = (o.type === 'trust_out' ? -1 : 1) * toC(o.amount); bal += v;
      list.push({ o, v, bal, i, tr });
    });
  }
  list.sort((a, b) => b.o.at - a.o.at || b.i - a.i);
  const one = id !== '__all' && r.trusts[id];
  const head = one ? `أمانة من ${one.op.from || '—'} إلى ${one.op.to || '—'}` : 'كل الأمانات بالتاريخ';
  const total = one ? `الباقي: ${money(one.remaining)} ${code(one.op.currency)} · استُلم ${money(one.amount + one.added)} · سُلّم ${money(one.delivered)}` : '';
  return { head, total, rows: list.map(({ o, v, bal, tr }) => ({ o, v, title: trTitle(o), info: [dateTime(o.at).slice(5), one ? '' : `من ${tr.op.from || '—'} إلى ${tr.op.to || '—'}`].filter(Boolean).join(' · '),
    amt: `${v < 0 ? '−' : '+'}${money(Math.abs(v))} ${code(tr.op.currency)}`, bal: money(bal) })) };
}
function trustText(id) {
  const d = trustData(id);
  const L = [`📦 حركة الأمانة — ${T().name}`, `${d.head} · حتى ${dateTime(Date.now())}`, d.total ? `*${d.total}*` : '', '_الأحدث أولاً · «الباقي» = ما بقي من الأمانة بعد العملية_', ''];
  for (const x of d.rows) L.push(waCard(x.title, x.info, x.amt, x.bal, 'الباقي'));
  return isoT(L.join('\n'));
}
function trustSpec(id) {
  const d = trustData(id);
  return { title: 'حركة الأمانة', sub: `${T().name} · ${dateTime(Date.now())}`, badge: id === '__all' ? 'كل الأمانات' : '', total: null, notes: [d.total].filter(Boolean),
    sections: [{ head: `${d.head} — الأحدث أولاً`, headVal: '', headColor: '', rows: d.rows.map((x) => ({ label: x.title, sub: x.info, value: x.amt, color: x.v < 0 ? 'neg' : 'pos', bal: x.bal, balLab: 'الباقي' })) }] };
}
const trustBtns = (id) => `<div class="actions three"><button class="btn primary" data-act="trustCopy" data-c="${esc(id)}">نسخ (واتساب)</button>
    <button class="btn" data-act="viewCard" data-id="__trust" data-c="${esc(id)}">👁️ فتح PDF</button>
    <button class="btn" data-act="savePdf" data-id="__trust" data-c="${esc(id)}">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="__trust" data-c="${esc(id)}">📤 مشاركة PDF</button></div>${imgBtn('__trust', id)}`;
function openTrustAll(id) {
  const t = T(), r = compute(t);
  const list = [];
  for (const tid in r.trusts) {
    const tr = r.trusts[tid];
    let bal = 0;
    [tr.op, ...t.ops.filter((o) => o.trustId === tid)].sort((a, b) => a.at - b.at).forEach((o, i) => {
      const v = (o.type === 'trust_out' ? -1 : 1) * toC(o.amount); bal += v;
      list.push({ o, v, bal, i, tr });
    });
  }
  list.sort((a, b) => b.o.at - a.o.at || b.i - a.i);
  showPanel(`<h2>حركة كل الأمانات</h2>
    ${id ? `<div class="chips"><button class="chip" data-act="trustAll" data-id="${esc(id)}" data-v="0" aria-pressed="false">هذه الأمانة</button>
      <button class="chip" aria-pressed="true">كل الأمانات بالتاريخ</button></div>` : ''}
    <p class="sub">كل الأمانات، الأحدث أولاً. تحت كل مبلغ باقي أمانته بعده. للقراءة فقط.</p>
    <ul class="list">${list.map(({ o, v, bal, tr }) => {
      const title = o.type === 'trust_in' ? 'استلام (أول مرة)' : o.type === 'trust_add' ? 'استلام لها' : 'دفع منها';
      const c = tr.op.currency;
      return `<li class="st" data-act="opOpen" data-id="${esc(o.id)}"><div class="grow"><div class="st-title">${title}${o.note && !title.includes(o.note) ? ' — ' + esc(o.note) : ''}</div>
        <div class="sub">${dateTime(o.at).slice(5)} · من ${esc(tr.op.from || '—')} إلى ${esc(tr.op.to || '—')}</div></div>
        <div class="st-amt"><div class="num ${v < 0 ? 'neg' : 'pos'}">${v < 0 ? '−' : '+'}${money(Math.abs(v))} <small>${esc(code(c))}</small></div><div class="sub num">الباقي ${money(bal)}</div></div></li>`;
    }).join('') || '<li class="empty">لا توجد أمانات.</li>'}</ul>
    ${trustBtns('__all')}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}
function openTrust(id) {
  const t = T(), r = compute(t);
  const tr = r.trusts[id];
  if (!tr) return toast('الأمانة غير موجودة');
  if (localStorage.getItem('trustAll') === '1') return openTrustAll(id);
  const c = tr.op.currency;
  const rows = [tr.op, ...t.ops.filter((o) => o.trustId === id)].sort((a, b) => a.at - b.at);
  let bal = 0;
  const list = rows.map((o) => {
    const v = (o.type === 'trust_out' ? -1 : 1) * toC(o.amount); bal += v;
    const title = o.type === 'trust_in' ? 'استلام (أول مرة)' : o.type === 'trust_add' ? 'استلام لها' : 'دفع منها';
    return `<li class="st" data-act="opOpen" data-id="${esc(o.id)}"><div class="grow"><div class="st-title">${title}${o.note ? ' — ' + esc(o.note) : ''}</div>
      <div class="sub">${dateTime(o.at).slice(5)}</div></div>
      <div class="st-amt"><div class="num ${v < 0 ? 'neg' : 'pos'}">${v < 0 ? '−' : '+'}${money(Math.abs(v))}</div><div class="sub num">الباقي ${money(bal)}</div></div></li>`;
  }).reverse().join('');
  showPanel(`<h2>أمانة من ${esc(tr.op.from || '—')} إلى ${esc(tr.op.to || '—')}</h2>
    <div class="chips"><button class="chip" aria-pressed="true">هذه الأمانة</button>
      <button class="chip" data-act="trustAll" data-id="${esc(id)}" data-v="1" aria-pressed="false">كل الأمانات بالتاريخ</button></div>
    <div class="mc-sum">الباقي: ${money(tr.remaining)} ${cur(c)}</div>
    <p class="sub">استُلم ${money(tr.amount + tr.added)} · سُلّم ${money(tr.delivered)}${tr.op.note ? ' · ' + esc(tr.op.note) : ''}</p>
    <div class="actions">
      <button class="btn primary" data-act="deliver" data-id="${esc(id)}" ${tr.remaining > 0 ? '' : 'disabled'}>− دفع منها</button>
      <button class="btn" data-act="trustAdd" data-id="${esc(id)}">＋ استلام لها</button></div>
    <p class="hint">«دفع منها»: مبلغ يخرج من يدك من مال الأمانة (لمستحق أو لصاحبها) فينقص الباقي. «استلام لها»: مبلغ جديد يعطيك إياه صاحبها لنفس الأمانة فيزيد الباقي.</p>
    <ul class="list">${list}</ul>
    ${trustBtns(id)}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}

// الحذف بتأكيدين: «حذف» ثم «نعم» ثم «تأكيد الحذف»
function delConfirm(op, step2, a2, aDo, aNo) {
  const t = T();
  const n = op.type === 'trust_in' ? t.ops.filter((o) => o.trustId === op.id).length : 0;
  const what = `هذه العملية${n ? ` ومعها ${n} دفع واستلام` : ''}`;
  return step2
    ? `<div class="confirm danger2">تأكيد أخير: حذف ${what}؟
        <button class="btn danger" data-act="${aDo}" data-id="${esc(op.id)}">تأكيد الحذف</button>
        <button class="btn" data-act="${aNo}" data-id="${esc(op.id)}">إلغاء</button></div>`
    : `<div class="confirm">حذف ${what}؟
        <button class="btn danger-o" data-act="${a2}" data-id="${esc(op.id)}">نعم، احذف</button>
        <button class="btn" data-act="${aNo}" data-id="${esc(op.id)}">إلغاء</button></div>`;
}
async function deleteOp(id) {
  const t = T();
  const gone = t.ops.filter((o) => o.id === id || o.trustId === id).sort((a, b) => (a.id === id ? -1 : b.id === id ? 1 : 0));
  if (!gone.length) return;
  t.ops = t.ops.filter((o) => o.id !== id && o.trustId !== id);
  const rec = trash({ ops: gone });
  await save(); toast('حُذفت', { label: 'تراجع', fn: () => restore(rec.id, true) });
}
// فتح عملية من أي حركة: تفاصيلها وتعديل وحذف بتأكيدين
// جملة النقل الواضحة: من يتحمّل عن من، وأثرها على كل منهما
function trSentence(op) {
  if (op.type !== 'transfer') return '';
  const a = `<bdi>${money(toC(op.amount))} ${esc(code(op.currency))}</bdi>`;
  return `<div class="trhint"><div><b class="neg">${esc(nameOf(op.from))}</b> يتحمّل ${a} عن <b class="pos">${esc(nameOf(op.to))}</b></div>
    <div class="sub">${esc(nameOf(op.from))}: يُكتب عليه ${a} · ${esc(nameOf(op.to))}: يُكتب له ${a}</div></div>`;
}
function openOp(id, step = 0) {
  const t = T(), r = compute(t);
  const op = t.ops.find((o) => o.id === id);
  if (!op) return toast('العملية غير موجودة');
  const l = opLine(op, r);
  const canEdit = op.type !== 'count' && !op.gain;
  showPanel(`<h2>${esc(TYPES[op.type] || '')}</h2>
    <div class="mc-sum">${l.raw ? l.title : esc(l.title)}</div>
    <p class="sub">${dateTime(op.at)}${l.sub ? ' · ' + esc(stripTags(l.sub)) : ''}${op.type === 'expense' && op.note ? ' · ' + esc(op.note) : ''}</p>
    ${l.amt ? `<p class="num ${l.cls || ''}" style="font-size:20px;font-weight:700">${l.amt}</p>` : ''}
    ${trSentence(op)}
    ${step ? delConfirm(op, step === 2, 'opDel2', 'opDelDo', 'opBack') : `<div class="actions">
      ${canEdit ? `<button class="btn primary" data-act="opEdit" data-id="${esc(id)}">تعديل</button>` : ''}
      ${op.type === 'expense' && !op.gain ? `<button class="btn" data-act="repeat" data-id="${esc(id)}">تكرار</button>` : ''}
      ${op.type === 'trust_in' ? `<button class="btn" data-act="trustOpen" data-id="${esc(id)}">فتح الأمانة</button>` : ''}
      ${op.type === 'count' && toC(op.counted) < toC(op.expected) ? `<button class="btn primary" data-act="countFix" data-id="${esc(id)}">سجّل الفرق مصروفاً</button>` : ''}
      ${op.type === 'count' && toC(op.counted) > toC(op.expected) ? `<button class="btn primary" data-act="countPlus" data-id="${esc(id)}">سجّل الزيادة استلاماً</button>` : ''}
      <button class="btn danger-o" data-act="opDel1" data-id="${esc(id)}">حذف</button></div>`}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}

// كشف مبسّط لفرد بعملة يختارها: أعطاني، صُرف عليك، أخذتَ نقداً، الباقي — كله بسعر الخزنة نفسه (العرض فقط يتغيّر)
function simpleData(id, c) {
  const t = T(), r = compute(t), acct = r.pot.acct, rate = r.pot.rate;
  const toA = (cc, v) => (cc === acct ? v : rate[cc] ? v * rate[cc] : null); // بالقروش من عملة الحساب
  const miss = {};
  const k = { given: 0, spent: 0, taken: 0, moved: 0, exch: 0 };
  for (const cc in r.mem[id] || {}) {
    const x = r.mem[id][cc];
    const part = { given: x.given, spent: x.shared + x.personal, taken: x.taken, moved: x.moved, exch: x.exch };
    for (const f in part) {
      if (!part[f]) continue;
      const d = toA(cc, part[f]);
      if (d == null) { miss[cc] = (miss[cc] || 0) + (f === 'spent' || f === 'taken' ? -part[f] : part[f]); continue; }
      k[f] += d;
    }
  }
  const rc = c === acct ? 1 : rate[c];
  const conv = (d) => Math.round(d / rc / 10) * 10; // إلى عملة العرض، أرقام صحيحة
  const ct = costTable(r).find((y) => y.m.id === id);
  const shared = ct ? ct.shared : 0;
  const out = { c, rc, acct, given: conv(k.given), spent: conv(k.spent), taken: conv(k.taken), moved: conv(k.moved), exch: conv(k.exch), shared: conv(shared), miss };
  out.own = out.spent - out.shared;
  out.bal = out.given + out.moved + out.exch - out.spent - out.taken;
  // العملات التي لها سعر (للاختيار)، والافتراضية: أكبر عملة أعطاها
  out.choices = [acct, ...t.currencies.filter((x) => x !== acct && rate[x])];
  return out;
}
function defaultSimpleCur(id) {
  const t = T(), r = compute(t), rate = r.pot.rate, acct = r.pot.acct;
  let best = acct, bv = 0;
  for (const cc in r.mem[id] || {}) { const g = r.mem[id][cc].given; const d = cc === acct ? g : rate[cc] ? g * rate[cc] : 0; if (d > bv) { bv = d; best = cc; } }
  return best;
}
// ما سُجّل على الفرد عند من سدّد عنه (المحل): التسويات والنقل، بعملتها الأصلية بلا تحويل
function recordedOn(id) {
  const acc = {};
  // فقط من سُوّي معه (المحل): من له «تسوية» في الرحلة؛ النقل بين الأفراد الآخرين لا يظهر هنا
  const payers = new Set(T().ops.filter((o) => o.type === 'settle').map((o) => o.payer));
  const A = (who, c, v) => { const k = who + '|' + c; acc[k] = (acc[k] || 0) + v; };
  for (const op of T().ops) {
    if (op.type === 'settle' && op.parts?.[id] && op.payer !== id) A(op.payer, op.currency, toC(op.parts[id]));
    if (op.type === 'transfer' && op.to === id) A(op.from, op.currency, toC(op.amount));
    if (op.type === 'transfer' && op.from === id) A(op.to, op.currency, -toC(op.amount));
  }
  return Object.entries(acc).filter(([k, v]) => Math.round(v) && payers.has(k.split('|')[0])).map(([k, v]) => { const [who, c] = k.split('|'); return { who, c, v }; })
    .sort((a, b) => Math.abs(b.v) - Math.abs(a.v));
}
const recLabel = (x, he) => x.v > 0 ? `سُجّل ${he ? 'عليه' : 'عليك'} عند ${nameOf(x.who)}` : `سُجّل ${he ? 'له' : 'لك'} عند ${nameOf(x.who)}`;
const recBoxes = (id, he, back) => recordedOn(id).map((x) => `<button type="button" class="mc-sum tap rec ${x.v > 0 ? 'neg' : 'pos'}" data-act="recItems" data-id="${esc(id)}" data-w="${esc(x.who)}" data-c="${esc(x.c)}" data-back="${esc(back)}">${esc(recLabel(x, he))}: ${money(Math.abs(x.v))} ${cur(x.c)} ‹</button>`).join('');
// العمليات التي كوّنت «سُجّل عليك عند فلان»: التسويات والنقل، بالمجموع بعد كل عملية
function openRecItems(id, who, c, back) {
  const rows = [];
  for (const op of T().ops) {
    if (op.currency !== c) continue;
    let v = 0;
    if (op.type === 'settle' && op.payer === who && op.parts?.[id]) v = toC(op.parts[id]);
    if (op.type === 'transfer' && op.from === who && op.to === id) v = toC(op.amount);
    if (op.type === 'transfer' && op.from === id && op.to === who) v = -toC(op.amount);
    if (v) rows.push({ op, v });
  }
  rows.sort((a, b) => a.op.at - b.op.at);
  let run = 0; for (const x of rows) x.run = (run += x.v);
  const x = { who, c, v: run };
  const he = back === '__stmt';
  showPanel(`<h2>${esc(recLabel(x, he))}</h2>
    <div class="mc-sum ${run > 0 ? 'neg' : 'pos'}">${money(Math.abs(run))} ${cur(c)}</div>
    <p class="hint">العمليات التي سُجّل بها، الأحدث أولاً، والمجموع بعد كل عملية. «−» نُقل من حسابه إلى ${esc(nameOf(who))}.</p>
    <ul class="list ops-in">${rows.slice().reverse().map((e) => `<li class="st" data-act="opOpen" data-id="${esc(e.op.id)}"><div class="grow"><div class="st-title">${esc(e.op.type === 'settle' ? `تسوية مع ${nameOf(who)}${e.op.note ? ' — ' + e.op.note : ''}` : titleFor(e.op, id, compute(T())))}</div>
      <div class="sub">${dateTime(e.op.at).slice(5)} · ${esc(TYPES[e.op.type])}</div></div>
      <div class="st-amt"><div class="num ${e.v > 0 ? 'neg' : 'pos'}">${e.v > 0 ? '+' : '−'}${money(Math.abs(e.v))}</div><div class="sub num">المجموع ${money(e.run)}</div></div></li>`).join('')}</ul>
    <div class="bar"><button class="btn" data-act="recBack" data-id="${esc(id)}" data-back="${esc(back)}">رجوع</button></div>`);
}
function simpleLines(id, c) {
  const d = simpleData(id, c);
  const nm = curName(c);
  const L = [];
  if (d.given) L.push(['أعطيتني', d.given, '', 'given']);
  L.push(['صُرف عليك', -d.spent, d.spent ? `نصيبك من المشترك ${money(d.shared)}، والخاص ${money(d.own)}` : '', 'spent']);
  if (d.taken) L.push(['أخذتَ نقداً', -d.taken, '', 'taken']);
  if (d.moved) L.push([d.moved > 0 ? 'سُدّد عنك / نُقل إليك' : 'نُقل منك', d.moved, '', 'moved']);
  if (d.exch) L.push(['فرق تحويل عملة', d.exch, '', 'exch']);
  // مصدر كل سطر بعملاته الأصلية (سطر خفيف تحته)
  const od = origData(id);
  const fm = { given: 'given', spent: 'spent', taken: 'taken', moved: 'moved', exch: 'conv' };
  for (const row of L) {
    const parts = od.filter((x) => x[fm[row[3]]]).map((x) => `\u2068${money(Math.abs(x[fm[row[3]]]))} ${code(x.c)}\u2069${d.choices.includes(x.c) ? '' : ' (بلا سعر، لم يدخل)'}`);
    const only = od.filter((x) => x[fm[row[3]]]);
    row[4] = !parts.length || (only.length === 1 && only[0].c === c) ? '' : `من: ${parts.join(' + ')}${only.some((x) => x.c !== c) ? ` ← حُوّلت إلى ${code(c)} بسعر الخزنة` : ''}`;
  }
  const rateLine = c === d.acct ? '' : `السعر: 1 ${code(c)} = ${(d.rc).toLocaleString('en-US', { maximumFractionDigits: 2 })} ${code(d.acct)} (سعر الخزنة)`;
  return { d, nm, L, rateLine };
}
// مساهمة كل عملية في حساب الفرد، بنفس قواعد compute: [{op, f, c, v}] (f: given/spent/taken/moved/exch)
function memItems(id) {
  const t = T(), r = compute(t), PI = r.pot;
  const conv = (c, cents) => PI.rate[c] ? [PI.acct, Math.round((cents * PI.rate[c]) / 10) * 10] : [c, cents];
  const out = [];
  const push = (op, f, c, v, oc = c, ov = v) => { if (v) out.push({ op, f, c, v, oc, ov }); };
  for (const op of t.ops) {
    switch (op.type) {
      case 'payout': if (op.to === id && op.purpose !== 'advance') {
        const a = toC(op.amount);
        const [mc, mv] = op.dCur ? [op.dCur, toC(op.dAmount)] : op.dv || !PI.bought[op.currency] ? [op.currency, a] : conv(op.currency, a);
        push(op, 'taken', mc, mv, op.currency, a);
      } break;
      case 'receipt': if (op.from === id) push(op, 'given', op.currency, toC(op.amount)); break;
      case 'expense':
        if (op.paidBy === id) push(op, 'given', op.currency, toC(op.amount));
        for (const p of partsOf(t, op)) if (p.id === id) { const [mc, mv] = [op.currency, p.cents]; push(op, 'spent', mc, mv, op.currency, p.cents); }
        break;
      case 'exchange': {
        if (PI.pot.has(op.id)) break;
        const { sf, st } = exParts(t, op);
        if (sf[id]) push(op, 'exch', op.fromCurrency, -sf[id]);
        if (st[id]) push(op, 'exch', op.toCurrency, st[id]);
        break;
      }
      case 'convert': if (op.from === id) { push(op, 'exch', op.fromCurrency, -toC(op.fromAmount)); push(op, 'exch', op.toCurrency, toC(op.toAmount)); } break;
      case 'zero': for (const [c, v] of Object.entries(op.parts?.[id] || {})) push(op, 'moved', c, -toC(v)); break;
      case 'settle':
        if (op.parts?.[id]) push(op, 'moved', op.currency, toC(op.parts[id]));
        if (op.payer === id) push(op, 'moved', op.currency, -Object.values(op.parts || {}).reduce((a, v) => a + toC(v), 0));
        break;
      case 'transfer':
        if (op.from === id) push(op, 'moved', op.currency, -toC(op.amount));
        if (op.to === id) push(op, 'moved', op.currency, toC(op.amount));
        break;
    }
  }
  return out;
}
// العمليات التي أتت بسطر من الكشف المبسّط، محوّلة إلى عملة العرض بسعر الخزنة
function openSimpleItems(id, c, f) {
  const r = compute(T()), acct = r.pot.acct, rate = r.pot.rate;
  const rc = c === acct ? 1 : rate[c];
  const toShow = (cc, v) => { const d = cc === acct ? v : rate[cc] ? v * rate[cc] : null; return d == null ? null : Math.round(d / rc / 10) * 10; };
  const sign = f === 'spent' || f === 'taken' ? -1 : 1;
  const items = memItems(id).filter((x) => x.f === f).sort((a, b) => b.op.at - a.op.at);
  const row = simpleLines(id, c).L.find((y) => y[3] === f);
  showPanel(`<h2>${esc(row ? row[0] : '')} — ب${esc(curName(c))}</h2>
    <div class="mc-sum">${money(Math.abs(row ? row[1] : 0))} ${cur(c)}</div>
    <p class="sub">${items.length} عملية · الأحدث أولاً · اضغط عملية لفتحها</p>
    <ul class="list">${items.map((it) => { const v = toShow(it.c, it.v); const l = opLine(it.op, r);
      return `<li class="st" data-act="opOpen" data-id="${esc(it.op.id)}"><div class="grow">
      <div class="st-title">${esc(titleFor(it.op, id, r))}</div>
      <div class="sub">${dateTime(it.op.at).slice(5)} · ${esc(typeTag(it.op, titleFor(it.op, id, r)))}${it.c !== c ? ` · ${money(Math.abs(it.v))} ${code(it.c)}` : ''}</div></div>
      <div class="st-amt"><div class="num ${it.v * sign < 0 ? 'neg' : 'pos'}">${v == null ? 'بلا سعر' : money(Math.abs(v))}</div></div></li>`; }).join('')}</ul>
    <div class="bar"><button class="btn" data-act="simple" data-id="${esc(id)}" data-c="${esc(c)}">رجوع إلى الكشف</button></div>`);
}

// صورة ملوّنة للكشف (للمشاركة في واتساب): ترسم على canvas وتُشارك كملف PNG
function cardSpec(id, c) {
  if (id === '__cash') return cashSpec(c);
  if (id === '__trust') return trustSpec(c);
  if (id === '__cost') return costSpec(c);
  if (id === '__ops') return opsSpec();
  if (id === '__stmt') return stmtSpec(c);
  if (id === '__sum') return summarySpec();
  const r = compute(T());
  const t = T();
  const unit = (x) => curName(x).replace(/^ال/, '');
  const spec = { title: `حساب ${nameOf(id)}`, sub: `${t.name} · ${dateTime(Date.now())}`, sections: [], total: null, notes: [] };
  if (c === '__orig') {
    spec.badge = 'بالعملات الأصلية';
    const rec0 = recordedOn(id);
    if (rec0.length) spec.sections.push({ head: 'ما سُجّل في الحساب', rows: rec0.map((x) => ({ label: recLabel(x), sub: '', value: `${money(Math.abs(x.v))} ${code(x.c)}`, color: x.v > 0 ? 'neg' : 'pos' })) });
    for (const x of origData(id)) {
      spec.sections.push({ head: `ب${curName(x.c)} (${code(x.c)})`, headVal: x.net ? `${x.net > 0 ? 'لك' : 'عليك'} ${money(Math.abs(x.net))}` : 'صفر', headColor: x.net > 0 ? 'pos' : x.net < 0 ? 'neg' : '',
        rows: origRows(x).map(([k, v]) => ({ label: k, value: (v < 0 ? '−' : '+') + money(Math.abs(v)), color: v < 0 ? 'neg' : 'pos' })) });
      if (!byDate()) spec.sections.push({ head: `العمليات ب${curName(x.c)} — الأحدث أولاً`, headVal: '', headColor: '',
        rows: origOps(x, id).map((e) => ({ label: e.title, sub: [dateTime(e.op.at).slice(5), e.what, e.det].filter(Boolean).join(' · '), value: `${e.v < 0 ? '−' : '+'}${money(Math.abs(e.v))} ${code(x.c)}`, color: e.v < 0 ? 'neg' : 'pos', bal: `${e.bal < 0 ? '−' : ''}${money(Math.abs(e.bal))} ${code(x.c)}` })) });
    }
    if (byDate()) {
      const all = origAll(id, origData(id));
      if (all.length) spec.sections.push({ head: 'كل العمليات بالتاريخ — الأحدث أولاً', headVal: '', headColor: '',
        rows: all.map((e) => ({ label: e.title, sub: [dateTime(e.op.at).slice(5), e.what, e.det].filter(Boolean).join(' · '), value: `${e.v < 0 ? '−' : '+'}${money(Math.abs(e.v))} ${code(e.c)}`, color: e.v < 0 ? 'neg' : 'pos', bal: `${e.cum < 0 ? '−' : ''}${money(Math.abs(e.cum))} ${code(all.acct)}` })) });
    }
    const sm = memberSummary(r, id);
    spec.total = { label: 'الخلاصة للتسوية (بسعر الخزنة)', value: sm.text.replace('الخلاصة: ', ''), color: sm.v > 0 ? 'pos' : sm.v < 0 ? 'neg' : '' };
  } else {
    c = c || defaultSimpleCur(id);
    const { d, L, rateLine } = simpleLines(id, c);
    spec.badge = `ب${curName(c)}`;
    const rec = recordedOn(id);
    if (rec.length) spec.sections.push({ head: 'ما سُجّل في الحساب', rows: rec.map((x) => ({ label: recLabel(x), sub: '', value: `${money(Math.abs(x.v))} ${code(x.c)}`, color: x.v > 0 ? 'neg' : 'pos' })) });
    spec.sections.push({ head: '', rows: L.map(([k, v, sub, , src]) => ({ label: k, sub: [sub, src].filter(Boolean).join(' · '), value: (v < 0 ? '−' : '+') + money(Math.abs(v)), color: v < 0 ? 'neg' : 'pos' })) });
    spec.total = { label: d.bal > 0 ? 'الباقي لك' : d.bal < 0 ? 'الباقي عليك' : 'الحساب', value: `${d.bal ? money(Math.abs(d.bal)) : 'صفر'} ${unit(c)}`, color: d.bal > 0 ? 'pos' : d.bal < 0 ? 'neg' : '' };
    // الحركة الكاملة بعملة الكشف
    const mv = movesIn(id, c);
    if (mv.length) {
      const R = (v) => Math.round(v / 10) * 10;
      spec.sections.push({ head: `الحركة محوّلة إلى ${code(c)} للعرض — الأحدث أولاً`, headVal: '', headColor: '', rows: mv.map((e) => {
        const l = opLine(e.op, r);
        const o = Object.entries(e.orig).filter(([cc, v]) => v && cc !== c).map(([cc, v]) => `${money(Math.abs(v))} ${code(cc)}`).join(' + ');
        const v = R(e.v);
        return { label: titleFor(e.op, id, r), sub: [dateTime(e.op.at).slice(5), typeTag(e.op, titleFor(e.op, id, r)), opDetail(e.op, id, o, c), e.miss.length ? 'بلا سعر: ' + e.miss.join('، ') : ''].filter(Boolean).join(' · '),
          value: v ? `${v > 0 ? '+' : '−'}${money(Math.abs(v))} ${code(c)}` : '—', color: v < 0 ? 'neg' : v > 0 ? 'pos' : '', bal: `${R(e.bal) < 0 ? '−' : ''}${money(Math.abs(R(e.bal)))} ${code(c)}` };
      }) });
    }
    if (rateLine) spec.notes.push(rateLine);
    const miss = Object.entries(d.miss).filter(([, v]) => v);
    if (miss.length) spec.notes.push('لم يدخل (بلا سعر): ' + miss.map(([cc, v]) => `${money(Math.abs(v))} ${code(cc)} ${v > 0 ? 'لك' : 'عليك'}`).join('، '));
  }
  spec.notes.push('«+» لك · «−» عليك');
  return spec;
}
function drawCard(spec, k = 1) {
  const W = 1080, P = 56, cs = getComputedStyle(document.documentElement);
  const col = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
  const C = { brand: col('--brand', '#1f5f4f'), pos: col('--pos', '#1e7a46'), neg: col('--neg', '#b3261e'), ink: '#1b1b1b', muted: '#6b6b6b', line: '#e3e3e3', bg: '#f6f7f6' };
  const FF = getComputedStyle(document.body).fontFamily || 'sans-serif';
  // تقسيم النص الطويل على أسطر بدل ضغطه (لا يُقص شيء)
  const mx = document.createElement('canvas').getContext('2d');
  const wrap = (s, size, weight, mw) => {
    mx.font = `${weight} ${size}px ${FF}`;
    const out = []; let line = '';
    // «1,600 SAR» لا ينقسم بين سطرين
    for (const w of String(s || '').replace(/[−+-]?\d[\d,.]*\s+(?:[\u{1F1E6}-\u{1F1FF}]{2}\s*)?[A-Z]{3}\b/gu, (m) => m.replace(/\s+/g, '\u00A0')).split(' ')) {
      const t = line ? line + ' ' + w : w;
      if (line && mx.measureText(t).width > mw) { out.push(line); line = w; } else line = t;
    }
    if (line) out.push(line);
    return out;
  };
  for (const s of spec.sections) {
    s._cards = s.cards || s.rows.some((r) => r.bal); // حركة: كل عملية بطاقة مستقلة (العنوان، التفصيل، المبلغ، الرصيد)
    if (s._cards) for (const r of s.rows) {
      r._L = wrap(r.label, 38, 700, W - 2 * P - 16);
      r._S = r.sub ? wrap(r.sub, 27, 400, W - 2 * P - 16) : [];
      r._h = 34 + r._L.length * 48 + r._S.length * 38 + 56 + (String(r.bal || '').trim() ? 46 : 0) + 22 + 18;
    }
  }
  for (const s of spec.sections) for (const r of s.rows) {
    if (s._cards) continue;
    mx.font = `800 42px ${FF}`;
    const vw = mx.measureText(r.value || '').width + 40;
    mx.font = `600 28px ${FF}`;
    const bw = r.bal ? mx.measureText(r.bal).width + 40 : 0;
    r._L = wrap(r.label, 38, 600, W - 2 * P - 16 - vw);
    r._S = r.sub ? wrap(r.sub, 26, 400, W - 2 * P - 16 - Math.max(bw, 16)) : [];
    r._h = Math.max(r.sub || r.bal ? 120 : 92, 30 + r._L.length * 48 + r._S.length * 36 + 14);
  }
  // الارتفاع
  let H = 250 + 40;
  for (const s of spec.sections) { if (s.head) H += 90; for (const r of s.rows) H += r._h; H += 24; }
  H += 150 + spec.notes.length * 52 + 70;
  const cv = document.createElement('canvas'); cv.width = W * k; cv.height = H * k;
  const x = cv.getContext('2d');
  x.scale(k, k);
  const breaks = [];
  x.fillStyle = C.bg; x.fillRect(0, 0, W, H);
  x.direction = 'rtl';
  // كل «مبلغ + رمز عملة» يُعزل باتجاه يسار←يمين حتى لا ينقلب ترتيبه داخل السطر العربي
  const iso = (s) => String(s).replace(/[\u2066-\u2069]/g, '').replace(/[−+-]?\d[\d,.]*\s+(?:[\u{1F1E6}-\u{1F1FF}]{2}\s*)?[A-Z]{3}\b|(?:[\u{1F1E6}-\u{1F1FF}]{2}\s*)?\b[A-Z]{3}\s+[−+-]?\d[\d,.]*/gu, (m) => '\u2066' + m + '\u2069');
  const txt = (s, X, Y, size, color, weight = 400, align = 'right', dir = 'rtl', mw) => { if (dir === 'rtl') s = iso(s); x.font = `${weight} ${size}px ${FF}`; x.fillStyle = color; x.textAlign = align; x.direction = dir; mw ? x.fillText(s, X, Y, mw) : x.fillText(s, X, Y); };
  // الرأس
  x.fillStyle = C.brand; x.fillRect(0, 0, W, 220);
  txt(spec.title, W - P, 98, 58, '#fff', 800);
  txt(spec.sub, W - P, 160, 30, 'rgba(255,255,255,.85)');
  if (spec.badge) { x.font = `700 30px ${FF}`; const bw = x.measureText(spec.badge).width + 48; x.fillStyle = 'rgba(255,255,255,.18)'; x.beginPath(); x.roundRect(P, 70, bw, 56, 28); x.fill(); txt(spec.badge, P + bw / 2, 108, 30, '#fff', 700, 'center'); }
  let y = 260;
  breaks.push(240);
  for (const s of spec.sections) {
    breaks.push(y - 10);
    if (s.head) { txt(s.head, W - P, y + 40, 34, C.ink, 800, 'right', 'rtl', W - 2 * P - 220); if (s.headVal) txt(s.headVal, P, y + 40, s.headColor ? 38 : 28, C[s.headColor] || C.muted, 800, 'left', 'rtl'); y += 70; }
    if (s._cards) {
      for (const r of s.rows) {
        const bh = r._h - 18;
        x.fillStyle = '#fff'; x.beginPath(); x.roundRect(P - 16, y, W - 2 * P + 32, bh, 22); x.fill();
        x.fillStyle = C[r.color] || C.line; x.fillRect(W - P + 10, y + 18, 6, bh - 36); // شريط لون المبلغ
        let yy = y + 56;
        r._L.forEach((t) => { txt(t, W - P - 8, yy, 38, C.ink, 700); yy += 48; });
        yy -= 4;
        r._S.forEach((t) => { txt(t, W - P - 8, yy, 27, C.muted); yy += 38; });
        yy += 16;
        // التسمية يميناً والرقم بعدها باتجاه يسار←يمين حتى لا تنقلب الإشارة
        const kv = (lab, val, Y, size, color, wt) => { x.font = `${wt} ${size}px ${FF}`; const lw = x.measureText(lab + ' ').width; txt(lab, W - P - 8, Y, size, C.ink, wt); x.font = `${wt} ${size}px ${FF}`; const m = String(val).match(/^([−+-]?)(.*)$/); const vw = x.measureText(m[2]).width; txt(m[2], W - P - 8 - lw - vw, Y, size, color, wt, 'left', 'ltr'); if (m[1]) { const sw = x.measureText(m[1]).width; txt(m[1], W - P - 8 - lw - vw - sw - 2, Y, size, color, wt, 'left', 'ltr'); } };
        kv((r.valLab || 'المبلغ') + ':', String(r.value), yy, 36, C[r.color] || C.ink, 800);
        if (String(r.bal || '').trim()) kv((r.balLab || 'الرصيد') + ':', String(r.bal), yy + 46, 30, C.ink, 600);
        y += r._h;
        breaks.push(y);
      }
      y += 12;
      continue;
    }
    const h = s.rows.reduce((a, r) => a + r._h, 0);
    x.fillStyle = '#fff'; x.beginPath(); x.roundRect(P - 16, y, W - 2 * P + 32, h, 24); x.fill();
    s.rows.forEach((r, i) => {
      const rh = r._h;
      if (i) { x.fillStyle = C.line; x.fillRect(P, y, W - 2 * P, 2); }
      r._L.forEach((t, j) => txt(t, W - P - 8, y + 58 + j * 48, 38, C.ink, 600));
      r._S.forEach((t, j) => txt(t, W - P - 8, y + 58 + (r._L.length - 1) * 48 + 42 + j * 36, 26, C.muted));
      if (r.bal) txt(r.bal, P + 8, y + 100, 28, C.muted, 600, 'left', 'ltr');
      txt(r.value, P + 8, y + 60, 42, C[r.color] || C.ink, 800, 'left', 'ltr');
      y += rh;
      breaks.push(y);
    });
    y += 30;
  }
  if (spec.total) {
    const tc = C[spec.total.color] || C.ink;
    x.fillStyle = tc; x.globalAlpha = 0.1; x.beginPath(); x.roundRect(P - 16, y, W - 2 * P + 32, 120, 24); x.fill(); x.globalAlpha = 1;
    txt(spec.total.label, W - P, y + 74, 38, C.ink, 700);
    txt(spec.total.value, P + 8, y + 76, 48, tc, 800, 'left', 'rtl');
    y += 150;
  }
  breaks.push(y);
  for (const n of spec.notes) { txt(n, W - P, y + 30, 26, C.muted); y += 52; }
  const hh = Math.min(H, y + 40);
  const out = document.createElement('canvas'); out.width = W * k; out.height = hh * k;
  out.getContext('2d').drawImage(cv, 0, 0);
  out.breaks = breaks; out.k = k; out.u = hh; // u: الارتفاع بوحدات الرسم
  return out;
}
// PDF بصفحات A4: كل صفحة صورة JPEG عالية الدقة من الكشف، تُقطع عند حدود السطور
async function makePdf(cv) {
  const PW = 595.28, PH = 841.89, W = 1080, k = cv.k;
  const pageU = Math.floor((PH * W) / PW) - 20; // ارتفاع الصفحة بوحدات الرسم
  const cuts = [];
  for (let y0 = 0; y0 < cv.u;) {
    let y1 = Math.min(cv.u, y0 + pageU);
    if (y1 < cv.u) { const b = cv.breaks.filter((b) => b > y0 + 200 && b <= y1); if (b.length) y1 = b[b.length - 1]; }
    cuts.push([y0, y1]); y0 = y1;
  }
  const enc = new TextEncoder();
  const parts = []; const offs = []; let len = 0;
  const add = (d) => { const u = typeof d === 'string' ? enc.encode(d) : d; parts.push(u); len += u.length; };
  const obj = (n, body) => { offs[n] = len; add(`${n} 0 obj\n`); body(); add('\nendobj\n'); };
  add('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const n = cuts.length; // كائنات: 1 كتالوج، 2 الصفحات، ثم لكل صفحة: صفحة، صورة، محتوى
  const kids = cuts.map((_, i) => `${3 + i * 3} 0 R`).join(' ');
  obj(1, () => add('<< /Type /Catalog /Pages 2 0 R >>'));
  obj(2, () => add(`<< /Type /Pages /Kids [${kids}] /Count ${n} >>`));
  for (let i = 0; i < n; i++) {
    const [y0, y1] = cuts[i];
    const pc = document.createElement('canvas'); pc.width = W * k; pc.height = Math.round((y1 - y0) * k);
    const g = pc.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, pc.width, pc.height); g.drawImage(cv, 0, -y0 * k);
    const jpg = new Uint8Array(await (await new Promise((res) => pc.toBlob(res, 'image/jpeg', 0.92))).arrayBuffer());
    const hpt = ((y1 - y0) * PW) / W;
    const p = 3 + i * 3;
    obj(p, () => add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Resources << /XObject << /Im${i} ${p + 1} 0 R >> >> /Contents ${p + 2} 0 R >>`));
    obj(p + 1, () => { add(`<< /Type /XObject /Subtype /Image /Width ${pc.width} /Height ${pc.height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpg.length} >>\nstream\n`); add(jpg); add('\nendstream'); });
    const cs = `q ${PW} 0 0 ${hpt.toFixed(2)} 0 ${(PH - hpt).toFixed(2)} cm /Im${i} Do Q`;
    obj(p + 2, () => add(`<< /Length ${cs.length} >>\nstream\n${cs}\nendstream`));
  }
  const total = 3 + n * 3;
  const xref = len;
  add(`xref\n0 ${total}\n0000000000 65535 f \n`);
  for (let i = 1; i < total; i++) add(`${String(offs[i]).padStart(10, '0')} 00000 n \n`);
  add(`trailer\n<< /Size ${total} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF`);
  return new Blob(parts, { type: 'application/pdf' });
}
// حفظ الملف في الهاتف بلا مشاركة (يُفتح من «التنزيلات» بقارئ PDF)
function downloadBlob(name, blob) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}
async function savePdf(id, c) {
  toast('يُجهَّز ملف PDF…');
  const blob = await makePdf(drawCard(cardSpec(id, c), 2));
  downloadBlob(cardName(id, c, 'pdf'), blob);
  toast('حُفظ في «التنزيلات»');
}
// فتح ملف PDF مباشرة في قارئ الهاتف بلا مشاركة
async function openPdf(id, c) {
  toast('يُفتح ملف PDF…');
  const blob = await makePdf(drawCard(cardSpec(id, c), 2));
  const file = new File([blob], cardName(id, c, 'pdf'), { type: 'application/pdf' });
  const url = URL.createObjectURL(file);
  const w = window.open(url, '_blank');
  if (!w) downloadBlob(file.name, file);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
// عرض الكشف داخل البرنامج بلا إرسال؛ الضغط على الصورة يكبّرها
function viewCard(id, c) {
  const cv = drawCard(cardSpec(id, c), 2);
  showPanel(`<h2>عرض الكشف</h2><p class="hint">اضغط الصورة لتكبيرها أو تصغيرها.</p>
    <div class="cardview"><img data-act="zoomCard" src="${cv.toDataURL('image/png')}" alt="الكشف"></div>
    <div class="bar"><button class="btn" data-act="simple" data-id="${esc(id)}" data-c="${esc(c)}">رجوع</button>
    <button class="btn" data-act="savePdf" data-id="${esc(id)}" data-c="${esc(c)}">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="${esc(id)}" data-c="${esc(c)}">📤 مشاركة PDF</button></div>${imgBtn(id, c)}`);
}
async function sharePdf(id, c) {
  toast('يُجهَّز ملف PDF…');
  const blob = await makePdf(drawCard(cardSpec(id, c), 2));
  await saveFile(cardName(id, c, 'pdf'), blob, 'application/pdf');
}
function cardName(id, c, ext) {
  const b = { __cash: 'حركة-الخزنة', __trust: 'حركة-الأمانة', __cost: 'تكلفة-الرحلة', __ops: 'العمليات', __sum: 'ملخص-الرحلة' }[id] || (id === '__stmt' ? 'حركة-حساب-' + nameOf(c) : 'حساب-' + nameOf(id));
  return `${b}-${today()}.${ext}`;
}
const imgBtn = (id, c) => `<button class="btn sm dlink" data-act="shareImg" data-id="${esc(id)}"${c != null ? ` data-c="${esc(c)}"` : ''}>🖼️ مشاركة صورة</button>`;
async function shareImage(id, c) {
  const cv = drawCard(cardSpec(id, c), 2);
  const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
  await saveFile(cardName(id, c, 'png'), blob, 'image/png');
}

// كشف بالعملات الأصلية: كل عملية بعملتها كما حدثت، بلا سعر ولا تحويل (للشرح؛ الحساب الرسمي بالدينار)
function origData(id) {
  const t = T(), r = compute(t);
  const by = {};
  const B0 = (c) => (by[c] ??= { given: 0, spent: 0, taken: 0, moved: 0, conv: 0, items: {} });
  let cur0 = null;
  // كل إضافة تُحفظ مع عمليتها، لعرض «العمليات التي أتت بهذه النتيجة»
  const B = (c) => { const x = B0(c); return new Proxy(x, { set(o, f, v) { const d = v - o[f]; o[f] = v; if (d) (o.items[f] ??= []).push({ op: cur0, v: d }); return true; } }); };
  for (const op of t.ops) {
    cur0 = op;
    switch (op.type) {
      case 'receipt': if (op.from === id) B(op.currency).given += toC(op.amount); break;
      case 'expense':
        if (op.paidBy === id) B(op.currency).given += toC(op.amount);
        for (const p of partsOf(t, op)) if (p.id === id) B(op.currency).spent += p.cents;
        break;
      case 'payout': if (op.to === id && op.purpose !== 'advance') B(op.currency).taken += toC(op.amount); break;
      case 'zero': for (const [c, v] of Object.entries(op.parts?.[id] || {})) B(c).moved -= toC(v); break;
      case 'settle':
        if (op.parts?.[id]) B(op.currency).moved += toC(op.parts[id]);
        if (op.payer === id) B(op.currency).moved -= Object.values(op.parts || {}).reduce((a, v) => a + toC(v), 0);
        break;
      case 'transfer':
        if (op.from === id) B(op.currency).moved -= toC(op.amount);
        if (op.to === id) B(op.currency).moved += toC(op.amount);
        break;
      case 'convert': if (op.from === id) { B(op.fromCurrency).conv -= toC(op.fromAmount); B(op.toCurrency).conv += toC(op.toAmount); } break;
      case 'exchange': {
        if (r.pot.pot.has(op.id)) break;
        const { sf, st } = exParts(t, op);
        if (sf[id]) B(op.fromCurrency).conv -= sf[id];
        if (st[id]) B(op.toCurrency).conv += st[id];
        break;
      }
    }
  }
  const order = [...t.currencies, ...Object.keys(by).filter((c) => !t.currencies.includes(c))];
  return order.filter((c) => by[c] && Object.values(by[c]).some(Boolean)).map((c) => {
    const x = by[c];
    return { c, ...x, net: x.given + x.moved + x.conv - x.spent - x.taken };
  });
}
function origRows(x) {
  const L = [];
  if (x.given) L.push(['أعطيتني', x.given, 'given']);
  if (x.spent) L.push(['صُرف عليك', -x.spent, 'spent']);
  if (x.taken) L.push(['أخذتَ نقداً', -x.taken, 'taken']);
  if (x.moved) L.push([x.moved > 0 ? 'سُدّد عنك / نُقل إليك' : 'نُقل منك', x.moved, 'moved']);
  if (x.conv) L.push([x.conv > 0 ? 'حُوّل إليك من عملة أخرى' : 'حُوّل منك إلى عملة أخرى', x.conv, 'conv']);
  return L;
}
// العمليات التي أتت بسطر من الكشف بالعملات الأصلية
function openOrigItems(id, c, f) {
  const x = origData(id).find((y) => y.c === c);
  if (!x) return;
  const row = origRows(x).find((y) => y[2] === f);
  const sign = f === 'spent' || f === 'taken' ? -1 : 1;
  const r = compute(T());
  const items = [...(x.items[f] || [])].sort((a, b) => b.op.at - a.op.at);
  showPanel(`<h2>${esc(row ? row[0] : '')} — ب${esc(curName(c))}</h2>
    <div class="mc-sum">${money(Math.abs(row ? row[1] : 0))} ${cur(c)}</div>
    <p class="sub">${items.length} عملية · الأحدث أولاً · اضغط عملية لفتحها</p>
    <ul class="list">${items.map((it) => { const l = opLine(it.op, r); const v = it.v * sign; return `<li class="st" data-act="opOpen" data-id="${esc(it.op.id)}"><div class="grow">
      <div class="st-title">${esc(titleFor(it.op, id, r))}</div>
      <div class="sub">${dateTime(it.op.at).slice(5)} · ${esc(typeTag(it.op, titleFor(it.op, id, r)))}${it.op.type === 'expense' && toC(it.op.amount) !== Math.abs(it.v) ? ` · نصيبك من ${money(toC(it.op.amount))}` : ''}</div></div>
      <div class="st-amt"><div class="num ${it.v * (f === 'spent' || f === 'taken' ? -1 : 1) < 0 ? 'neg' : 'pos'}">${money(Math.abs(v))}</div></div></li>`; }).join('')}</ul>
    <div class="bar"><button class="btn" data-act="simple" data-id="${esc(id)}" data-c="__orig">رجوع إلى الكشف</button></div>`);
}
// عمليات عملة واحدة في الكشف بالعملات الأصلية: أثر كل عملية بعملتها والرصيد بعدها (الأحدث أولاً)
function origOps(x, id) {
  const lab = { given: 'أعطيتني', spent: 'صُرف عليك', taken: 'أخذتَ نقداً', moved: 'تسوية / نقل', conv: 'تحويل عملة' };
  const m = new Map();
  for (const f in x.items) for (const it of x.items[f]) {
    const v = (f === 'spent' || f === 'taken' ? -1 : 1) * it.v;
    const e = m.get(it.op.id) || { op: it.op, v: 0, what: new Set() };
    e.v += v; e.what.add(lab[f]); m.set(it.op.id, e);
  }
  const r = compute(T());
  const rows = [...m.values()].sort((a, b) => a.op.at - b.op.at);
  let bal = 0;
  for (const e of rows) { bal += e.v; e.bal = bal; e.title = titleFor(e.op, id, r); e.what = [...e.what].filter((w) => !(w === 'أخذتَ نقداً' && e.title.startsWith('أخذ '))).join('، '); e.det = opDetail(e.op, id, '', e.op.currency); }
  return rows.reverse();
}
const byDate = () => localStorage.getItem('stByDate') === '1';
// كل عمليات الكشف بالعملات الأصلية معاً بالتاريخ، الأحدث أولاً (كل مبلغ بعملته ورصيدها)
// الرصيد التراكمي بعملة الحساب (الدينار) لقائمة عمليات بكل العملات: كل مبلغ يُحوَّل بسعر الخزنة
function addCum(list, atOf, vOf) {
  const r = compute(T()), acct = r.pot.acct, rate = r.pot.rate;
  let b = 0;
  const asc = list.map((x, k) => ({ x, k })).sort((a, z) => atOf(a.x) - atOf(z.x) || z.k - a.k);
  for (const { x } of asc) {
    const c = x.c, v = vOf(x);
    const d = c === acct ? v : rate[c] ? Math.round((v * rate[c]) / 10) * 10 : null;
    if (d == null) x.miss = true; else b += d;
    x.cum = b;
  }
  return acct;
}
// الرصيد التراكمي في السطور رقم فقط (عملته مكتوبة مرة في عنوان القسم)، وفي المجموع بعملته
const cumTxt = (x, acct, withCode = false) => `${x.cum < 0 ? '−' : ''}${money(Math.abs(x.cum))}${withCode ? ' ' + code(acct) : ''}${x.miss ? ' (بلا سعر)' : ''}`;
function origAll(id, blocks) {
  const all = [];
  for (const x of blocks) origOps(x, id).forEach((e, i) => all.push({ ...e, c: x.c, i }));
  all.sort((a, b) => b.op.at - a.op.at || a.i - b.i);
  all.acct = addCum(all, (x) => x.op.at, (x) => x.v);
  return all;
}
function openOrig(id) {
  const blocks = origData(id);
  const r = compute(T());
  const sgn = (v) => (v < 0 ? '−' : v > 0 ? '+' : '') + money(Math.abs(v));
  const choices = simpleData(id, r.pot.acct).choices;
  showPanel(`<h2>كشف ${esc(nameOf(id))} — بالعملات الأصلية</h2>
    <div class="chips wrap"><button class="chip" aria-pressed="true">بالعملات الأصلية</button>${choices.map((x) => `<button class="chip" data-act="simple" data-id="${esc(id)}" data-c="${esc(x)}" aria-pressed="false">${cur(x)}</button>`).join('')}</div>
    ${recBoxes(id, false, '__orig')}
    <p class="hint">كل مبلغ بعملته كما حدث، بلا أسعار. اضغط أي سطر لترى العمليات التي أتت به.</p>
    <div class="chips"><button class="chip" data-act="origByDate" data-id="${esc(id)}" data-v="0" aria-pressed="${!byDate()}">العمليات حسب العملة</button>
      <button class="chip" data-act="origByDate" data-id="${esc(id)}" data-v="1" aria-pressed="${byDate()}">بالتاريخ (كل العملات)</button></div>
    ${blocks.map((x) => `<div class="st-head"><span>ب${esc(curName(x.c))} ${cur(x.c)}</span><b class="${x.net > 0 ? 'pos' : x.net < 0 ? 'neg' : ''}">${x.net > 0 ? 'لك ' : x.net < 0 ? 'عليك ' : ''}${x.net ? money(Math.abs(x.net)) : 'صفر'}</b></div>
      <ul class="list">${origRows(x).map(([k, v, f]) => `<li class="st" data-act="origItems" data-id="${esc(id)}" data-c="${esc(x.c)}" data-f="${f}"><div class="grow"><div class="st-title">${k} ‹</div></div><div class="st-amt"><div class="num ${v < 0 ? 'neg' : 'pos'}">${sgn(v)}</div></div></li>`).join('')}</ul>
      ${byDate() ? '' : `<p class="subhead">العمليات ب${esc(curName(x.c))} — الأحدث أولاً، والرصيد بعدها</p>
      <ul class="list ops-in">${origOps(x, id).map((e) => `<li class="st" data-act="opOpen" data-id="${esc(e.op.id)}"><div class="grow"><div class="st-title">${esc(e.title)}</div>
        <div class="sub">${dateTime(e.op.at).slice(5)} · ${esc(e.what)}</div>${e.det ? `<div class="src">${esc(e.det)}</div>` : ''}</div>
        <div class="st-amt"><div class="num ${e.v < 0 ? 'neg' : 'pos'}">${sgn(e.v)}</div><div class="sub num">${money(e.bal)}</div></div></li>`).join('')}</ul>`}`).join('') || '<div class="empty">لا توجد حركة.</div>'}
    ${byDate() && blocks.length ? `<p class="subhead">كل العمليات بالتاريخ — الأحدث أولاً، كل مبلغ بعملته، والرصيد التراكمي ب${esc(curName(r.pot.acct))}</p>
      <ul class="list ops-in">${origAll(id, blocks).map((e, _i, A) => `<li class="st" data-act="opOpen" data-id="${esc(e.op.id)}"><div class="grow"><div class="st-title">${esc(e.title)}</div>
        <div class="sub">${dateTime(e.op.at).slice(5)} · ${esc(e.what)}</div>${e.det ? `<div class="src">${esc(e.det)}</div>` : ''}</div>
        <div class="st-amt"><div class="num ${e.v < 0 ? 'neg' : 'pos'}">${sgn(e.v)} <small>${esc(code(e.c))}</small></div><div class="sub num">${esc(cumTxt(e, A.acct))}</div></div></li>`).join('')}</ul>` : ''}
    <p class="hint">للتسوية تُجمع العملات بسعر الخزنة: <b>${esc(memberSummary(r, id).text)}</b></p>
    <div class="actions three"><button class="btn primary" data-act="viewCard" data-id="${esc(id)}" data-c="__orig">👁️ فتح PDF</button>
    <button class="btn" data-act="savePdf" data-id="${esc(id)}" data-c="__orig">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="${esc(id)}" data-c="__orig">📤 مشاركة PDF</button></div>
    <button class="btn sm dlink" data-act="shareImg" data-id="${esc(id)}" data-c="__orig">🖼️ مشاركة صورة</button>
    <div class="bar"><button class="btn" data-act="origCopy" data-id="${esc(id)}">نسخ نصاً</button>
    <button class="btn" data-act="mStmt" data-id="${esc(id)}">الحركة المفصّلة</button></div>`);
}
function origText(id) {
  const r = compute(T());
  const out = [`🧾 حساب ${nameOf(id)} — ${T().name}`, '(بالعملات الأصلية)'];
  const rec = recordedOn(id); if (rec.length) out.push('', ...rec.map((x) => `*${recLabel(x)}: ${money(Math.abs(x.v))} ${code(x.c)}*`));
  for (const x of origData(id)) {
    out.push('', `ب${curName(x.c)} (${code(x.c)}):`);
    for (const [k, v] of origRows(x)) out.push(`  ${k}: ${money(Math.abs(v))}`);
    out.push(`  الصافي: ${x.net > 0 ? 'لك ' : x.net < 0 ? 'عليك ' : ''}${x.net ? money(Math.abs(x.net)) : 'صفر'}`);
    if (byDate()) continue;
    out.push('', '_العمليات (الأحدث أولاً)_', '');
    for (const e of origOps(x, id)) out.push(waCard(e.title, [dateTime(e.op.at).slice(5), e.det].filter(Boolean).join(' · '), `${e.v < 0 ? '−' : '+'}${money(Math.abs(e.v))} ${code(x.c)}`, `${e.bal < 0 ? '−' : ''}${money(Math.abs(e.bal))} ${code(x.c)}`));
  }
  if (byDate()) {
    out.push('', '━━━━━━━━━━', '*كل العمليات بالتاريخ (الأحدث أولاً)*', '');
    const A = origAll(id, origData(id));
    for (const e of A) out.push(waCard(e.title, [dateTime(e.op.at).slice(5), e.det].filter(Boolean).join(' · '), `${e.v < 0 ? '−' : '+'}${money(Math.abs(e.v))} ${code(e.c)}`, cumTxt(e, A.acct)));
  }
  out.push('', `للتسوية بسعر الخزنة: ${memberSummary(r, id).text}`);
  return isoT(out.join('\n'));
}
function openSimple(id, c) {
  if (!shown()) return;
  if (c === '__orig') return openOrig(id);
  c = c || defaultSimpleCur(id);
  const { d, nm, L, rateLine } = simpleLines(id, c);
  const sgn = (v) => (v < 0 ? '−' : v > 0 ? '+' : '') + money(Math.abs(v));
  const miss = Object.entries(d.miss).filter(([, v]) => v);
  showPanel(`<h2>كشف ${esc(nameOf(id))} — ب${esc(nm)}</h2>
    <div class="chips wrap"><button class="chip" data-act="simple" data-id="${esc(id)}" data-c="__orig" aria-pressed="false">بالعملات الأصلية</button>${d.choices.map((x) => `<button class="chip" data-act="simple" data-id="${esc(id)}" data-c="${esc(x)}" aria-pressed="${x === c}">${cur(x)}</button>`).join('')}</div>
    <ul class="list">${L.map(([k, v, sub, f, src]) => `<li class="st" data-act="simpleItems" data-id="${esc(id)}" data-c="${esc(c)}" data-f="${f}"><div class="grow"><div class="st-title">${k} ‹</div>${sub ? `<div class="sub">${esc(sub)}</div>` : ''}${src ? `<div class="src">${esc(src)}</div>` : ''}</div>
      <div class="st-amt"><div class="num ${v < 0 ? 'neg' : v > 0 ? 'pos' : ''}">${sgn(v)}</div></div></li>`).join('')}</ul>
    ${recBoxes(id, false, c)}
    <div class="mc-sum ${d.bal > 0 ? 'pos' : d.bal < 0 ? 'neg' : ''}">${d.bal > 0 ? 'الباقي لك' : d.bal < 0 ? 'الباقي عليك' : 'الحساب'}: ${d.bal ? money(Math.abs(d.bal)) : 'صفر'} ${esc(nm.replace(/^ال/, ''))}</div>
    ${rateLine ? `<p class="hint">${esc(rateLine)}</p>` : ''}
    ${miss.length ? `<p class="mc-miss">لم يدخل (بلا سعر): ${esc(miss.map(([cc, v]) => `${money(Math.abs(v))} ${code(cc)} ${v > 0 ? 'لك' : 'عليك'}`).join('، '))}</p>` : ''}
    <p class="hint">اضغط أي سطر لترى العمليات التي أتت به.</p>
    <div class="actions three"><button class="btn primary" data-act="viewCard" data-id="${esc(id)}" data-c="${esc(c)}">👁️ فتح PDF</button>
    <button class="btn" data-act="savePdf" data-id="${esc(id)}" data-c="${esc(c)}">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="${esc(id)}" data-c="${esc(c)}">📤 مشاركة PDF</button></div>
    <button class="btn sm dlink" data-act="shareImg" data-id="${esc(id)}" data-c="${esc(c)}">🖼️ مشاركة صورة</button>
    ${movesHtml(id, c)}
    <div class="bar"><button class="btn" data-act="simpleCopy" data-id="${esc(id)}" data-c="${esc(c)}">نسخ نصاً</button>
    <button class="btn" data-act="mStmt" data-id="${esc(id)}">الحركة المفصّلة</button></div>`);
}
// الحركة بالتفصيل بعملة الكشف: كل عملية محوّلة بسعر الخزنة، والرصيد بعد كل عملية (الأحدث أولاً)
// توضيح العملية للفرد: «نصيبه من 3 · المصروف كله 33 SAR» أو «المبلغ الأصلي 200 SAR»
// عنوان العملية في كشف فرد: النقل بجملة «تحمّل عن فلان / تحمّله عنه فلان» والملاحظة بعدها
function titleFor(op, id, r) {
  if (op.type === 'transfer') {
    const ph = op.from === id ? `تحمّل عن ${nameOf(op.to)}` : op.to === id ? `تحمّله عنه ${nameOf(op.from)}` : opLine0(op, r).title;
    return op.note ? `${ph} — ${op.note}` : ph;
  }
  if (op.type === 'payout' && op.to === id && op.purpose !== 'advance') {
    const ph = `أخذ ${money(toC(op.amount))} ${code(op.currency)} نقداً`;
    return op.note ? `${ph} — ${op.note}` : ph;
  }
  if (op.type === 'receipt') return op.note ? `استلام — ${op.note}` : 'استلام';
  if (op.type !== 'expense' && TYPES[op.type] && op.note) return `${TYPES[op.type]} — ${op.note}`;
  return op.desc || op.note || opLine(op, r).title;
}
// نوع العملية في السطر الثاني، إلا إذا كان العنوان يبدأ به
const typeTag = (op, title) => { const ty = TYPES[op.type] || ''; return ty && String(title).startsWith(ty) ? '' : ty; };
// مسافات لا تنكسر داخل العبارة (إلا حول «·»): «من 50,000 على 3» في سطر واحد
const nb = (x) => String(x).split(/(<[^>]*>)/).map((p) => (p.startsWith('<') ? p : p.replace(/ (?!·)(?<!·)/g, '\u00a0'))).join('');
function opDetail(op, id, orig, c) {
  // c = عملة العرض: إن كانت هي عملة المصروف فلا يُكرَّر رمزها، ونصيبه هو المبلغ نفسه فلا يُكتب
  const cc = c && c === op.currency ? '' : ' ' + code(op.currency);
  if (op.type === 'expense') {
    const t = T(), parts = partsOf(t, op), mine = parts.filter((p) => p.id === id);
    const tot = toC(op.amount);
    if (mine.length) {
      const n = new Set(parts.map((p) => p.id)).size;
      if (!(op.custom || op.common)) return nb(n > 1 ? `من ${money(tot)}${cc} على ${n}` : cc ? `المصروف ${money(tot)}${cc}` : '');
      return nb(`${mine[0].key === 'shared' ? 'نصيبه من المشترك' : 'خاص به'} · من ${money(tot)}${cc}`);
    }
    if (op.paidBy === id) return `دفعه من جيبه · المصروف كله ${money(tot)}${cc || ' ' + code(op.currency)}`;
  }
  if (op.type === 'payout' && op.to === id && op.dCur && op.dCur !== op.currency) return `خُصم من رصيده ${money(toC(op.dAmount))} ${code(op.dCur)}`;
  // «أخذ 60 SAR نقداً»: المبلغ الأصلي مكتوب في العنوان نفسه، فلا يُكرَّر
  if (op.type === 'payout' && op.to === id) return '';
  return orig ? `المبلغ الأصلي ${orig}` : '';
}
function movesIn(id, c) {
  const r = compute(T()), acct = r.pot.acct, rate = r.pot.rate;
  const rc = c === acct ? 1 : rate[c];
  const toShow = (cc, v) => {
    if (cc === c) return v;
    const a = cc === acct ? v : rate[cc] ? v * rate[cc] : null; // بقروش عملة الحساب
    return a == null ? null : a / rc;
  };
  const byOp = new Map();
  for (const it of memItems(id)) {
    const sv = (it.f === 'spent' || it.f === 'taken' ? -1 : 1) * it.v;
    const e = byOp.get(it.op.id) || { op: it.op, v: 0, miss: [], orig: {} };
    const w = toShow(it.c, sv);
    if (w == null) e.miss.push(`${money(Math.abs(sv))} ${code(it.c)}`); else { e.v += w; e.orig[it.oc] = (e.orig[it.oc] || 0) + (sv < 0 ? -1 : 1) * Math.abs(it.ov); }
    byOp.set(it.op.id, e);
  }
  const rows = [...byOp.values()].sort((a, b) => a.op.at - b.op.at);
  let bal = 0;
  for (const e of rows) { bal += e.v; e.bal = bal; }
  return rows.reverse();
}
function movesHtml(id, c) {
  const rows = movesIn(id, c);
  if (!rows.length) return '';
  const r = compute(T());
  const R = (v) => Math.round(v / 10) * 10;
  return `<div class="st-head"><span>الحركة بالتفصيل — ب${esc(curName(c))} ${cur(c)}</span></div>
    <p class="hint">هذا عرض فقط: كل عملية محوّلة إلى ${esc(code(c))} بسعر الخزنة حتى يُقرأ الحساب بعملة واحدة. رصيده الحقيقي يبقى في كل عملة كما هو، ولا يُخصم شيء من عملة أخرى. الأحدث أولاً. «+» لك، «−» عليك.</p>
    <ul class="list">${rows.map((e) => {
      const l = opLine(e.op, r);
      const o = Object.entries(e.orig).filter(([cc, v]) => v && cc !== c).map(([cc, v]) => `\u2068${money(Math.abs(v))} ${code(cc)}\u2069`).join(' + ');
      const v = R(e.v);
      return `<li class="st" data-act="opOpen" data-id="${esc(e.op.id)}"><div class="grow">
        <div class="st-title">${esc(titleFor(e.op, id, r))}</div>
        <div class="sub">${dateTime(e.op.at).slice(5)}${typeTag(e.op, titleFor(e.op, id, r)) ? ' · ' + esc(typeTag(e.op, titleFor(e.op, id, r))) : ''}</div>
        ${(o || e.op.type === 'expense' || e.op.type === 'payout') && opDetail(e.op, id, o, c) ? `<div class="src">${esc(opDetail(e.op, id, o, c))}</div>` : ''}${e.miss.length ? `<div class="src">بلا سعر: ${esc(e.miss.join('، '))}</div>` : ''}</div>
        <div class="st-amt"><div class="num ${v < 0 ? 'neg' : v > 0 ? 'pos' : 'sub'}">${v ? (v > 0 ? '+' : '−') + money(Math.abs(v)) : '—'}</div>
        <div class="sub num">${money(R(e.bal))}</div></div></li>`;
    }).join('')}</ul>`;
}
function simpleText(id, c) {
  c = c || defaultSimpleCur(id);
  const r = compute(T());
  const { d, nm, L, rateLine } = simpleLines(id, c);
  const unit = nm.replace(/^ال/, '');
  const out = [`🧾 حساب ${nameOf(id)} — ${T().name}`, `بـ${unit} · حتى ${dateTime(Date.now())}`, '',
    ...recordedOn(id).map((x) => `*${recLabel(x)}: ${money(Math.abs(x.v))} ${code(x.c)}*`),
    `*${d.bal > 0 ? 'الباقي لك' : d.bal < 0 ? 'الباقي عليك' : 'الحساب'}: ${d.bal ? money(Math.abs(d.bal)) : 'صفر'} ${code(c)}*`];
  if (rateLine) out.push(rateLine);
  const miss = Object.entries(d.miss).filter(([, v]) => v);
  if (miss.length) out.push('لم يدخل: ' + miss.map(([cc, v]) => `${money(Math.abs(v))} ${code(cc)} ${v > 0 ? 'لك' : 'عليك'}`).join('، '));
  out.push('', '━━━━━━━━━━', '*الملخص*', '');
  for (const [k, v, sub, , src] of L) out.push([`▫️ *${k}*`, sub, src, `المبلغ: ${v < 0 ? '−' : '+'}${money(Math.abs(v))} ${code(c)}`, ''].filter((x, i, A) => x || i === A.length - 1).join('\n'));
  const mv = movesIn(id, c);
  if (mv.length) {
    const R = (v) => Math.round(v / 10) * 10;
    out.push('━━━━━━━━━━', `*الحركة بالتفصيل (${code(c)})*`, `_كل عملية محوّلة إلى ${code(c)} للعرض فقط · الأحدث أولاً_`, '');
    for (const e of mv) {
      const o = Object.entries(e.orig).filter(([cc, v]) => v && cc !== c).map(([cc, v]) => `${money(Math.abs(v))} ${code(cc)}`).join(' + ');
      const v = R(e.v), b = R(e.bal), ti = titleFor(e.op, id, r);
      out.push(waCard(ti, [dateTime(e.op.at).slice(5), typeTag(e.op, ti), opDetail(e.op, id, o, c), e.miss.length ? 'بلا سعر: ' + e.miss.join('، ') : ''].filter(Boolean).join(' · '),
        v ? `${v > 0 ? '+' : '−'}${money(Math.abs(v))} ${code(c)}` : '—', `${b < 0 ? '−' : ''}${money(Math.abs(b))} ${code(c)}`));
    }
  }
  return isoT(out.join('\n'));
}

// تكلفة الرحلة للنسخ وPDF: فرد واحد (مصاريفه بطاقات والمجموع التراكمي بالدينار)، أو كل الأفراد ('__all')
const COST_TAG = { shared: 'نصيبه من المشترك (الكل)', some: 'خاص — مع ', personal: 'خاص به وحده', cash: 'خاص — نقد' };
function costData(id) {
  const r = compute(T()), acct = r.pot.acct;
  if (id === '__all') {
    const tb = costTable(r);
    const tot = tb.reduce((a, x) => a + x.total, 0);
    return { head: 'تكلفة الرحلة على كل فرد', total: `تكلفة الرحلة كلها: ${money(tot)} ${code(acct)}`,
      rows: tb.map((x) => ({ title: x.m.name, info: `مشترك ${money(x.shared)} · خاص ${money(x.own)}${Object.keys(x.miss).length ? ' · لم يُحسب: ' + missText(x.miss) : ''}`, amt: `${money(x.total)} ${code(acct)}`, bal: '', v: -1 })) };
  }
  const rows = costRows(r, id);
  const x = costTable(r).find((y) => y.m.id === id) || { shared: 0, own: 0, total: 0, miss: {} };
  let cum = 0; const cums = [];
  for (const w of [...rows].reverse()) { if (w.d != null) cum += w.d; cums.unshift(cum); }
  return { head: `تكلفة الرحلة على ${nameOf(id)}`, total: `المجموع: ${money(x.total)} ${code(acct)} · المشترك ${money(x.shared)} · الخاص ${money(x.own)}`,
    rows: rows.map((w, i) => ({ title: w.title, info: [dateTime(w.op.at).slice(5), COST_TAG[w.key] + (w.key === 'some' ? stripTags(w.with) : ''), w.op.type === 'expense' ? opDetail(w.op, id, '', w.c) : ''].filter(Boolean).join(' · '),
      amt: `${money(w.v)} ${code(w.c)}${w.c !== acct ? ` = ${w.d == null ? 'بلا سعر' : money(w.d) + ' ' + code(acct)}` : ''}`, bal: `${money(cums[i])} ${code(acct)}`, v: -1 })) };
}
function costText(id) {
  const d = costData(id);
  const L = [`🧮 ${d.head} — ${T().name}`, `حتى ${dateTime(Date.now())}`, `*${d.total}*`, id === '__all' ? '' : '_الأحدث أولاً · المجموع تراكمي بالدينار_', ''];
  for (const x of d.rows) L.push(waCard(x.title, x.info, x.amt, x.bal, 'المجموع حتى هنا'));
  return isoT(L.join('\n'));
}
function costSpec(id) {
  const d = costData(id);
  return { title: 'تكلفة الرحلة', sub: `${T().name} · ${dateTime(Date.now())}`, badge: id === '__all' ? 'كل الأفراد' : nameOf(id), total: null, notes: [d.total],
    sections: [{ head: id === '__all' ? d.head : `${d.head} — الأحدث أولاً`, headVal: '', headColor: '', rows: d.rows.map((x) => ({ label: x.title, sub: x.info, value: x.amt, color: 'neg', bal: x.bal || ' ', balLab: x.bal ? 'المجموع حتى هنا' : ' ' })) }] };
}
const costBtns = (id) => `<div class="actions three"><button class="btn primary" data-act="costCopy" data-c="${esc(id)}">نسخ (واتساب)</button>
    <button class="btn" data-act="viewCard" data-id="__cost" data-c="${esc(id)}">👁️ فتح PDF</button>
    <button class="btn" data-act="savePdf" data-id="__cost" data-c="${esc(id)}">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="__cost" data-c="${esc(id)}">📤 مشاركة PDF</button></div>${imgBtn('__cost', id)}`;
function openCost(id) {
  if (!shown()) return;
  const r = compute(T());
  const rows = costRows(r, id);
  const x = costTable(r).find((y) => y.m.id === id) || { shared: 0, own: 0, total: 0, miss: {} };
  const tag = { shared: 'نصيبه من المشترك (الكل)', some: 'خاص — مع ', personal: 'خاص به وحده', cash: 'خاص — نقد' };
  const byCur = localStorage.getItem('costByCur') === '1';
  const li = (w) => `<li class="st" data-act="opOpen" data-id="${esc(w.op.id)}"><div class="grow"><div class="st-title">${esc(w.title)}</div>
      <div class="sub">${dateTime(w.op.at).slice(5)} · ${tag[w.key]}${w.key === 'some' ? esc(w.with) : ''}${w.op.type === 'expense' && opDetail(w.op, id, '', w.c) ? ' · ' + esc(opDetail(w.op, id, '', w.c)) : ''}${w.c !== r.pot.acct ? ` · ${money(w.v)} ${code(w.c)}` : ''}</div></div>
      <div class="st-amt"><div class="num">${w.d == null ? '—' : money(w.d)}</div></div></li>`;
  const gm = {};
  for (const w of rows) (gm[w.c] ??= []).push(w);
  const groups = T().currencies.filter((c) => gm[c]).concat(Object.keys(gm).filter((c) => !T().currencies.includes(c))).map((c) => [c, gm[c]]);
  showPanel(`<h2>تكلفة الرحلة على ${esc(nameOf(id))}</h2>
    <div class="mc-sum">المجموع: ${money(x.total)} دينار</div>
    <p class="sub">نصيبه المشترك ${money(x.shared)} · الخاص ${money(x.own)}</p>
    ${Object.keys(x.miss).length ? `<p class="mc-miss">لم تُحسب (بلا سعر): ${esc(missText(x.miss))}</p>` : ''}
    <div class="chips"><button class="chip" data-act="costByCur" data-id="${esc(id)}" data-v="0" aria-pressed="${!byCur}">بالتاريخ (كل العملات)</button>
      <button class="chip" data-act="costByCur" data-id="${esc(id)}" data-v="1" aria-pressed="${byCur}">حسب العملة</button></div>
    ${byCur ? groups.map(([c, ws]) => {
      const sv = ws.reduce((a, w) => a + w.v, 0), sd = ws.some((w) => w.d == null) ? null : ws.reduce((a, w) => a + w.d, 0);
      return `<div class="st-head"><span>ب${esc(curName(c))} ${cur(c)}</span><b><bdi>${money(sv)} ${esc(code(c))}</bdi>${c !== r.pot.acct && sd != null ? ` <span class="sub">= ${money(sd)} دينار</span>` : ''}</b></div>
      <ul class="list">${ws.map(li).join('')}</ul>`;
    }).join('') : `<ul class="list">${rows.map(li).join('')}</ul>`}
    ${costBtns(id)}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}

// النظرة الأولى: بطاقة مجملة للخزنة (كل عملة سطر وقيمتها بالدينار) وبطاقة مجملة للأفراد (خلاصة كل فرد)
function treasuryCard(r) {
  const t = T();
  const acct = r.pot.acct;
  const list = (r.used.length ? r.used : [t.defaultCurrency]).filter((c) => (r.cash[c] || {}).total || c === acct);
  let sum = 0; const miss = [];
  const rows = list.map((c) => {
    const v = (r.cash[c] || { total: 0 }).total;
    let eq = '';
    if (c === acct) sum += v;
    else if (r.pot.rate[c]) { const d = Math.round((v * r.pot.rate[c]) / 10) * 10; sum += d; eq = `≈ ${money(d)}`; }
    else if (v) miss.push(`${money(v)} ${code(c)}`);
    return `<button type="button" class="srow mrow" data-act="cashStmt" data-c="${esc(c)}"><span>${cur(c)}</span><b class="num ${v < 0 ? 'neg' : ''}">${money(v)}</b><span class="sub num">${eq || '‹'}</span></button>`;
  }).join('');
  const trust = list.reduce((s, c) => s + ((r.cash[c] || {}).trust ? 1 : 0), 0);
  return `<section class="sumcard"><div class="sumhead"><h2>في الخزنة</h2><span class="sub">بالدينار</span></div>${rows}
    <div class="srow total"><span>المجموع ≈</span><b class="num">${money(sum)}</b><span class="sub">${curName(acct).replace(/^ال/, '')}</span></div>
    ${miss.length ? `<div class="mc-miss">بلا سعر: ${esc(miss.join('، '))}</div>` : ''}${trust ? '<div class="sub">يشمل أمانات (في «الخزنة»)</div>' : ''}</section>`;
}
// ملخص ما أعطاني الفرد وما أخذه، بعملاته الأصلية (للشرح السريع: «أعطيتني كذا، وأخذت كذا»)
function gaveTook(id) {
  const g = {}, k = {};
  const add = (o, c, v) => { o[c] = (o[c] || 0) + v; };
  for (const op of T().ops) {
    if (op.type === 'receipt' && op.from === id) add(g, op.currency, toC(op.amount));
    else if (op.type === 'expense' && op.paidBy === id) add(g, op.currency, toC(op.amount));
    else if (op.type === 'payout' && op.to === id && op.purpose !== 'advance') add(k, op.currency, toC(op.amount));
  }
  const fmt = (o) => T().currencies.filter((c) => o[c]).concat(Object.keys(o).filter((c) => !T().currencies.includes(c) && o[c]))
    .map((c) => `<bdi>${money(o[c])} ${code(c)}</bdi>`).join(" · ");
  const G = fmt(g), K = fmt(k);
  if (!G && !K) return '';
  return `<span class="gt">${G ? `<span>أعطاني: <b>${G}</b></span>` : ''}${K ? `<span>أخذ: <b>${K}</b></span>` : ''}</span>`;
}
function membersCard(r) {
  const t = T();
  if (!shown() || !t.members.length) return '';
  const rows = t.members.filter((m) => r.mem[m.id] && Object.values(r.mem[m.id]).some((x) => x.balance || x.total || x.given)).map((m) => {
    const sm = memberSummary(r, m.id);
    return `<button type="button" class="srow mrow" data-act="mStmtCard" data-id="${esc(m.id)}">
      <span>${esc(m.name)}</span><b class="num ${sm.v > 0 ? 'pos' : sm.v < 0 ? 'neg' : ''}">${balWord(sm.v)} ${sm.v ? money(Math.abs(sm.v)) : ''}</b>
      <span class="sub">${sm.rest.length ? '+ ' + esc(sm.rest.join('، ')) : '‹'}</span></button>`;
  }).join('');
  if (!rows) return '';
  return `<section class="sumcard"><div class="sumhead"><h2>الأفراد</h2><span class="sub">الخلاصة بالدينار · اضغط للحركة</span></div>${rows}</section>`;
}

// آخر جرد لعملة: مطابق أم فيه فرق
function lastCount(c) {
  const o = T().ops.filter((x) => x.type === 'count' && x.currency === c).sort((a, b) => b.at - a.at)[0];
  if (!o) return '';
  const d = toC(o.counted) - toC(o.expected);
  return `<div><dt>آخر جرد ${dateTime(o.at).slice(5)}</dt><dd class="${d ? 'neg' : 'pos'}">${d ? (d > 0 ? 'زائد ' : 'ناقص ') + money(Math.abs(d)) : 'مطابق ✓'}</dd></div>`;
}

// حساب الأفراد: بطاقة لكل فرد (الافتراضي) أو الجدول القديم — الاختيار يُحفظ في الهاتف
function membersTables(r) {
  const t = T();
  if (!t.members.length || !shown()) return '';
  const asTable = localStorage.getItem('memView') === 'table';
  const sw = `<div class="memhead"><h2>حساب الأفراد</h2><div class="chips">
      <button class="chip" data-act="memView" data-v="cards" aria-pressed="${!asTable}">بطاقات</button>
      <button class="chip" data-act="memView" data-v="table" aria-pressed="${asTable}">جدول</button></div></div>`;
  return paidTables(r) + sw + (asTable ? memberTableHtml(r) : memberCardsHtml(r));
}

// بطاقة الفرد تُقرأ كجملة: الخلاصة أولاً بعملة الحساب، ثم كل عملة بتفاصيلها (+ له / − عليه) وقيمتها بالدينار
const balWord = (b) => (b > 0 ? 'له' : b < 0 ? 'عليه' : 'صفر');
function memberLines(x, isPayer) {
  const tr = x.moved - (x.setl || 0);
  return [
    ['أعطاني', x.given],
    ['حُوّل إليه من عملة أخرى', x.exch > 0 ? x.exch : 0], ['حُوّل منه إلى عملة أخرى', x.exch < 0 ? x.exch : 0],
    [isPayer ? 'سوّى عن الأفراد' : 'سُدّد عنه (تسوية)', x.setl || 0],
    ['نُقل إليه', tr > 0 ? tr : 0], ['نُقل منه', tr < 0 ? tr : 0],
    ['نصيبه من المصاريف المشتركة', -x.shared], ['مصاريفه الخاصة', -x.personal], ['أخذه نقداً', -x.taken],
  ].filter(([, v]) => v);
}
function memberSummary(r, id) {
  const nt = r.net[id] || { v: 0, rest: {} };
  const acct = r.pot.acct;
  const rest = Object.entries(nt.rest).map(([c, v]) => `${money(Math.abs(v))} ${curName(c)} ${v > 0 ? 'له' : 'عليه'}`);
  return { v: nt.v, text: `الخلاصة: ${balWord(nt.v)}${nt.v ? ' ' + money(Math.abs(nt.v)) : ''} ${curName(acct).replace(/^ال/, '')}`, rest };
}
function memberCardsHtml(r) {
  const t = T();
  const acct = r.pot.acct;
  const payers = new Set(t.ops.filter((o) => o.type === 'settle').map((o) => o.payer));
  const cards = t.members.filter((m) => r.mem[m.id] && r.used.some((c) => r.mem[m.id][c])).map((m) => {
    const curs = r.used.filter((c) => r.mem[m.id][c]).sort((a, b) => (a === acct ? -1 : b === acct ? 1 : 0));
    const sm = memberSummary(r, m.id);
    const blocks = curs.map((c) => {
      const x = r.mem[m.id][c];
      const b = x.balance;
      const lines = memberLines(x, payers.has(m.id));
      if (!b) return `<div class="mc-zero">${curName(c)}: صفر${lines.length ? ` <span class="sub">(${lines.map(([k, v]) => `${k} ${money(Math.abs(v))}`).join('، ')})</span>` : ''}</div>`;
      const inAcct = c !== acct && r.pot.rate[c] ? `<div class="mc-eq">= ${money(Math.abs(Math.round((b * r.pot.rate[c]) / 10) * 10))} ${curName(acct).replace(/^ال/, '')} <span class="sub">(بسعر ${+r.pot.rate[c].toFixed(2)})</span></div>` : '';
      return `<div class="mc-cur">
        <div class="mc-bal ${b > 0 ? 'pos' : 'neg'}"><span>ب${curName(c)}: ${balWord(b)}</span> <b class="num">${money(Math.abs(b))}</b> ${cur(c)}</div>
        ${inAcct}
        <div class="mc-rows">${lines.map(([k, v]) => `<div><span>${k}</span><b class="num ${v > 0 ? 'pos' : 'neg'}">${v > 0 ? '+' : '−'}${money(Math.abs(v))}</b></div>`).join('')}</div></div>`;
    }).join('');
    return `<section class="mcard"><div class="mc-top"><b class="mc-name" data-member="${esc(m.id)}">${esc(m.name)}</b>
        ${m.shares === false ? '<span class="sub">خارج «الكل»</span>' : ''}
        <button class="btn sm" data-act="mStmtCard" data-id="${esc(m.id)}">الحركة ‹</button></div>
      <div class="mc-sum ${sm.v > 0 ? 'pos' : sm.v < 0 ? 'neg' : ''}">${sm.text}</div>
      ${sm.rest.length ? `<div class="mc-miss">لم تُحسب في الخلاصة: ${esc(sm.rest.join('، '))} — اكتب سعرها في «المزيد» ← أسعار الخزنة.</div>` : ''}
      ${blocks}</section>`;
  }).join('');
  return cards ? `<div class="mcards">${cards}</div><p class="hint"><b>له</b> = نُرجعه له. <b>عليه</b> = يدفعه. «+» يزيد ما له، «−» يزيد ما عليه. الخلاصة تجمع كل العملات بالدينار بسعر الخزنة.</p>` : '';
}

function memberTableHtml(r) {
  const t = T();
  return r.used.map((c) => {
    const rows = t.members.filter((m) => r.mem[m.id] && r.mem[m.id][c]);
    if (!rows.length) return '';
    const ex = r.hasExchange, tr = r.hasTransfer, tk = r.hasTaken;
    const sum = { shared: 0, personal: 0, total: 0, given: 0, exch: 0, moved: 0, taken: 0, balance: 0 };
    const body = rows.map((m) => {
      const x = r.mem[m.id][c];
      for (const k in sum) sum[k] += x[k];
      return `<tr><th data-member="${esc(m.id)}">${esc(m.name)}</th>${balanceCell(x.balance)}<td class="num">${money(x.shared)}</td><td class="num">${money(x.personal)}</td>
        <td class="num">${money(x.total)}</td><td class="num">${money(x.given)}</td>
        ${ex ? `<td class="num">${money(x.exch)}</td>` : ''}${tr ? `<td class="num">${money(x.moved)}</td>` : ''}${tk ? `<td class="num">${money(x.taken)}</td>` : ''}</tr>`;
    }).join('');
    return `<h3>${cur(c)}</h3><div class="scroll"><table>
      <thead><tr><th>الاسم</th><th>الرصيد</th><th>المشترك</th><th>الشخصي</th><th>المجموع</th><th>أعطاني</th>${ex ? '<th>صرف عملة</th>' : ''}${tr ? '<th>نقل</th>' : ''}${tk ? '<th>أخذ</th>' : ''}</tr></thead>
      <tbody>${body}</tbody>
      <tfoot><tr><th>المجموع</th>${balanceCell(sum.balance)}<td class="num">${money(sum.shared)}</td><td class="num">${money(sum.personal)}</td>
        <td class="num">${money(sum.total)}</td><td class="num">${money(sum.given)}</td>${ex ? `<td class="num">${money(sum.exch)}</td>` : ''}${tr ? `<td class="num">${money(sum.moved)}</td>` : ''}${tk ? `<td class="num">${money(sum.taken)}</td>` : ''}
        </tr></tfoot></table></div>`;
  }).join('');
}

// ما دفعه فرد (مثل «المحل») من جيبه، موزّعاً على الأفراد — هو ما يُسجَّل سحباً لكل واحد
// ملخص ما دفعه فرد من جيبه بعملة: الكل، نصيبه هو، على غيره (لكل شخص)، وما سُوّي منه
function pocketData(payerId, c) {
  const t = T();
  const exps = t.ops.filter((o) => o.type === 'expense' && o.paidBy === payerId && o.currency === c).sort((a, b) => b.at - a.at);
  const by = {}; let all = 0;
  for (const o of exps) { all += toC(o.amount); const sh = sharesOf(t, o); for (const id in sh) by[id] = (by[id] || 0) + sh[id]; }
  const setl = {};
  for (const o of t.ops) if (o.type === 'settle' && o.payer === payerId && o.currency === c) for (const id in o.parts || {}) setl[id] = (setl[id] || 0) + toC(o.parts[id]);
  const own = by[payerId] || 0;
  const others = t.members.filter((m) => m.id !== payerId && by[m.id]).map((m) => ({ m, v: by[m.id], s: setl[m.id] || 0 }));
  const onOthers = others.reduce((a, x) => a + x.v, 0), settled = others.reduce((a, x) => a + x.s, 0);
  return { exps, all, own, others, onOthers, settled, pending: all - own - onOthers };
}
function paidTables(r) {
  const t = T();
  let html = '';
  for (const payer of t.members) {
    if (!r.paid[payer.id]) continue;
    const curs = [...new Set(t.ops.filter((o) => o.type === 'expense' && o.paidBy === payer.id).map((o) => o.currency))];
    for (const c of curs) {
      const d = pocketData(payer.id, c);
      if (!d.all) continue;
      const left = (r.paid[payer.id][c] || {});
      const canSettle = t.members.some((m) => m.id !== payer.id && left[m.id] > 0);
      html += `<div class="memhead"><h2>ما دفعه ${esc(payer.name)} من جيبه ${cur(c)}</h2>
        ${canSettle ? `<button class="btn sm" data-act="askSettle" data-id="${esc(payer.id)}" data-c="${esc(c)}">تسوية</button>` : ''}</div>
        <div class="card pocket">
          <button type="button" class="srow" data-act="pocket" data-id="${esc(payer.id)}" data-c="${esc(c)}" data-m=""><span>دفع من جيبه كله ‹</span><b class="num">${money(d.all)}</b></button>
          <div class="srow sub2"><span>منها نصيبه هو</span><b class="num">${money(d.own)}</b></div>
          <div class="srow big"><span>على غيره</span><b class="num">${money(d.onOthers)}</b></div>
          ${d.others.map((x) => `<button type="button" class="srow sub2" data-act="pocket" data-id="${esc(payer.id)}" data-c="${esc(c)}" data-m="${esc(x.m.id)}"><span>${esc(x.m.name)} ‹${x.s ? ` <small class="sub">سُوّي ${money(x.s)}</small>` : ''}</span><b class="num">${money(x.v)}</b></button>`).join('')}
          ${d.settled ? `<div class="srow sub2"><span>سُوّي منه</span><b class="num">${money(d.settled)}</b></div><div class="srow"><span>الباقي على غيره</span><b class="num">${money(d.onOthers - d.settled)}</b></div>` : ''}
          ${d.pending ? `<div class="srow sub2"><span>لم يُقسَّم بعد</span><b class="num">${money(d.pending)}</b></div>` : ''}
        </div>`;
    }
  }
  return html;
}
// المصاريف التي دفعها فرد من جيبه (كلها، أو ما فيه نصيب شخص معيّن)
function openPocket(payerId, c, mid) {
  const t = T(), d = pocketData(payerId, c);
  const list = mid ? d.exps.filter((o) => sharesOf(t, o)[mid]) : d.exps;
  const sum = mid ? list.reduce((a, o) => a + (sharesOf(t, o)[mid] || 0), 0) : d.all;
  showPanel(`<h2>${mid ? `ما دفعه ${esc(nameOf(payerId))} عن ${esc(nameOf(mid))}` : `ما دفعه ${esc(nameOf(payerId))} من جيبه`} ${cur(c)}</h2>
    <div class="mc-sum">${money(sum)} ${esc(code(c))}</div>
    <p class="sub">${list.length} مصروف · الأحدث أولاً · اضغط مصروفاً لفتحه</p>
    <ul class="list">${list.map((o) => { const sh = sharesOf(t, o); const n = Object.keys(sh).length;
      return `<li class="st" data-act="opOpen" data-id="${esc(o.id)}"><div class="grow"><div class="st-title">${esc(o.desc || 'مصروف')}</div>
        <div class="sub">${dateTime(o.at).slice(5)} · المصروف كله ${money(toC(o.amount))} ${esc(code(c))}${mid ? ` · نصيب ${esc(nameOf(mid))} من ${n}` : ` · على ${esc(targetLabel(o))}`}</div></div>
        <div class="st-amt"><div class="num">${money(mid ? sh[mid] : toC(o.amount))}</div></div></li>`; }).join('') || '<li class="empty">لا شيء.</li>'}</ul>
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}

// تسوية مع من دفع من جيبه: كل ما عليه الأفراد له بهذه العملة يُعدّ مسدَّداً (سُجّل في المحل)
// تعديل تسوية: تُحسب الأرقام كأن هذه التسوية غير موجودة، ثم تُستبدل بالجديدة
const withoutOp = (t, editId) => (editId ? { ...t, ops: t.ops.filter((o) => o.id !== editId) } : t);
function openSettle(payerId, c, editId) {
  const ed = editId ? T().ops.find((o) => o.id === editId) : null;
  const r = compute(withoutOp(T(), editId));
  const by = (r.paid[payerId] || {})[c] || {};
  const rows = T().members.filter((m) => m.id !== payerId && (by[m.id] > 0 || ed?.parts?.[m.id]));
  if (!rows.length) return;
  const val = (m) => (ed ? (ed.parts?.[m.id] ? toC(ed.parts[m.id]) : 0) : by[m.id]);
  const total = rows.reduce((s, m) => s + val(m), 0);
  showPanel(`<h2>تسوية مع ${esc(nameOf(payerId))} ${cur(c)}</h2>
    <p class="hint">اختر من تسوّي حسابه، ويمكنك تغيير المبلغ لتسوية جزء منه.</p>
    <ul class="list">${rows.map((m) => `<li class="row"><button type="button" class="chip grow" data-chip="stm" data-v="${esc(m.id)}" aria-pressed="${!ed || !!ed.parts?.[m.id]}">${esc(m.name)}</button>
        <input class="stamt" data-sid="${esc(m.id)}" data-max="${by[m.id] || 0}" inputmode="decimal" autocomplete="off" value="${val(m) / 100}"></li>`).join('')}
      <li class="row"><span class="grow"><b>المجموع</b></span><b class="num" id="stTotal">${money(total)}</b></li></ul>
    <label class="field">ملاحظة<input id="stNote" value="${esc(ed ? ed.note || '' : 'سُجّل في كروستور')}" maxlength="80"></label>
    <p class="hint">يُعدّ نصيب كل فرد مسدَّداً لـ ${esc(nameOf(payerId))}: يُنقل من حسابه إلى حساب الفرد، ويخرج من هذا الجدول. «في يدي» لا يتغيّر.</p>
    <div class="menu"><button class="btn primary" data-act="doSettle" data-id="${esc(payerId)}" data-c="${esc(c)}" data-e="${esc(editId || '')}">${ed ? 'حفظ التعديل' : 'تأكيد التسوية'}</button>
      <button class="btn" data-act="closeSheet">إلغاء</button></div>`);
}

// غير المصروف: نوع العملية أولاً ثم الملاحظة في العنوان
function opLine(op, r) {
  const x = opLine0(op, r);
  if (op.type === 'expense' || !op.note) return x;
  const n = x.raw ? esc(op.note) : op.note;
  const sub = String(x.sub || '').split(' · ').filter((p) => p !== n && p !== op.note).join(' · ');
  return { ...x, title: `${x.title} — ${n}`, sub };
}
function opLine0(op, r) {
  switch (op.type) {
    case 'zero': return { title: 'تصفير الأرصدة (إقفال)',
      sub: Object.entries(op.parts || {}).map(([id, o]) => `${nameOf(id)} ${Object.entries(o).map(([c, v]) => `${toC(v) > 0 ? '+' : '−'}${money(Math.abs(toC(v)))} ${code(c)}`).join(' ')}`).join('، '), amt: '', cls: 'muted' };
    case 'settle': {
      const v = Object.values(op.parts || {}).reduce((s, x) => s + toC(x), 0);
      return { title: `تسوية مع ${nameOf(op.payer)}`, sub: [Object.entries(op.parts || {}).map(([id, x]) => `${nameOf(id)} ${money(toC(x))}`).join('، '), op.note].filter(Boolean).join(' · '),
        amt: `${money(v)} ${cur(op.currency)}`, cls: 'muted' };
    }
    case 'expense': return { title: op.desc || op.cat || 'مصروف', sub: `${op.cat && op.desc ? op.cat + ' · ' : ''}${op.mode === 'later' ? 'على ' + targetLabel(op) : splitNote(T(), op, 'على ' + targetLabel(op))}${op.paidBy ? ` · دفعه ${nameOf(op.paidBy)} من جيبه` : ''}${op.fromAdv ? ` · من عُهدة ${nameOf(op.fromAdv)}` : ''}`, amt: toC(op.amount) < 0 ? `+${money(-toC(op.amount))} ${cur(op.currency)}` : `−${money(toC(op.amount))} ${cur(op.currency)}`, cls: toC(op.amount) < 0 ? 'pos' : 'neg' };
    case 'receipt': return { title: `استلام من ${nameOf(op.from)}`, sub: '', amt: `+${money(toC(op.amount))} ${cur(op.currency)}`, cls: 'pos' };
    case 'exchange': return {
      title: `${money(toC(op.fromAmount))} ${cur(op.fromCurrency)} ← ${money(toC(op.toAmount))} ${cur(op.toCurrency)}`,
      sub: `${r.pot && r.pot.pot.has(op.id) ? 'خزنة الرحلة' : 'لـ ' + esc(targetLabel(op))}${op.note ? ' · ' + esc(op.note) : ''}`, amt: '', cls: '', raw: true };
    case 'payout': return { title: op.purpose === 'advance' ? `عُهدة لـ ${nameOf(op.to)}` : `دفع لـ ${nameOf(op.to)}`,
      sub: (op.purpose === 'advance' ? 'يصرفها على الرحلة' : op.dCur ? `من رصيده ${money(toC(op.dAmount))} ${code(op.dCur)}` : 'من رصيده') + (op.note ? ' · ' + op.note : ''), amt: `−${money(toC(op.amount))} ${cur(op.currency)}`, cls: 'neg' };
    case 'count': {
      const d = toC(op.counted) - toC(op.expected);
      return { title: `جرد ${code(op.currency)}`, sub: `الموجود ${money(toC(op.counted))}`,
        amt: d ? `${d > 0 ? 'زائد' : 'ناقص'} ${money(Math.abs(d))}` : 'مطابق ✓', cls: d ? 'neg' : 'pos' };
    }
    case 'convert': return { title: `تحويل رصيد ${nameOf(op.from)}`,
      sub: `${money(toC(op.fromAmount))} ${code(op.fromCurrency)} ← ${money(toC(op.toAmount))} ${code(op.toCurrency)}${op.note ? ' · ' + op.note : ''}`, amt: '', cls: 'muted' };
    case 'adv_return': return { title: `إرجاع عُهدة من ${nameOf(op.from)}`, sub: op.note || '', amt: `+${money(toC(op.amount))} ${cur(op.currency)}`, cls: 'pos' };
    case 'transfer': return { title: `${nameOf(op.from)} يتحمّل عن ${nameOf(op.to)}`, sub: [`من حساب ${nameOf(op.from)} إلى حساب ${nameOf(op.to)}`, op.note].filter(Boolean).join(' · '), amt: `${money(toC(op.amount))} ${cur(op.currency)}`, cls: 'muted' };
    case 'trust_in': return { title: `أمانة من ${op.from || '—'} إلى ${op.to || '—'}`, sub: op.note || '', amt: `+${money(toC(op.amount))} ${cur(op.currency)}`, cls: 'muted' };
    case 'trust_add': {
      const tr = r.trusts[op.trustId];
      return { title: `استلام لأمانة ${tr ? tr.op.from || '—' : '—'}`, sub: op.note || '', amt: `+${money(toC(op.amount))} ${cur(tr ? tr.op.currency : op.currency)}`, cls: 'muted' };
    }
    case 'trust_out': {
      const tr = r.trusts[op.trustId];
      return { title: `دفع من أمانة ${tr ? tr.op.from || '—' : '—'}${tr && tr.op.to ? ' (' + tr.op.to + ')' : ''}`, sub: op.note || '', amt: `−${money(toC(op.amount))} ${cur(tr ? tr.op.currency : op.currency)}`, cls: 'muted' };
    }
  }
  return { title: '?', sub: '', amt: '' };
}

function settleSum() {
  const el = $('#stTotal', sheetEl);
  if (!el) return;
  let sum = 0;
  for (const i of sheetEl.querySelectorAll('input[data-sid]')) {
    const on = sheetEl.querySelector(`[data-chip="stm"][data-v="${i.dataset.sid}"]`).getAttribute('aria-pressed') === 'true';
    i.disabled = !on;
    const v = parseAmount(i.value);
    if (on && v > 0) sum += toC(v);
  }
  el.textContent = money(sum);
}

// تصفير الأرصدة (إقفال الرحلة): كل رصيد غير صفر لكل فرد بكل عملة يُطرح كما هو، بتأكيدين
// all=false: يُصفَّر «الخلاصة» فقط (الفرق بالدينار، مثل فرق التقريب)، وأرصدة العملات تبقى. all=true: كل عملة تصير صفراً
function zeroParts(all) {
  const r = compute(T()); const parts = {}; const acct = r.pot.acct;
  for (const m of T().members) {
    if (all) { for (const [c, x] of Object.entries(r.mem[m.id] || {})) if (Math.round(x.balance)) ((parts[m.id] ??= {})[c] = x.balance / 100); continue; }
    const n = r.net[m.id]; if (!n) continue;
    if (Math.round(n.v)) (parts[m.id] ??= {})[acct] = n.v / 100;
    for (const [c, v] of Object.entries(n.rest || {})) if (Math.round(v)) (parts[m.id] ??= {})[c] = v / 100;
  }
  return parts;
}
function openZero(step = 1, all = S.zeroAll || false) {
  S.zeroAll = all;
  const parts = zeroParts(all);
  if (!Object.keys(parts).length) { if (!all) return openZero(step, true); return toast('كل الأرصدة صفر'); }
  const r = compute(T());
  const cashLeft = r.used.filter((c) => r.cash[c] && Math.round(r.cash[c].trip));
  const rows = Object.entries(parts).map(([id, o]) => `<li class="row"><span class="grow">${esc(nameOf(id))}</span><span class="num">${Object.entries(o).map(([c, v]) => `<span class="${v > 0 ? 'pos' : 'neg'}">${v > 0 ? 'له' : 'عليه'} ${money(Math.abs(toC(v)))} ${cur(c)}</span>`).join('<br>')}</span></li>`).join('');
  showPanel(`<h2>تصفير الأرصدة (إقفال)</h2>
    <div class="chips"><button type="button" class="chip" data-act="zeroMode" data-v="0" aria-pressed="${!all}">الخلاصة فقط</button><button type="button" class="chip" data-act="zeroMode" data-v="1" aria-pressed="${all}">كل العملات</button></div>
    <p class="hint">${all ? 'كل رصيد بكل عملة أدناه يصير صفراً.' : 'يُصفَّر الفرق في «الخلاصة» فقط (مثل فرق التقريب)، ويُطرح من الرصيد بالدينار. أرصدة العملات الأخرى تبقى كما هي.'} «في يدي» لا يتغيّر، ويمكنك التراجع بحذف العملية.</p>
    ${cashLeft.length ? `<p class="hint neg">تنبيه: في الخزنة ما زال ${cashLeft.map((c) => `${money(r.cash[c].trip)} ${cur(c)}`).join('، ')}. صفّر الخزنة أولاً، وإلا بقي النقد بلا صاحب.</p>` : ''}
    <ul class="list">${rows}</ul>
    <label class="field">ملاحظة<input id="zNote" value="${esc($('#zNote')?.value ?? 'إقفال — سُجّل في كروستور')}" maxlength="80"></label>
    <div class="menu">${step === 1 ? '<button class="btn danger" data-act="zeroStep">تصفير الكل</button>' : '<p class="hint"><b>تأكيد أخير: تصفير كل الأرصدة أعلاه؟</b></p><button class="btn danger" data-act="doZero">تأكيد التصفير</button>'}
      <button class="btn" data-act="closeSheet">إلغاء</button></div>`);
}
// تعديل التصفير: مبلغ كل فرد بكل عملة كما صُفّر، يمكن تغييره أو إلغاؤه، والملاحظة
function openZeroEdit(editId) {
  const op = T().ops.find((o) => o.id === editId); if (!op) return;
  const rows = Object.entries(op.parts || {}).flatMap(([id, o]) => Object.entries(o).map(([c, v]) => ({ id, c, v: toC(v) })));
  showPanel(`<h2>تعديل تصفير الأرصدة</h2>
    <p class="hint">المبلغ الذي صُفّر لكل فرد. غيّره، أو اضغط الاسم لإلغائه. «له» يُطرح مما له، و«عليه» يُطرح مما عليه.</p>
    <ul class="list">${rows.map((x, i) => `<li class="row"><button type="button" class="chip grow" data-chip="zm" data-v="${i}" aria-pressed="true">${esc(nameOf(x.id))} · ${x.v > 0 ? 'له' : 'عليه'}</button>
      <input class="stamt" data-zi="${i}" data-id="${esc(x.id)}" data-c="${esc(x.c)}" data-s="${x.v > 0 ? 1 : -1}" inputmode="decimal" autocomplete="off" value="${Math.abs(x.v) / 100}"> <small>${esc(code(x.c))}</small></li>`).join('')}</ul>
    <label class="field">ملاحظة<input id="zNote" value="${esc(op.note || '')}" maxlength="80"></label>
    <div class="menu"><button class="btn primary" data-act="doZeroEdit" data-e="${esc(editId)}">حفظ التعديل</button>
      <button class="btn" data-act="closeSheet">إلغاء</button></div>`);
}
async function doZeroEdit(editId) {
  const t = T(), i = t.ops.findIndex((o) => o.id === editId); if (i < 0) return;
  const parts = {};
  for (const inp of sheetEl.querySelectorAll('input[data-zi]')) {
    const on = sheetEl.querySelector(`[data-chip="zm"][data-v="${inp.dataset.zi}"]`).getAttribute('aria-pressed') === 'true';
    const v = parseAmount(inp.value);
    if (!on || !(v > 0)) continue;
    (parts[inp.dataset.id] ??= {})[inp.dataset.c] = Number(inp.dataset.s) * v;
  }
  if (!Object.keys(parts).length) return toast('لم يبقَ مبلغ؛ احذف العملية بدل ذلك');
  t.ops[i] = { ...t.ops[i], parts, note: ($('#zNote')?.value || '').trim() };
  closeSheet(); await save(); toast('حُفظ التعديل');
}
async function doZero() {
  const parts = zeroParts(S.zeroAll || false);
  if (!Object.keys(parts).length) return closeSheet();
  const op = { id: uid(), type: 'zero', at: Date.now(), parts, note: ($('#zNote')?.value || '').trim() };
  T().ops.push(op);
  closeSheet();
  await save();
  toast(S.zeroAll ? 'صارت كل الأرصدة صفراً' : 'صارت الخلاصة صفراً', { label: 'تراجع', fn: async () => { T().ops = T().ops.filter((o) => o.id !== op.id); await save(); toast('رجعت الأرصدة كما كانت'); } });
}
async function doSettle(payerId, c, editId) {
  const t = T();
  const r = compute(withoutOp(t, editId));
  const by = (r.paid[payerId] || {})[c] || {};
  const parts = {};
  let all = true;
  for (const i of sheetEl.querySelectorAll('input[data-sid]')) {
    const id = i.dataset.sid;
    const on = sheetEl.querySelector(`[data-chip="stm"][data-v="${id}"]`).getAttribute('aria-pressed') === 'true';
    const v = parseAmount(i.value);
    if (!on || !(v > 0)) { all = false; continue; }
    const ed = editId ? t.ops.find((o) => o.id === editId) : null;
    const lim = Math.max(by[id] || 0, ed?.parts?.[id] ? toC(ed.parts[id]) : 0) + 100; // في التعديل: المبلغ القديم مقبول، وفرق تقريب حتى 1
    if (toC(v) > lim) return toast(`أكثر مما على ${nameOf(id)} (${money(by[id] || 0)})`);
    if (toC(v) < by[id]) all = false;
    parts[id] = v;
  }
  if (!Object.keys(parts).length) return toast('اختر فرداً واحداً على الأقل');
  // نصيب الدافع نفسه يُعدّ مسوّى فقط حين يُسوّى الجميع كاملاً
  const nop = { id: uid(), type: 'settle', at: Date.now(), payer: payerId, currency: c, parts, self: all && by[payerId] > 0 ? by[payerId] / 100 : 0, note: ($('#stNote')?.value || '').trim() };
  const i = editId ? t.ops.findIndex((o) => o.id === editId) : -1;
  if (i >= 0) t.ops[i] = { ...nop, id: editId, at: t.ops[i].at }; else t.ops.push(nop);
  closeSheet();
  await save();
  toast(i >= 0 ? 'حُفظ التعديل' : 'تمت التسوية');
}

// ---------- البحث والتصفية ----------
const norm = (x) => String(x || '').toLowerCase()
  .replace(/[ً-ْـ]/g, '').replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
  .replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/[,٬]/g, '');
const stripTags = (h) => String(h).replace(/<[^>]*>/g, ' ');
const zeroCurs = (op) => [...new Set(Object.values(op.parts || {}).flatMap((o) => Object.keys(o)))];
const opCurs = (op, r) => op.type === 'zero' ? zeroCurs(op) : op.type === 'exchange' || op.type === 'convert' ? [op.fromCurrency, op.toCurrency]
  : (op.type === 'trust_out' || op.type === 'trust_add') && r.trusts[op.trustId] ? [r.trusts[op.trustId].op.currency] : [op.currency];
function opText(op, r) {
  const l = opLine(op, r);
  const t = T();
  const names = t.members.filter((m) => opInvolves(t, op, m.id)).map((m) => m.name);
  const amts = [op.amount, op.fromAmount, op.toAmount, op.counted, op.common, ...Object.values(op.custom || {})]
    .filter((v) => v != null).map((v) => Math.round(Number(v)));
  return norm([TYPES[op.type], op.cat, l.title, stripTags(l.sub), op.desc, op.note, ...Object.values(op.notes || {}),
    op.from, op.to, ...names, ...opCurs(op, r).map(isoCode), ...amts, dateTime(op.at)].join(' '));
}
const DAYS = [['', 'كل الأيام'], ['0', 'اليوم'], ['1', 'أمس'], ['3', 'آخر 3 أيام'], ['7', 'آخر أسبوع']];
function inPeriod(at) {
  if (S.fDays === '') return true;
  const d0 = new Date(); d0.setHours(0, 0, 0, 0);
  const n = Number(S.fDays);
  if (n === 1) return at >= d0.getTime() - 864e5 && at < d0.getTime();
  return at >= d0.getTime() - (n ? (n - 1) : 0) * 864e5;
}
const filtersOn = () => S.filter !== 'all' || S.fCur || S.fMem || S.fCat || S.fDays !== '';
function filteredOps(r) {
  const t = T();
  const words = norm(S.q).split(/\s+/).filter(Boolean);
  return [...t.ops].sort((a, b) => b.at - a.at).filter((o) =>
    (S.filter === 'all' || o.type === S.filter)
    && (!S.fCur || opCurs(o, r).includes(S.fCur))
    && (!S.fMem || opInvolves(t, o, S.fMem))
    && (!S.fCat || (S.fCat === '-' ? o.type === 'expense' && !o.cat : o.cat === S.fCat))
    && inPeriod(o.at)
    && (!words.length || ((txt) => words.every((w) => txt.includes(w)))(opText(o, r))));
}

function viewOps() {
  const t = T();
  if (S.showDel) return viewDeleted();
  const delBtn = t.deleted.length ? `<button class="btn sm dlink" data-act="showDel">🗑 سجل المحذوفات (${t.deleted.length})</button>` : '';
  if (!t.ops.length) return `<div class="empty">لا توجد عمليات بعد.<button class="btn primary" data-act="new" data-type="expense">＋ مصروف</button></div>${delBtn}`;
  const chip = (act, k, v, on) => `<button class="chip" data-act="${act}" data-f="${esc(k)}" aria-pressed="${on}">${v}</button>`;
  const types = [['all', 'الكل'], ...Object.entries(TYPES)].filter(([k]) => k === 'all' || t.ops.some((o) => o.type === k));
  const curs = t.currencies.filter((c) => currencyUsed(t, c));
  const n = [S.filter !== 'all', S.fCur, S.fMem, S.fCat, S.fDays !== ''].filter(Boolean).length;
  const usedCats = [...new Set(t.ops.filter((o) => o.type === 'expense' && o.cat).map((o) => o.cat))];
  return `<div class="search">
      <input id="q" type="search" placeholder="🔍 بحث: وصف، ملاحظة، اسم، مبلغ..." value="${esc(S.q)}" autocomplete="off" enterkeyhint="search">
      <button class="btn ${n ? 'primary' : ''}" data-act="showF" aria-pressed="${S.showF}">تصفية${n ? ` (${n})` : ''}</button>
    </div>
    <div class="filters" ${S.showF ? '' : 'hidden'}>
      <div class="flabel">النوع</div><div class="chips wrap">${types.map(([k, v]) => chip('filter', k, v, S.filter === k)).join('')}</div>
      ${curs.length > 1 ? `<div class="flabel">العملة</div><div class="chips wrap">${chip('fCur', '', 'الكل', !S.fCur)}${curs.map((c) => chip('fCur', c, cur(c), S.fCur === c)).join('')}</div>` : ''}
      <div class="flabel">الفرد</div><div class="chips wrap">${chip('fMem', '', 'الكل', !S.fMem)}${t.members.map((m) => chip('fMem', m.id, esc(m.name), S.fMem === m.id)).join('')}</div>
      ${usedCats.length ? `<div class="flabel">التصنيف</div><div class="chips wrap">${chip('fCat', '', 'الكل', !S.fCat)}${usedCats.map((c) => chip('fCat', c, esc(c), S.fCat === c)).join('')}${chip('fCat', '-', 'بلا تصنيف', S.fCat === '-')}</div>` : ''}
      <div class="flabel">الفترة</div><div class="chips wrap">${DAYS.map(([k, v]) => chip('fDays', k, v, S.fDays === k)).join('')}</div>
      ${n ? '<button class="btn sm" data-act="clearF">مسح التصفية</button>' : ''}
    </div>
    <div id="opsList">${opsListHtml()}</div>${delBtn}`;
}

// العمليات (كما هي معروضة الآن بعد البحث والتصفية) للنسخ وPDF: كل عملية بطاقة
function opsData() {
  const t = T(), r = compute(t), ops = filteredOps(r);
  const rows = ops.map((op) => {
    const l = opLine(op, r);
    const amt = stripTags(l.amt || '').replace(/\s+/g, ' ').trim();
    return { title: l.raw ? stripTags(l.title) : l.title, info: [TYPES[op.type], l.raw ? stripTags(l.sub) : l.sub, dateTime(op.at).slice(5)].filter(Boolean).join(' · '), amt, cls: l.cls };
  });
  const tot = {};
  for (const o of ops) if (o.type === 'expense') tot[o.currency] = (tot[o.currency] || 0) + toC(o.amount);
  const f = S.q.trim() || filtersOn();
  return { rows, head: f ? `نتيجة البحث/التصفية${S.q.trim() ? ` «${S.q.trim()}»` : ''}` : 'كل العمليات', total: `${ops.length} عملية${Object.keys(tot).length ? ' · المصاريف: ' + Object.entries(tot).map(([c, v]) => `${money(v)} ${code(c)}`).join(' + ') : ''}` };
}
function opsText() {
  const d = opsData();
  const L = [`📋 العمليات — ${T().name}`, `${d.head} · حتى ${dateTime(Date.now())}`, `*${d.total}*`, '_الأحدث أولاً_', ''];
  for (const x of d.rows) L.push(waCard(x.title, x.info, x.amt, ''));
  return isoT(L.join('\n'));
}
function opsSpec() {
  const d = opsData();
  return { title: 'العمليات', sub: `${T().name} · ${dateTime(Date.now())}`, badge: d.head === 'كل العمليات' ? '' : 'بحث/تصفية', total: null, notes: [d.total],
    sections: [{ head: `${d.head} — الأحدث أولاً`, headVal: '', headColor: '', rows: d.rows.map((x) => ({ label: x.title, sub: x.info, value: x.amt || '—', color: x.cls === 'neg' ? 'neg' : x.cls === 'pos' ? 'pos' : '', bal: ' ', balLab: ' ' })) }] };
}
function opsListHtml() {
  const t = T();
  const r = compute(t);
  const ops = filteredOps(r);
  let head = '';
  if (S.q.trim() || filtersOn()) {
    const tot = {};
    for (const o of ops) if (o.type === 'expense') tot[o.currency] = (tot[o.currency] || 0) + toC(o.amount);
    const sums = Object.entries(tot).map(([c, v]) => `<b class="num">${money(v)}</b> ${cur(c)}`).join(' · ');
    head = `<div class="fsum">${ops.length} عملية${sums ? ` · المصاريف: ${sums}` : ''}</div>`;
  }
  const byCur = localStorage.getItem('opsByCur') === '1';
  head = `<div class="chips"><button class="chip" data-act="opsByCur" data-v="0" aria-pressed="${!byCur}">بالتاريخ (كل العملات)</button>
    <button class="chip" data-act="opsByCur" data-v="1" aria-pressed="${byCur}">حسب العملة</button></div>` + head;
  if (!ops.length) return head + '<div class="empty">لا نتائج.</div>';
  head += `<div class="actions three"><button class="btn" data-act="opsCopy">نسخ (واتساب)</button>
    <button class="btn" data-act="viewCard" data-id="__ops">👁️ فتح PDF</button>
    <button class="btn" data-act="savePdf" data-id="__ops">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="__ops">📤 مشاركة PDF</button></div>${imgBtn('__ops')}`;
  const item = (op) => {
    const l = opLine(op, r);
    const isOpen = S.open === op.id;
    let extra = '';
    if (isOpen && (S.confirm === 'op:' + op.id || S.confirm === 'op2:' + op.id)) {
      extra = delConfirm(op, S.confirm.startsWith('op2:'), 'askDel2', 'delOp', 'cancel');
    } else if (isOpen) {
      const tr = r.trusts[op.id];
      extra = `${trSentence(op)}<div class="opacts">
        ${op.type === 'expense' && !op.gain ? `<button class="btn" data-act="repeatOp" data-id="${esc(op.id)}">تكرار</button>` : ''}
        ${op.type === 'count' || op.gain ? '' : `<button class="btn" data-act="editOp" data-id="${esc(op.id)}">تعديل</button>`}
        ${tr ? `<button class="btn" data-act="trustOpen" data-id="${esc(op.id)}">فتح الأمانة</button>` : ''}
        ${op.type === 'count' && toC(op.counted) < toC(op.expected) ? `<button class="btn" data-act="countFix" data-id="${esc(op.id)}">سجّل الفرق مصروفاً</button>` : ''}
        ${op.type === 'count' && toC(op.counted) > toC(op.expected) ? `<button class="btn" data-act="countPlus" data-id="${esc(op.id)}">سجّل الزيادة استلاماً</button>` : ''}
        <button class="btn danger-o" data-act="askDel" data-id="${esc(op.id)}">حذف</button></div>`;
    }
    return `<li class="op ${isOpen ? 'open' : ''}">
      <button class="opmain" data-act="toggleOp" data-id="${esc(op.id)}">
        <span class="grow"><span class="ttl">${l.raw ? l.title : esc(l.title)}</span>
          <span class="sub">${[TYPES[op.type], l.raw ? l.sub : esc(l.sub), dateTime(op.at)].filter(Boolean).join(' · ')}</span></span>
        <span class="num ${l.cls}">${l.amt}</span></button>${extra}</li>`;
  };
  if (!byCur) return head + `<ul class="list ops">${ops.map(item).join('')}</ul>`;
  // حسب العملة: لكل عملة عملياتها (الأحدث أولاً)؛ صرف العملة يظهر في العملتين
  const groups = {};
  for (const op of ops) {
    const cs = op.type === 'zero' ? zeroCurs(op) : op.type === 'exchange' || op.type === 'convert' ? [op.fromCurrency, op.toCurrency] : [op.currency];
    for (const c of new Set(cs.filter(Boolean))) (groups[c] ??= []).push(op);
  }
  const order = t.currencies.filter((c) => groups[c]).concat(Object.keys(groups).filter((c) => !t.currencies.includes(c)));
  return head + order.map((c) => `<div class="st-head"><span>ب${esc(curName(c))} ${cur(c)}</span><b class="sub">${groups[c].length} عملية</b></div>
    <ul class="list ops">${groups[c].map(item).join('')}</ul>`).join('');
}

function viewPeople() {
  const t = T();
  const items = t.members.map((m) => {
    if (S.edit === 'm:' + m.id) {
      return `<li class="row"><input id="editName" class="grow" value="${esc(m.name)}" maxlength="40">
        <button class="btn primary" data-act="saveMember" data-id="${esc(m.id)}">حفظ</button>
        <button class="btn" data-act="cancel">إلغاء</button></li>`;
    }
    if (S.confirm === 'm:' + m.id || S.confirm === 'm2:' + m.id) {
      const two = S.confirm === 'm2:' + m.id;
      return `<li class="row confirm">${two ? 'تأكيد أخير: حذف' : 'حذف'} «${esc(m.name)}»؟
        <button class="btn ${two ? 'danger' : 'danger-o'}" data-act="${two ? 'delMember' : 'askDelMember2'}" data-id="${esc(m.id)}">${two ? 'تأكيد الحذف' : 'نعم، احذف'}</button>
        <button class="btn" data-act="cancel">إلغاء</button></li>`;
    }
    const used = memberUsed(t, m.id);
    const sh = m.shares !== false;
    return `<li class="row"><span class="grow" data-member="${esc(m.id)}">${esc(m.name)}${used ? '<span class="sub">له عمليات</span>' : ''}</span>
      <button class="chip" data-act="toggleShare" data-id="${esc(m.id)}" aria-pressed="${sh}">${sh ? 'ضمن «الكل»' : 'خارج «الكل»'}</button>
      <button class="btn sm" data-act="editMember" data-id="${esc(m.id)}">تعديل</button>
      ${used ? '' : `<button class="btn sm danger-o" data-act="askDelMember" data-id="${esc(m.id)}">حذف</button>`}</li>`;
  }).join('');
  return `<h2>أفراد العائلة</h2>
    <form class="row" data-form="addMember"><input id="newName" class="grow" placeholder="الاسم" maxlength="40" autocomplete="off">
      <button class="btn primary">إضافة</button></form>
    <ul class="list">${items || '<li class="empty">لا أحد بعد.</li>'}</ul>
    <p class="hint">«ضمن الكل»: يدخل في تقسيم المصاريف المشتركة حين تختار «الكل». «خارج الكل»: لا يدفع من المشترك، ويبقى له حساب شخصي واستلامات. لا يُحذف الاسم إن كانت له عمليات.</p>`;
}

function viewMore() {
  const t = T();
  const r = compute(t);
  // الرحلات
  const trips = S.trips.map((x) => {
    if (S.edit === 't:' + x.id) {
      return `<li class="row"><input id="editTrip" class="grow" value="${esc(x.name)}" maxlength="60">
        <button class="btn primary" data-act="saveTrip" data-id="${esc(x.id)}">حفظ</button>
        <button class="btn" data-act="cancel">إلغاء</button></li>`;
    }
    if (S.confirm === 't:' + x.id) {
      return `<li class="row confirm">حذف رحلة «${esc(x.name)}» وكل عملياتها؟
        <button class="btn danger" data-act="delTrip" data-id="${esc(x.id)}">نعم، احذف</button>
        <button class="btn" data-act="cancel">إلغاء</button></li>`;
    }
    const isCur = x.id === t.id;
    return `<li class="row"><span class="grow">${isCur ? '<b>' : ''}${esc(x.name)}${isCur ? '</b> <span class="sub">الحالية</span>' : ''}
      <span class="sub">${x.ops.length} عملية · ${dateTime(x.createdAt).slice(0, 10)}</span></span>
      ${isCur ? '' : `<button class="btn sm" data-act="pickTrip" data-id="${esc(x.id)}">اختيار</button>`}
      <button class="btn sm" data-act="editTrip" data-id="${esc(x.id)}">تسمية</button>
      <button class="btn sm danger-o" data-act="askDelTrip" data-id="${esc(x.id)}">حذف</button></li>`;
  }).join('');

  // العملات
  const curChips = t.currencies.map((c, i) => {
    const used = currencyUsed(t, c);
    return `<span class="chip static">${i ? `<button class="x" data-act="curUp" data-c="${esc(c)}" aria-label="تقديم ${esc(c)}">→</button> ` : ''}${cur(c)}${c !== code(c) ? ` <span class="sub">${esc(c)}</span>` : ''}${used ? '' : ` <button class="x" data-act="delCur" data-c="${esc(c)}" aria-label="حذف ${esc(c)}">✕</button>`}</span>`;
  }).join('');
  const opt = (list, v) => list.map((c) => `<option value="${esc(c)}" ${c === v ? 'selected' : ''}>${esc(code(c))}</option>`).join('');

  // التسوية
  const others = r.used.filter((c) => c !== t.baseCurrency);
  const rates = others.map((c) => `<label class="rate">1 ${cur(c)} =
    <input inputmode="decimal" data-act="rate" data-c="${esc(c)}" value="${t.rates[c] ?? ''}" placeholder="السعر"> ${cur(t.baseCurrency)}</label>`).join('');
  const st = settle(t, r);
  const stRows = t.members.map((m) => {
    const parts = Object.entries(r.mem[m.id] || {}).filter(([, x]) => x.balance)
      .map(([c, x]) => `${x.balance > 0 ? '+' : '−'}${money(Math.abs(x.balance))} ${cur(c)}`).join('<br>') || '0';
    const v = st[m.id];
    return `<tr><th data-member="${esc(m.id)}">${esc(m.name)}</th>${v == null ? '<td class="num muted">ينقص سعر</td>' : balanceCell(v)}<td class="num">${parts}</td></tr>`;
  }).join('');

  const imp = S.importData ? `<div class="confirm">الملف فيه ${S.importData.length} رحلة.
      ${S.importData.some((x) => S.trips.find((y) => y.id === x.id)) ? '<br>بعضها موجود هنا.' : ''}
      <button class="btn danger" data-act="importReplace">استبدال الموجود</button>
      <button class="btn" data-act="importCopy">إضافة كنسخة</button>
      <button class="btn" data-act="importCancel">إلغاء</button></div>` : '';

  return `<h2>الرحلات</h2><ul class="list">${trips}</ul>
    <form class="row" data-form="addTrip"><input id="newTrip" class="grow" placeholder="اسم رحلة جديدة" maxlength="60" autocomplete="off">
      <button class="btn primary">إنشاء</button></form>

    <h2>العملات</h2><div class="chips wrap">${curChips}</div>
    <form class="row" data-form="addCur"><input id="newCur" class="grow" placeholder="عملة جديدة (مثلاً: ج.م)" maxlength="8" autocomplete="off">
      <button class="btn">إضافة</button></form>
    <h2>تصنيفات المصروف</h2><div class="chips wrap">${t.cats.map((c) => `<span class="chip static">${esc(c)}${t.ops.some((o) => o.cat === c) ? '' : ` <button class="x" data-act="delCat" data-c="${esc(c)}" aria-label="حذف">✕</button>`}</span>`).join('')}</div>
    <form class="row" data-form="addCat"><input id="newCat" class="grow" placeholder="تصنيف جديد (مثلاً: ☕ قهوة)" maxlength="24" autocomplete="off">
      <button class="btn">إضافة</button></form>
    <label class="field">العملة الافتراضية للتسجيل
      <select data-act="defCur">${opt(t.currencies, t.defaultCurrency)}</select></label>
    ${crossPayouts(t, r).length || t.ops.some((o) => o._unify) ? `<h2>توحيد عملة الخصم</h2><button class="btn wide" data-act="unify">${crossPayouts(t, r).length ? `⚠️ ${crossPayouts(t, r).length} مبلغ أُخذ بعملة وخُصم بأخرى ‹` : 'تراجع عن التوحيد ‹'}</button>` : ''}
    <h2>أسعار الخزنة بـ ${cur(r.pot.acct)}</h2>
    <div class="rates">${t.currencies.filter((c) => c !== r.pot.acct && currencyUsed(t, c)).map((c) => r.pot.bought[c]
      ? `<div class="row"><span class="grow">${cur(c)} <span class="sub">سعر الشراء</span></span><b class="num">${+r.pot.rate[c].toFixed(2)}</b></div>`
      : `<label class="row"><span class="grow">${cur(c)} <span class="sub">${(t.potRates || {})[c] ? '' : 'لا سعر بعد'}</span></span>
          <input data-act="potRate" data-c="${esc(c)}" inputmode="decimal" autocomplete="off" placeholder="1 = ؟" value="${esc((t.potRates || {})[c] ?? '')}" style="width:40%"></label>`).join('')}</div>
    <p class="hint">العملات المستلمة (لا المشتراة): اكتب كم ديناراً تساوي الوحدة، فيُحسب ما يُصرف منها على الأفراد بالدينار، ويظهر «الصافي» في بطاقاتهم.</p>
    <label class="field">عملة حساب الأفراد (العملات المشتراة بها من خزنة الرحلة تُحسب عليهم بها)
      <select data-act="acctCur">${opt(t.currencies, t.acct || t.defaultCurrency)}</select></label>

    ${shown() ? `<h2>التسوية في نهاية الرحلة</h2>
    <label class="field">أحسب الحساب النهائي بـ
      <select data-act="baseCur">${opt(t.currencies, t.baseCurrency)}</select></label>
    ${rates ? `<div class="rates">${rates}</div>` : ''}
    ${t.members.length ? `<div class="scroll"><table><thead><tr><th>الاسم</th><th>المجموع ${cur(t.baseCurrency)}</th><th>الرصيد بكل عملة</th></tr></thead><tbody>${stRows}</tbody></table></div>` : ''}
    <p class="hint">اكتب سعر كل عملة عند التسليم. «+» له، «−» عليه.</p>

    <h2>النسخ إلى GitHub</h2>
    <p class="hint" id="syncStatus">${esc(syncStatusText())}</p>
    <label class="field">المستودع الخاص<input id="syncRepo" dir="ltr" value="${esc(S.sync.repo)}" autocomplete="off" autocapitalize="off"></label>
    <label class="field">المفتاح (token)<input id="syncToken" type="password" dir="ltr" autocomplete="off"
      placeholder="${S.sync.token ? 'المفتاح محفوظ — اتركه فارغاً' : 'الصق المفتاح هنا'}"></label>
    <div class="actions">
      <button class="btn primary" data-act="syncSave">حفظ</button>
      <button class="btn" data-act="syncNow" ${S.sync.token ? '' : 'disabled'}>رفع الآن</button>
      <button class="btn" data-act="syncRestore" ${S.sync.token ? '' : 'disabled'}>استرجاع من GitHub</button>
      ${S.sync.token ? '<button class="btn danger-o" data-act="syncOff">إيقاف النسخ</button>' : ''}
    </div>
    <p class="hint">بعد كل عملية تُرفع نسخة تلقائياً حين يتوفر الإنترنت. المستودع يجب أن يكون خاصاً (Private).</p>

    <h2>الحماية: إخفاء الأرصدة</h2>
    <form class="row" data-form="setPin"><input id="newPin" class="grow" type="password" inputmode="numeric" maxlength="12" autocomplete="new-password"
      placeholder="${S.lock ? 'رمز جديد (لتغييره)' : 'رمز من 4 أرقام أو أكثر'}"><button class="btn primary">حفظ</button></form>
    ${S.lock ? '<button class="btn danger-o" data-act="pinOff">إلغاء الحماية</button>' : ''}
    <p class="hint">${S.lock ? 'الحماية مفعّلة.' : 'غير مفعّلة.'} حين تُفعَّل تُخفى أرصدة الأفراد وحركاتهم والتسوية والنسخ دون أي علامة.
      للإظهار أو الإخفاء: اضغط مطوّلاً على اسم الرحلة في الأعلى ثم اكتب الرمز. تعود مخفية بعد 5 دقائق خارج البرنامج.</p>

    <h2>النسخ الاحتياطي</h2>
    <div class="actions">
      <button class="btn" data-act="exportJson">تصدير نسخة (JSON)</button>
      <button class="btn" data-act="importJson">استيراد نسخة</button>
      <button class="btn" data-act="exportCsv">تصدير CSV</button>
    </div>${imp}` : ''}
    <input type="file" id="fileIn" accept=".json,application/json" hidden>
    <p class="hint">البيانات محفوظة في هذا الهاتف فقط. صدّر نسخة كل يوم أو يومين وأرسلها لنفسك.</p>
    <p class="hint center">الإصدار <span id="ver">${esc(S.version || '—')}</span></p>`;
}

// ---------- النماذج ----------
function chips(group, list, pressed, multi = false) {
  return list.map(([v, label]) => `<button type="button" class="chip" data-chip="${group}" data-v="${esc(v)}"
    ${multi ? '' : 'role="radio"'} aria-pressed="${pressed(v)}">${esc(label)}</button>`).join('');
}

// آخر 3 مصاريف مختلفة (بالوصف والعملة) لتكرارها بضغطة
function recentChips() {
  const seen = new Set(), list = [];
  for (const o of [...T().ops].filter((x) => x.type === 'expense').sort((a, b) => b.at - a.at)) {
    const k = (o.desc || o.cat || '') + '|' + o.currency;
    if (seen.has(k)) continue;
    seen.add(k); list.push(o);
    if (list.length === 3) break;
  }
  if (!list.length) return '';
  return `<div class="field">تكرار<div class="chips scroll">${list.map((o) => `<button type="button" class="chip" data-act="repeat" data-id="${esc(o.id)}">↻ ${esc(o.desc || o.cat || 'مصروف')} ${money(toC(o.amount))} ${cur(o.currency)}</button>`).join('')}</div></div>`;
}

// الزائد في الجرد يُسجَّل على «الكل»: مصروف سالب (ربح) يزيد النقد ويُقسم على الجميع لصالحهم
const countPlus = (o) => {
  const d = toC(o.counted) - toC(o.expected);
  showPanel(`<h2>تسجيل الزيادة على الكل</h2>
    <div class="mc-sum">زائد ${money(d)} ${cur(o.currency)}</div>
    <p class="hint">يزيد «في يدي» بهذا المبلغ فيطابق ما عددته، ويُقسم على «الكل» بالتساوي لصالحهم (عكس المصروف).</p>
    <div class="bar"><button class="btn primary" data-act="countPlusDo" data-id="${esc(o.id)}">تسجيل</button>
    <button class="btn" data-act="closeSheet">إلغاء</button></div>`);
};
async function countPlusDo(id) {
  const t = T(), o = t.ops.find((x) => x.id === id);
  if (!o) return;
  const d = toC(o.counted) - toC(o.expected);
  if (!(d > 0)) return toast('لا زيادة');
  t.ops.push({ id: uid(), type: 'expense', at: Date.now(), amount: -d / 100, currency: o.currency, desc: 'فرق جرد (زائد)', mode: 'all', ids: sharers(t), gain: true, note: '' });
  closeSheet(); await save(); toast('سُجّلت الزيادة على الكل');
}
function openSheet(type, op = null, extra = {}) {
  const t = T();
  // extra.copy: «تكرار» — النموذج مملوء من op لكنه عملية جديدة
  const isEdit = !!op && !extra.copy;
  S.sheet = { type, op: isEdit ? op : null, tpl: extra.copy ? op : null, openedAt: Date.now() };
  const c0 = op ? (op.currency || op.fromCurrency) : (extra.currency || t.last[type] || t.defaultCurrency);
  const curs = t.currencies.map((c) => [c, code(c)]); // العلم والرمز على زر العملة
  const amt = (id, v, label = 'المبلغ') => `<label class="field">${label}
    <input id="${id}" class="amount" inputmode="decimal" autocomplete="off" value="${v ?? ''}" placeholder="0"></label>`;
  const curRow = (g, v) => `<div class="chips wrap" role="radiogroup">${chips(g, curs, (c) => c === v)}</div>`;
  const people = t.members.map((m) => [m.id, m.name]);
  const target = () => {
    const all = !op || op.mode === 'all' || op.mode === 'later';
    return `<div class="field" id="targetBox">على من<div class="chips wrap">
      <button type="button" class="chip" data-chip="all" aria-pressed="${all}">${esc(allLabel())}</button>
      ${chips('tg', people, (id) => !all && op.ids.includes(id), true)}</div></div>`;
  };
  let body = '';
  const needMembers = (['expense', 'receipt', 'exchange', 'payout', 'adv_return', 'convert'].includes(type) && !t.members.length) || (type === 'transfer' && t.members.length < 2);

  if (needMembers) {
    body = `<div class="empty">${type === 'transfer' ? 'يلزم فردان على الأقل.' : 'أضف أفراد العائلة أولاً.'}</div>`;
  } else if (type === 'expense') {
    body = `${amt('fAmount', op?.amount ?? extra.amount)}${curRow('cur', c0)}
      <label class="field">الوصف<input id="fDesc" value="${esc(op?.desc ?? extra.desc)}" maxlength="80" placeholder="مثلاً: غداء، تاكسي، فندق"></label>
      <div class="field">التصنيف <span class="sub">(اختياري)</span><div class="chips wrap" role="radiogroup">
        ${chips('cat', [...t.cats, ...(op?.cat && !t.cats.includes(op.cat) ? [op.cat] : [])].map((c) => [c, esc(c)]), (v) => v === (op ? op.cat || '' : extra.cat || ''))}</div></div>
      <div class="field">التقسيم<div class="chips wrap" role="radiogroup">
        ${chips('split', [['eq', 'بالتساوي'], ['custom', 'مبالغ مختلفة'], ['later', 'لاحقاً']],
          (v) => v === (op ? (op.mode === 'later' ? 'later' : op.custom || op.common ? 'custom' : 'eq') : extra.split || 'eq'))}</div></div>
      ${target()}
      <div id="customBox"></div>
      <div class="field">دُفع من<div class="chips wrap" role="radiogroup">
        ${chips('paid', [['', 'نقود الرحلة'], ...people.map(([id, n]) => [id, 'جيب ' + n]),
          ...people.filter(([id]) => op?.fromAdv === id || Object.values(compute(t).adv[id] || {}).some((v) => v > 0)).map(([id, n]) => ['adv:' + id, 'عُهدة ' + n])],
          (v) => (op?.fromAdv ? 'adv:' + op.fromAdv : op?.paidBy || '') === v)}</div></div>`;
  } else if (type === 'receipt') {
    body = `${amt('fAmount', op?.amount ?? extra.amount)}${curRow('cur', c0)}
      <div class="field">ممّن<div class="chips wrap" role="radiogroup">${chips('from', people, (id) => op ? op.from === id : extra.member === id)}</div></div>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note ?? extra.note)}" maxlength="80"></label>`;
  } else if (type === 'exchange') {
    const to0 = op ? op.toCurrency : (t.last.exchangeTo || t.baseCurrency);
    body = `${amt('fFrom', op?.fromAmount, 'دفعتُ')}${curRow('cur', c0)}
      ${amt('fTo', op?.toAmount, 'وأخذتُ')}${curRow('cur2', to0)}
      <p class="hint" id="rateHint"></p>
      <p class="hint">«الكل»: تحويل داخل خزنة الرحلة، لا يمسّ أرصدة الأفراد؛ وما يُصرف من الخزنة يُحسب عليهم بـ ${esc(code(t.acct || t.defaultCurrency))} بسعرها. اختر شخصاً فقط إن كان المال له.</p>
      <div class="field">التقسيم<div class="chips wrap" role="radiogroup">
        ${chips('exsplit', [['eq', 'بالتساوي'], ['custom', 'مبالغ مختلفة']], (v) => v === (op?.exCustom ? 'custom' : 'eq'))}</div></div>
      ${target()}
      <div id="exBox"></div>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note)}" maxlength="80"></label>`;
  } else if (type === 'payout') {
    body = `${amt('fAmount', op?.amount)}${curRow('cur', c0)}
      <div class="field">لمن<div class="chips wrap" role="radiogroup">${chips('to', people, (id) => op ? op.to === id : false)}</div></div>
      <div class="field">الغرض<div class="chips wrap" role="radiogroup">${chips('purpose', [['personal', 'لمصاريفه الشخصية (من رصيده)'], ['advance', 'عُهدة يصرفها على الرحلة']],
        (v) => v === (op?.purpose || 'personal'))}</div></div>
      <div id="dedBox"></div>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note)}" maxlength="80"></label>`;
  } else if (type === 'convert') {
    const f0 = op ? op.fromCurrency : (extra.currency || t.acct || t.defaultCurrency);
    const t0 = op ? op.toCurrency : (t.last.convertTo || t.currencies.find((c) => c !== f0));
    body = `<div class="field">رصيد من<div class="chips wrap" role="radiogroup">${chips('from', people, (id) => op ? op.from === id : false)}</div></div>
      ${amt('fFrom', op?.fromAmount, 'يُخصم من رصيده')}${curRow('cur', f0)}
      ${amt('fTo', op?.toAmount, 'ويُضاف إلى رصيده')}${curRow('cur2', t0)}
      <p class="hint" id="rateHint"></p><p class="hint" id="cvHint"></p>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note)}" maxlength="80"></label>
      <p class="hint">يتحوّل رصيده من عملة إلى أخرى بالسعر الذي تكتبه. «في يدي» لا يتغيّر؛ يأخذ المبلغ لاحقاً بـ«دفع لفرد».</p>`;
  } else if (type === 'adv_return') {
    body = `${amt('fAmount', op?.amount ?? extra.amount)}${curRow('cur', op?.currency || extra.currency || c0)}
      <div class="field">من<div class="chips wrap" role="radiogroup">${chips('from', people, (id) => op ? op.from === id : false)}</div></div>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note)}" maxlength="80"></label>`;
  } else if (type === 'transfer') {
    body = `${amt('fAmount', op?.amount)}${curRow('cur', c0)}
      <div class="field">من حساب <span class="neg">— يتحمّل المبلغ (يُكتب عليه)</span><div class="chips wrap" role="radiogroup">${chips('from', people, (id) => op ? op.from === id : false)}</div></div>
      <div class="field">إلى حساب <span class="pos">— يُرفع عنه المبلغ (يُكتب له)</span><div class="chips wrap" role="radiogroup">${chips('to', people, (id) => op ? op.to === id : false)}</div></div>
      <div id="trHint" class="trhint"></div>
      <p class="hint">النقد في يدك لا يتغيّر؛ ينتقل المبلغ من رصيد الأول إلى رصيد الثاني.</p>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note)}" maxlength="80"></label>`;
  } else if (type === 'trust_in') {
    body = `${amt('fAmount', op?.amount)}${curRow('cur', c0)}
      <label class="field">من<input id="fFrom" value="${esc(op?.from)}" maxlength="40" placeholder="صاحب الأمانة"></label>
      <label class="field">إلى<input id="fTo" value="${esc(op?.to)}" maxlength="40" placeholder="من سأسلّمها له"></label>
      <label class="field">ملاحظة<input id="fNote" value="${esc(op?.note)}" maxlength="80"></label>`;
  } else if (type === 'trust_out' || type === 'trust_add') {
    const r = compute(t);
    const trustId = op ? op.trustId : extra.trustId;
    const tr = r.trusts[trustId];
    if (!tr) { toast('الأمانة غير موجودة'); S.sheet = null; return; }
    const add = type === 'trust_add';
    const left = tr.remaining + (op ? (add ? -1 : 1) * toC(op.amount) : 0); // الباقي بدون هذه العملية
    S.sheet.max = left; S.sheet.trustId = trustId;
    body = `<p class="hint">أمانة من <b>${esc(tr.op.from || '—')}</b> إلى <b>${esc(tr.op.to || '—')}</b> — الباقي ${money(left)} ${cur(tr.op.currency)}</p>
      ${amt('fAmount', op ? op.amount : '', add ? `المبلغ الذي استلمته لها (${esc(code(tr.op.currency))})` : `المبلغ الذي دفعته منها (${esc(code(tr.op.currency))})`)}
      <p class="hint">${add ? '＋ يدخل يدك ويزيد باقي الأمانة.' : '− يخرج من يدك وينقص باقي الأمانة.'}</p>
      <label class="field">${add ? 'ملاحظة' : 'لمن دُفعت؟ (ملاحظة)'}<input id="fNote" value="${esc(op?.note)}" maxlength="80" placeholder="${add ? '' : 'مثلاً: فلان، أو سلّمتها لصاحبها'}"></label>`;
  }

  sheetEl.innerHTML = `<form class="panel" data-form="sheet" novalidate>
    <h2>${isEdit ? 'تعديل ' : extra.copy ? 'تكرار ' : ''}${TYPES[type]}</h2>
    ${type === 'expense' && !op && !needMembers ? recentChips() : ''}
    ${body}
    ${needMembers ? '' : `<label class="field">التاريخ والوقت
      <input id="fAt" type="datetime-local" step="60" value="${localInput(isEdit ? op.at : Date.now())}"></label>`}
    <p class="err" id="fErr" role="alert"></p>
    <div class="bar">
      ${needMembers ? `<button type="button" class="btn primary" data-act="goPeople">إضافة الأفراد</button>`
        : '<button class="btn primary">حفظ</button>'}
      <button type="button" class="btn" data-act="closeSheet">إلغاء</button>
    </div></form>`;
  sheetEl.hidden = false;
  document.body.classList.add('noscroll');
  if (!history.state || !history.state.sheet) history.pushState({ sheet: 1 }, '');
  if (extra.member && !op) {
    const pick = (g) => sheetEl.querySelector(`[data-chip="${g}"][data-v="${extra.member}"]`);
    if (type === 'expense' && pick('tg')) {
      sheetEl.querySelector('[data-chip="all"]').setAttribute('aria-pressed', 'false');
      pick('tg').setAttribute('aria-pressed', 'true');
    }
    if (['receipt', 'transfer', 'adv_return', 'convert'].includes(type) && pick('from')) pick('from').setAttribute('aria-pressed', 'true');
    if (type === 'payout' && pick('to')) pick('to').setAttribute('aria-pressed', 'true');
  }
  updateRateHint();
  renderDeduct(); trHint(); cvSuggest();
  cvHint();
  renderCustom();
  renderExCustom();
  const first = $('.amount', sheetEl);
  if (first && !op) setTimeout(() => first.focus(), 50);
}

function closeSheet(fromPop = false) {
  if (sheetEl.hidden) return;
  sheetEl.hidden = true;
  sheetEl.innerHTML = '';
  S.sheet = null;
  document.body.classList.remove('noscroll');
  if (!fromPop && history.state && history.state.sheet) history.back();
}

const pressedVals = (g) => [...sheetEl.querySelectorAll(`[data-chip="${g}"][aria-pressed="true"]`)].map((b) => b.dataset.v);

function updateRateHint() {
  const h = $('#rateHint', sheetEl);
  if (!h) return;
  const f = parseAmount($('#fFrom', sheetEl).value), to = parseAmount($('#fTo', sheetEl).value);
  const [a] = pressedVals('cur'), [b] = pressedVals('cur2');
  // صرف العملة: المبلغ المأخوذ يُقترح رمادياً بسعر الخزنة (لا يُكتب مكان ما عددته فعلاً)
  const toEl = $('#fTo', sheetEl);
  if (S.sheet?.type === 'exchange' && toEl) { const sg = a && b && a !== b && f > 0 ? suggestDeduct(f, a, b) : ''; toEl.placeholder = sg ? `≈ ${money(toC(sg))} بسعر الخزنة` : '0'; }
  if (!(f > 0 && to > 0)) { h.textContent = ''; return; }
  h.textContent = to >= f ? `السعر: 1 ${code(a)} = ${+(to / f).toFixed(4)} ${code(b)}` : `السعر: 1 ${code(b)} = ${+(f / to).toFixed(4)} ${code(a)}`;
}

// «دفع لفرد»: من أي رصيد يُخصم؟ بنفس العملة، أو بعملة أخرى بمبلغ تكتبه (مقترح بسعر الشراء)
function suggestDeduct(amount, c, dc) {
  const r = compute(T());
  const rate = r.pot.rate, acct = r.pot.acct;
  if (!(amount > 0)) return '';
  let v = null;
  if (dc === acct && rate[c]) v = amount * rate[c];
  else if (c === acct && rate[dc]) v = amount / rate[dc];
  else if (rate[c] && rate[dc]) v = (amount * rate[c]) / rate[dc];
  return v == null ? '' : String(Math.round(v));
}
// «أخذ نقد» يُخصم من عملة أخرى (بمبلغ مكتوب، أو القديم بسعر الشراء)
function crossPayouts(t, r) {
  return t.ops.filter((o) => o.type === 'payout' && o.purpose !== 'advance' && ((o.dCur && o.dCur !== o.currency) || (!o.dCur && !o.dv && r.pot.bought[o.currency])));
}
function openUnify() {
  const t = T(), r = compute(t), list = crossPayouts(t, r).sort((a, b) => b.at - a.at);
  const undo = t.ops.filter((o) => o._unify);
  showPanel(`<h2>توحيد عملة الخصم</h2>
    <p class="hint">هذه مبالغ أُعطيت نقداً بعملة وخُصمت من الرصيد بعملة أخرى. بالتوحيد يُخصم كل مبلغ من رصيد الفرد بنفس عملته، ويبقى نقدك كما هو. التحويل بين العملات يكون في الأخير بـ «تحويل رصيد».</p>
    ${list.length ? `<ul class="list">${list.map((o) => `<li class="st"><div class="grow"><div class="st-title">${esc(nameOf(o.to))}: أخذ ${money(toC(o.amount))} ${esc(code(o.currency))} نقداً</div>
      <div class="sub">${dateTime(o.at).slice(5)} · خُصم الآن من رصيده ${o.dCur ? `${money(toC(o.dAmount))} ${esc(code(o.dCur))}` : `بـ${esc(code(r.pot.acct))} بسعر الشراء`} ← يصير ${money(toC(o.amount))} ${esc(code(o.currency))}${o.note ? ' · ' + esc(o.note) : ''}</div></div></li>`).join('')}</ul>
      <button class="btn primary wide" data-act="doUnify">توحيد (${list.length})</button>` : '<p class="hint">لا توجد عمليات مختلطة. ✓</p>'}
    ${undo.length ? `<button class="btn wide" data-act="undoUnify">تراجع عن التوحيد (${undo.length})</button>` : ''}
    <button class="btn" data-act="closeSheet">إغلاق</button>`);
}
async function doUnify(back) {
  const t = T(), r = compute(t);
  if (back) {
    for (const o of t.ops) if (o._unify) { Object.assign(o, o._unify); delete o._unify; }
  } else {
    for (const o of crossPayouts(t, r)) { o._unify = { dCur: o.dCur ?? null, dAmount: o.dAmount ?? null, dv: o.dv ?? null }; o.dCur = null; o.dAmount = null; o.dv = 2; }
  }
  closeSheet(); await save(); toast(back ? 'رجعت العمليات كما كانت' : 'وُحّدت عملة الخصم');
}
function renderDeduct() {
  const box = $('#dedBox', sheetEl);
  if (!box) return;
  const [mid] = pressedVals('to'), [purpose] = pressedVals('purpose'), [c] = pressedVals('cur');
  if (!mid || purpose === 'advance' || !c) { box.innerHTML = ''; return; }
  const bal = compute(T()).mem[mid] || {};
  const balTxt = Object.entries(bal).filter(([, x]) => x.balance).map(([k, x]) => `${x.balance > 0 ? 'له' : 'عليه'} ${money(Math.abs(x.balance))} ${code(k)}`).join('، ') || 'صفر';
  box.innerHTML = `<p class="hint">يُخصم من رصيده بنفس العملة (${esc(code(c))}). رصيده: ${esc(balTxt)}<br>التحويل بين العملات يكون في الأخير بـ «تحويل رصيد».</p>`;
}
// تحويل رصيد: المبلغ المضاف يُقترح بسعر الخزنة؛ ما كُتب بيدك لزوج عملات لا ينتقل إلى زوج آخر
function cvSuggest(force) {
  if (S.sheet?.type !== 'convert') return;
  const to = $('#fTo', sheetEl), fr = $('#fFrom', sheetEl);
  if (!to || !fr) return;
  const [a] = pressedVals('cur'), [b] = pressedVals('cur2');
  const pair = `${a}>${b}`;
  if (!to.dataset.pair) { to.dataset.pair = pair; if (to.value) to.dataset.touched = '1'; } // عند فتح عملية محفوظة: مبلغها كما هو
  if (to.dataset.pair !== pair) { to.dataset.pair = pair; delete to.dataset.touched; force = true; }
  if (to.dataset.touched && !force) return;
  to.value = a && b && a !== b ? suggestDeduct(parseAmount(fr.value), a, b) : '';
}
function cvHint() {
  const h = $('#cvHint', sheetEl);
  if (!h) return;
  const [mid] = pressedVals('from'), [c] = pressedVals('cur');
  const x = mid && c ? (compute(T()).mem[mid] || {})[c] : null;
  h.textContent = mid && c ? `رصيده بـ ${code(c)}: ${x && x.balance ? (x.balance > 0 ? 'له ' : 'عليه ') + money(Math.abs(x.balance)) : 'صفر'}` : '';
}

// النقل بين حسابين: جملة واضحة بمن ينقص ومن يزيد، ورصيد كل منهما قبل وبعد
function trHint() {
  const el = $('#trHint', sheetEl);
  if (!el || S.sheet?.type !== 'transfer') return;
  const [from] = pressedVals('from'), [to] = pressedVals('to'), [c] = pressedVals('cur');
  const a = toC(parseAmount($('#fAmount', sheetEl)?.value || '') || 0);
  if (!from || !to || !c || !a) { el.innerHTML = ''; return; }
  if (from === to) { el.innerHTML = '<span class="neg">اختر حسابين مختلفين</span>'; return; }
  const r = compute(T());
  const op = S.sheet.op; // عند التعديل: نُرجع أثر النقل القديم أولاً
  const bal0 = (id) => {
    let v = (r.mem[id]?.[c]?.balance) || 0;
    if (op && op.currency === c) { if (op.from === id) v += toC(op.amount); if (op.to === id) v -= toC(op.amount); }
    return v;
  };
  const w = (v) => (v > 0 ? 'له ' + money(v) : v < 0 ? 'عليه ' + money(-v) : 'صفر');
  const line = (id, d) => `<div><b>${esc(nameOf(id))}</b>: ${w(bal0(id))} ← <b class="${d < 0 ? 'neg' : 'pos'}">${w(bal0(id) + d)}</b> ${esc(code(c))}</div>`;
  el.innerHTML = `<div><b class="neg">${esc(nameOf(from))}</b> يتحمّل <bdi>${money(a)} ${esc(code(c))}</bdi> عن <b class="pos">${esc(nameOf(to))}</b></div>
    <div class="sub">بعد الحفظ:</div>${line(from, -a)}${line(to, a)}`;
}
function readTarget() {
  const allOn = sheetEl.querySelector('[data-chip="all"]').getAttribute('aria-pressed') === 'true';
  const ids = allOn ? sharers(T()) : pressedVals('tg');
  return { mode: allOn ? 'all' : ids.length === 1 ? 'one' : 'group', ids };
}

function submitSheet() {
  const t = T();
  const { type, op } = S.sheet;
  const err = (m) => { $('#fErr', sheetEl).textContent = m; };
  const val = (id) => ($('#' + id, sheetEl)?.value || '').trim();
  if (type === 'count') return submitCount();
  let data;

  if (type === 'convert') {
    const fromAmount = parseAmount(val('fFrom')), toAmount = parseAmount(val('fTo'));
    const [fromCurrency] = pressedVals('cur'), [toCurrency] = pressedVals('cur2'), [from] = pressedVals('from');
    if (!from) return err('اختر الفرد');
    if (!(fromAmount > 0) || !(toAmount > 0)) return err('اكتب المبلغين');
    if (fromCurrency === toCurrency) return err('اختر عملتين مختلفتين');
    data = { from, fromAmount, fromCurrency, toAmount, toCurrency, note: val('fNote') };
    t.last.convertTo = toCurrency;
  } else if (type === 'exchange') {
    const fromAmount = parseAmount(val('fFrom')), toAmount = parseAmount(val('fTo'));
    const [fromCurrency] = pressedVals('cur'), [toCurrency] = pressedVals('cur2');
    if (!(fromAmount > 0) || !(toAmount > 0)) return err('اكتب المبلغين');
    if (fromCurrency === toCurrency) return err('اختر عملتين مختلفتين');
    let tg;
    if (pressedVals('exsplit')[0] === 'custom') {
      const exCustom = {};
      let sum = 0;
      for (const inp of sheetEl.querySelectorAll('#exBox input[data-xid]')) {
        const v = inp.value.trim() ? parseAmount(inp.value) : 0;
        if (!(v >= 0)) return err('مبلغ غير صحيح: ' + nameOf(inp.dataset.xid));
        if (v > 0) { exCustom[inp.dataset.xid] = v; sum += toC(v); }
      }
      if (sum !== toC(fromAmount)) return err(`مجموع المبالغ ${money(sum)} لا يساوي المدفوع ${money(toC(fromAmount))}`);
      tg = { mode: 'some', ids: Object.keys(exCustom), exCustom };
    } else {
      tg = { ...readTarget(), exCustom: null };
      if (!tg.ids.length) return err('اختر لمن هذا الصرف');
    }
    data = { fromAmount, fromCurrency, toAmount, toCurrency, ...tg, note: val('fNote') };
    t.last.exchange = fromCurrency;
    t.last.exchangeTo = toCurrency;
  } else {
    const amount = parseAmount(val('fAmount'));
    if (!(amount > 0)) return err('اكتب المبلغ');
    if (type === 'trust_out' || type === 'trust_add') {
      if (type === 'trust_out' && toC(amount) > S.sheet.max) return err(`أكثر من الباقي (${money(S.sheet.max)})`);
      if (type === 'trust_add' && S.sheet.max + toC(amount) < 0) return err('سُلّم من الأمانة أكثر من هذا؛ عدّل التسليمات أولاً');
      const tr = t.ops.find((o) => o.id === S.sheet.trustId);
      data = { amount, trustId: S.sheet.trustId, currency: tr.currency, note: val('fNote') };
    } else {
      const [currency] = pressedVals('cur');
      if (!currency) return err('اختر العملة');
      t.last[type] = currency;
      if (type === 'expense') {
        const [paidSel = ''] = pressedVals('paid');
        const fromAdv = paidSel.startsWith('adv:') ? paidSel.slice(4) : '';
        const paidBy = fromAdv ? '' : paidSel;
        if (fromAdv) {
          const have = (compute(t).adv[fromAdv] || {})[currency] || 0;
          const mine = op && op.fromAdv === fromAdv && op.currency === currency ? toC(op.amount) : 0;
          if (toC(amount) > have + mine) return err(`عُهدة ${nameOf(fromAdv)} بـ ${code(currency)} لا تكفي (الباقي ${money(have + mine)})`);
        }
        const [split] = pressedVals('split');
        const [cat = ''] = pressedVals('cat');
        data = { amount, currency, desc: val('fDesc'), cat, paidBy, fromAdv, custom: null };
        if (split === 'later') {
          Object.assign(data, { mode: 'later', ids: [] });
        } else {
          if (split === 'custom') {
            const custom = {};
            let sum = 0, common = 0;
            for (const inp of sheetEl.querySelectorAll('#customBox input[data-cid]')) {
              const v = inp.value.trim() ? parseAmount(inp.value) : 0;
              if (!(v >= 0)) return err('مبلغ غير صحيح: ' + (inp.dataset.cid === '__common' ? 'المشترك' : nameOf(inp.dataset.cid)));
              if (!(v > 0)) continue;
              sum += toC(v);
              if (inp.dataset.cid === '__common') common = v; else custom[inp.dataset.cid] = v;
            }
            if (sum !== toC(amount)) return err(`مجموع المبالغ ${money(sum)} لا يساوي المبلغ ${money(toC(amount))}`);
            if (common && !sharers(t).length) return err('لا أحد ضمن «الكل»');
            const notes = {};
            for (const n of sheetEl.querySelectorAll('#customBox input[data-nid]')) {
              const id = n.dataset.nid, v = n.value.trim();
              if (v && (id === '__common' ? common : custom[id])) notes[id] = v;
            }
            Object.assign(data, { mode: 'custom', custom, common, notes, ids: Object.keys(custom) });
          } else {
            const tg = readTarget();
            if (!tg.ids.length) return err('اختر على من');
            Object.assign(data, tg, { common: 0 });
          }
        }
      } else if (type === 'receipt') {
        const [from] = pressedVals('from');
        if (!from) return err('اختر ممّن استلمت');
        data = { amount, currency, from, note: val('fNote') };
      } else if (type === 'payout') {
        const [to] = pressedVals('to'), [purpose] = pressedVals('purpose');
        if (!to) return err('اختر لمن');
        data = { amount, currency, to, purpose, note: val('fNote'), dv: 2, dCur: null, dAmount: null };
      } else if (type === 'adv_return') {
        const [from] = pressedVals('from');
        if (!from) return err('اختر من أرجعها');
        const have = (compute(t).adv[from] || {})[currency] || 0;
        const mine = op && op.from === from && op.currency === currency ? toC(op.amount) : 0;
        if (toC(amount) > have + mine) return err(`أكثر من عُهدته بـ ${code(currency)} (الباقي ${money(have + mine)})`);
        data = { amount, currency, from, note: val('fNote') };
      } else if (type === 'transfer') {
        const [from] = pressedVals('from'), [to] = pressedVals('to');
        if (!from || !to) return err('اختر الحسابين');
        if (from === to) return err('اختر شخصين مختلفين');
        data = { amount, currency, from, to, note: val('fNote') };
      } else if (type === 'trust_in') {
        data = { amount, currency, from: val('fFrom'), to: val('fTo'), note: val('fNote') };
      }
    }
  }

  // التاريخ: إن لم يُغيَّر يبقى كما هو (الجديد يأخذ وقت الحفظ)
  const atIn = fromLocalInput(val('fAt'));
  const atOrig = op ? op.at : S.sheet.openedAt;
  let at = op ? op.at : Date.now();
  if (!Number.isNaN(atIn) && localInput(atOrig) !== val('fAt')) at = atIn;
  if (op) Object.assign(op, data, { at });
  else t.ops.push({ id: uid(), type, at, ...data });
  closeSheet();
  S.open = null;
  save().then(() => toast(op ? 'عُدِّلت' : 'حُفظت'));
}

sheetEl.addEventListener('click', (e) => {
  if (e.target === sheetEl) return closeSheet();
  const chip = e.target.closest('[data-chip]');
  if (chip) {
    const g = chip.dataset.chip;
    if (g === 'tg') {
      chip.setAttribute('aria-pressed', chip.getAttribute('aria-pressed') !== 'true');
      const any = pressedVals('tg').length > 0;
      sheetEl.querySelector('[data-chip="all"]').setAttribute('aria-pressed', !any);
    } else if (g === 'all') {
      chip.setAttribute('aria-pressed', 'true');
      sheetEl.querySelectorAll('[data-chip="tg"]').forEach((b) => b.setAttribute('aria-pressed', 'false'));
    } else if (g === 'zm') {
      chip.setAttribute('aria-pressed', chip.getAttribute('aria-pressed') !== 'true');
      return;
    } else if (g === 'stm') {
      chip.setAttribute('aria-pressed', chip.getAttribute('aria-pressed') !== 'true');
      settleSum();
      return;
    } else if (g === 'cat' && chip.getAttribute('aria-pressed') === 'true') {
      chip.setAttribute('aria-pressed', 'false'); // التصنيف اختياري: الضغط ثانية يلغيه
    } else {
      sheetEl.querySelectorAll(`[data-chip="${g}"]`).forEach((b) => b.setAttribute('aria-pressed', b === chip));
    }
    updateRateHint(); trHint();
    if (g === 'split' || g === 'tg' || g === 'all') renderCustom();
    if (g === 'exsplit') renderExCustom();
    if (['to', 'purpose', 'cur', 'dcur'].includes(g)) renderDeduct();
    if (['from', 'cur'].includes(g)) cvHint();
    if (g === 'cur2') exHint();
    if (g === 'cur' || g === 'cur2') cvSuggest();
    return;
  }
  const b = e.target.closest('[data-act]');
  if (!b) return;
  if (b.dataset.act === 'closeSheet') closeSheet();
  if (b.dataset.act === 'goPeople') { closeSheet(); S.tab = 'people'; render(); }
  const mid = b.dataset.id;
  if (b.dataset.act === 'mStmt') openStatement(mid);
  if (b.dataset.act === 'repeat') { const o = T().ops.find((x) => x.id === mid); if (o) openSheet('expense', o, { copy: true }); }
  if (b.dataset.act === 'doSettle') doSettle(mid, b.dataset.c, b.dataset.e || '');
  if (b.dataset.act === 'zeroStep') openZero(2);
  if (b.dataset.act === 'doZeroEdit') doZeroEdit(b.dataset.e);
  if (b.dataset.act === 'recItems') openRecItems(mid, b.dataset.w, b.dataset.c, b.dataset.back);
  if (b.dataset.act === 'recBack') { const bk = b.dataset.back; if (bk === '__stmt') openStatement(mid); else openSimple(mid, bk); }
  if (b.dataset.act === 'zeroMode') openZero(1, b.dataset.v === '1');
  if (b.dataset.act === 'doZero') doZero();
  if (b.dataset.act === 'doUnify') doUnify(false);
  if (b.dataset.act === 'undoUnify') doUnify(true);
  if (b.dataset.act === 'deliver') openSheet('trust_out', null, { trustId: mid });
  if (b.dataset.act === 'opOpen') openOp(mid);
  if (b.dataset.act === 'opEdit') { const o = T().ops.find((x) => x.id === mid); if (o) { if (o.type === 'settle') openSettle(o.payer, o.currency, o.id); else if (o.type === 'zero') openZeroEdit(o.id); else openSheet(o.type, o); } }
  if (b.dataset.act === 'opDel1') openOp(mid, 1);
  if (b.dataset.act === 'opDel2') openOp(mid, 2);
  if (b.dataset.act === 'opBack') openOp(mid);
  if (b.dataset.act === 'opDelDo') { closeSheet(); deleteOp(mid); }
  if (b.dataset.act === 'trustOpen') openTrust(mid);
  if (b.dataset.act === 'simple') openSimple(mid, b.dataset.c);
  if (b.dataset.act === 'simpleItems') openSimpleItems(mid, b.dataset.c, b.dataset.f);
  if (b.dataset.act === 'shareImg') shareImage(mid, b.dataset.c);
  if (b.dataset.act === 'sharePdf') sharePdf(mid, b.dataset.c);
  if (b.dataset.act === 'savePdf') savePdf(mid, b.dataset.c);
  if (b.dataset.act === 'costCopy') copyText(costText(b.dataset.c)).then((ok) => toast(ok ? 'نُسخت تكلفة الرحلة' : 'تعذّر النسخ'));
  if (b.dataset.act === 'trustCopy') copyText(trustText(b.dataset.c)).then((ok) => toast(ok ? 'نُسخت حركة الأمانة' : 'تعذّر النسخ'));
  if (b.dataset.act === 'cashCopy') copyText(cashText(b.dataset.c)).then((ok) => toast(ok ? 'نُسخت حركة الخزنة' : 'تعذّر النسخ'));
  if (b.dataset.act === 'viewCard') openPdf(mid, b.dataset.c);
  if (b.dataset.act === 'zoomCard') b.classList.toggle('big');
  if (b.dataset.act === 'origItems') openOrigItems(mid, b.dataset.c, b.dataset.f);
  if (b.dataset.act === 'origCopy') copyText(origText(mid)).then((ok) => toast(ok ? 'نُسخ الكشف' : 'تعذّر النسخ'));
  if (b.dataset.act === 'simpleCopy') copyText(simpleText(mid, b.dataset.c)).then((ok) => toast(ok ? 'نُسخ الكشف' : 'تعذّر النسخ'));
  if (b.dataset.act === 'countFix') { const o = T().ops.find((x) => x.id === mid); if (o) openSheet('expense', null, { amount: (toC(o.expected) - toC(o.counted)) / 100, currency: o.currency, desc: 'فرق جرد', split: 'later' }); }
  if (b.dataset.act === 'countPlusDo') { countPlusDo(mid); return; }
  if (b.dataset.act === 'countPlus') { const o = T().ops.find((x) => x.id === mid); if (o) countPlus(o); }
  if (b.dataset.act === 'newTrust') openSheet('trust_in');
  if (b.dataset.act === 'trustAdd') openSheet('trust_add', null, { trustId: mid });
  if (b.dataset.act === 'mMenu') openMemberMenu(mid);
  if (b.dataset.act === 'mNew') openSheet(b.dataset.type, null, { member: mid });
  if (b.dataset.act === 'stU') { openStatement(mid, !S.stU); return; }
  if (b.dataset.act === 'costByCur') { localStorage.setItem('costByCur', b.dataset.v); openCost(mid); return; }
  if (b.dataset.act === 'trustAll') { if (b.dataset.v === 'all') return openTrustAll(''); localStorage.setItem('trustAll', b.dataset.v); if (b.dataset.v === '1') openTrustAll(mid); else { localStorage.setItem('trustAll', '0'); openTrust(mid); } return; }
  if (b.dataset.act === 'cashAll') { localStorage.setItem('cashAll', b.dataset.v); openCashStmt(b.dataset.c); return; }
  if (b.dataset.act === 'origByDate') { localStorage.setItem('stByDate', b.dataset.v); openOrig(mid); return; }
  if (b.dataset.act === 'stByDate') { localStorage.setItem('stByDate', b.dataset.v); openStatement(mid, false); return; }
  if (b.dataset.act === 'mCopy') copyText(statementText(mid)).then((ok) => toast(ok ? 'نُسخت الحركة' : 'تعذّر النسخ'));
  if (b.dataset.act === 'mEdit') { closeSheet(); S.tab = 'people'; S.edit = 'm:' + mid; S.confirm = null; render(); $('#editName')?.focus(); }
});

// ---------- جرد النقد: تكتب ما في يدك فعلاً لكل عملة فيظهر الفرق ----------
function openCount() {
  const r = compute(T());
  const list = r.used.length ? r.used : [T().defaultCurrency];
  S.sheet = { type: 'count', expected: Object.fromEntries(list.map((c) => [c, (r.cash[c] || { total: 0 }).total])) };
  sheetEl.innerHTML = `<form class="panel" data-form="sheet" novalidate>
    <h2>جرد النقد</h2><p class="hint">عُدّ ما في يدك لكل عملة واكتبه (والأمانات معه). اترك الخانة فارغة لعملة لم تعدّها.</p>
    ${list.map((c) => `<label class="crow"><span>${cur(c)}</span>
      <input data-count="${esc(c)}" inputmode="decimal" autocomplete="off" placeholder="0"></label>
      <p class="hint" data-diff="${esc(c)}"></p>`).join('')}
    <p class="err" id="fErr" role="alert"></p>
    <div class="bar"><button class="btn primary">حفظ الجرد</button>
      <button type="button" class="btn" data-act="closeSheet">إلغاء</button></div></form>`;
  sheetEl.hidden = false;
  document.body.classList.add('noscroll');
  if (!history.state || !history.state.sheet) history.pushState({ sheet: 1 }, '');
}

function countHint() {
  if (!S.sheet || S.sheet.type !== 'count') return;
  sheetEl.querySelectorAll('input[data-count]').forEach((i) => {
    const h = sheetEl.querySelector(`[data-diff="${CSS.escape(i.dataset.count)}"]`);
    const v = parseAmount(i.value);
    if (!(v >= 0) || !i.value.trim()) { h.textContent = ''; h.className = 'hint'; return; }
    const d = toC(v) - S.sheet.expected[i.dataset.count];
    h.textContent = d ? `${d > 0 ? 'زائد' : 'ناقص'} ${money(Math.abs(d))}` : 'مطابق ✓';
    h.className = 'hint ' + (d ? 'neg' : 'pos');
  });
}

function submitCount() {
  const t = T();
  const add = [];
  for (const i of sheetEl.querySelectorAll('input[data-count]')) {
    if (!i.value.trim()) continue;
    const v = parseAmount(i.value);
    if (!(v >= 0)) { $('#fErr', sheetEl).textContent = 'مبلغ غير صحيح'; return; }
    add.push({ id: uid(), type: 'count', at: Date.now(), currency: i.dataset.count, counted: v, expected: S.sheet.expected[i.dataset.count] / 100 });
  }
  if (!add.length) { $('#fErr', sheetEl).textContent = 'اكتب مبلغاً واحداً على الأقل'; return; }
  t.ops.push(...add);
  closeSheet();
  const short = add.filter((o) => toC(o.counted) !== toC(o.expected));
  const less = add.filter((o) => toC(o.counted) !== toC(o.expected));
  save().then(() => {
    if (!less.length) return toast('حُفظ الجرد — مطابق ✓');
    // ناقص: الجرد لا يغيّر الرصيد وحده؛ نعرض تسجيل الفرق مصروفاً فوراً
    showPanel(`<h2>حُفظ الجرد — يوجد فرق</h2>
      <p class="hint">الجرد يسجّل ما عددته فقط، والرصيد لا يتغيّر حتى تسجّل الفرق: الناقص مصروفاً، والزائد استلاماً (أو تجد العملية الخاطئة وتصحّحها).</p>
      ${less.map((o) => toC(o.counted) < toC(o.expected)
        ? `<div class="srow"><span>${cur(o.currency)}</span><b class="num neg">ناقص ${money(toC(o.expected) - toC(o.counted))}</b>
        <button class="btn sm primary" data-act="countFix" data-id="${esc(o.id)}">سجّله مصروفاً</button></div>`
        : `<div class="srow"><span>${cur(o.currency)}</span><b class="num pos">زائد ${money(toC(o.counted) - toC(o.expected))}</b>
        <button class="btn sm primary" data-act="countPlus" data-id="${esc(o.id)}">سجّله استلاماً</button></div>`).join('')}
      <button class="btn" data-act="closeSheet">لاحقاً</button>`);
  });
}

// ---------- قائمة الفرد (ضغط مطوّل أو نقرة على الاسم) وحركة حسابه ----------
// «مبلغ + علم + رمز» يُعزل يسار←يمين في النصوص المعروضة، حتى لا يظهر «SAR 12» مقلوباً
const AMT_RE = /[−+-]?\d[\d,.]*(?:\s|&nbsp;)+(?:[\u{1F1E6}-\u{1F1FF}]{2}\s*)?[A-Z]{3}\b/gu;
// نص واتساب: كل عملية «بطاقة» من أسطر قصيرة، والمبلغ مع رمزه معزول حتى لا ينقلب
const isoT = (t) => String(t).replace(/[\u2066-\u2069]/g, '').replace(AMT_RE, (a) => '\u2066' + a + '\u2069');
const waCard = (title, info, amt, bal, bl = 'الرصيد') => [`▫️ *${title}*`, info, `المبلغ: ${amt}`, bal ? `${bl}: ${bal}` : '', ''].filter((x, i, A) => x || i === A.length - 1).join('\n');
const isoHtml = (h) => String(h).replace(/>([^<]+)</g, (m, t) => '>' + t.replace(AMT_RE, (a) => `<bdi dir="ltr">${a}</bdi>`) + '<');
function showPanel(html) {
  html = isoHtml(html);
  S.sheet = { type: 'menu' };
  sheetEl.innerHTML = `<div class="panel">${html}</div>`;
  sheetEl.hidden = false;
  document.body.classList.add('noscroll');
  if (!history.state || !history.state.sheet) history.pushState({ sheet: 1 }, '');
}

function openMemberMenu(id) {
  const name = esc(nameOf(id));
  showPanel(`<h2>${name}</h2><div class="menu">
    ${shown() ? `<button class="btn primary" data-act="mStmt" data-id="${esc(id)}">حركة الحساب</button>
    <button class="btn" data-act="simple" data-id="${esc(id)}">📄 كشف مبسّط</button>` : ''}
    <button class="btn" data-act="mNew" data-type="receipt" data-id="${esc(id)}">استلام من ${name}</button>
    <button class="btn" data-act="mNew" data-type="expense" data-id="${esc(id)}">مصروف شخصي على ${name}</button>
    <button class="btn" data-act="mNew" data-type="payout" data-id="${esc(id)}">دفع لـ ${name}</button>
    <button class="btn" data-act="mNew" data-type="transfer" data-id="${esc(id)}">نقل من حساب ${name}</button>
    <button class="btn" data-act="mNew" data-type="convert" data-id="${esc(id)}">تحويل رصيد ${name}</button>
    <button class="btn" data-act="mEdit" data-id="${esc(id)}">تعديل الاسم</button>
    <button class="btn" data-act="closeSheet">إغلاق</button></div>`);
}

// الحركة الموحّدة: حركة عملة الحساب بتواريخها، ثم في آخرها سطر «ترحيل» لكل عملة أخرى برصيدها النهائي × سعرها
function unifiedRows(id) {
  const st = statement(T(), id);
  const r0 = compute(T());
  const acct = r0.pot.acct;
  const rows = [...(st[acct] || [])];
  const missing = [];
  const last = rows.length ? rows[rows.length - 1].at : Date.now();
  for (const c of T().currencies.filter((x) => x !== acct && st[x])) {
    const bal = st[c].reduce((s, r) => s + r.credit - r.debit, 0);
    if (!bal) continue;
    const rate = r0.pot.rate[c];
    if (!rate) { missing.push(`${money(Math.abs(bal))} ${curName(c)} ${bal > 0 ? 'له' : 'عليه'}`); continue; }
    const v = Math.round((bal * rate) / 10) * 10;
    rows.push({ at: last, carry: true, title: `ترحيل رصيد ${curName(c)}`,
      sub: `${bal > 0 ? 'له' : 'عليه'} ${money(Math.abs(bal))} ${code(c)} × ${+rate.toFixed(2)} (${r0.pot.bought[c] ? 'سعر الشراء' : 'سعر الخزنة'})`,
      debit: v < 0 ? -v : 0, credit: v > 0 ? v : 0 });
  }
  return { rows, missing, acct };
}

function openStatement(id, unified = S.stU) {
  if (!shown()) return;
  S.stU = !!unified;
  const st = statement(T(), id);
  const r0 = compute(T());
  const acct = r0.pot.acct;
  const curs = Object.keys(st).sort((a, b) => (a === acct ? -1 : b === acct ? 1 : T().currencies.indexOf(a) - T().currencies.indexOf(b)));
  const sm = memberSummary(r0, id);
  const sign = (v) => (v < 0 ? '−' : '') + money(Math.abs(v));
  const rowHtml = (r, bal) => `<li class="st ${r.carry ? 'carry' : ''}"${r.opId && !r.carry ? ` data-act="opOpen" data-id="${esc(r.opId)}"` : ''}><div class="grow">
          <div class="st-title">${esc(r.title)}</div>
          <div class="sub">${r.carry ? '' : dateTime(r.at).slice(5)}${r.sub ? (r.carry ? '' : ' · ') + esc(r.sub) : ''}</div></div>
        <div class="st-amt"><div class="num ${r.debit ? 'neg' : 'pos'}">${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)}</div>
          <div class="sub num">الرصيد ${sign(bal)}</div></div></li>`;
  let body;
  if (S.stU) {
    const u = unifiedRows(id);
    let bal = 0;
    const html = u.rows.map((r) => { bal += r.credit - r.debit; return rowHtml(r, bal); }).reverse().join('');
    body = `<div class="st-head"><span>كل الحركة ب${curName(acct)}</span><b class="${bal > 0 ? 'pos' : bal < 0 ? 'neg' : ''}">${balWord(bal)} ${bal ? money(Math.abs(bal)) : ''}</b></div>
      ${u.missing.length ? `<div class="mc-miss">لم تُرحَّل (بلا سعر): ${esc(u.missing.join('، '))}</div>` : ''}
      <ul class="list">${html || '<li class="empty">لا توجد حركة بعد.</li>'}</ul>`;
  } else if (localStorage.getItem('stByDate') === '1' && curs.length) {
    // كل العملات معاً بالتاريخ، الأحدث أولاً؛ كل مبلغ بعملته ورصيد تلك العملة بعده
    const all = [];
    for (const c of curs) { let bal = 0; st[c].forEach((r, i) => { bal += r.credit - r.debit; all.push({ r, c, bal, i }); }); }
    all.sort((a, b) => b.r.at - a.r.at || b.i - a.i);
    const ac = addCum(all, (x) => x.r.at, (x) => x.r.credit - x.r.debit);
    body = `<div class="st-head"><span>كل العملات بالتاريخ — الأحدث أولاً · الرصيد التراكمي ب${curName(ac)}</span></div>
      <ul class="list">${all.map((x0) => { const { r, c } = x0; return `<li class="st"${r.opId ? ` data-act="opOpen" data-id="${esc(r.opId)}"` : ''}><div class="grow">
          <div class="st-title">${esc(r.title)}</div>
          <div class="sub">${dateTime(r.at).slice(5)}${r.sub ? ' · ' + esc(r.sub) : ''}</div></div>
        <div class="st-amt"><div class="num ${r.debit ? 'neg' : 'pos'}">${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)} <small>${esc(code(c))}</small></div>
          <div class="sub num">الرصيد ${esc(cumTxt(x0, ac))}</div></div></li>`; }).join('')}</ul>`;
  } else body = curs.length ? curs.map((c) => {
    let bal = 0;
    const rows = st[c].map((r) => {
      bal += r.credit - r.debit;
      return `<li class="st"${r.opId ? ` data-act="opOpen" data-id="${esc(r.opId)}"` : ''}><div class="grow">
          <div class="st-title">${esc(r.title)}</div>
          <div class="sub">${dateTime(r.at).slice(5)}${r.sub ? ' · ' + esc(r.sub) : ''}</div></div>
        <div class="st-amt"><div class="num ${r.debit ? 'neg' : 'pos'}">${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)}</div>
          <div class="sub num">الرصيد ${sign(bal)}</div></div></li>`;
    }).reverse().join('');
    const fin = bal > 0 ? `<span class="pos">له ${money(bal)}</span>` : bal < 0 ? `<span class="neg">عليه ${money(-bal)}</span>` : 'صفر';
    const eq = c !== acct && bal && r0.pot.rate[c] ? ` <span class="sub">= ${money(Math.abs(Math.round((bal * r0.pot.rate[c]) / 10) * 10))} ${curName(acct).replace(/^ال/, '')}</span>` : '';
    return `<div class="st-head"><span>ب${curName(c)} ${cur(c)}</span><b>${fin}${eq}</b></div><ul class="list">${rows}</ul>`;
  }).join('') : '<div class="empty">لا توجد حركة بعد.</div>';
  showPanel(`<h2>حركة حساب ${esc(nameOf(id))}</h2>
    ${recBoxes(id, true, '__stmt')}
    <button type="button" class="mc-sum tap ${sm.v > 0 ? 'pos' : sm.v < 0 ? 'neg' : ''}" data-act="stU" data-id="${esc(id)}">${sm.text} <span class="sub">${S.stU ? '▲' : '▼'}</span></button>
    ${sm.rest.length && !S.stU ? `<div class="mc-miss">لم تُحسب في الخلاصة: ${esc(sm.rest.join('، '))}</div>` : ''}
    <button class="btn wide" data-act="simple" data-id="${esc(id)}">📄 كشف مبسّط</button>
    ${S.stU ? '' : `<div class="chips"><button class="chip" data-act="stByDate" data-id="${esc(id)}" data-v="0" aria-pressed="${localStorage.getItem('stByDate') !== '1'}">حسب العملة</button>
      <button class="chip" data-act="stByDate" data-id="${esc(id)}" data-v="1" aria-pressed="${localStorage.getItem('stByDate') === '1'}">بالتاريخ (كل العملات)</button></div>`}
    <p class="hint">${S.stU ? 'حركة واحدة بالدينار: العملات الأخرى مرحّلة في أعلاها (آخر الحركة) بسعرها. اضغط الخلاصة لعرض كل عملة وحدها.' : (localStorage.getItem('stByDate') === '1' ? 'كل العمليات بكل العملات، الأحدث أولاً، وكل مبلغ بعملته ورصيد تلك العملة بعده. «+» له، «−» عليه.' : 'لكل عملة حركتها، الأحدث أولاً. «+» له، «−» عليه. اضغط الخلاصة لعرض الحركة كلها بالدينار.')}</p>${body}
    <div class="actions"><button class="btn" data-act="viewCard" data-id="__stmt" data-c="${esc(id)}">👁️ فتح PDF</button>
      <button class="btn" data-act="savePdf" data-id="__stmt" data-c="${esc(id)}">⬇️ حفظ PDF</button>
    <button class="btn" data-act="sharePdf" data-id="__stmt" data-c="${esc(id)}">📤 مشاركة PDF</button></div>${imgBtn('__stmt', id)}
    <div class="bar"><button class="btn primary" data-act="mCopy" data-id="${esc(id)}">نسخ الحركة (واتساب)</button>
    <button class="btn" data-act="mMenu" data-id="${esc(id)}">رجوع</button></div>`);
}

// حركة الحساب كملف PDF بالبطاقات، بنفس العرض المختار (بالدينار كلها / بالتاريخ / حسب العملة)
function stmtSpec(id) {
  const st = statement(T(), id);
  const sm = memberSummary(compute(T()), id);
  const row = (r, c, bal) => ({ label: r.title, sub: [r.carry ? '' : dateTime(r.at).slice(5), r.sub].filter(Boolean).join(' · '), value: `${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)} ${code(c)}`, color: r.debit ? 'neg' : 'pos', bal });
  const spec = { title: `حركة حساب ${nameOf(id)}`, sub: `${T().name} · ${dateTime(Date.now())}`, badge: '', sections: [], total: { label: 'الخلاصة', value: sm.text.replace(/^الخلاصة:\s*/, ''), color: sm.v > 0 ? 'pos' : sm.v < 0 ? 'neg' : '' }, notes: [] };
  const rec = recordedOn(id); if (rec.length) spec.sections.push({ head: 'ما سُجّل في الحساب', rows: rec.map((x) => ({ label: recLabel(x, true), sub: '', value: `${money(Math.abs(x.v))} ${code(x.c)}`, color: x.v > 0 ? 'neg' : 'pos' })) });
  const balT = (bal, c) => `${bal < 0 ? '−' : ''}${money(Math.abs(bal))} ${code(c)}`;
  if (S.stU) {
    const u = unifiedRows(id);
    let bal = 0;
    const rows = u.rows.map((r) => { bal += r.credit - r.debit; return row(r, u.acct, balT(bal, u.acct)); });
    spec.badge = 'بالدينار';
    spec.sections.push({ head: `كل الحركة ب${curName(u.acct)} — الأحدث أولاً`, rows: rows.reverse() });
    if (u.missing.length) spec.notes.push(`لم تُرحَّل (بلا سعر): ${u.missing.join('، ')}`);
    return spec;
  }
  if (sm.rest.length) spec.notes.push(`لم تُحسب في الخلاصة: ${sm.rest.join('، ')}`);
  if (byDate()) {
    const all = [];
    for (const c in st) { let bal = 0; st[c].forEach((r, i) => { bal += r.credit - r.debit; all.push({ r, c, bal, i }); }); }
    all.sort((a, b) => b.r.at - a.r.at || b.i - a.i);
    const ac = addCum(all, (x) => x.r.at, (x) => x.r.credit - x.r.debit);
    spec.badge = 'كل العملات';
    spec.sections.push({ head: `كل العمليات بالتاريخ — الرصيد تراكمي ب${curName(ac)}`, rows: all.map((x) => row(x.r, x.c, cumTxt(x, ac))) });
    return spec;
  }
  for (const c in st) {
    let bal = 0;
    const rows = st[c].map((r) => { bal += r.credit - r.debit; return row(r, c, balT(bal, c)); });
    spec.sections.push({ head: `${flag(c)} ب${curName(c)} — الأحدث أولاً`, headVal: `${bal > 0 ? 'له ' + money(bal) : bal < 0 ? 'عليه ' + money(-bal) : 'صفر'} ${code(c)}`, headColor: bal > 0 ? 'pos' : bal < 0 ? 'neg' : '', rows: rows.reverse() });
  }
  return spec;
}
// آخر نص الحركة: الخلاصة مرة أخرى في الأسفل، وبلا أسطر فارغة مكررة
const stEnd = (L, sm) => isoT([...L, '━━━━━━━━━━', `*${sm.text}*`].join('\n').replace(/\n{3,}/g, '\n\n'));
function statementText(id) {
  const st = statement(T(), id);
  const sm = memberSummary(compute(T()), id);
  const L = [`🧾 حساب ${nameOf(id)} — ${T().name}`, `حتى ${dateTime(Date.now())}`, '', ...recordedOn(id).map((x) => `*${recLabel(x, true)}: ${money(Math.abs(x.v))} ${code(x.c)}*`), `*${sm.text}*`];
  if (S.stU) {
    const u = unifiedRows(id);
    L.push(`(كل الحركة ب${curName(u.acct)})`, '');
    let bal = 0;
    for (const r of u.rows) {
      bal += r.credit - r.debit;
      L.push(waCard(r.title, [r.carry ? '' : dateTime(r.at).slice(5), r.sub].filter(Boolean).join(' · '), `${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)} ${code(u.acct)}`, `${bal < 0 ? '−' : ''}${money(Math.abs(bal))} ${code(u.acct)}`));
    }
    if (u.missing.length) L.push(`لم تُرحَّل (بلا سعر): ${u.missing.join('، ')}`);
    return stEnd(L, sm);
  }
  if (sm.rest.length) L.push(`لم تُحسب في الخلاصة: ${sm.rest.join('، ')}`);
  if (byDate()) {
    const all = [];
    L.push('');
    for (const c in st) {
      let bal = 0;
      st[c].forEach((r, i) => { bal += r.credit - r.debit; all.push({ r, c, bal, i }); });
      L.push(`${flag(c)} الرصيد ب${curName(c)}: ${bal > 0 ? 'له ' + money(bal) : bal < 0 ? 'عليه ' + money(-bal) : 'صفر'}${bal ? ' ' + code(c) : ''}`);
    }
    all.sort((a, b) => b.r.at - a.r.at || b.i - a.i);
    const ac = addCum(all, (x) => x.r.at, (x) => x.r.credit - x.r.debit);
    L.push('', '━━━━━━━━━━', `*كل العمليات بالتاريخ (الأحدث أولاً)*`, `_الرصيد تراكمي ب${curName(ac)}_`, '');
    for (const x of all) { const { r, c } = x; L.push(waCard(r.title, [dateTime(r.at).slice(5), r.sub].filter(Boolean).join(' · '), `${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)} ${code(c)}`, cumTxt(x, ac))); }
    return stEnd(L, sm);
  }
  for (const c in st) {
    let bal = 0;
    const cards = [];
    for (const r of st[c]) {
      bal += r.credit - r.debit;
      cards.push(waCard(r.title, [dateTime(r.at).slice(5), r.sub].filter(Boolean).join(' · '), `${r.debit ? '−' + money(r.debit) : '+' + money(r.credit)} ${code(c)}`, `${bal < 0 ? '−' : ''}${money(Math.abs(bal))} ${code(c)}`));
    }
    L.push('', '━━━━━━━━━━', `*${flag(c)} ب${curName(c)}* — ${bal > 0 ? 'له ' + money(bal) : bal < 0 ? 'عليه ' + money(-bal) : 'صفر'} ${code(c)}`, '_الأحدث أولاً_', '', ...cards.reverse());
  }
  return stEnd(L, sm);
}

// الضغط المطوّل (ونقرة عادية) على اسم فرد في أي جدول أو قائمة
{
  let timer = 0, fired = false;
  main.addEventListener('pointerdown', (e) => {
    const el = e.target.closest('[data-member]');
    if (!el) return;
    fired = false;
    timer = setTimeout(() => { fired = true; openMemberMenu(el.dataset.member); }, 450);
  });
  const cancel = () => clearTimeout(timer);
  main.addEventListener('pointerup', cancel);
  main.addEventListener('pointercancel', cancel);
  main.addEventListener('pointerleave', cancel);
  main.addEventListener('contextmenu', (e) => { if (e.target.closest('[data-member]')) e.preventDefault(); });
  main.addEventListener('click', (e) => {
    const el = e.target.closest('[data-member]');
    if (!el || fired) return;
    clearTimeout(timer);
    openMemberMenu(el.dataset.member);
  });
}
// نفس الوصف السابق ⇐ نفس تصنيفه تلقائياً (إن لم تختر تصنيفاً)
function guessCat(e) {
  if (e.target.id !== 'fDesc' || pressedVals('cat').length) return;
  const d = e.target.value.trim();
  if (!d) return;
  const o = [...T().ops].sort((a, b) => b.at - a.at).find((x) => x.type === 'expense' && x.cat && (x.desc || '').trim() === d);
  const c = o && sheetEl.querySelector(`[data-chip="cat"][data-v="${CSS.escape(o.cat)}"]`);
  if (c) c.setAttribute('aria-pressed', 'true');
}
sheetEl.addEventListener('input', guessCat);
sheetEl.addEventListener('input', (e) => {
  if (e.target.id === 'dAmt') e.target.dataset.touched = '1';
  if (e.target.id === 'fAmount' && $('#dAmt', sheetEl) && !$('#dAmt', sheetEl).dataset.touched) {
    const [c] = pressedVals('cur'), [dc] = pressedVals('dcur');
    $('#dAmt', sheetEl).value = suggestDeduct(parseAmount(e.target.value), c, dc);
  }
});
sheetEl.addEventListener('input', (e) => { if (e.target.dataset?.sid) settleSum(); });
sheetEl.addEventListener('input', (e) => { if (e.target.id === 'pinIn') tryPin(e.target.value); });
sheetEl.addEventListener('input', (e) => { if (e.target.id === 'fTo' && S.sheet?.type === 'convert') e.target.dataset.touched = '1'; if (e.target.id === 'fFrom') cvSuggest(); });
sheetEl.addEventListener('input', () => { updateRateHint(); trHint(); customHint(); exHint(); countHint(); const e = $('#fErr', sheetEl); if (e) e.textContent = ''; });

// «مبالغ مختلفة»: خانة مبلغ لكل شخص مختار، والقيم المكتوبة تبقى عند تغيير الأشخاص
function renderCustom() {
  const box = $('#customBox', sheetEl);
  if (!box) return;
  const [split] = pressedVals('split');
  $('#targetBox', sheetEl).hidden = split !== 'eq';
  if (split !== 'custom') { box.innerHTML = ''; return; }
  const old = {}, oldN = {};
  box.querySelectorAll('input[data-cid]').forEach((i) => { old[i.dataset.cid] = i.value; });
  box.querySelectorAll('input[data-nid]').forEach((i) => { oldN[i.dataset.nid] = i.value; });
  const op = S.sheet.op || S.sheet.tpl || {};
  const saved = { ...(op.custom || {}), __common: op.common || '' };
  const notes = op.notes || {};
  // كل مبلغ مع ملاحظته؛ ملاحظة الشخص تظهر حين يُكتب له مبلغ
  const row = (id, label) => `
    <label class="crow"><span>${label}</span>
      <input data-cid="${esc(id)}" inputmode="decimal" autocomplete="off" placeholder="0"
        value="${esc(old[id] ?? saved[id] ?? '')}"></label>
    <input class="cnote" data-nid="${esc(id)}" maxlength="80" placeholder="ملاحظة (تظهر في الحركة)"
      value="${esc(oldN[id] ?? notes[id] ?? '')}">`;
  box.innerHTML = `<div class="field">مبلغ مشترك على ${esc(allLabel())}${row('__common', 'يُقسَم بالتساوي')}</div>
    <div class="field">مبلغ خاص بكل شخص${T().members.map((m) => row(m.id, esc(m.name))).join('')}
    <p class="hint" id="customHint"></p></div>`;
  customHint();
}

// «مبالغ مختلفة» في صرف العملة: كم دفع كل فرد من المبلغ المدفوع، والمأخوذ يُقسم بالنسبة نفسها
function renderExCustom() {
  const box = $('#exBox', sheetEl);
  if (!box) return;
  const custom = pressedVals('exsplit')[0] === 'custom';
  $('#targetBox', sheetEl).hidden = custom;
  if (!custom) { box.innerHTML = ''; return; }
  const old = {};
  box.querySelectorAll('input[data-xid]').forEach((i) => { old[i.dataset.xid] = i.value; });
  const saved = (S.sheet.op || S.sheet.tpl || {}).exCustom || {};
  box.innerHTML = `<div class="field">كم دفع كل شخص من المبلغ المدفوع${T().members.map((m) => `
    <label class="crow"><span>${esc(m.name)}</span>
      <input data-xid="${esc(m.id)}" inputmode="decimal" autocomplete="off" placeholder="0" value="${esc(old[m.id] ?? saved[m.id] ?? '')}"></label>
    <div class="sub xto" data-xto="${esc(m.id)}"></div>`).join('')}
    <p class="hint" id="exHint"></p></div>`;
  exHint();
}
function exHint() {
  const h = $('#exHint', sheetEl);
  if (!h) return;
  const w = {};
  let sum = 0;
  sheetEl.querySelectorAll('#exBox input[data-xid]').forEach((i) => { const v = parseAmount(i.value); if (v > 0) { w[i.dataset.xid] = toC(v); sum += toC(v); } });
  const total = toC(parseAmount($('#fFrom', sheetEl).value) || 0);
  const st = splitBy(toC(parseAmount($('#fTo', sheetEl).value) || 0), w);
  const [c2] = pressedVals('cur2');
  sheetEl.querySelectorAll('#exBox [data-xto]').forEach((d) => { const v = st[d.dataset.xto]; d.textContent = v ? `يأخذ ${money(v)} ${code(c2 || '')}` : ''; });
  const rest = total - sum;
  h.textContent = `المجموع ${money(sum)} من ${money(total)}` + (rest ? ` — ${rest > 0 ? 'باقٍ' : 'زائد'} ${money(Math.abs(rest))}` : ' ✓');
}

function customHint() {
  const h = $('#customHint', sheetEl);
  if (!h) return;
  sheetEl.querySelectorAll('#customBox input[data-nid]').forEach((n) => {
    if (n.dataset.nid === '__common') return;
    const a = sheetEl.querySelector(`#customBox input[data-cid="${n.dataset.nid}"]`);
    n.hidden = !(parseAmount(a.value) > 0) && !n.value;
  });
  let sum = 0;
  sheetEl.querySelectorAll('#customBox input[data-cid]').forEach((i) => { const v = parseAmount(i.value); if (v > 0) sum += toC(v); });
  const total = toC(parseAmount($('#fAmount', sheetEl).value) || 0);
  const rest = total - sum;
  h.textContent = `المجموع ${money(sum)} من ${money(total)}` + (rest ? ` — ${rest > 0 ? 'باقٍ' : 'زائد'} ${money(Math.abs(rest))}` : ' ✓');
}
sheetEl.addEventListener('submit', (e) => { e.preventDefault(); if (S.sheet?.type === 'pin') return tryPin($('#pinIn')?.value); submitSheet(); });
window.addEventListener('popstate', () => closeSheet(true));

// ---------- الملخص والتصدير ----------
// ملخص الرحلة كملف PDF بالبطاقات (نفس أقسام ملخص واتساب)
function summarySpec() {
  const t = T(), r = compute(t), acct = r.pot.acct;
  const sg = (v) => (v > 0 ? '+' : v < 0 ? '−' : '') + money(Math.abs(v));
  const spec = { title: t.name, sub: `ملخص الرحلة · ${dateTime(Date.now())}`, badge: 'الملخص', sections: [], total: null, notes: [] };
  spec.sections.push({ head: '💰 في يدي (الخزنة)', cards: true, rows: r.used.map((c) => { const x = r.cash[c], sp = x.spent + (x.advSpent || 0);
    return { label: `${flag(c)} ${curName(c)}`, sub: [x.received ? `مستلم ${sg(x.received)}` : '', sp ? `مصروف ${sg(-sp)}` : '', x.exIn || x.exOut ? `صرف عملة ${sg(x.exIn - x.exOut)}` : '', x.trust ? `منها أمانات ${money(x.trust)}` : ''].filter(Boolean).join(' · '),
      value: `${money(x.total)} ${code(c)}`, valLab: 'الرصيد', color: '' }; }) });
  if (t.ops.some((o) => o.type === 'expense' && o.cat))
    spec.sections.push({ head: '📊 المصاريف حسب التصنيف', cards: true, rows: catTotals().map(({ c, rows }) => ({ label: code(c), sub: rows.map(([k, v]) => `${k} ${money(v)}`).join(' · '), value: `${money(rows.reduce((a, [, v]) => a + v, 0))} ${code(c)}`, valLab: 'المجموع', color: 'neg' })) });
  if (shown()) {
    const ctb = costTable(r);
    if (ctb.length) spec.sections.push({ head: '🧮 تكلفة الرحلة على كل فرد', headVal: `${money(ctb.reduce((a, x) => a + x.total, 0))} ${code(acct)}`, headColor: 'neg', cards: true,
      rows: ctb.map((x) => ({ label: x.m.name, sub: `نصيبه المشترك ${money(x.shared)} · الخاص ${money(x.own)}${Object.keys(x.miss).length ? ' · لم يُحسب: ' + missText(x.miss) : ''}`, value: `${money(x.total)} ${code(acct)}`, valLab: 'المجموع', color: 'neg' })) });
    const mrows = [];
    for (const m of t.members) {
      const cs = Object.entries(r.mem[m.id] || {});
      if (!cs.length) continue;
      const sm = memberSummary(r, m.id);
      const rc = recordedOn(m.id).map((x) => `${recLabel(x, true)}: ${money(Math.abs(x.v))} ${code(x.c)}`);
      mrows.push({ label: m.name, sub: [...rc, ''].join(' · ') + cs.map(([c, x]) => `${flag(c)} ${x.balance > 0 ? 'له ' + money(x.balance) : x.balance < 0 ? 'عليه ' + money(-x.balance) : 'صفر'}${x.balance ? ' ' + code(c) : ''}`).join(' · '),
        value: sm.text.replace(/^الخلاصة:\s*/, ''), valLab: 'الخلاصة', color: sm.v > 0 ? 'pos' : sm.v < 0 ? 'neg' : '' });
    }
    if (mrows.length) spec.sections.push({ head: '👥 حساب الأفراد', cards: true, rows: mrows });
    for (const payer of t.members) {
      if (!r.paid[payer.id]) continue;
      for (const c of [...new Set(t.ops.filter((o) => o.type === 'expense' && o.paidBy === payer.id).map((o) => o.currency))]) {
        const d = pocketData(payer.id, c);
        if (!d.all) continue;
        spec.sections.push({ head: `💳 ما دفعه ${payer.name} من جيبه (${code(c)})`, cards: true, rows: [{ label: `دفع من جيبه كله ${money(d.all)} · منها نصيبه ${money(d.own)}`,
          sub: [...d.others.map((x) => `${x.m.name} ${money(x.v)}${x.s ? ` (سُوّي ${money(x.s)})` : ''}`), d.settled ? `سُوّي منه ${money(d.settled)}` : ''].filter(Boolean).join(' · '),
          value: `${money(d.onOthers - (d.settled || 0))} ${code(c)}`, valLab: d.settled ? 'الباقي على غيره' : 'على غيره', color: 'pos' }] });
      }
    }
  }
  const adv = [];
  for (const m of t.members) for (const c in r.adv[m.id] || {}) if (r.adv[m.id][c]) adv.push({ label: m.name, sub: '', value: `${money(r.adv[m.id][c])} ${code(c)}`, valLab: 'العُهدة', color: '' });
  if (adv.length) spec.sections.push({ head: '👛 عُهَد عند الأفراد', cards: true, rows: adv });
  if (r.pending.length) spec.sections.push({ head: '⏳ لم تُقسَّم بعد', cards: true, rows: r.pending.map((op) => ({ label: op.desc || 'مصروف', sub: dateTime(op.at).slice(5), value: `${money(toC(op.amount))} ${code(op.currency)}`, color: 'neg' })) });
  const pend = Object.values(r.trusts).filter((x) => x.remaining > 0);
  if (pend.length) spec.sections.push({ head: '📦 أمانات لم تُسلَّم', cards: true, rows: pend.map((x) => ({ label: `من ${x.op.from || '—'} إلى ${x.op.to || '—'}`, sub: x.op.note || '', value: `${money(x.remaining)} ${code(x.op.currency)}`, valLab: 'الباقي', color: '' })) });
  return spec;
}
function summaryText() {
  const t = T();
  const r = compute(t);
  const L = [`🧳 ${t.name} — ${dateTime(Date.now())}`, ''];
  L.push('━━━━━━━━━━', '*💰 في يدي (الخزنة)*', '');
  for (const c of r.used) {
    const x = r.cash[c];
    L.push([`▫️ *${flag(c)} ${curName(c)}*`, `مستلم +${money(x.received)} ${code(c)}`, x.spent + (x.advSpent || 0) ? `مصروف −${money(x.spent + (x.advSpent || 0))} ${code(c)}` : '',
      x.exIn || x.exOut ? `صرف عملة ${x.exIn - x.exOut >= 0 ? '+' : '−'}${money(Math.abs(x.exIn - x.exOut))} ${code(c)}` : '', x.trust ? `منها أمانات ${money(x.trust)} ${code(c)}` : '',
      `*الرصيد: ${money(x.total)} ${code(c)}*`, ''].filter((y, i, A) => y || i === A.length - 1).join('\n'));
  }
  const ct = catTotals();
  if (T().ops.some((o) => o.type === 'expense' && o.cat)) {
    L.push('', '━━━━━━━━━━', '*📊 المصاريف حسب التصنيف*');
    for (const { c, rows } of ct) L.push('', `▫️ *${code(c)}*`, ...rows.map(([k, v]) => `   · ${k}: ${money(v)} ${code(c)}`));
  }
  if (shown()) {
  const ctb = costTable(r);
  if (ctb.length) {
    L.push('', '━━━━━━━━━━', '*🧮 تكلفة الرحلة على كل فرد*', `*المجموع: ${money(ctb.reduce((a, x) => a + x.total, 0))} ${code(r.pot.acct)}*`, '');
    for (const x of ctb) L.push([`▫️ *${x.m.name}*`, `   · نصيبه المشترك: ${money(x.shared)} ${code(r.pot.acct)}`, `   · الخاص: ${money(x.own)} ${code(r.pot.acct)}`, Object.keys(x.miss).length ? `   · لم يُحسب: ${missText(x.miss)}` : '', `المجموع: ${money(x.total)} ${code(r.pot.acct)}`, ''].filter((y, i, A) => y || i === A.length - 1).join('\n'));
  }
  L.push('', '━━━━━━━━━━', '*👥 حساب الأفراد*');
  for (const m of t.members) {
    const cs = Object.entries(r.mem[m.id] || {});
    if (!cs.length) continue;
    L.push('', `▫️ *${m.name}*`, ...recordedOn(m.id).map((x) => `*${recLabel(x, true)}: ${money(Math.abs(x.v))} ${code(x.c)}*`), memberSummary(r, m.id).text);
    for (const [c, x] of cs) {
      const bal = x.balance > 0 ? `له ${money(x.balance)}` : x.balance < 0 ? `عليه ${money(-x.balance)}` : 'صفر';
      L.push(`${flag(c)} ب${curName(c)}: ${bal}${x.balance ? ' ' + code(c) : ''}`, ...memberLines(x, false).map(([k, v]) => `   · ${k} ${v > 0 ? '+' : '−'}${money(Math.abs(v))} ${code(c)}`));
    }
    // ما أخذه نقداً بعملة وخُصم من رصيده بعملة أخرى: يُذكر صراحة حتى لا يظن الفرد أن التحويل خاطئ
    for (const o of t.ops) if (o.type === 'payout' && o.to === m.id && o.purpose !== 'advance' && o.dCur && o.dCur !== o.currency)
      L.push(`  • ${dateTime(o.at).slice(5)}: أخذ ${money(toC(o.amount))} ${code(o.currency)} نقداً · خُصم من رصيده ${money(toC(o.dAmount))} ${code(o.dCur)}${o.note ? ' — ' + o.note : ''}`);
  }
  const st = settle(t, r);
  if (r.used.some((c) => c !== t.baseCurrency) && t.members.every((m) => st[m.id] != null)) {
    L.push('', '━━━━━━━━━━', `*🧾 التسوية بـ ${code(t.baseCurrency)}*`);
    for (const m of t.members) {
      const v = st[m.id];
      L.push(`• ${m.name}: ${v > 0 ? `له ${money(v)}` : v < 0 ? `عليه ${money(-v)}` : 'صفر'}`);
    }
  }
  for (const payer of t.members) {
    const byCur = r.paid[payer.id];
    if (!byCur) continue;
    for (const c of [...new Set(t.ops.filter((o) => o.type === 'expense' && o.paidBy === payer.id).map((o) => o.currency))]) {
      const d = pocketData(payer.id, c);
      if (!d.all) continue;
      L.push('', '━━━━━━━━━━', `*💳 ما دفعه ${payer.name} من جيبه (${code(c)})*`, '', `▫️ *دفع من جيبه كله: ${money(d.all)} ${code(c)}*`, `   · منها نصيبه: ${money(d.own)} ${code(c)}`, `   · *على غيره: ${money(d.onOthers)} ${code(c)}*`);
      for (const x of d.others) L.push(`      ◦ ${x.m.name}: ${money(x.v)} ${code(c)}${x.s ? ` (سُوّي ${money(x.s)})` : ''}`);
      if (d.settled) L.push(`   · سُوّي منه: ${money(d.settled)} ${code(c)}`, `   · الباقي على غيره: ${money(d.onOthers - d.settled)} ${code(c)}`);
    }
  }
  }
  const advL = [];
  for (const m of t.members) for (const c in r.adv[m.id] || {}) if (r.adv[m.id][c]) advL.push(`• ${m.name}: ${money(r.adv[m.id][c])} ${code(c)}`);
  if (advL.length) L.push('', '━━━━━━━━━━', '*👛 عُهَد عند الأفراد*', ...advL);
  if (r.pending.length) {
    L.push('', '━━━━━━━━━━', '*⏳ لم تُقسَّم بعد*');
    for (const op of r.pending) L.push(`• ${op.desc || 'مصروف'}: ${money(toC(op.amount))} ${code(op.currency)}`);
  }
  const pend = Object.values(r.trusts).filter((x) => x.remaining > 0);
  if (pend.length) {
    L.push('', '━━━━━━━━━━', '*📦 أمانات لم تُسلَّم*');
    for (const x of pend) L.push(`• من ${x.op.from || '—'} إلى ${x.op.to || '—'}: ${money(x.remaining)} ${code(x.op.currency)}`);
  }
  return isoT(L.join('\n').replace(/\n{3,}/g, '\n\n'));
}

function csvText() {
  const t = T();
  const r = compute(t);
  const q = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const rows = [['التاريخ', 'النوع', 'الوصف', 'المبلغ', 'العملة', 'من', 'على من / إلى', 'المبلغ المأخوذ', 'العملة المأخوذة', 'التصنيف']];
  for (const o of [...t.ops].sort((a, b) => a.at - b.at)) {
    const tr = o.trustId && r.trusts[o.trustId];
    if (o.type === 'expense') rows.push([dateTime(o.at), TYPES[o.type], o.desc, o.amount, isoCode(o.currency), o.paidBy ? 'جيب ' + nameOf(o.paidBy) : '', targetLabel(o), '', '', o.cat || '']);
    if (o.type === 'receipt') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.amount, isoCode(o.currency), nameOf(o.from), '']);
    if (o.type === 'exchange') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.fromAmount, isoCode(o.fromCurrency), '', targetLabel(o), o.toAmount, isoCode(o.toCurrency)]);
    if (o.type === 'trust_in') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.amount, isoCode(o.currency), o.from, o.to]);
    if (o.type === 'payout') rows.push([dateTime(o.at), TYPES[o.type] + (o.purpose === 'advance' ? ' (عُهدة)' : ''), o.note, o.amount, isoCode(o.currency), '', nameOf(o.to), o.dCur ? o.dAmount : '', o.dCur ? isoCode(o.dCur) : '']);
    if (o.type === 'convert') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.fromAmount, isoCode(o.fromCurrency), nameOf(o.from), '', o.toAmount, isoCode(o.toCurrency)]);
    if (o.type === 'adv_return') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.amount, isoCode(o.currency), nameOf(o.from), '']);
    if (o.type === 'zero') for (const [id, x] of Object.entries(o.parts || {})) for (const [c, v] of Object.entries(x)) rows.push([dateTime(o.at), TYPES[o.type], o.note, -v, isoCode(c), nameOf(id), '']);
    if (o.type === 'settle') for (const [id, v] of Object.entries(o.parts || {})) rows.push([dateTime(o.at), TYPES[o.type], o.note, v, isoCode(o.currency), nameOf(o.payer), nameOf(id)]);
    if (o.type === 'transfer') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.amount, isoCode(o.currency), nameOf(o.from), nameOf(o.to)]);
    if (o.type === 'trust_add') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.amount, isoCode(tr ? tr.op.currency : o.currency), tr ? tr.op.from : '', tr ? tr.op.to : '']);
    if (o.type === 'trust_out') rows.push([dateTime(o.at), TYPES[o.type], o.note, o.amount, isoCode(tr ? tr.op.currency : o.currency), tr ? tr.op.from : '', tr ? tr.op.to : '']);
  }
  return '﻿' + rows.map((r) => r.map(q).join(',')).join('\r\n');
}

const fileName = (ext) => `${T().name.replace(/[\\/:*?"<>|]/g, '')}-${today()}.${ext}`;

async function onFile(file) {
  try {
    const data = JSON.parse(await file.text());
    const trips = Array.isArray(data) ? data : data.trips;
    if (!Array.isArray(trips) || !trips.length || !trips.every((x) => x && x.id && Array.isArray(x.ops))) throw 0;
    S.importData = trips.map(normalizeTrip);
    render();
  } catch {
    toast('الملف غير صالح');
  }
}

async function doImport(replace) {
  let last = null;
  for (let tr of S.importData) {
    if (!replace && S.trips.find((y) => y.id === tr.id)) tr = { ...tr, id: uid(), name: tr.name + ' (نسخة)' };
    await db.saveTrip(tr);
    last = tr;
  }
  S.importData = null;
  S.trips = (await db.allTrips()).map(normalizeTrip);
  S.trip = S.trips.find((x) => x.id === last.id);
  await db.setMeta('current', S.trip.id);
  render();
  toast('تم الاستيراد');
}

// ---------- الأحداث ----------
main.addEventListener('click', async (e) => {
  const b = e.target.closest('[data-act]');
  if (!b) return;
  const t = T();
  const id = b.dataset.id;
  switch (b.dataset.act) {
    case 'tab': S.tab = b.dataset.tab; break;
    case 'new': openSheet(b.dataset.type); return;
    case 'deliver': openSheet('trust_out', null, { trustId: id }); return;
    case 'trustAdd': openSheet('trust_add', null, { trustId: id }); return;
    case 'trustOpen': openTrust(id); return;
    case 'trustMenu': openTrustMenu(); return;
    case 'count': openCount(); return;
    case 'askSettle': openSettle(id, b.dataset.c); return;
    case 'askZero': openZero(1, false); return;
    case 'pocket': openPocket(id, b.dataset.c, b.dataset.m); return;
    case 'unify': openUnify(); return;
    case 'opsCopy': copyText(opsText()).then((ok) => toast(ok ? 'نُسخت العمليات' : 'تعذّر النسخ')); return;
    case 'costCopy': copyText(costText(b.dataset.c)).then((ok) => toast(ok ? 'نُسخت تكلفة الرحلة' : 'تعذّر النسخ')); return;
    case 'viewCard': openPdf(id, b.dataset.c); return;
    case 'shareImg': shareImage(id, b.dataset.c); return;
    case 'savePdf': savePdf(id, b.dataset.c); return;
    case 'sharePdf': sharePdf(id, b.dataset.c); return;
    case 'doUnify': doUnify(false); return;
    case 'undoUnify': doUnify(true); return;
    case 'repeatOp': { const o = t.ops.find((x) => x.id === id); if (o) openSheet('expense', o, { copy: true }); return; }
    case 'countFix': {
      const o = t.ops.find((x) => x.id === id);
      openSheet('expense', null, { amount: (toC(o.expected) - toC(o.counted)) / 100, currency: o.currency, desc: 'فرق جرد', split: 'later' });
      return;
    }
    case 'countPlus': { const o = t.ops.find((x) => x.id === id); if (o) countPlus(o); return; }
    case 'advReturn': openSheet('adv_return', null, { member: id, currency: b.dataset.c, amount: Number(b.dataset.v) / 100 }); return;
    case 'filter': S.filter = b.dataset.f; break;
    case 'memView': localStorage.setItem('memView', b.dataset.v); break;
    case 'mStmtCard': openStatement(id); return;
    case 'costGo': openCost(b.dataset.id); return;
    case 'cashStmt': openCashStmt(b.dataset.c); return;
    case 'hTab': localStorage.setItem('homeTab', b.dataset.h); window.scrollTo(0, 0); break;
    case 'fCur': S.fCur = b.dataset.f; break;
    case 'fMem': S.fMem = b.dataset.f; break;
    case 'fDays': S.fDays = b.dataset.f; break;
    case 'fCat': S.fCat = b.dataset.f; break;
    case 'catGo': S.tab = 'ops'; S.filter = 'expense'; S.fCat = b.dataset.f; S.fCur = ''; S.fMem = ''; S.fDays = ''; S.q = ''; S.showF = true; S.showDel = false; window.scrollTo(0, 0); break;
    case 'showF': S.showF = !S.showF; break;
    case 'clearF': S.filter = 'all'; S.fCur = ''; S.fMem = ''; S.fCat = ''; S.fDays = ''; break;
    case 'toggleOp': S.open = S.open === id ? null : id; S.confirm = null; break;
    case 'opsByCur': localStorage.setItem('opsByCur', b.dataset.v); break;
    case 'editOp': {
      const op = t.ops.find((o) => o.id === id);
      if (op.type === 'settle') openSettle(op.payer, op.currency, op.id); else if (op.type === 'zero') openZeroEdit(op.id); else openSheet(op.type, op);
      return;
    }
    case 'askDel': S.confirm = 'op:' + id; break;
    case 'askDel2': S.confirm = 'op2:' + id; break;
    case 'delOp': S.open = S.confirm = null; await deleteOp(id); return;
    case 'showDel': S.showDel = !S.showDel; S.confirm = null; window.scrollTo(0, 0); break;
    case 'restore': await restore(id); return;
    case 'askPurge': S.confirm = 'purge:' + id; break;
    case 'askPurge2': S.confirm = 'purge2:' + id; break;
    case 'purge': t.deleted = t.deleted.filter((d) => d.id !== id); S.confirm = null; await save(); toast('حُذفت نهائياً'); return;
    case 'cancel': S.confirm = S.edit = null; break;
    case 'editMember': S.edit = 'm:' + id; S.confirm = null; render(); $('#editName')?.focus(); return;
    case 'saveMember': {
      const v = $('#editName').value.trim();
      if (!v) return toast('اكتب الاسم');
      t.members.find((m) => m.id === id).name = v;
      S.edit = null; await save(); return;
    }
    case 'toggleShare': {
      const m = t.members.find((x) => x.id === id);
      m.shares = m.shares === false;
      await save(); return;
    }
    case 'askDelMember': S.confirm = 'm:' + id; S.edit = null; break;
    case 'askDelMember2': S.confirm = 'm2:' + id; break;
    case 'delMember':
      if (memberUsed(t, id)) { toast('له عمليات، لا يُحذف'); S.confirm = null; break; }
    {
      const pos = t.members.findIndex((m) => m.id === id);
      const rec = trash({ member: t.members[pos], pos });
      t.members = t.members.filter((m) => m.id !== id);
      S.confirm = null; await save(); toast('حُذف', { label: 'تراجع', fn: () => restore(rec.id, true) }); return;
    }
    case 'copy': toast((await copyText(summaryText())) ? 'نُسخ الملخص' : 'تعذّر النسخ'); return;
    case 'pickTrip': await pickTrip(id); return;
    case 'editTrip': S.edit = 't:' + id; S.confirm = null; render(); $('#editTrip')?.focus(); return;
    case 'saveTrip': {
      const v = $('#editTrip').value.trim();
      if (!v) return toast('اكتب الاسم');
      const tr = S.trips.find((x) => x.id === id);
      tr.name = v;
      S.edit = null;
      await db.saveTrip(tr); render(); return;
    }
    case 'askDelTrip': S.confirm = 't:' + id; S.edit = null; break;
    case 'delTrip': {
      await db.deleteTrip(id);
      S.trips = S.trips.filter((x) => x.id !== id);
      S.confirm = null;
      if (!S.trips.length) { const n = newTrip('رحلتي'); await db.saveTrip(n); S.trips.push(n); }
      if (t.id === id) { await pickTrip(S.trips[0].id); return; }
      break;
    }
    case 'pinOff':
      S.lock = null; S.unlocked = false;
      await db.setMeta('lock', null); toast('أُلغيت الحماية'); break;
    case 'delCat':
      t.cats = t.cats.filter((c) => c !== b.dataset.c);
      await save(); return;
    case 'curUp': {
      const i = t.currencies.indexOf(b.dataset.c);
      if (i > 0) [t.currencies[i - 1], t.currencies[i]] = [t.currencies[i], t.currencies[i - 1]];
      await save(); return;
    }
    case 'delCur':
      if (currencyUsed(t, b.dataset.c)) return toast('العملة مستعملة');
      if (t.currencies.length <= 1) return toast('تبقى عملة واحدة على الأقل');
      t.currencies = t.currencies.filter((c) => c !== b.dataset.c);
      if (!t.currencies.includes(t.defaultCurrency)) t.defaultCurrency = t.currencies[0];
      if (!t.currencies.includes(t.baseCurrency)) t.baseCurrency = t.currencies[0];
      await save(); return;
    case 'exportJson':
      await saveFile(`رحلات-نسخة-${today()}.json`, backupJson(), 'application/json');
      return;
    case 'importJson': $('#fileIn').click(); return;
    case 'exportCsv': await saveFile(fileName('csv'), csvText(), 'text/csv'); return;
    case 'syncSave': {
      const repo = $('#syncRepo').value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, '');
      const token = $('#syncToken').value.trim();
      if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return toast('اكتب المستودع هكذا: الحساب/الاسم');
      S.sync = { ...S.sync, repo, token: token || S.sync.token };
      await sync.setCfg(S.sync);
      render();
      if (S.sync.token) { await db.setMeta('syncDirty', true); runSync(true); }
      return;
    }
    case 'syncNow': await db.setMeta('syncDirty', true); runSync(true); return;
    case 'syncOff':
      S.sync = { ...S.sync, token: '' };
      await sync.setCfg(S.sync);
      toast('أُوقف النسخ'); break;
    case 'syncRestore':
      try {
        await onFile(new Blob([await sync.download(S.sync)]));
      } catch (err) { toast(err.message || 'تعذّر الاسترجاع'); }
      return;
    case 'importReplace': await doImport(true); return;
    case 'importCopy': await doImport(false); return;
    case 'importCancel': S.importData = null; break;
    default: return;
  }
  render();
});

main.addEventListener('toggle', (e) => { if (e.target.classList?.contains('cats')) S.catsOpen = e.target.open; if (e.target.dataset?.fold) (S.fold ||= {})[e.target.dataset.fold] = e.target.open; }, true);

main.addEventListener('input', (e) => {
  if (e.target.id !== 'q') return;
  S.q = e.target.value; S.open = null; S.confirm = null;
  const box = $('#opsList');
  if (box) box.innerHTML = isoHtml(opsListHtml());
});

main.addEventListener('change', async (e) => {
  const el = e.target;
  const t = T();
  if (el.id === 'fileIn' && el.files[0]) return onFile(el.files[0]);
  switch (el.dataset.act) {
    case 'defCur': t.defaultCurrency = el.value; t.last = {}; break;
    case 'acctCur': t.acct = el.value; break;
    case 'potRate': {
      const v = parseAmount(el.value);
      t.potRates ||= {};
      if (v > 0) t.potRates[el.dataset.c] = v; else delete t.potRates[el.dataset.c];
      break;
    }
    case 'baseCur': t.baseCurrency = el.value; break;
    case 'rate': {
      const v = parseAmount(el.value);
      if (v > 0) t.rates[el.dataset.c] = v; else delete t.rates[el.dataset.c];
      break;
    }
    default: return;
  }
  await save();
});

main.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target.dataset.form;
  const t = T();
  if (f === 'addMember') {
    const v = $('#newName').value.trim();
    if (!v) return;
    if (t.members.some((m) => m.name === v)) return toast('الاسم موجود');
    t.members.push({ id: uid(), name: v });
    await save();
    $('#newName').focus();
  } else if (f === 'addTrip') {
    const v = $('#newTrip').value.trim();
    if (!v) return;
    const n = newTrip(v);
    n.currencies = [...t.currencies];
    n.defaultCurrency = t.defaultCurrency;
    n.baseCurrency = t.baseCurrency;
    await db.saveTrip(n);
    S.trips.push(n);
    await pickTrip(n.id);
    toast('أُنشئت الرحلة');
  } else if (f === 'setPin') {
    const v = $('#newPin').value.trim();
    if (!/^\d{4,12}$/.test(v)) return toast('الرمز أرقام فقط، 4 على الأقل');
    const salt = uid();
    S.lock = { salt, hash: await pinHash(v, salt) };
    S.unlocked = true;
    await db.setMeta('lock', S.lock);
    render();
    toast('حُفظ الرمز — الأرصدة ظاهرة الآن');
  } else if (f === 'addCat') {
    const v = $('#newCat').value.trim();
    if (!v || t.cats.includes(v)) return;
    t.cats.push(v);
    await save();
  } else if (f === 'addCur') {
    const v = $('#newCur').value.trim();
    if (!v || t.currencies.includes(v)) return;
    t.currencies.push(v);
    await save();
  }
});

$('#nav').addEventListener('click', (e) => {
  const b = e.target.closest('button[data-tab]');
  if (!b) return;
  S.tab = b.dataset.tab;
  S.open = S.confirm = S.edit = null; S.showDel = false;
  render();
  window.scrollTo(0, 0);
  if (S.tab === 'more') showVersion();
});

$('#tripSel').addEventListener('change', (e) => pickTrip(e.target.value));

async function pickTrip(id) {
  S.trip = S.trips.find((x) => x.id === id);
  S.open = S.confirm = S.edit = null;
  await db.setMeta('current', id);
  render();
}

// ---------- التشغيل والتحديث بدون إنترنت ----------
async function showVersion() {
  try {
    const txt = await (await fetch('./sw.js')).text();
    const m = txt.match(/VERSION\s*=\s*'([^']+)'/);
    if (m) S.version = m[1];
    const el = $('#ver');
    if (el && m) el.textContent = m[1];
  } catch {}
}

function setupSW() {
  if (!('serviceWorker' in navigator)) return;
  let wantReload = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (wantReload) location.reload();
  });
  const offer = (worker) => {
    const bar = $('#update');
    bar.hidden = false;
    $('button', bar).onclick = () => { wantReload = true; worker.postMessage('skipWaiting'); };
  };
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    if (reg.waiting && navigator.serviceWorker.controller) offer(reg.waiting);
    reg.addEventListener('updatefound', () => {
      const w = reg.installing;
      w.addEventListener('statechange', () => {
        if (w.state === 'installed' && navigator.serviceWorker.controller) offer(w);
      });
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
  }).catch(() => {});
}

// ---------- النسخ التلقائي إلى GitHub ----------
const SY = { busy: false, timer: 0, last: null, err: '' };

function backupJson() {
  return JSON.stringify({ app: 'trip-expenses', version: 1, exportedAt: Date.now(), trips: S.trips }, null, 1);
}

function syncStatusText() {
  if (!S.sync || !S.sync.token) return 'غير مفعّل.';
  if (SY.busy) return 'جارٍ الرفع…';
  if (SY.err) return 'لم يُرفع: ' + SY.err;
  if (!navigator.onLine) return 'بلا إنترنت — سيُرفع حين يعود.';
  return SY.last ? 'آخر رفع: ' + dateTime(SY.last) : 'لم يُرفع بعد.';
}
const showSyncStatus = () => { const el = $('#syncStatus'); if (el) el.textContent = syncStatusText(); };

function scheduleSync() {
  if (!S.sync || !S.sync.token) return;
  db.setMeta('syncDirty', true);
  clearTimeout(SY.timer);
  SY.timer = setTimeout(() => runSync(), 4000);
}

async function runSync(manual = false) {
  if (!S.sync || !S.sync.token || SY.busy) return;
  if (!(await db.getMeta('syncDirty'))) return;
  if (!navigator.onLine) { showSyncStatus(); if (manual) toast('لا يوجد إنترنت'); return; }
  SY.busy = true; SY.err = ''; showSyncStatus();
  try {
    await sync.upload(S.sync, backupJson(), 'نسخة ' + dateTime(Date.now()));
    SY.last = Date.now();
    await db.setMeta('syncDirty', false);
    await db.setMeta('syncLast', SY.last);
    if (manual) toast('رُفعت النسخة');
  } catch (err) {
    SY.err = err.message || 'تعذّر الرفع';
    if (manual) toast(SY.err);
    clearTimeout(SY.timer);
    SY.timer = setTimeout(() => runSync(), 60000);
  }
  SY.busy = false;
  showSyncStatus();
}

window.addEventListener('online', () => runSync());

async function start() {
  await db.init();
  S.trips = (await db.allTrips()).map(normalizeTrip);
  if (!S.trips.length) {
    const n = newTrip('رحلة العائلة');
    await db.saveTrip(n);
    S.trips.push(n);
  }
  const curId = await db.getMeta('current');
  S.trip = S.trips.find((x) => x.id === curId) || S.trips[0];
  S.sync = await sync.getCfg();
  S.lock = (await db.getMeta('lock')) || null;
  setupLock();
  SY.last = await db.getMeta('syncLast');
  db.setOnChange(scheduleSync);
  render();
  setupSW();
  runSync();
  showVersion();
}

start();
