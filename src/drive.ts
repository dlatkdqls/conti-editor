// 구글 드라이브를 중간 보관함으로 써서 PC ↔ 탭 이어서 작업하기
// - 사용자 본인 드라이브의 "콘티편집기_동기화" 폴더에만 쓴다 (drive.file 권한: 이 앱이 만든 파일만 보인다)
// - 프로젝트마다 <이름>.json 하나 + 그림·소리·영상은 내용 해시 이름으로 blobs 폴더에 한 번만
// - 마지막으로 맞춘 상태(base)를 기억해 두고 컷 단위로 3-way 합치기: 한쪽만 바뀌면 그쪽, 양쪽 다 바뀌면 둘 다 남긴다
import type { Project } from './model';
import { deserialize, flushProject, kvGet, kvSet, serialize } from './storage';

const API = 'https://www.googleapis.com/drive/v3';
const UP = 'https://www.googleapis.com/upload/drive/v3';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const ROOT_NAME = '콘티편집기_동기화';

export interface SyncState {
  connected: boolean; // 토큰이 살아 있음
  linked: boolean; // 한 번이라도 연결함 (다시 연결 버튼을 보여 줄지)
  busy: boolean;
  msg: string;
  last: number; // 마지막으로 맞춘 시각
  remoteNewer: boolean; // 다른 기기 변경이 있는데 아직 안 받음
}

interface Doc { v: 1; savedAt: number; device: string; json: any; types: Record<string, string> }
interface Base { doc: Doc | null; ver: string }

const hashCache = new WeakMap<Blob, string>();
async function hashOf(b: Blob): Promise<string> {
  const h = hashCache.get(b);
  if (h) return h;
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', await b.arrayBuffer()));
  const s = [...d.slice(0, 16)].map((x) => x.toString(16).padStart(2, '0')).join('') + '_' + b.size;
  hashCache.set(b, s);
  return s;
}

/** 프로젝트 → 문서(파일 참조를 해시로) + 해시별 파일 */
async function exportDoc(p: Project): Promise<{ doc: Doc; files: Map<string, Blob> }> {
  await flushProject(p);
  const { json, blobs } = serialize(p);
  const keyHash = new Map<string, string>();
  const files = new Map<string, Blob>();
  const types: Record<string, string> = {};
  for (const { key, blob } of blobs) {
    const h = await hashOf(blob);
    keyHash.set(key, 'h:' + h);
    files.set(h, blob);
    types[h] = blob.type || 'application/octet-stream';
  }
  const j = JSON.parse(JSON.stringify(json), (_k, v) => (typeof v === 'string' && keyHash.has(v) ? keyHash.get(v) : v));
  return { doc: { v: 1, savedAt: Date.now(), device: deviceName(), json: j, types }, files };
}

export function deviceName(): string {
  let d = localStorage.getItem('syncDevice');
  if (!d) {
    d = /Android|iPad|Tablet|Mobile/i.test(navigator.userAgent) ? '탭' : 'PC';
    localStorage.setItem('syncDevice', d);
  }
  return d;
}

/* ---------- 합치기 ---------- */
const cutKey = (c: any) => { const { thumb, modified, ...rest } = c || {}; void thumb; void modified; return c ? JSON.stringify(rest) : ''; };
const projKey = (j: any) => { const { cuts, currentCutId, ...rest } = j || {}; void cuts; void currentCutId; return j ? JSON.stringify(rest) : ''; };

export interface MergeResult { json: any; conflicts: number; changedLocal: boolean; changedRemote: boolean }

export function merge(L: any, B: any | null, R: any): MergeResult {
  let conflicts = 0;
  const pick = <T,>(l: T, b: T | undefined, r: T, k: (x: T) => string): { v: T; conflict: boolean } => {
    const kl = k(l), kb = b === undefined ? '\u0000' : k(b as T), kr = k(r);
    if (kl === kr) return { v: l, conflict: false };
    if (kl === kb) return { v: r, conflict: false };
    if (kr === kb) return { v: l, conflict: false };
    return { v: l, conflict: true };
  };
  // 프로젝트 공통(음악·트랙·이름…)
  const top = pick(L, B ?? undefined, R, projKey);
  if (top.conflict) conflicts++;
  const out: any = { ...top.v };
  // 컷
  const mapOf = (j: any) => new Map<string, any>((j?.cuts || []).map((c: any) => [c.id, c]));
  const lm = mapOf(L), bm = mapOf(B), rm = mapOf(R);
  const ids = new Set([...lm.keys(), ...rm.keys(), ...bm.keys()]);
  const res = new Map<string, any>();
  const extra = new Map<string, any>(); // 양쪽이 다르게 고친 컷: 다른 기기 것을 바로 뒤에 새 컷으로
  for (const id of ids) {
    const l = lm.get(id), b = bm.get(id), r = rm.get(id);
    const kk = (x: any) => cutKey(x);
    const p = pick(l, B ? b : undefined, r, kk);
    if (p.v) res.set(id, p.v);
    if (p.conflict) {
      if (l && r) {
        conflicts++;
        const nid = id + '_' + Math.random().toString(36).slice(2, 7);
        extra.set(id, { ...r, id: nid, memo: `[다른 기기에서 고친 것] ${r.memo || ''}`.trim(), status: 'fix' });
      } else if (r) res.set(id, r); // 한쪽은 지우고 한쪽은 고침 → 고친 것을 살린다
    }
  }
  // 순서
  const ord = (j: any) => (j?.cuts || []).map((c: any) => c.id) as string[];
  const lo = ord(L), bo = ord(B), ro = ord(R);
  let order: string[];
  if (lo.join() === ro.join()) order = lo;
  else if (B && lo.join() === bo.join()) order = ro;
  else if (B && ro.join() === bo.join()) order = lo;
  else order = [...lo, ...ro.filter((x) => !lo.includes(x))];
  order = order.filter((id, i) => res.has(id) && order.indexOf(id) === i);
  for (const id of res.keys()) if (!order.includes(id)) order.push(id);
  const cuts: any[] = [];
  for (const id of order) { cuts.push(res.get(id)); if (extra.has(id)) cuts.push(extra.get(id)); }
  out.cuts = cuts;
  out.currentCutId = L?.currentCutId;
  const sig = (j: any) => projKey(j) + '|' + (j?.cuts || []).map(cutKey).join('|');
  return { json: out, conflicts, changedLocal: sig(out) !== sig(L), changedRemote: sig(out) !== sig(R) };
}

/* ---------- 드라이브 ---------- */
declare const google: any;
let gisP: Promise<void> | null = null;
function loadGis(): Promise<void> {
  if (!gisP) gisP = new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = 'https://accounts.google.com/gsi/client';
    s.async = true;
    s.onload = () => res();
    s.onerror = () => { gisP = null; rej(new Error('구글 로그인 스크립트를 불러오지 못했습니다 (인터넷 확인)')); };
    document.head.appendChild(s);
  });
  return gisP;
}

export class DriveSync {
  state: SyncState = { connected: false, linked: localStorage.getItem('syncLinked') === '1', busy: false, msg: '', last: +(localStorage.getItem('syncLast') || 0), remoteNewer: false };
  private token = '';
  private exp = 0;
  private tc: any = null;
  private folder: Record<string, string> = {};
  private running: Promise<void> | null = null;

  constructor(private o: {
    clientId: () => string;
    getProject: () => Project;
    applyProject: (p: Project) => Promise<void>;
    onState: (s: SyncState) => void;
  }) {}

  private set(s: Partial<SyncState>) { Object.assign(this.state, s); this.o.onState(this.state); }
  get ok() { return !!this.token && Date.now() < this.exp - 60_000; }

  /** 버튼을 눌러서 부른다 (구글 로그인 창) */
  async connect(): Promise<void> {
    const id = this.o.clientId().trim();
    if (!id) throw new Error('먼저 구글 클라이언트 ID를 적어 주세요');
    await loadGis();
    await new Promise<void>((res, rej) => {
      this.tc = google.accounts.oauth2.initTokenClient({
        client_id: id,
        scope: SCOPE,
        callback: (r: any) => {
          if (r.error) { rej(new Error('구글 연결 실패: ' + r.error)); return; }
          this.token = r.access_token;
          this.exp = Date.now() + (+r.expires_in || 3600) * 1000;
          localStorage.setItem('syncLinked', '1');
          this.set({ connected: true, linked: true, msg: '연결됨' });
          res();
        },
        error_callback: (e: any) => rej(new Error(e?.type === 'popup_closed' ? '로그인 창을 닫았습니다' : '구글 연결 실패: ' + (e?.message || e?.type || ''))),
      });
      this.tc.requestAccessToken({ prompt: this.state.linked ? '' : 'consent' });
    });
  }

  disconnect() {
    if (this.token) try { google.accounts.oauth2.revoke(this.token, () => {}); } catch { /* 없음 */ }
    this.token = '';
    this.exp = 0;
    localStorage.removeItem('syncLinked');
    this.set({ connected: false, linked: false, msg: '연결 끊음' });
  }

  private async api(url: string, init: RequestInit = {}): Promise<Response> {
    if (!this.ok) { this.set({ connected: false }); throw new Error('구글 연결이 끝났습니다 — ☁ 다시 연결을 눌러 주세요'); }
    const r = await fetch(url, { ...init, headers: { ...(init.headers || {}), Authorization: 'Bearer ' + this.token } });
    if (r.status === 401) { this.token = ''; this.set({ connected: false }); throw new Error('구글 연결이 끝났습니다 — ☁ 다시 연결을 눌러 주세요'); }
    if (!r.ok) throw new Error(`드라이브 오류 ${r.status}: ${(await r.text()).slice(0, 200)}`);
    return r;
  }
  private async list(q: string): Promise<{ id: string; name: string; version?: string }[]> {
    const out: any[] = [];
    let page = '';
    do {
      const u = `${API}/files?q=${encodeURIComponent(q + ' and trashed=false')}&fields=nextPageToken,files(id,name,version)&pageSize=1000&spaces=drive${page ? '&pageToken=' + page : ''}`;
      const j = await (await this.api(u)).json();
      out.push(...(j.files || []));
      page = j.nextPageToken || '';
    } while (page);
    return out;
  }
  private async dir(name: string, parent: string): Promise<string> {
    const k = parent + '/' + name;
    if (this.folder[k]) return this.folder[k];
    const found = await this.list(`name='${name.replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.folder' and '${parent}' in parents`);
    let id = found[0]?.id;
    if (!id) {
      const r = await this.api(`${API}/files?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, mimeType: 'application/vnd.google-apps.folder', parents: [parent] }) });
      id = (await r.json()).id;
    }
    this.folder[k] = id!;
    return id!;
  }
  private async upload(name: string, parent: string, blob: Blob): Promise<{ id: string; version: string }> {
    const meta = { name, parents: [parent] };
    if (blob.size < 4 * 1024 * 1024) {
      const bd = 'b' + Math.random().toString(36).slice(2);
      const body = new Blob([`--${bd}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n--${bd}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${bd}--`]);
      const r = await this.api(`${UP}/files?uploadType=multipart&fields=id,version`, { method: 'POST', headers: { 'Content-Type': 'multipart/related; boundary=' + bd }, body });
      return r.json();
    }
    // 큰 파일(영상): 이어 올리기
    const s = await this.api(`${UP}/files?uploadType=resumable&fields=id,version`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': blob.type || 'application/octet-stream', 'X-Upload-Content-Length': String(blob.size) }, body: JSON.stringify(meta) });
    const loc = s.headers.get('Location');
    if (!loc) throw new Error('드라이브 올리기 주소를 받지 못했습니다');
    const r = await fetch(loc, { method: 'PUT', headers: { 'Content-Type': blob.type || 'application/octet-stream' }, body: blob });
    if (!r.ok) throw new Error('영상 올리기 실패 ' + r.status);
    return r.json();
  }

  /** 맞추기. pull=false면 다른 기기 변경이 있어도 이 기기에 덮지 않고(작업 중) 표시만 한다 */
  sync(pull: boolean): Promise<void> {
    if (this.running) return this.running;
    this.running = this.run(pull).finally(() => { this.running = null; });
    return this.running;
  }

  private async run(pull: boolean): Promise<void> {
    if (!this.ok) { this.set({ connected: false }); return; }
    if (!navigator.onLine) { this.set({ msg: '인터넷 없음 — 연결되면 올립니다' }); return; }
    this.set({ busy: true, msg: '맞추는 중…' });
    try {
      const p = this.o.getProject();
      const name = (p.name || 'CONTI_STB').replace(/[\\/:*?"<>|]/g, '_');
      const root = await this.dir(ROOT_NAME, 'root');
      const blobDir = await this.dir('blobs', root);
      const docs = await this.list(`name='${name}.json' and '${root}' in parents`);
      const remoteMeta = docs[0];
      const baseKey = 'sync:base:' + name;
      const base = (await kvGet<Base>(baseKey)) || { doc: null, ver: '' };
      const local = await exportDoc(p);
      let remote: Doc | null = null;
      if (remoteMeta && remoteMeta.version !== base.ver) {
        remote = await (await this.api(`${API}/files/${remoteMeta.id}?alt=media`)).json();
      }
      let merged = local.doc;
      let conflicts = 0;
      if (remote) {
        const m = merge(local.doc.json, base.doc?.json ?? null, remote.json);
        conflicts = m.conflicts;
        if (m.changedLocal) {
          if (!pull) { this.set({ busy: false, remoteNewer: true, msg: '다른 기기에서 바꾼 것이 있습니다 — ☁ 받기' }); return; }
          // 없는 파일은 드라이브에서 받아 온다
          const types = { ...remote.types, ...local.doc.types };
          const need = new Set<string>();
          JSON.stringify(m.json, (_k, v) => { if (typeof v === 'string' && v.startsWith('h:') && !local.files.has(v.slice(2))) need.add(v.slice(2)); return v; });
          const have = new Map(local.files);
          if (need.size) {
            const onDrive = new Map((await this.list(`'${blobDir}' in parents`)).map((f) => [f.name, f.id]));
            let n = 0;
            for (const h of need) {
              this.set({ msg: `받는 중… ${++n}/${need.size}` });
              const cached = await kvGet<Blob>('sync:blob:' + h);
              if (cached) { have.set(h, cached); continue; }
              const fid = onDrive.get(h);
              if (!fid) continue;
              const b = await (await this.api(`${API}/files/${fid}?alt=media`)).blob();
              const typed = new Blob([b], { type: types[h] || b.type });
              have.set(h, typed);
            }
          }
          const proj = deserialize(m.json, (k) => (k.startsWith('h:') ? have.get(k.slice(2)) || null : null));
          await this.o.applyProject(proj);
          // 적용한 뒤 다시 내보내 해시 기준을 맞춘다
          merged = (await exportDoc(this.o.getProject())).doc;
          for (const [h, b] of have) local.files.set(h, b);
        } else merged = { ...local.doc, json: m.json };
        if (!m.changedRemote) {
          await kvSet(baseKey, { doc: merged, ver: remoteMeta!.version || '' });
          this.done(conflicts, '받음');
          return;
        }
      } else if (remoteMeta && base.doc && JSON.stringify(base.doc.json) === JSON.stringify(local.doc.json)) {
        this.done(0, '바뀐 것 없음');
        return;
      }
      // 올리기: 드라이브에 없는 파일만
      const onDrive = new Set((await this.list(`'${blobDir}' in parents`)).map((f) => f.name));
      const needUp: string[] = [];
      JSON.stringify(merged.json, (_k, v) => { if (typeof v === 'string' && v.startsWith('h:') && !onDrive.has(v.slice(2))) needUp.push(v.slice(2)); return v; });
      const ups = [...new Set(needUp)];
      let n = 0;
      for (const h of ups) {
        const b = local.files.get(h);
        if (!b) continue;
        this.set({ msg: `올리는 중… ${++n}/${ups.length}` });
        await this.upload(h, blobDir, b);
      }
      merged.types = Object.fromEntries([...local.files].map(([h, b]) => [h, b.type || 'application/octet-stream']));
      const body = new Blob([JSON.stringify(merged)], { type: 'application/json' });
      let ver: string;
      if (remoteMeta) {
        const r = await this.api(`${UP}/files/${remoteMeta.id}?uploadType=media&fields=id,version`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body });
        ver = (await r.json()).version;
      } else ver = (await this.upload(name + '.json', root, body)).version;
      await kvSet(baseKey, { doc: merged, ver });
      this.done(conflicts, '올림');
    } catch (e) {
      console.error(e);
      this.set({ busy: false, msg: (e as Error).message });
      throw e;
    }
  }

  private done(conflicts: number, what: string) {
    const last = Date.now();
    localStorage.setItem('syncLast', String(last));
    this.set({ busy: false, last, remoteNewer: false, msg: conflicts ? `${what} · 양쪽에서 고친 컷 ${conflicts}개는 둘 다 남겼습니다 (메모에 [다른 기기])` : what });
  }

  /** 드라이브에 올라가 있는 프로젝트 목록 */
  async listRemote(): Promise<{ name: string; modified: string }[]> {
    if (!this.ok) throw new Error('먼저 구글 연결을 눌러 주세요');
    const root = await this.dir(ROOT_NAME, 'root');
    const out: { name: string; modified: string }[] = [];
    let page = '';
    do {
      const q = `'${root}' in parents and name contains '.json' and trashed=false`;
      const j = await (await this.api(`${API}/files?q=${encodeURIComponent(q)}&fields=nextPageToken,files(name,modifiedTime)&orderBy=modifiedTime desc&pageSize=200${page ? '&pageToken=' + page : ''}`)).json();
      for (const f of j.files || []) if (f.name.endsWith('.json')) out.push({ name: f.name.slice(0, -5), modified: f.modifiedTime });
      page = j.nextPageToken || '';
    } while (page);
    return out;
  }

  /** 드라이브의 프로젝트를 통째로 받아 온다 (이 기기의 지금 작업은 바꾸지 않고 프로젝트만 돌려준다) */
  async openRemote(name: string): Promise<Project> {
    if (!this.ok) throw new Error('먼저 구글 연결을 눌러 주세요');
    this.set({ busy: true, msg: '받는 중…' });
    try {
      const root = await this.dir(ROOT_NAME, 'root');
      const blobDir = await this.dir('blobs', root);
      const meta = (await this.list(`name='${name.replace(/'/g, "\\'")}.json' and '${root}' in parents`))[0];
      if (!meta) throw new Error('드라이브에 그 프로젝트가 없습니다');
      const doc: Doc = await (await this.api(`${API}/files/${meta.id}?alt=media`)).json();
      const need = new Set<string>();
      JSON.stringify(doc.json, (_k, v) => { if (typeof v === 'string' && v.startsWith('h:')) need.add(v.slice(2)); return v; });
      const have = new Map<string, Blob>();
      const onDrive = need.size ? new Map((await this.list(`'${blobDir}' in parents`)).map((f) => [f.name, f.id])) : new Map<string, string>();
      let n = 0;
      for (const h of need) {
        this.set({ msg: `받는 중… ${++n}/${need.size}` });
        const fid = onDrive.get(h);
        if (!fid) continue;
        const b = await (await this.api(`${API}/files/${fid}?alt=media`)).blob();
        have.set(h, new Blob([b], { type: doc.types[h] || b.type }));
      }
      const proj = deserialize(doc.json, (k) => (k.startsWith('h:') ? have.get(k.slice(2)) || null : null));
      await kvSet('sync:base:' + name, { doc, ver: meta.version || '' });
      this.done(0, '드라이브에서 열었습니다');
      return proj;
    } catch (e) {
      this.set({ busy: false, msg: (e as Error).message });
      throw e;
    }
  }

  /**
   * 펜 프리셋·펜 설정 같은 기기 설정 맞추기 (드라이브의 기기설정.settings 한 파일, 나중에 바꾼 쪽이 이긴다)
   * 이 기기에서 처음 맞출 때는 드라이브 것을 받는다 (새 기기의 기본값으로 덮지 않게)
   * @returns 드라이브 설정을 받아 이 기기에 넣었으면 true (새로고침해야 적용)
   */
  async syncSettings(keys: string[]): Promise<boolean> {
    if (!this.ok || !navigator.onLine) return false;
    const FILE = '기기설정.settings';
    const snap = () => { const o: Record<string, string> = {}; for (const k of keys) { const v = localStorage.getItem(k); if (v !== null) o[k] = v; } return o; };
    const sig = (o: Record<string, string>) => JSON.stringify(Object.keys(o).sort().map((k) => [k, o[k]]));
    const root = await this.dir(ROOT_NAME, 'root');
    const meta = (await this.list(`name='${FILE}' and '${root}' in parents`))[0];
    const mine = snap();
    const lastSig = localStorage.getItem('syncSetSig');
    const lastVer = localStorage.getItem('syncSetVer') || '';
    const localChanged = lastSig !== null && sig(mine) !== lastSig;
    if (meta && meta.version !== lastVer && !localChanged) {
      // 받기
      const j = await (await this.api(`${API}/files/${meta.id}?alt=media`)).json();
      const got: Record<string, string> = j?.settings || {};
      const changed = sig(got) !== sig(mine);
      for (const k of keys) { if (k in got) localStorage.setItem(k, got[k]); else localStorage.removeItem(k); }
      localStorage.setItem('syncSetSig', sig(snap()));
      localStorage.setItem('syncSetVer', meta.version || '');
      return changed;
    }
    if (!meta || localChanged || lastSig === null) {
      // 올리기
      const body = new Blob([JSON.stringify({ v: 1, savedAt: Date.now(), device: deviceName(), settings: mine })], { type: 'application/json' });
      const ver = meta
        ? (await (await this.api(`${UP}/files/${meta.id}?uploadType=media&fields=id,version`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body })).json()).version
        : (await this.upload(FILE, root, body)).version;
      localStorage.setItem('syncSetSig', sig(mine));
      localStorage.setItem('syncSetVer', ver || '');
    }
    return false;
  }

  /** 다른 기기 변경이 있는지만 가볍게 본다 */
  async peek(): Promise<boolean> {
    if (!this.ok || !navigator.onLine || this.running) return false;
    const p = this.o.getProject();
    const name = (p.name || 'CONTI_STB').replace(/[\\/:*?"<>|]/g, '_');
    const root = await this.dir(ROOT_NAME, 'root');
    const docs = await this.list(`name='${name}.json' and '${root}' in parents`);
    const base = (await kvGet<Base>('sync:base:' + name)) || { doc: null, ver: '' };
    const newer = !!docs[0] && docs[0].version !== base.ver;
    if (newer !== this.state.remoteNewer) this.set({ remoteNewer: newer });
    return newer;
  }
}
