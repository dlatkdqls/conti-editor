// 💾 저장: 고른 폴더에 최신 파일은 위에, 이전 것은 _버전 폴더에 V번호로 (PC 크롬·엣지)
// 탭(안드로이드)은 폴더에 바로 쓸 수 없어 파일로 내보내고, PC의 '가사지_받기' 가 같은 규칙으로 정리한다.
/* eslint-disable @typescript-eslint/no-explicit-any */

const DB = 'stool-savefolder';
const KEY = 'docs';
const VER = '_버전';

function idb(): Promise<IDBDatabase> {
  return new Promise((ok, no) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('h');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => no(r.error);
  });
}
async function getHandle(): Promise<any | null> {
  try {
    const db = await idb();
    return await new Promise((ok) => {
      const q = db.transaction('h').objectStore('h').get(KEY);
      q.onsuccess = () => ok(q.result || null);
      q.onerror = () => ok(null);
    });
  } catch { return null; }
}
async function putHandle(h: any) {
  const db = await idb();
  await new Promise<void>((ok) => {
    const t = db.transaction('h', 'readwrite');
    t.objectStore('h').put(h, KEY);
    t.oncomplete = () => ok();
    t.onerror = () => ok();
  });
}

export const canFolder = () => typeof (window as any).showDirectoryPicker === 'function';

/** 저장 폴더 고르기 (버튼을 누른 순간에만 부를 것) */
export async function pickFolder(): Promise<string | null> {
  if (!canFolder()) return null;
  try {
    const h = await (window as any).showDirectoryPicker({ id: 'stool-docs', mode: 'readwrite' });
    await putHandle(h);
    return h.name;
  } catch { return null; }
}
export async function folderName(): Promise<string | null> {
  const h = await getHandle();
  return h ? h.name : null;
}

/** 파일 이름: 문서 이름에서 끝의 V01 · _수정 같은 버전 표시는 뺀다 (버전은 _버전 폴더가 맡음) */
export function baseFileName(title: string): string {
  let t = (title || '문서').trim();
  t = t.replace(/[\s_]*(수정|최신)$/u, '').replace(/[\s_]*[Vv]\d+([._]\d+)?$/u, '').trim();
  return (t || '문서').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, '_');
}

const stamp = () => {
  const d = new Date(), p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
};

export type SaveResult = { ok: true; folder: string; file: string; moved: string | null } | { ok: false; why: 'nofolder' | 'denied' | 'error'; msg?: string };

/** 폴더에 저장: 같은 이름 파일이 있고 내용이 다르면 그 파일을 _버전/이름_V##_날짜.md 로 옮긴 뒤 새로 쓴다 */
export async function saveToFolder(title: string, text: string): Promise<SaveResult> {
  const h = await getHandle();
  if (!h) return { ok: false, why: 'nofolder' };
  try {
    let perm = await h.queryPermission?.({ mode: 'readwrite' });
    if (perm !== 'granted') perm = await h.requestPermission?.({ mode: 'readwrite' });
    if (perm !== 'granted') return { ok: false, why: 'denied' };
    const base = baseFileName(title);
    const r = await writeVersioned(h, base, '.md', text, async (f) => (await f.text()).replace(/\r\n/g, '\n') === text);
    const file = r.file, moved = r.moved.length ? r.moved[r.moved.length - 1] : null;
    return { ok: true, folder: h.name, file, moved };
  } catch (e) {
    return { ok: false, why: 'error', msg: String((e as Error)?.message || e) };
  }
}

/** 폴더 dir 에 name 을 쓴다. 같은 이름이 있으면 먼저 _버전/<base>_V##_날짜<ext> 로 옮긴다.
 *  옛 방식 파일(<base>_V##<ext>)이 위에 남아 있으면 그것도 _버전으로 옮긴다. 옮긴 파일 이름을 돌려준다 */
export async function writeVersioned(dir: any, base: string, ext: string, data: Blob | string, same?: (old: File) => Promise<boolean>): Promise<{ file: string; moved: string[]; ver: number }> {
  const file = base + ext;
  const esc = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const vd = await dir.getDirectoryHandle(VER, { create: true });
  let n = 0;
  const reV = new RegExp(`^${esc}_V(\\d+)`, 'i');
  for await (const k of vd.keys()) { const m = reV.exec(k); if (m) n = Math.max(n, +m[1]); }
  const moved: string[] = [];
  const move = async (from: string, to: string) => {
    const f = await (await dir.getFileHandle(from)).getFile();
    const w = await (await vd.getFileHandle(to, { create: true })).createWritable();
    await w.write(f); await w.close();
    await dir.removeEntry(from);
    moved.push(to);
  };
  // 옛 방식: 위에 있던 이름_V03.ddsb 같은 파일들
  const reOld = new RegExp(`^${esc}_V(\\d+)${ext.replace('.', '\\.')}$`, 'i');
  const olds: [string, number][] = [];
  for await (const [k, h] of dir.entries()) { if (h.kind !== 'file') continue; const m = reOld.exec(k); if (m) olds.push([k, +m[1]]); }
  olds.sort((a, b) => a[1] - b[1]);
  for (const [k, v] of olds) { if (v > n) n = v; await move(k, k); }
  let cur: File | null = null;
  try { cur = await (await dir.getFileHandle(file)).getFile(); } catch { cur = null; }
  if (cur && !(same && (await same(cur)))) {
    n += 1;
    await move(file, `${base}_V${String(n).padStart(2, '0')}_${stamp()}${ext}`);
  }
  const w = await (await dir.getFileHandle(file, { create: true })).createWritable();
  await w.write(data); await w.close();
  return { file, moved, ver: n + 1 };
}
