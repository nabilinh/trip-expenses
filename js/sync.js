// النسخ إلى مستودع GitHub خاص: ملف واحد backup.json فيه كل الرحلات.
// كل رفع = commit جديد، فـ GitHub يحفظ كل النسخ السابقة أيضاً.
import * as db from './store.js';

const API = 'https://api.github.com';
const DEFAULT = { repo: 'nabilinh/trip-data', path: 'backup.json', token: '' };

export async function getCfg() {
  return { ...DEFAULT, ...((await db.getMeta('sync')) || {}) };
}
export const setCfg = (c) => db.setMeta('sync', c);

function b64enc(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}

function errMsg(status) {
  if (status === 401) return 'المفتاح غير صحيح أو انتهت صلاحيته';
  if (status === 403) return 'المفتاح لا يملك صلاحية الكتابة في المستودع';
  if (status === 404) return 'المستودع غير موجود أو المفتاح لا يصل إليه';
  if (status === 409 || status === 422) return 'تعارض مؤقت، سيُعاد الرفع';
  return 'تعذّر الاتصال بـ GitHub';
}

function req(cfg, method, { body, raw } = {}) {
  return fetch(`${API}/repos/${cfg.repo}/contents/${cfg.path}`, {
    method,
    cache: 'no-store',
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

export async function upload(cfg, text, message) {
  let sha;
  const g = await req(cfg, 'GET');
  if (g.ok) sha = (await g.json()).sha;
  else if (g.status !== 404) throw new Error(errMsg(g.status));
  const p = await req(cfg, 'PUT', { body: { message, content: b64enc(text), sha } });
  if (!p.ok) throw new Error(errMsg(p.status));
}

export async function download(cfg) {
  const g = await req(cfg, 'GET', { raw: true });
  if (g.status === 404) throw new Error('لا توجد نسخة في المستودع بعد');
  if (!g.ok) throw new Error(errMsg(g.status));
  return g.text();
}
