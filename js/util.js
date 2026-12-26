// أدوات صغيرة: تنسيق الأرقام والتاريخ، قراءة المبالغ، الحماية من HTML.

// الرموز الرسمية (ISO) للعملات؛ ما ليس هنا يُعرض كما كُتب. القيمة المحفوظة لا تتغيّر.
const CODES = { 'دج': 'DZD', 'ر.س': 'SAR', '€': 'EUR', '$': 'USD', 'د.ت': 'TND', 'د.إ': 'AED', 'ج.م': 'EGP', 'د.م': 'MAD', '£': 'GBP' };
// العلم مع الرمز (أعلام الإيموجي تظهر على أندرويد وآيفون)
const FLAGS = { DZD: '🇩🇿', SAR: '🇸🇦', EUR: '🇪🇺', USD: '🇺🇸', TND: '🇹🇳', AED: '🇦🇪', EGP: '🇪🇬', MAD: '🇲🇦', GBP: '🇬🇧' };
export const flag = (c) => FLAGS[CODES[c] || c] || '';
// الرمز مع العلم، للنصوص (الملخص والحركة): «🇩🇿 DZD»
export const code = (c) => { const k = CODES[c] || c; return FLAGS[k] ? `${FLAGS[k]} ${k}` : k; };
export const isoCode = (c) => CODES[c] || c;
const NAMES = { DZD: 'الدينار', SAR: 'الريال', USD: 'الدولار', EUR: 'الأورو', TND: 'الدينار التونسي', AED: 'الدرهم', EGP: 'الجنيه', MAD: 'الدرهم المغربي', GBP: 'الجنيه الإسترليني' };
// اسم العملة بالعربية للجمل المفهومة (بالدينار، بالريال...)؛ وإلا الرمز
export const curName = (c) => NAMES[CODES[c] || c] || (CODES[c] || c);

// بلا كسور أبداً: كل مبلغ يُعرض مقرَّباً إلى أقرب عدد صحيح
const nf = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }); // رقم واحد بعد الفاصلة إن وُجد كسر (حتى لا يبدو التحويل خاطئاً)

// قروش → نص بأرقام لاتينية: 1,250.5
export const money = (cents) => nf.format(cents / 100);

// نص يكتبه المستخدم → رقم (يقبل ٠-٩ والفاصلة العربية)
export function parseAmount(s) {
  if (s == null) return NaN;
  s = String(s).trim()
    .replace(/[٠-٩]/g, (d) => d.charCodeAt(0) - 1632)
    .replace(/[۰-۹]/g, (d) => d.charCodeAt(0) - 1776)
    .replace(/[٫,،]/g, '.')
    .replace(/[\s٬]/g, '');
  if (!/^\d*\.?\d+$|^\d+\.$/.test(s)) return NaN;
  return Math.round(parseFloat(s) * 100) / 100;
}

const p2 = (n) => String(n).padStart(2, '0');
// 2026-12-10 14:30 — بلا ثوانٍ
export function dateTime(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}
export const today = () => dateTime(Date.now()).slice(0, 10);
// لخانة datetime-local: 2026-12-10T14:30 (بالتوقيت المحلي)
export const localInput = (ms) => dateTime(ms).replace(' ', 'T');
export function fromLocalInput(v) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || '');
  return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5]).getTime() : NaN;
}

export const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => (
  { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch {}
    ta.remove();
    return ok;
  }
}

// حفظ ملف: المشاركة إن أمكن (آيفون/أندرويد)، وإلا تنزيل عادي
export async function saveFile(name, text, type) {
  const blob = new Blob([text], { type });
  try {
    const file = new File([blob], name, { type });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: name });
      return;
    }
  } catch (e) {
    if (e && e.name === 'AbortError') return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}
