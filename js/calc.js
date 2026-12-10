import { code } from './util.js';
// الحسابات فقط — بلا واجهة. كل المبالغ تُحسب بالقروش (أعداد صحيحة) لتفادي أخطاء الكسور.
// كل عملة حسابها منفصل تماماً.

export const toC = (x) => Math.round(Number(x) * 100);

// يقسم مبلغاً (بالقروش) بالتساوي، والقروش الباقية للأوائل
export function split(cents, ids) {
  const out = {};
  const n = ids.length;
  if (!n) return out;
  const base = Math.trunc(cents / n);
  let rest = cents - base * n;
  for (const id of ids) {
    out[id] = base + (rest > 0 ? 1 : 0);
    if (rest > 0) rest--;
  }
  return out;
}

const emptyCash = () => ({ received: 0, spent: 0, exIn: 0, exOut: 0, trustIn: 0, trustOut: 0 });
const emptyMem = () => ({ shared: 0, personal: 0, given: 0, exch: 0, moved: 0 });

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
    const s = split(toC(op.common || 0), sharers(trip));
    for (const id in s) if (s[id]) out.push({ id, cents: s[id], key: 'shared' });
    for (const id in op.custom || {}) if (toC(op.custom[id])) out.push({ id, cents: toC(op.custom[id]), key: 'personal' });
    return out;
  }
  const ids = idsOf(trip, op);
  const s = split(toC(op.amount), ids);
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

export function compute(trip) {
  const cash = {};   // cash[عملة]
  const mem = {};    // mem[فرد][عملة]
  const trusts = {}; // الأمانات: id → {op, delivered}
  const paid = {};   // ما دفعه فرد من جيبه عن الآخرين: paid[الدافع][عملة][فرد]
  const pending = []; // مصاريف لم تُقسَّم بعد
  const C = (c) => (cash[c] ??= emptyCash());
  const M = (id, c) => ((mem[id] ??= {})[c] ??= emptyMem());
  for (const m of trip.members) mem[m.id] = {};

  for (const op of trip.ops) {
    if (op.type === 'trust_in') {
      C(op.currency).trustIn += toC(op.amount);
      trusts[op.id] = { op, delivered: 0 };
    }
  }

  for (const op of trip.ops) {
    switch (op.type) {
      case 'receipt': {
        const a = toC(op.amount);
        C(op.currency).received += a;
        M(op.from, op.currency).given += a;
        break;
      }
      case 'expense': {
        const a = toC(op.amount);
        // دفعه فرد من جيبه: لا يخرج من النقد في يدي، ويُحسب له كأنه أعطاني المبلغ
        C(op.currency).spent += op.paidBy ? 0 : a;
        if (op.paidBy) M(op.paidBy, op.currency).given += a;
        const sh = sharesOf(trip, op);
        if (op.mode === 'later') pending.push(op);
        for (const p of partsOf(trip, op)) M(p.id, op.currency)[p.key] += p.cents;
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
        const ids = idsOf(trip, op);
        const sf = split(f, ids), st = split(t, ids);
        for (const id in sf) M(id, op.fromCurrency).exch -= sf[id];
        for (const id in st) M(id, op.toCurrency).exch += st[id];
        break;
      }
      case 'transfer': { // نقل مبلغ من حساب فرد إلى حساب فرد؛ النقد في يدي لا يتغيّر
        const a = toC(op.amount);
        C(op.currency);
        M(op.from, op.currency).moved -= a;
        M(op.to, op.currency).moved += a;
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
    x.trip = x.received - x.spent + x.exIn - x.exOut;
    x.trust = x.trustIn - x.trustOut;
    x.total = x.trip + x.trust;
  }
  for (const id in mem) {
    for (const c in mem[id]) {
      const x = mem[id][c];
      x.total = x.shared + x.personal;
      x.balance = x.given + x.exch + x.moved - x.total; // موجب = له، سالب = عليه
    }
  }
  for (const id in trusts) {
    const t = trusts[id];
    t.amount = toC(t.op.amount);
    t.remaining = t.amount - t.delivered;
  }

  // العملات المستعملة بترتيب قائمة الرحلة
  const used = trip.currencies.filter((c) => cash[c]);
  for (const c in cash) if (!used.includes(c)) used.push(c);

  return { cash, mem, trusts, paid, pending, used, hasExchange: trip.ops.some((o) => o.type === 'exchange'), hasTransfer: trip.ops.some((o) => o.type === 'transfer') };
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
export function memberUsed(trip, id) {
  return trip.ops.some((o) => o.from === id || o.paidBy === id || (o.type === 'transfer' && o.to === id) || (o.ids && idsOf(trip, o).includes(id)));
}

export function currencyUsed(trip, c) {
  return trip.ops.some((o) => o.currency === c || o.fromCurrency === c || o.toCurrency === c);
}

// حركة حساب فرد: لكل عملة سطور {at, desc, debit (عليه), credit (له)} بنفس تقسيم compute
export function statement(trip, id) {
  const out = {};
  const add = (c, at, desc, debit, credit) => (out[c] ??= []).push({ at, desc, debit, credit });
  const name = (x) => (trip.members.find((m) => m.id === x) || { name: '؟' }).name;
  for (const op of [...trip.ops].sort((a, b) => a.at - b.at)) {
    if (op.type === 'receipt' && op.from === id) add(op.currency, op.at, 'أعطاني' + (op.note ? ' — ' + op.note : ''), 0, toC(op.amount));
    if (op.type === 'expense') {
      const a = toC(op.amount);
      const label = op.desc || 'مصروف';
      const custom = !!(op.custom || op.common);
      const n = idsOf(trip, op).length;
      for (const p of partsOf(trip, op)) {
        if (p.id !== id) continue;
        const note = custom ? (p.key === 'shared' ? ' (نصيبه من المشترك)' : ' (خاص به)') : n > 1 ? ` (نصيبه من ${n})` : '';
        const extra = (op.notes || {})[p.key === 'shared' ? '__common' : id];
        add(op.currency, op.at, label + note + (extra ? ' — ' + extra : ''), p.cents, 0);
      }
      if (op.paidBy === id) add(op.currency, op.at, 'دفعه من جيبه: ' + label, 0, a);
    }
    if (op.type === 'exchange') {
      const ids = idsOf(trip, op);
      const sf = split(toC(op.fromAmount), ids), st = split(toC(op.toAmount), ids);
      if (sf[id]) {
        add(op.fromCurrency, op.at, `صرف إلى ${code(op.toCurrency)}`, sf[id], 0);
        add(op.toCurrency, op.at, `صرف من ${code(op.fromCurrency)}`, 0, st[id]);
      }
    }
    if (op.type === 'transfer') {
      if (op.from === id) add(op.currency, op.at, 'نقل إلى ' + name(op.to) + (op.note ? ' — ' + op.note : ''), toC(op.amount), 0);
      if (op.to === id) add(op.currency, op.at, 'نقل من ' + name(op.from) + (op.note ? ' — ' + op.note : ''), 0, toC(op.amount));
    }
  }
  return out;
}
