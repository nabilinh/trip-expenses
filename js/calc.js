import { code } from './util.js';
// الحسابات فقط — بلا واجهة. كل المبالغ تُحسب بالقروش (أعداد صحيحة) لتفادي أخطاء الكسور.
// كل عملة حسابها منفصل تماماً.

export const toC = (x) => Math.round(Number(x) * 100);

// يقسم مبلغاً (بالقروش) بالتساوي، والقروش الباقية للأوائل
// بأعداد صحيحة فقط (بلا كسور): الوحدات الباقية تُعطى للأوائل
// seed: يدوّر من يأخذ الوحدة الزائدة من عملية إلى أخرى، فلا يتحمّلها الشخص نفسه دائماً
export function split(cents, ids, seed = 0) {
  const out = {};
  const n = ids.length;
  if (!n) return out;
  if (cents < 0) { const pos = split(-cents, ids, seed); for (const id in pos) out[id] = -pos[id]; return out; }
  // القسمة بدقة رقم واحد بعد الفاصلة (10 من المئة): 10 على 3 = 3.4 و3.3 و3.3
  const U = 10;
  const units = Math.round(cents / U);
  const base = Math.trunc(units / n);
  const rest = units - base * n;
  const start = Math.abs(Math.trunc(seed)) % n;
  ids.forEach((id, i) => {
    out[id] = (base + ((i - start + n) % n < rest ? 1 : 0)) * U;
  });
  return out;
}
const seedOf = (op) => Math.trunc((op.at || 0) / 1000);

// يقسم مبلغاً (بالقروش) بنسبة أوزان {id: وزن}، بأعداد صحيحة؛ الوحدات الباقية لأكبر الكسور
export function splitBy(cents, weights) {
  const out = {};
  const ids = Object.keys(weights).filter((id) => weights[id] > 0);
  const W = ids.reduce((a, id) => a + weights[id], 0);
  if (!W) return out;
  const U = 10;
  const units = Math.round(cents / U);
  const raw = ids.map((id) => [id, (units * weights[id]) / W]);
  let left = units;
  for (const [id, x] of raw) { out[id] = Math.floor(x); left -= out[id]; }
  raw.sort((a, b) => (b[1] - Math.floor(b[1])) - (a[1] - Math.floor(a[1])));
  for (let i = 0; i < left; i++) out[raw[i % raw.length][0]] += 1;
  for (const id in out) out[id] *= U;
  return out;
}

// صرف العملة: نصيب كل فرد من المدفوع (sf) والمأخوذ (st)
// «مبالغ مختلفة» (exCustom): المدفوع كما كُتب لكل فرد، والمأخوذ بالنسبة نفسها؛ وإلا بالتساوي
export function exParts(trip, op) {
  if (op.exCustom) {
    const sf = {};
    for (const id in op.exCustom) if (toC(op.exCustom[id])) sf[id] = toC(op.exCustom[id]);
    return { sf, st: splitBy(toC(op.toAmount), sf) };
  }
  const ids = idsOf(trip, op);
  return { sf: split(toC(op.fromAmount), ids, seedOf(op)), st: split(toC(op.toAmount), ids, seedOf(op)) };
}

const emptyCash = () => ({ received: 0, spent: 0, exIn: 0, exOut: 0, trustIn: 0, trustOut: 0, paidOut: 0, advOut: 0, advIn: 0, advSpent: 0 });
const emptyMem = () => ({ shared: 0, personal: 0, given: 0, exch: 0, moved: 0, taken: 0, setl: 0 }); // setl: جزء moved الآتي من «تسوية»

// «الكل» = الأفراد المشاركون في المصاريف المشتركة فقط (shares !== false).
// يُحسب في كل مرة، فتغيير المشاركين يُصحّح العمليات السابقة أيضاً.
export const sharers = (trip) => trip.members.filter((m) => m.shares !== false).map((m) => m.id);
export function idsOf(trip, op) {
  if (op.mode === 'later') return [];
  if (op.mode === 'all') return sharers(trip);
  if (op.mode === 'custom') return [...new Set([...(toC(op.common || 0) ? sharers(trip) : []), ...Object.keys(op.custom || {})])];
  return op.ids || [];
}

// أجزاء المصروف: [{id, cents, key}] — key = shared (مشترك) أو personal (شخصي)
// «مبالغ مختلفة»: مبلغ مشترك common يُقسَم على «الكل» بالتساوي + مبلغ خاص لكل فرد custom
export function partsOf(trip, op) {
  if (op.mode === 'later') return [];
  const out = [];
  if (op.custom || op.common) {
    const s = split(toC(op.common || 0), sharers(trip), seedOf(op));
    for (const id in s) if (s[id]) out.push({ id, cents: s[id], key: 'shared' });
    for (const id in op.custom || {}) if (toC(op.custom[id])) out.push({ id, cents: toC(op.custom[id]), key: 'personal' });
    return out;
  }
  const ids = idsOf(trip, op);
  const s = split(toC(op.amount), ids, seedOf(op));
  const key = ids.length > 1 ? 'shared' : 'personal';
  for (const id in s) out.push({ id, cents: s[id], key });
  return out;
}

// نصيب كل فرد من مصروف (بالقروش): «لاحقاً» = لا أحد بعد، «مبالغ مختلفة» = كما كُتبت، وإلا بالتساوي
export function sharesOf(trip, op) {
  const out = {};
  for (const p of partsOf(trip, op)) out[p.id] = (out[p.id] || 0) + p.cents;
  return out;
}

// خزنة الرحلة: «صرف عملة» على «الكل» من عملة الحساب (أو من عملة اشتُريت بها) لا يمسّ أرصدة الأفراد.
// تُحفظ كلفة كل عملة مشتراة بعملة الحساب (متوسط سعر الشراء)، وما يُصرف منها من نقد الرحلة
// يُحسب على الأفراد بعملة الحساب بهذا السعر. صرف آخر (لشخص، مبالغ مختلفة، أو من عملة غير مشتراة) كما كان.
export const acctOf = (trip) => trip.acct || trip.defaultCurrency;
export function potInfo(trip) {
  // كل «صرف عملة» على «الكل» داخل الخزنة (مشتراة أو مستلمة). سعر كل عملة بعملة الحساب:
  // المشتراة: متوسط سعر الشراء (يتسلسل من عملة مستلمة بسعرها)؛ المستلمة: السعر المكتوب في «المزيد» (potRates)
  const acct = acctOf(trip);
  const manual = trip.potRates || {};
  const cost = {}, units = {}, bought = {};
  const pot = new Set();
  const rateOf = (c) => c === acct ? 1 : bought[c] ? cost[c] / units[c] : Number(manual[c]) || 0;
  for (const op of [...trip.ops].filter((o) => o.type === 'exchange').sort((a, b) => a.at - b.at)) {
    if (op.mode !== 'all' || op.exCustom) continue;
    const F = op.fromCurrency, T = op.toCurrency;
    const f = toC(op.fromAmount), t = toC(op.toAmount);
    if (!f || !t) continue;
    pot.add(op.id);
    if (T === acct) continue;
    const rf = rateOf(F);
    if (!rf) continue; // سعر العملة المصدر غير معروف بعد
    cost[T] = (cost[T] || 0) + f * rf;
    units[T] = (units[T] || 0) + t;
    bought[T] = true;
  }
  const rate = {};
  for (const c of new Set([...trip.currencies, ...Object.keys(bought), ...Object.keys(manual)])) {
    if (c === acct) continue;
    const r = rateOf(c);
    if (r) rate[c] = r;
  }
  return { acct, rate, pot, bought };
}

export function compute(trip) {
  const PI = potInfo(trip);
  // نصيب من مال الخزنة بعملة مشتراة ⇐ بعملة الحساب بسعر الشراء
  const conv = (c, cents) => PI.rate[c] ? [PI.acct, Math.round((cents * PI.rate[c]) / 10) * 10] : [c, cents];
  const cash = {};   // cash[عملة]
  const mem = {};    // mem[فرد][عملة]
  const trusts = {}; // الأمانات: id → {op, delivered}
  const paid = {};   // ما دفعه فرد من جيبه عن الآخرين: paid[الدافع][عملة][فرد]
  const pending = []; // مصاريف لم تُقسَّم بعد
  const adv = {};     // العُهَد: adv[فرد][عملة] = ما بقي معه من مال الرحلة
  const A = (id, c) => { (adv[id] ??= {})[c] ??= 0; return adv[id]; };
  const C = (c) => (cash[c] ??= emptyCash());
  const M = (id, c) => ((mem[id] ??= {})[c] ??= emptyMem());
  for (const m of trip.members) mem[m.id] = {};

  for (const op of trip.ops) {
    if (op.type === 'trust_in') {
      C(op.currency).trustIn += toC(op.amount);
      trusts[op.id] = { op, delivered: 0, added: 0 };
    }
  }

  for (const op of trip.ops) {
    switch (op.type) {
      case 'payout': { // دفع لفرد: لمصاريفه (من رصيده) أو عُهدة يصرفها على الرحلة
        const a = toC(op.amount);
        if (op.purpose === 'advance') { C(op.currency).advOut += a; A(op.to, op.currency)[op.currency] += a; }
        else {
          C(op.currency).paidOut += a;
          // dCur: يُخصم من رصيده بعملة أخرى بمبلغ يكتبه المستخدم؛ dv: بنفس العملة؛ القديم: بسعر الشراء
          const [mc, mv] = op.dCur ? [op.dCur, toC(op.dAmount)] : op.dv || !PI.bought[op.currency] ? [op.currency, a] : conv(op.currency, a);
          M(op.to, mc).taken += mv;
        }
        break;
      }
      case 'adv_return': { // إرجاع ما بقي من العُهدة
        const a = toC(op.amount);
        C(op.currency).advIn += a;
        A(op.from, op.currency)[op.currency] -= a;
        break;
      }
      case 'receipt': {
        const a = toC(op.amount);
        C(op.currency).received += a;
        M(op.from, op.currency).given += a;
        break;
      }
      case 'expense': {
        const a = toC(op.amount);
        // دفعه فرد من جيبه: لا يخرج من النقد في يدي، ويُحسب له كأنه أعطاني المبلغ
        // من عُهدة فرد: لا يخرج من يدي الآن (خرج حين أعطيته العُهدة)، وتنقص عُهدته
        if (op.fromAdv) { C(op.currency).advSpent += a; A(op.fromAdv, op.currency)[op.currency] -= a; }
        else C(op.currency).spent += op.paidBy ? 0 : a;
        if (op.paidBy) M(op.paidBy, op.currency).given += a;
        const sh = sharesOf(trip, op);
        if (op.mode === 'later') pending.push(op);
        for (const p of partsOf(trip, op)) {
          const [mc, mv] = [op.currency, p.cents];
          M(p.id, mc)[p.key] += mv;
        }
        if (op.paidBy) {
          const P = ((paid[op.paidBy] ??= {})[op.currency] ??= {});
          for (const id in sh) P[id] = (P[id] || 0) + sh[id];
        }
        break;
      }
      case 'exchange': {
        const f = toC(op.fromAmount), t = toC(op.toAmount);
        C(op.fromCurrency).exOut += f;
        C(op.toCurrency).exIn += t;
        if (PI.pot.has(op.id)) break; // من الخزنة: الأرصدة لا تتغيّر
        const { sf, st } = exParts(trip, op);
        for (const id in sf) M(id, op.fromCurrency).exch -= sf[id];
        for (const id in st) M(id, op.toCurrency).exch += st[id];
        break;
      }
      case 'convert': { // تحويل رصيد فرد من عملة إلى أخرى بسعر يكتبه المستخدم؛ النقد لا يتغيّر
        C(op.fromCurrency); C(op.toCurrency);
        M(op.from, op.fromCurrency).exch -= toC(op.fromAmount);
        M(op.from, op.toCurrency).exch += toC(op.toAmount);
        break;
      }
      case 'settle': { // تسوية مع من دفع من جيبه (المحل): كل نصيب يُنقل من حسابه إلى حساب الفرد، ويُطرح من «ما دفعه من جيبه»
        C(op.currency);
        const P = ((paid[op.payer] ??= {})[op.currency] ??= {});
        for (const id in op.parts || {}) {
          const a = toC(op.parts[id]);
          M(op.payer, op.currency).moved -= a; M(op.payer, op.currency).setl -= a;
          M(id, op.currency).moved += a; M(id, op.currency).setl += a;
          P[id] = (P[id] || 0) - a;
        }
        if (op.self) P[op.payer] = (P[op.payer] || 0) - toC(op.self);
        break;
      }
      case 'zero': { // تصفير الأرصدة (إقفال): يُطرح رصيد كل فرد بكل عملة كما كان وقتها؛ النقد لا يتغيّر
        for (const id in op.parts || {}) for (const c in op.parts[id]) { C(c); M(id, c).moved -= toC(op.parts[id][c]); }
        break;
      }
      case 'transfer': { // نقل مبلغ من حساب فرد إلى حساب فرد؛ النقد في يدي لا يتغيّر
        const a = toC(op.amount);
        C(op.currency);
        M(op.from, op.currency).moved -= a;
        M(op.to, op.currency).moved += a;
        break;
      }
      case 'trust_add': { // استلام إضافي لأمانة موجودة: يدخل النقد ويزيد الأمانة
        const a = toC(op.amount);
        const tr = trusts[op.trustId];
        C(tr ? tr.op.currency : op.currency).trustIn += a;
        if (tr) tr.added += a;
        break;
      }
      case 'trust_out': {
        const a = toC(op.amount);
        const tr = trusts[op.trustId];
        const cur = tr ? tr.op.currency : op.currency;
        C(cur).trustOut += a;
        if (tr) tr.delivered += a;
        break;
      }
    }
  }

  for (const c in cash) {
    const x = cash[c];
    x.trip = x.received - x.spent + x.exIn - x.exOut - x.paidOut - x.advOut + x.advIn;
    x.trust = x.trustIn - x.trustOut;
    x.total = x.trip + x.trust;
  }
  for (const id in mem) {
    for (const c in mem[id]) {
      const x = mem[id][c];
      x.total = x.shared + x.personal;
      x.balance = x.given + x.exch + x.moved - x.total - x.taken; // موجب = له، سالب = عليه
    }
  }
  for (const id in trusts) {
    const t = trusts[id];
    t.amount = toC(t.op.amount);
    t.remaining = t.amount + t.added - t.delivered;
  }

  // العملات المستعملة بترتيب قائمة الرحلة
  const used = trip.currencies.filter((c) => cash[c]);
  for (const c in cash) if (!used.includes(c)) used.push(c);

  // مجموع العُهَد الباقية عند الأفراد لكل عملة
  for (const id in adv) for (const c in adv[id]) { C(c).advHeld = (C(c).advHeld || 0) + adv[id][c]; }

  for (const p in paid) {
    for (const c in paid[p]) {
      for (const id in paid[p][c]) if (!paid[p][c][id]) delete paid[p][c][id];
      if (!Object.keys(paid[p][c]).length) delete paid[p][c];
    }
    if (!Object.keys(paid[p]).length) delete paid[p];
  }
  for (const c in PI.rate) if (cash[c]) cash[c].potValue = Math.round((cash[c].trip * PI.rate[c]) / 10) * 10;
  // الصافي بعملة الحساب: كل العملات بسعر الخزنة؛ ما لا سعر له يبقى منفصلاً
  const net = {};
  for (const id in mem) {
    let v = 0; const rest = {};
    for (const c in mem[id]) {
      const b = mem[id][c].balance;
      if (!b) continue;
      if (c === PI.acct) v += b;
      else if (PI.rate[c]) v += Math.round((b * PI.rate[c]) / 10) * 10;
      else rest[c] = b;
    }
    net[id] = { v, rest };
  }
  return { net, pot: PI, cash, mem, trusts, paid, pending, adv, hasTaken: trip.ops.some((o) => o.type === 'payout' && o.purpose !== 'advance'), used, hasExchange: trip.ops.some((o) => (o.type === 'exchange' && !PI.pot.has(o.id)) || o.type === 'convert'), hasTransfer: trip.ops.some((o) => o.type === 'transfer' || o.type === 'settle') };
}

// التسوية: رصيد كل فرد بعملة واحدة حسب الأسعار المكتوبة. يرجع null إن نقص سعر.
export function settle(trip, res) {
  const base = trip.baseCurrency;
  const rates = trip.rates || {};
  const out = {};
  for (const m of trip.members) {
    let sum = 0, missing = false;
    for (const c in res.mem[m.id] || {}) {
      const bal = res.mem[m.id][c].balance;
      if (!bal) continue;
      const r = c === base ? 1 : Number(rates[c]);
      if (!r) { missing = true; continue; }
      sum += bal * r;
    }
    out[m.id] = missing ? null : Math.round(sum);
  }
  return out;
}

// هل للفرد أي عملية؟ (لمنع حذفه)
// هل للفرد علاقة بهذه العملية (دافع، مستلم، مستفيد، صاحب عُهدة...)
export function opInvolves(trip, o, id) {
  if (o.type === 'settle') return o.payer === id || !!(o.parts || {})[id];
  if (o.type === 'zero') return !!(o.parts || {})[id];
  return o.from === id || o.paidBy === id || o.fromAdv === id || (o.type === 'payout' && o.to === id) || (o.type === 'transfer' && o.to === id) || ((o.ids || o.mode) && idsOf(trip, o).includes(id));
}

export function memberUsed(trip, id) {
  return trip.ops.some((o) => opInvolves(trip, o, id));
}

export function currencyUsed(trip, c) {
  return trip.ops.some((o) => o.currency === c || o.fromCurrency === c || o.toCurrency === c);
}

// حركة حساب فرد: لكل عملة سطور {at, title, sub, debit (عليه), credit (له)}
// title = الملاحظة إن وُجدت (هي الأهم)، وإلا الوصف؛ sub = الوصف ونوع النصيب
export function statement(trip, id) {
  const PI = potInfo(trip);
  const conv = (c, cents) => PI.rate[c] ? [PI.acct, Math.round((cents * PI.rate[c]) / 10) * 10, `${(cents / 100).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${code(c)}`] : [c, cents, ''];
  const out = {};
  let opId = null;
  const add = (c, at, title, sub, debit, credit) => { if (debit < 0) { credit += -debit; debit = 0; } if (credit < 0) { debit += -credit; credit = 0; } (out[c] ??= []).push({ at, title, sub, debit, credit, opId }); };
  const name = (x) => (trip.members.find((m) => m.id === x) || { name: '؟' }).name;
  const pick = (note, desc, tag) => note
    ? [note, [tag, desc].filter(Boolean).join(' · ')]
    : [desc, tag];
  // غير المصروف: نوع العملية أولاً، ثم الملاحظة
  const pickT = (note, desc, tag) => [note ? `${desc} — ${note}` : desc, tag];
  for (const op of [...trip.ops].sort((a, b) => a.at - b.at)) {
    opId = op.id;
    if (op.type === 'receipt' && op.from === id) add(op.currency, op.at, ...pickT(op.note, 'استلام', ''), 0, toC(op.amount));
    if (op.type === 'expense') {
      const desc = op.desc || 'مصروف';
      const custom = !!(op.custom || op.common);
      const n = idsOf(trip, op).length;
      for (const p of partsOf(trip, op)) {
        if (p.id !== id) continue;
        const num = Number(toC(op.amount) / 100).toLocaleString('en-US', { maximumFractionDigits: 1 });
        const tag = (custom ? `${p.key === 'shared' ? 'نصيبه من المشترك' : 'خاص به'} · من ${num}` : n > 1 ? `من ${num} على ${n}` : '').replace(/ (?!·)(?<!·)/g, '\u00a0'); // لا ينكسر على سطرين // المبلغ نفسه هو نصيبه وبنفس العملة
        const note = (op.notes || {})[p.key === 'shared' ? '__common' : id];
        const [mc, mv, orig] = [op.currency, p.cents, ""];
        add(mc, op.at, ...pick(note, desc, [tag, orig].filter(Boolean).join(' · ')), mv, 0);
      }
      if (op.paidBy === id) add(op.currency, op.at, desc, 'دفعه من جيبه', 0, toC(op.amount));
    }
    if (op.type === 'exchange' && !PI.pot.has(op.id)) {
      const { sf, st } = exParts(trip, op);
      if (sf[id]) {
        add(op.fromCurrency, op.at, ...pickT(op.note, `صرف إلى ${code(op.toCurrency)}`, ''), sf[id], 0);
        add(op.toCurrency, op.at, ...pickT(op.note, `صرف من ${code(op.fromCurrency)}`, ''), 0, st[id]);
      }
    }
    if (op.type === 'payout' && op.purpose !== 'advance' && op.to === id) {
      const [mc, mv, orig] = op.dCur ? [op.dCur, toC(op.dAmount), `${Number(op.amount).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${code(op.currency)}`]
        : op.dv || !PI.bought[op.currency] ? [op.currency, toC(op.amount), ''] : conv(op.currency, toC(op.amount));
      // بعملة غير عملة الرصيد: العنوان يذكر ما أخذه فعلاً، والسطر الثاني من أي رصيد خُصم
      const fx = mc !== op.currency;
      const got = `${Number(op.amount).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${code(op.currency)}`;
      add(mc, op.at, ...pickT(op.note, `أخذ ${got} نقداً`, fx ? `خُصم من رصيده بـ${code(mc)}` : ''), mv, 0); // المبلغ في العنوان، فلا يُكرَّر تحته
    }
    if (op.type === 'convert' && op.from === id) {
      const lbl = `تحويل ${Number(op.fromAmount).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${code(op.fromCurrency)} ← ${Number(op.toAmount).toLocaleString('en-US', { maximumFractionDigits: 1 })} ${code(op.toCurrency)}`;
      add(op.fromCurrency, op.at, ...pickT(op.note, lbl, ''), toC(op.fromAmount), 0);
      add(op.toCurrency, op.at, ...pickT(op.note, lbl, ''), 0, toC(op.toAmount));
    }
    if (op.type === 'zero' && (op.parts || {})[id]) for (const [c, v0] of Object.entries(op.parts[id])) {
      const v = toC(v0);
      add(c, op.at, ...pickT(op.note, 'تصفير الرصيد (إقفال)', ''), v > 0 ? v : 0, v < 0 ? -v : 0);
    }
    if (op.type === 'settle') {
      const pn = name(op.payer);
      if (op.payer === id) for (const [mid, v] of Object.entries(op.parts || {})) add(op.currency, op.at, ...pickT(op.note, `تسوية مع ${name(mid)}`, ''), toC(v), 0);
      else if ((op.parts || {})[id]) add(op.currency, op.at, ...pickT(op.note, `تسوية ما دفعه ${pn} عنه`, ''), 0, toC(op.parts[id]));
    }
    if (op.type === 'transfer') {
      const nt = op.note ? ' — ' + op.note : '';
      if (op.from === id) add(op.currency, op.at, 'تحمّل عن ' + name(op.to) + nt, 'نقل بين حسابين', toC(op.amount), 0);
      if (op.to === id) add(op.currency, op.at, 'تحمّله عنه ' + name(op.from) + nt, 'نقل بين حسابين', 0, toC(op.amount));
    }
  }
  return out;
}
