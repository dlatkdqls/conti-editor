// 저장: 앱 안 자동 저장(IndexedDB), 프로젝트 파일(.ddsb = zip), PC 폴더 쓰기
import { zip, unzip, strToU8, strFromU8, type Zippable } from 'fflate';
import { relabel, type ColorSpan, type Cut, type DrawLayer, type Layer, type Project } from './model';

/* ---------------- IndexedDB ---------------- */
let dbp: Promise<IDBDatabase> | null = null;
function db(): Promise<IDBDatabase> {
  if (!dbp) {
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open('conti-editor', 1);
      r.onupgradeneeded = () => r.result.createObjectStore('kv');
      r.onsuccess = () => res(r.result);
      r.onerror = () => rej(r.error);
    });
  }
  return dbp;
}
async function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('kv', mode);
    const r = fn(t.objectStore('kv'));
    let val: T | undefined;
    if (r) r.onsuccess = () => { val = r.result; };
    t.oncomplete = () => res(val);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  });
}
export const kvGet = <T>(k: string) => tx<T>('readonly', (s) => s.get(k) as IDBRequest<T>);
export const kvSet = (k: string, v: unknown) => tx('readwrite', (s) => { s.put(v, k); });
export const kvDel = (k: string) => tx('readwrite', (s) => { s.delete(k); });

/* ---------------- 그림 레이어 → PNG ---------------- */
export function canvasToBlob(c: HTMLCanvasElement, type = 'image/png', q?: number): Promise<Blob> {
  return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('그림 변환 실패'))), type, q));
}

export async function flushLayer(l: DrawLayer): Promise<void> {
  if (!l.canvas || l.rev === l.savedRev) return;
  const rev = l.rev;
  const b = await canvasToBlob(l.canvas);
  l.blob = b;
  l.savedRev = rev;
}

export async function flushProject(p: Project): Promise<void> {
  for (const c of p.cuts) for (const l of c.layers) if (l.kind === 'draw') await flushLayer(l);
}

/* ---------------- 직렬화 ---------------- */
interface BlobRef { key: string; blob: Blob }

export function serialize(p: Project): { json: unknown; blobs: BlobRef[] } {
  const blobs: BlobRef[] = [];
  const ref = (key: string, b: Blob | null) => {
    if (!b) return null;
    blobs.push({ key, blob: b });
    return key;
  };
  const tkKey = new Map<Blob, string>(); // 판 영상과 화면에 깐 클립은 같은 파일 — 한 번만 넣는다
  const cuts = p.cuts.map((c) => ({
    id: c.id, no: c.no, w: c.w, h: c.h,
    base: ref(c.id + '.base', c.base), baseName: c.baseName,
    ref: ref(c.id + '.ref', c.ref), refName: c.refName,
    sound: ref(c.id + '.snd', c.sound), soundName: c.soundName,
    thumb: ref(c.id + '.thumb', c.thumb),
    baseVisible: c.baseVisible, activeLayerId: c.activeLayerId,
    memo: c.memo, dialogue: c.dialogue, duration: c.duration, ...(c.gap ? { gap: c.gap } : {}), ...(c.gapOff ? { gapOff: c.gapOff } : {}), modified: c.modified, persp: c.persp || null,
    cam: c.cam || null, tin: c.tin || null, tout: c.tout || null, status: c.status || '', retakes: c.retakes || [],
    takes: (c.takes || []).map((t) => { tkKey.set(t.blob, 'take.' + t.id); return { ...t, blob: ref('take.' + t.id, t.blob) }; }), take: c.take || '', takeOk: !!c.takeOk, reroll: !!c.reroll, ...(c.tc && (c.tc.d?.length || c.tc.m?.length) ? { tc: c.tc } : {}),
    layers: c.layers.map((l) =>
      l.kind === 'draw'
        ? { id: l.id, kind: 'draw', name: l.name, visible: l.visible, opacity: l.opacity, blob: ref(l.id + '.layer', l.blob) }
        : l.kind === 'image'
          ? { id: l.id, kind: 'image', name: l.name, visible: l.visible, opacity: l.opacity, blob: ref(l.id + '.img', l.blob), x: l.x, y: l.y, w: l.w, h: l.h, rot: l.rot, keys: l.keys || [], kease: l.kease || 'ease', note: !!l.note, noteKind: l.noteKind, noteR: l.noteR, ...(l.con ? { con: l.con } : {}) }
          : { id: l.id, kind: 'text', name: l.name, visible: l.visible, opacity: l.opacity, items: l.items },
    ),
  }));
  return {
    json: {
      format: 'ddsb', formatVersion: 1, app: '콘티 편집기', name: p.name, version: p.version, fps: p.fps, currentCutId: p.currentCutId,
      bgm: ref('project.bgm', p.bgm), bgmName: p.bgmName, bgmVol: p.bgmVol, mute: p.mute, atracks: p.atracks,
      clips: (p.clips || []).map((k) => ({ id: k.id, blob: ref('clip.' + k.id, k.blob), name: k.name, start: k.start, track: k.track, offset: k.offset, len: k.len, vol: k.vol, ...(k.fromCut ? { fromCut: true } : {}) })),
      vtracks: p.vtracks, tnames: p.tnames || {}, duration: p.duration || 0, inPoint: p.inPoint || 0, ...(p.freePic ? { freePic: true } : {}), ...(p.docs?.length ? { docs: p.docs } : {}), ...(p.log?.length ? { log: p.log } : {}),
      chars: (p.chars || []).map((x) => ({ id: x.id, name: x.name, blob: ref('char.' + x.id, x.blob) })),
      vclips: (p.vclips || []).map((k) => ({ ...k, blob: ref(tkKey.get(k.blob) || 'vclip.' + k.id, k.blob) })),
      cuts,
    },
    blobs,
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const spansOk = (a: any): ColorSpan[] => (Array.isArray(a) ? a.filter((x) => x && isFinite(x.s) && isFinite(x.e) && x.e > x.s && typeof x.c === 'string').map((x) => ({ s: +x.s, e: +x.e, c: x.c })) : []);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function deserialize(j: any, getBlob0: (key: string) => Blob | null): Project {
  // 같은 키는 같은 Blob (판 영상과 화면에 깐 클립이 한 파일을 함께 쓴다)
  const bc = new Map<string, Blob | null>();
  const getBlob = (k: string) => { if (!bc.has(k)) bc.set(k, getBlob0(k)); return bc.get(k)!; };
  if (!j || j.format !== 'ddsb') throw new Error('콘티 편집기 프로젝트 파일이 아닙니다');
  const cuts: Cut[] = (j.cuts || []).map((c: any) => {
    const layers: Layer[] = (c.layers || []).map((l: any) =>
      l.kind === 'draw'
        ? { id: l.id, kind: 'draw', name: l.name, visible: l.visible !== false, opacity: l.opacity ?? 1, blob: l.blob ? getBlob(l.blob) : null, canvas: null, rev: 0, savedRev: 0 }
        : l.kind === 'image'
          ? (l.blob && getBlob(l.blob) ? { id: l.id, kind: 'image', name: l.name, visible: l.visible !== false, opacity: l.opacity ?? 1, blob: getBlob(l.blob), x: l.x, y: l.y, w: l.w, h: l.h, rot: l.rot || 0, keys: Array.isArray(l.keys) ? l.keys : [], kease: l.kease === 'linear' ? 'linear' : 'ease', note: !!l.note, noteKind: l.noteKind, noteR: l.noteR, ...(l.con && typeof l.con.src === 'string' ? { con: l.con } : {}) } : null)
          : { id: l.id, kind: 'text', name: l.name, visible: l.visible !== false, opacity: l.opacity ?? 1, items: l.items || [] },
    ).filter(Boolean);
    const thumb = c.thumb ? getBlob(c.thumb) : null;
    return {
      id: c.id, no: c.no, w: c.w, h: c.h,
      base: c.base ? getBlob(c.base) : null, baseName: c.baseName || '',
      ref: c.ref ? getBlob(c.ref) : null, refName: c.refName || '',
      sound: c.sound ? getBlob(c.sound) : null, soundName: c.soundName || '',
      thumb, thumbUrl: thumb ? URL.createObjectURL(thumb) : '',
      baseVisible: c.baseVisible !== false,
      layers, activeLayerId: c.activeLayerId || layers[0]?.id || '',
      memo: c.memo || '', dialogue: c.dialogue || '', duration: c.duration ?? 3, ...(+c.gap > 0 ? { gap: +c.gap } : {}), ...(+c.gapOff > 0 ? { gapOff: +c.gapOff } : {}), modified: !!c.modified,
      persp: c.persp && Array.isArray(c.persp.vps) ? c.persp : null,
      cam: c.cam && c.cam.a && c.cam.b ? c.cam : null,
      tin: c.tin && c.tin.k ? c.tin : null,
      tout: c.tout && c.tout.k ? c.tout : null,
      status: ['draft', 'fix', 'ok'].includes(c.status) ? c.status : '',
      retakes: Array.isArray(c.retakes) ? c.retakes : [],
      takes: (Array.isArray(c.takes) ? c.takes : []).map((t: any) => ({ ...t, blob: t.blob ? getBlob(t.blob) : null })).filter((t: any) => t.blob),
      take: c.take || '', takeOk: !!c.takeOk, reroll: !!c.reroll,
      ...(c.tc && typeof c.tc === 'object' ? { tc: { d: spansOk(c.tc.d), m: spansOk(c.tc.m) } } : {}),
      tag: c.no,
    } as Cut;
  });
  const p: Project = {
    name: j.name || 'CONTI_STB', version: j.version || 1, cuts, currentCutId: j.currentCutId || cuts[0]?.id || '', fps: j.fps || 24,
    bgm: j.bgm ? getBlob(j.bgm) : null, bgmName: j.bgmName || '', bgmVol: j.bgmVol ?? 0.6,
    mute: { snd: !!j.mute?.snd, bgm: !!j.mute?.bgm, tr: Array.isArray(j.mute?.tr) ? j.mute.tr : [], vtr: Array.isArray(j.mute?.vtr) ? j.mute.vtr : [] },
    clips: (j.clips || []).map((k: any) => ({ ...k, blob: k.blob ? getBlob(k.blob) : null })).filter((k: any) => k.blob),
    atracks: Math.max(1, j.atracks || 2),
    vclips: (j.vclips || []).map((k: any) => ({ ...k, blob: k.blob ? getBlob(k.blob) : null })).filter((k: any) => k.blob),
    vtracks: Math.max(1, j.vtracks || 1),
    tnames: j.tnames && typeof j.tnames === 'object' ? j.tnames : {},
    duration: Math.max(0, +j.duration || 0),
    inPoint: Math.max(0, +j.inPoint || 0),
    freePic: !!j.freePic,
    log: Array.isArray(j.log) ? j.log.filter((e: any) => e && typeof e.t === 'string' && typeof e.where === 'string') : [],
    docs: (Array.isArray(j.docs) ? j.docs : []).filter((d: any) => d && typeof d.text === 'string').map((d: any) => ({
      id: String(d.id || Math.random().toString(36).slice(2)), kind: ['script', 'lyrics', 'note'].includes(d.kind) ? d.kind : 'note',
      title: String(d.title || '문서'), text: d.text, colors: spansOk(d.colors), ...(d.link ? { link: true } : {}), ...(d.closed ? { closed: true } : {}),
    })),
    chars: (Array.isArray(j.chars) ? j.chars : []).map((x: any) => ({ ...x, blob: x.blob ? getBlob(x.blob) : null })).filter((x: any) => x.blob),
  };
  relabel(p);
  return p;
}

/* ---------------- 앱 안 자동 저장 ---------------- */
const saved = new Map<string, Blob>(); // 이미 IDB에 들어간 blob

export async function autosave(p: Project): Promise<void> {
  await flushProject(p);
  const { json, blobs } = serialize(p);
  const live = new Set<string>();
  for (const { key, blob } of blobs) {
    live.add(key);
    if (saved.get(key) !== blob) {
      await kvSet('blob:' + key, blob);
      saved.set(key, blob);
    }
  }
  for (const k of [...saved.keys()]) {
    if (!live.has(k)) { await kvDel('blob:' + k); saved.delete(k); }
  }
  await kvSet('project', json);
}

export async function loadAutosave(): Promise<Project | null> {
  const j = await kvGet<any>('project');
  if (!j) return null;
  const blobs = new Map<string, Blob>();
  const keys: string[] = [];
  if (j.bgm) keys.push(j.bgm);
  for (const k of j.clips || []) if (k.blob) keys.push(k.blob);
  for (const k of j.vclips || []) if (k.blob) keys.push(k.blob);
  for (const k of j.chars || []) if (k.blob) keys.push(k.blob);
  for (const c of j.cuts || []) {
    for (const k of [c.base, c.ref, c.thumb, c.sound]) if (k) keys.push(k);
    for (const l of c.layers || []) if (l.blob) keys.push(l.blob);
    for (const t of c.takes || []) if (t.blob) keys.push(t.blob);
  }
  for (const k of keys) {
    const b = await kvGet<Blob>('blob:' + k);
    if (b) { blobs.set(k, b); saved.set(k, b); }
  }
  return deserialize(j, (k) => blobs.get(k) || null);
}

export async function clearAutosave(): Promise<void> {
  for (const k of [...saved.keys()]) await kvDel('blob:' + k);
  saved.clear();
  await kvDel('project');
}

/* ---------------- 자동 백업 (앱 안, 최근 몇 개만) ---------------- */
export interface BackupInfo { key: string; at: number; name: string; cuts: number; size: number }
const BACKUP_KEEP = 4;
export async function listBackups(): Promise<BackupInfo[]> {
  return (await kvGet<BackupInfo[]>('backups')) || [];
}
export async function backupSave(p: Project): Promise<BackupInfo> {
  const blob = await projectToFile(p);
  const info: BackupInfo = { key: 'backup:' + Date.now(), at: Date.now(), name: `${p.name}_V${String(p.version).padStart(2, '0')}`, cuts: p.cuts.length, size: blob.size };
  await kvSet(info.key, blob);
  const list = [info, ...(await listBackups())];
  for (const old of list.splice(BACKUP_KEEP)) await kvDel(old.key);
  await kvSet('backups', list);
  return info;
}
export async function loadBackup(key: string): Promise<Project> {
  const b = await kvGet<Blob>(key);
  if (!b) throw new Error('백업을 찾지 못했습니다');
  return projectFromFile(b);
}

/* ---------------- .ddsb 파일 ---------------- */
const EXT: Record<string, string> = {
  'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/png': 'png',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/wave': 'wav',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac', 'audio/webm': 'webm', 'audio/flac': 'flac',
};
const MIME: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', png: 'image/png',
  mp4: 'video/mp4', mov: 'video/quicktime', vid: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac', webm: 'audio/webm', flac: 'audio/flac', snd: 'application/octet-stream',
};
const extOf = (b: Blob) => EXT[b.type] || (b.type.startsWith('audio/') ? 'snd' : b.type.startsWith('video/') ? 'vid' : 'png');
const mimeOf = (name: string) => MIME[(name.match(/\.(\w+)$/)?.[1] || '').toLowerCase()] || 'image/png';

export async function projectToFile(p: Project): Promise<Blob> {
  await flushProject(p);
  const { json, blobs } = serialize(p);
  const files: Zippable = {};
  // 파일 안에서는 키를 경로로 바꾼다
  const pathOf = new Map<string, string>();
  for (const { key, blob } of blobs) {
    const path = `blobs/${key}.${extOf(blob)}`;
    pathOf.set(key, path);
    files[path] = [new Uint8Array(await blob.arrayBuffer()), { level: 0 }];
  }
  const j = JSON.parse(JSON.stringify(json), (_k, v) => (typeof v === 'string' && pathOf.has(v) ? pathOf.get(v) : v));
  files['project.json'] = [strToU8(JSON.stringify(j, null, 1)), { level: 6 }];
  const data = await new Promise<Uint8Array>((res, rej) => zip(files, (e, d) => (e ? rej(e) : res(d))));
  return new Blob([data as BlobPart], { type: 'application/zip' });
}

export async function projectFromFile(f: Blob): Promise<Project> {
  const buf = new Uint8Array(await f.arrayBuffer());
  const files = await new Promise<Record<string, Uint8Array>>((res, rej) => unzip(buf, (e, d) => (e ? rej(e) : res(d))));
  const pj = files['project.json'];
  if (!pj) throw new Error('project.json 이 없습니다');
  const j = JSON.parse(strFromU8(pj));
  return deserialize(j, (path) => (files[path] ? new Blob([files[path] as BlobPart], { type: mimeOf(path) }) : null));
}

/* ---------------- PC 폴더 (File System Access) ---------------- */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type DirHandle = any;
export const hasFsAccess = (): boolean => 'showDirectoryPicker' in window;

export async function pickDir(id: string, mode: 'read' | 'readwrite'): Promise<DirHandle | null> {
  try {
    return await (window as any).showDirectoryPicker({ id, mode });
  } catch (e) {
    if ((e as Error).name === 'AbortError') return null;
    throw e;
  }
}

export async function ensurePerm(h: DirHandle, mode: 'read' | 'readwrite'): Promise<boolean> {
  if ((await h.queryPermission?.({ mode })) === 'granted') return true;
  return (await h.requestPermission?.({ mode })) === 'granted';
}

export async function pickSaveDir(): Promise<DirHandle | null> {
  const h = await pickDir('conti-save', 'readwrite');
  if (h) await kvSet('handle:saveDir', h);
  return h;
}

export async function getSaveDir(ask: boolean): Promise<DirHandle | null> {
  let h = await kvGet<DirHandle>('handle:saveDir');
  if (h && (await ensurePerm(h, 'readwrite'))) return h;
  if (!ask) return null;
  h = await pickDir('conti-save', 'readwrite');
  if (h) await kvSet('handle:saveDir', h);
  return h;
}

export async function setSaveDir(): Promise<DirHandle | null> {
  const h = await pickDir('conti-save', 'readwrite');
  if (h) await kvSet('handle:saveDir', h);
  return h;
}

export async function listNames(dir: DirHandle): Promise<string[]> {
  const out: string[] = [];
  for await (const [name, h] of dir.entries()) if (h.kind === 'file') out.push(name);
  return out;
}

export async function fileExists(dir: DirHandle, name: string): Promise<boolean> {
  try { await dir.getFileHandle(name); return true; } catch { return false; }
}

export async function writeFile(dir: DirHandle, name: string, blob: Blob): Promise<void> {
  const fh = await dir.getFileHandle(name, { create: true });
  const w = await fh.createWritable();
  await w.write(blob);
  await w.close();
}

export async function readDirFiles(dir: DirHandle): Promise<File[]> {
  const out: File[] = [];
  for await (const [, h] of dir.entries()) if (h.kind === 'file') out.push(await h.getFile());
  return out;
}

/* ---------------- 내려받기·공유 ---------------- */
export function download(blob: Blob, name: string): void {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

export function canShareFiles(files: File[]): boolean {
  return !!navigator.canShare && navigator.canShare({ files });
}
