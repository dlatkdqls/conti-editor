import { UI_SCALES, setUiScale, uiScale } from './uiscale'; // 가장 먼저 (좌표 보정)
import './style.css';
import { cutOrder, newBlankProject, newCut, newProject, nextCutNo, relabel, shotOf, STATUS_LABEL, uid, verTag, camPreset, camTimes, CAM_MOVES, transText, type Cam, type CamMove, type Cut, type CutStatus, type Project, type Trans, type AudioClip, type VideoClip, type ImageLayer, type Layer, type Take } from './model';
import { Editor, type Tool, type ViewMode, type ShapeKind, type MirrorMode } from './editor';
import { RichField, shiftSpans } from './richtext';
import { TextOverlay } from './overlay';
import { DocsWindow } from './docs';
import { chain, logEvent, setLogSink } from './editlog';
import * as st from './storage';
import { guessProjectName, pickLatest } from './importer';
import { compositeCut, type Bg } from './render';
import { BRUSHES, BRUSH_KINDS, type BrushKind } from './brushes';
import { Player, durOf, fmtTime } from './player';
import { exportVideo, canEncodeVideo, bandH, shotListFiles } from './video';
import { AudioSync, ImgCache, VideoPool, bufferOf, drawWave, idxAt, layoutCuts, paintAt } from './frames';
import { KeyGraph } from './keygraph';
import { baseName, exportAiPack, exportPdf, exportPdfTable, exportPngs, exportRetakeReport, lastRetakePage, notesText } from './exporter';
import { parseScript, voiceNo, type ScriptLine } from './script';
import { detectBoxes, gridBoxes, defaultOn, type Box } from './sheet';
import type { SheetPage } from './retake';
import { DriveSync, type SyncState } from './drive';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let project: Project = newProject();
const editor = new Editor($('view') as HTMLCanvasElement, $('cmpCanvas') as HTMLCanvasElement, {
  change: (kind) => {
    if (kind === 'layers') { renderLayers(); renderKeyBox(); }
    else { scheduleThumb(); renderCutMeta(); }
    scheduleSave();
  },
  history: () => updateUndoBtns(),
  tap: (n) => { if (n === 2) { void doUndo(); toast('↶ 되돌리기 (두 손가락 톡)', 900); } else { void doRedo(); toast('↷ 다시 하기 (세 손가락 톡)', 900); } },
  rotated: (deg) => {
    const b = $('rotInfo');
    const d = Math.round(((deg % 360) + 360) % 360);
    b.hidden = d === 0 || d === 360;
    b.textContent = `⟲ ${d > 180 ? d - 360 : d}° 바로 세우기`;
  },
  zoom: (pct) => { $('zoomInfo').textContent = editor.cut ? `${pct}%` : ''; },
  pen: () => { updatePenInfo(); toast('S펜을 찾았습니다. 이제 손가락은 화면 이동·확대만 합니다.'); },
  pick: (hex) => { setColor(hex); setTool(lastTool); toast(`색을 집었습니다: ${hex}`); },
  lasso: (on) => { $('lassoBar').hidden = !on; },
  keys: () => { renderKeyBox(); scheduleThumb(); scheduleSave(); layoutTimeline(); if (tlp.shown && !tlp.playing) tlDraw(); },
  picked: (l) => {
    if (!l) { toast('여기에는 고를 객체가 없습니다', 1200); return; }
    if ((l.kind === 'image' || l.kind === 'text') && editor.tool !== 'select') setTool('select');
    toast(`👆 '${l.name}' 선택${l.kind === 'image' && l.keys?.length ? ' (🔑 키 ' + l.keys.length + '개)' : ''}`, 1400);
  },
  object: () => { setTool('select'); toast('🧩 오브젝트가 됐습니다. 오른쪽 🔑 오브젝트 키에서 시간마다 키를 넣으세요', 3200); },
  cam: (before) => {
    const s = psnap();
    const m = editor.cut && s.meta.get(editor.cut);
    if (m) m.cam = cloneCam(before);
    precord(s, '카메라');
    renderCamBox();
    renderCutMeta();
  },
  mirrorMoved: () => renderMirror(),
  shape: (name) => toast(`✨ ${name}(으)로 바꿨습니다 (펜을 떼면 확정 · 되돌리기로 취소)`, 1800),
});
let lastTool: Tool = 'pen';
let kg: KeyGraph | null = null;
/* 타임라인 편집 켬/끔 */
let rippleOn = localStorage.getItem('tlRipple') !== '0'; // 놓는 자리 뒤를 밀기
let autoNum = localStorage.getItem('tlAutoNum') !== '0'; // 순서 바뀌면 샷 번호 다시 매기기
let magnetOn = localStorage.getItem('tlMagnet') !== '0'; // 자석
let followOn = localStorage.getItem('tlFollow') !== '0'; // 컷이 바뀌면 그 컷의 클립이 따라오기
let multiMode = false; // 탭: 누를 때마다 여러 개 고르기
/** 여러 개 고르기: 'c:컷id' · 'k:클립id' */
const msel = new Set<string>();
const addKey = (e: MouseEvent) => e.shiftKey || e.ctrlKey || e.metaKey || multiMode;

/* ================= 공통 ================= */
let toastTimer = 0;
function toast(msg: string, ms = 2600) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => (t.hidden = true), ms);
}
function busy(on: boolean, text = '처리 중…') {
  $('busy').hidden = !on;
  $('busyText').textContent = text;
}
async function guard<T>(text: string, fn: () => Promise<T>): Promise<T | undefined> {
  busy(true, text);
  try { return await fn(); }
  catch (e) { console.error(e); toast('문제가 생겼습니다: ' + ((e as Error).message || e), 5000); }
  finally { busy(false); }
}
const current = (): Cut | null => project.cuts.find((c) => c.id === project.currentCutId) || null;

/* ================= 저장 안 한 변경 확인 ================= */
/** 프로젝트 내용을 짧게 요약한 서명. 파일로 저장·열기 직후의 서명과 다르면 "저장 안 한 변경"이 있다 */
function projectSig(p: Project): string {
  return JSON.stringify([p.docs || 0, (p.log || []).length, p.name, p.fps, !!p.freePic, p.bgm?.size ?? 0, p.bgmVol, p.mute, p.atracks, p.vtracks, p.tnames, (p.clips || []).map((k) => [k.id, k.blob.size, k.start, k.track, k.offset, k.len, k.vol]), (p.vclips || []).map((k) => [k.id, k.blob.size, k.start, k.track, k.offset, k.len, k.x, k.y, k.w, k.opacity, k.audio]), p.cuts.map((c) => [
    c.id, c.no, c.memo, c.dialogue, c.tc || 0, c.duration, c.gap || 0, c.gapOff || 0, c.modified, c.persp, c.cam, c.tin, c.tout, c.status, c.w, c.h, c.base?.size ?? 0, c.ref?.size ?? 0, c.sound?.size ?? 0, c.baseVisible,
    c.layers.map((l) => [l.id, l.visible, l.opacity, l.kind === 'draw' ? [l.blob?.size ?? 0, l.rev !== l.savedRev]
      : l.kind === 'image' ? [l.x, l.y, l.w, l.h, l.rot, l.con || 0] : l.items]),
  ])]);
}
async function markSaved() {
  await st.flushProject(project);
  localStorage.setItem('savedSig', projectSig(project));
}
async function hasUnsaved(): Promise<boolean> {
  if (!project.cuts.length) return false;
  await st.flushProject(project);
  return localStorage.getItem('savedSig') !== projectSig(project);
}
/** 지금 작업을 바꾸기 전에 묻는다. 계속해도 되면 true */
async function confirmLeave(): Promise<boolean> {
  editor.commitTextEdit();
  if (!(await hasUnsaved())) return true;
  const dlg = $<HTMLDialogElement>('dlgAsk');
  $('askText').textContent = `${baseName(project)} (${project.cuts.length}컷)에 저장하지 않은 변경이 있습니다.`;
  const ans = await new Promise<'save' | 'discard' | 'cancel'>((res) => {
    const done = (v: 'save' | 'discard' | 'cancel') => { dlg.close(); res(v); };
    $('askSave').onclick = () => done('save');
    $('askDiscard').onclick = () => done('discard');
    $('askCancel').onclick = () => done('cancel');
    dlg.oncancel = () => res('cancel');
    dlg.showModal();
  });
  if (ans === 'cancel') return false;
  if (ans === 'discard') { await autoBackup(); return true; }
  return saveProjectFile(false);
}

/* ================= 컷 단위 되돌리기 (추가·삭제·순서·시간·사운드·상태·카메라·음악) ================= */
interface CutMeta { takes?: Take[]; take?: string; takeOk?: boolean; no: string; duration: number; gap?: number; gapOff?: number; sound: Blob | null; soundName: string; status: CutStatus; cam: Cam | null; modified: boolean; tin: Trans | null; tout: Trans | null }
interface PSnap { tnames: Record<string, string>; mute: string; texts?: Map<Cut, { d: string; m: string; tc?: Cut['tc'] }>; cuts: Cut[]; meta: Map<Cut, CutMeta>; cur: string; bgm: Blob | null; bgmName: string; bgmVol: number; clips: AudioClip[]; atracks: number; vclips: VideoClip[]; vtracks: number; freePic: boolean }
type PEntry = { at: number; label: string; before: PSnap; after: PSnap };
let pUndo: PEntry[] = [];
let pRedo: PEntry[] = [];
const cloneCam = (c: Cam | null): Cam | null => (c ? JSON.parse(JSON.stringify(c)) : null);
/** texts = 대사·메모도 함께 (대본 채우기처럼 한꺼번에 바꿀 때만) */
function psnap(texts = false): PSnap {
  const meta = new Map<Cut, CutMeta>();
  for (const c of project.cuts) meta.set(c, { takes: c.takes?.slice(), take: c.take, takeOk: c.takeOk, no: c.no, duration: c.duration, gap: c.gap, gapOff: c.gapOff, sound: c.sound, soundName: c.soundName, status: c.status, cam: cloneCam(c.cam), modified: c.modified, tin: c.tin ? { ...c.tin } : null, tout: c.tout ? { ...c.tout } : null });
  return { tnames: { ...(project.tnames || {}) }, mute: JSON.stringify(project.mute || {}), texts: texts ? new Map(project.cuts.map((c) => [c, { d: c.dialogue, m: c.memo, tc: c.tc }])) : undefined, cuts: project.cuts.slice(), meta, cur: project.currentCutId, bgm: project.bgm, bgmName: project.bgmName, bgmVol: project.bgmVol, clips: (project.clips || []).map((k) => ({ ...k })), atracks: project.atracks || 2, vclips: (project.vclips || []).map((k) => ({ ...k })), vtracks: project.vtracks || 1, freePic: !!project.freePic };
}
function precord(before: PSnap, label: string) {
  pUndo.push({ at: Date.now(), label, before, after: psnap(!!before.texts) });
  if (pUndo.length > 80) pUndo.shift();
  pRedo = [];
  updateUndoBtns();
}
let pPending: PSnap | null = null;
const pBegin = () => { if (!pPending) pPending = psnap(); };
function pCommit(label: string) { if (pPending) { const b = pPending; pPending = null; precord(b, label); } }
async function prestore(s: PSnap) {
  project.cuts = s.cuts.slice();
  project.tnames = { ...s.tnames };
  project.mute = JSON.parse(s.mute);
  if (s.texts) for (const [c, t] of s.texts) { c.dialogue = t.d; c.memo = t.m; c.tc = t.tc; }
  for (const [c, m] of s.meta) { if (!m.gap) delete c.gap; if (!m.gapOff) delete c.gapOff; }
  for (const [c, m] of s.meta) Object.assign(c, { ...m, cam: cloneCam(m.cam), tin: m.tin ? { ...m.tin } : null, tout: m.tout ? { ...m.tout } : null });
  project.bgm = s.bgm; project.bgmName = s.bgmName; project.bgmVol = s.bgmVol;
  project.clips = s.clips.map((k) => ({ ...k })); project.atracks = s.atracks;
  project.vclips = s.vclips.map((k) => ({ ...k })); project.vtracks = s.vtracks;
  project.freePic = s.freePic; syncFreeBtn();
  audioKey = '';
  stopPreview();
  renderCuts();
  renderBgm();
  const target = project.cuts.find((c) => c.id === s.cur) || project.cuts[0];
  if (target && editor.cut?.id !== target.id) { project.currentCutId = ''; await selectCut(target.id); }
  else if (!target) { project.currentCutId = ''; await editor.showCut(null); renderLayers(); }
  fillCutInfo();
  editor.render();
  scheduleSave();
}
function updateUndoBtns() {
  ($('btnUndo') as HTMLButtonElement).disabled = !editor.canUndo() && !pUndo.length;
  ($('btnRedo') as HTMLButtonElement).disabled = !editor.canRedo() && !pRedo.length;
}
/** 그림 되돌리기와 컷 되돌리기 중 더 최근 것부터 */
async function doUndo() {
  editor.commitTextEdit();
  const pa = pUndo.length ? pUndo[pUndo.length - 1].at : -1;
  if (!editor.float && pa > editor.undoAt()) {
    const e = pUndo.pop()!;
    pRedo.push(e);
    await prestore(e.before);
    toast('되돌림: ' + e.label, 1500);
  } else editor.undo();
  updateUndoBtns();
}
async function doRedo() {
  const pr = pRedo.length ? pRedo[pRedo.length - 1].at : Infinity;
  const er = editor.canRedo() ? editor.redoAt() : Infinity;
  if (pRedo.length && pr <= er) {
    const e = pRedo.pop()!;
    pUndo.push(e);
    await prestore(e.after);
    toast('다시: ' + e.label, 1500);
  } else editor.redo();
  updateUndoBtns();
}

/* ================= 자동 백업 ================= */
let lastBackupSig = '';
async function autoBackup(force = false) {
  if (!project.cuts.length) return;
  try {
    await st.flushProject(project);
    const sig = projectSig(project);
    if (!force && sig === lastBackupSig) return;
    await st.backupSave(project);
    lastBackupSig = sig;
    await folderBackup().catch((e) => console.error(e));
  } catch (e) { console.error(e); }
}
setInterval(() => { autoBackup(); }, 10 * 60 * 1000);
const dlgBackup = $<HTMLDialogElement>('dlgBackup');
async function renderBackups() {
  const box = $('bkList');
  box.innerHTML = '';
  const list = await st.listBackups();
  if (!list.length) { box.innerHTML = '<p class="dim small">아직 백업이 없습니다.</p>'; return; }
  for (const b of list) {
    const btn = document.createElement('button');
    const d = new Date(b.at);
    btn.textContent = `${d.toLocaleDateString()} ${d.toLocaleTimeString()} · ${b.name} · ${b.cuts}컷 · ${(b.size / 1048576).toFixed(1)}MB`;
    btn.addEventListener('click', async () => {
      if (!confirm(`이 백업으로 되살릴까요? — ${btn.textContent}`)) return;
      dlgBackup.close();
      if (!(await confirmLeave())) return;
      await guard('백업 여는 중…', async () => {
        const p = await st.loadBackup(b.key);
        await setProject(p);
        for (const c of project.cuts) if (!c.thumbUrl) await makeThumb(c);
        renderCuts();
        await saveNow();
        toast(`백업을 되살렸습니다 (${p.cuts.length}컷). 파일로 남기려면 💾 저장을 누르세요.`, 4000);
      });
    });
    box.appendChild(btn);
  }
}
$('mnBackup').addEventListener('click', async () => { dlgMenu.close(); await renderBackups(); dlgBackup.showModal(); });
$('bkClose').addEventListener('click', () => dlgBackup.close());
$('bkNow').addEventListener('click', () => guard('백업 중…', async () => { await autoBackup(true); await renderBackups(); toast('백업했습니다'); }));

/* ================= 자동 저장 ================= */
let saveTimer = 0;
let saving: Promise<void> | null = null;
function scheduleSave(ms = 1500) {
  docSync();
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveNow, ms);
}
/** 연동 문서(대본집·가사지)를 컷 대사·메모에 맞춰 다시 그리기 (조금 모아서) */
let docSyncT = 0;
function docSync() { clearTimeout(docSyncT); docSyncT = window.setTimeout(() => docsWin?.syncFromCuts(), 250); }
async function saveNow() {
  clearTimeout(saveTimer);
  if (saving) await saving;
  saving = st.autosave(project).catch((e) => { console.error(e); toast('자동 저장 실패: ' + e.message, 5000); });
  await saving;
  saving = null;
  afterSaveSync();
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') saveNow(); });
window.addEventListener('pagehide', () => { saveNow(); });

/* ================= 썸네일 ================= */
let thumbTimer = 0;
function scheduleThumb() {
  clearTimeout(thumbTimer);
  const c = current();
  thumbTimer = window.setTimeout(() => { if (c) makeThumb(c).then(() => updateCutThumb(c)); }, 700);
}
async function makeThumb(c: Cut) {
  const cv = await compositeCut(c, 320);
  const b = await st.canvasToBlob(cv, 'image/jpeg', 0.8);
  if (c.thumbUrl) URL.revokeObjectURL(c.thumbUrl);
  c.thumb = b;
  c.thumbUrl = URL.createObjectURL(b);
}

/* ================= 컷 목록 ================= */
const cutsEl = $('cuts');
const cutFilter = $<HTMLSelectElement>('cutFilter');
const collapsed = new Set<string>(); // 접어 둔 샷 (첫 패널 id)
function renderCuts() {
  relabel(project);
  cutsEl.innerHTML = '';
  const f = cutFilter.value;
  const pass = (c: Cut) => f === 'all' || (f === 'rr' ? !!takeHead(c).reroll : f.startsWith('tk') ? takeState(c) === +f[2] : c.status === f) || c.id === project.currentCutId;
  let i = 0;
  while (i < project.cuts.length) {
    const shot = shotOf(project, project.cuts[i]);
    i += shot.length;
    const vis = shot.filter(pass);
    if (!vis.length) continue;
    if (shot.length === 1) { cutsEl.appendChild(cutEl(shot[0])); continue; }
    const key = shot[0].id;
    const col = collapsed.has(key) && !shot.some((c) => c.id === project.currentCutId);
    const h = document.createElement('div');
    h.className = 'shothead';
    h.textContent = `${col ? '▸' : '▾'} 샷 ${shot[0].no} · 패널 ${shot.length} · ${round3(shot.reduce((t, x) => t + durOf(x), 0))}초`;
    h.title = '눌러서 접기/펴기';
    h.addEventListener('click', () => { if (collapsed.has(key)) collapsed.delete(key); else collapsed.add(key); renderCuts(); });
    cutsEl.appendChild(h);
    if (!col) for (const c of vis) cutsEl.appendChild(cutEl(c, true));
  }
  $('empty').hidden = project.cuts.length > 0;
  syncTakes();
  renderTakeSum();
  renderCutMeta();
  renderTimeline();
}
cutFilter.addEventListener('change', () => renderCuts());
function cutEl(c: Cut, panel = false): HTMLElement {
  const d = document.createElement('div');
  d.className = 'cut' + (panel ? ' panel' : '') + (c.id === project.currentCutId ? ' on' : '');
  d.dataset.id = c.id;
  d.innerHTML = `<img alt="" /><div class="meta"><span class="handle" title="끌어서 순서 바꾸기">⠿</span><span class="no"></span><span class="dur"></span></div>`;
  const img = d.querySelector('img')!;
  if (c.thumbUrl) img.src = c.thumbUrl;
  d.querySelector('.no')!.textContent = c.tag || c.no;
  d.querySelector('.dur')!.textContent = durLabel(c);
  if (c.modified) d.insertAdjacentHTML('beforeend', '<span class="mod">수정</span>');
  if (c.status) d.insertAdjacentHTML('beforeend', `<span class="st st-${c.status}">${STATUS_LABEL[c.status]}</span>`);
  if (c.cam) d.querySelector('.meta')!.insertAdjacentHTML('beforeend', '<span class="snd" title="카메라 이동 있음">🎥</span>');
  if (c.ref) d.insertAdjacentHTML('beforeend', '<span class="ref">비교</span>');
  if (c.sound) d.querySelector('.meta')!.insertAdjacentHTML('beforeend', '<span class="snd" title="사운드 있음">🔊</span>');
  if (c.reroll) d.insertAdjacentHTML('beforeend', '<span class="tk rr" title="영상 다시 뽑기">🔁</span>');
  if (c.takes?.length) d.insertAdjacentHTML('beforeend', `<span class="tk${c.takeOk ? ' ok' : ''}" title="생성 영상 ${c.takes.length}판${c.takeOk ? ' · 확정' : ' · 고르는 중'}">🎬${c.takes.length}${c.takeOk ? '✓' : ''}</span>`);
  d.addEventListener('click', () => selectCut(c.id));
  setupDrag(d.querySelector('.handle') as HTMLElement, c);
  return d;
}
function updateCutThumb(c: Cut) {
  const el = cutsEl.querySelector(`[data-id="${c.id}"]`);
  if (el) el.replaceWith(cutEl(c, el.classList.contains('panel')));
  const tb = document.querySelector<HTMLImageElement>(`#tlTrack [data-id="${c.id}"] img`);
  if (tb && c.thumbUrl) tb.src = c.thumbUrl;
}
function renderCutMeta() {
  // 현재 컷의 썸네일 칸만 갱신(번호·시간·수정 표시)
  const c = current();
  if (c) updateCutThumbLight(c);
}
function updateCutThumbLight(c: Cut) {
  const el = cutsEl.querySelector(`[data-id="${c.id}"]`);
  if (!el) return;
  el.querySelector('.no')!.textContent = c.tag || c.no;
  el.querySelector('.dur')!.textContent = durLabel(c);
  const mod = el.querySelector('.mod');
  if (c.modified && !mod) el.insertAdjacentHTML('beforeend', '<span class="mod">수정</span>');
  if (!c.modified && mod) mod.remove();
}

async function selectCut(id: string) {
  if (editor.cut && editor.cut.id === id) return;
  project.currentCutId = id;
  if (!cutsEl.querySelector(`[data-id="${id}"]`)) renderCuts();
  cutsEl.querySelectorAll('.cut').forEach((e) => e.classList.toggle('on', (e as HTMLElement).dataset.id === id));
  document.querySelectorAll<HTMLElement>('#tlTrack .tlb').forEach((e) => e.classList.toggle('on', e.dataset.id === id));
  document.querySelector('#tlTrack .tlb.on')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  const c = current();
  fillCutInfo();
  renderLayers();
  await editor.showCut(c);
  renderLayers();
  renderCamBox();
  updateUndoBtns();
  cutsEl.querySelector('.cut.on')?.scrollIntoView({ block: 'nearest' });
  scheduleSave(3000);
}

function setupDrag(handle: HTMLElement, c: Cut) {
  let over: HTMLElement | null = null, after = false;
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    handle.setPointerCapture(e.pointerId);
    handle.closest('.cut')!.classList.add('dragging');
  });
  handle.addEventListener('pointermove', (e) => {
    if (!handle.hasPointerCapture(e.pointerId)) return;
    const el = (document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null)?.closest('.cut') as HTMLElement | null;
    over?.classList.remove('dropbefore', 'dropafter');
    over = el && el.dataset.id !== c.id ? el : null;
    if (over) {
      const r = over.getBoundingClientRect();
      after = e.clientY > r.top + r.height / 2;
      over.classList.add(after ? 'dropafter' : 'dropbefore');
    }
    // 가장자리에서 자동 스크롤
    const lr = cutsEl.getBoundingClientRect();
    if (e.clientY < lr.top + 40) cutsEl.scrollTop -= 12;
    if (e.clientY > lr.bottom - 40) cutsEl.scrollTop += 12;
  });
  const end = () => {
    handle.closest('.cut')?.classList.remove('dragging');
    if (over) {
      over.classList.remove('dropbefore', 'dropafter');
      const before = psnap();
      const own = capOwners();
      const from = project.cuts.indexOf(c);
      project.cuts.splice(from, 1);
      let to = project.cuts.findIndex((x) => x.id === over!.dataset.id);
      if (after) to++;
      project.cuts.splice(to, 0, c);
      relayClips(own);
      afterOrder();
      over = null;
      renderTimeline();
      renderCuts();
      precord(before, '순서 바꾸기');
      scheduleSave();
    }
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', () => { over?.classList.remove('dropbefore', 'dropafter'); over = null; handle.closest('.cut')?.classList.remove('dragging'); });
}

$('btnAddCut').addEventListener('click', () => addBlankCut());
$('btnCutAddTop').addEventListener('click', () => addBlankCut());
async function addBlankCut() {
  const before = psnap();
  const cur = current();
  const c = newCut(nextCutNo(project), cur?.w || 1920, cur?.h || 1080);
  const idx = project.cuts.findIndex((x) => x.id === project.currentCutId);
  const own = capOwners();
  project.cuts.splice(idx + 1, 0, c);
  relayClips(own);
  afterOrder();
  await makeThumb(c);
  renderCuts();
  await selectCut(c.id);
  precord(before, '컷 추가');
  scheduleSave();
  toast(`${c.no} 컷을 추가했습니다`);
}
/** 컷 복사본 (그림·레이어까지) */
function cloneCut(s: Cut, no: string): Cut {
  const c: Cut = {
    ...s, id: uid(), no, tag: no, thumbUrl: '', modified: true, persp: s.persp ? JSON.parse(JSON.stringify(s.persp)) : null, cam: cloneCam(s.cam), tc: s.tc ? JSON.parse(JSON.stringify(s.tc)) : undefined,
    layers: s.layers.map((l) => (l.kind === 'draw'
      ? { ...l, id: uid(), canvas: null, rev: 0, savedRev: 0 }
      : l.kind === 'image' ? { ...l, id: uid() }
        : { ...l, id: uid(), items: l.items.map((t) => ({ ...t, id: uid() })) })),
  };
  const ai = s.layers.findIndex((l) => l.id === s.activeLayerId);
  c.activeLayerId = c.layers[ai >= 0 ? ai : c.layers.length - 1]?.id || '';
  return c;
}
$('btnDupCut').addEventListener('click', () => guard('복제 중…', async () => {
  const s = current();
  if (!s) return;
  const before = psnap();
  await st.flushProject(project);
  const c = cloneCut(s, s.no + '_2');
  const own = capOwners();
  project.cuts.splice(project.cuts.indexOf(s) + 1, 0, c);
  relayClips(own);
  afterOrder();
  await makeThumb(c);
  renderCuts();
  await selectCut(c.id);
  precord(before, '컷 복제');
}));
/* ---- 샷 안의 패널 ---- */
async function addPanel() {
  const s = current();
  if (!s) return;
  await guard('패널 만드는 중…', async () => {
    const before = psnap();
    await st.flushProject(project);
    const c = cloneCut(s, s.no);
    c.cam = null;
    const own = capOwners();
    project.cuts.splice(project.cuts.indexOf(s) + 1, 0, c);
    relayClips(own);
    await makeThumb(c);
    collapsed.delete(shotOf(project, c)[0].id);
    renderCuts();
    await selectCut(c.id);
    precord(before, '패널 추가');
    toast(`${c.tag} 패널을 넣었습니다. 지금 그림을 복사했으니 다음 동작으로 고쳐 그리세요 (👁 가이드 → 어니언 스킨이 도움됩니다)`, 4500);
  });
}
$('btnPanelAdd').addEventListener('click', addPanel);
$('btnPanelAdd2').addEventListener('click', addPanel);
$('btnPanelSplit').addEventListener('click', () => {
  const c = current();
  if (!c) return;
  const shot = shotOf(project, c);
  const k = shot.indexOf(c);
  if (shot.length < 2 || k === 0) { toast(k === 0 && shot.length > 1 ? '첫 패널은 나눌 수 없습니다. 두 번째 패널부터 골라 주세요.' : '이 컷은 패널이 하나뿐입니다'); return; }
  const before = psnap();
  const old = c.tag || c.no;
  const no = nextCutNo(project);
  for (const x of shot.slice(k)) x.no = no;
  afterOrder();
  renderCuts();
  fillCutInfo();
  precord(before, '샷 나누기');
  scheduleSave();
  toast(`${old}부터 새 샷 ${no}(으)로 나눴습니다`);
});
$('btnDelCut').addEventListener('click', () => deleteCurrentCut());
$('btnCutDelTop').addEventListener('click', () => deleteCurrentCut());
async function deleteCurrentCut() {
  const c = current();
  if (!c || !confirm(`${c.tag || c.no} 컷을 삭제할까요? (↶ 되돌리기 가능)`)) return;
  const before = psnap();
  const i = project.cuts.indexOf(c);
  const own = capOwners();
  project.cuts.splice(i, 1);
  relayClips(own);
  afterOrder();
  const next = project.cuts[Math.min(i, project.cuts.length - 1)];
  project.currentCutId = '';
  renderCuts();
  if (next) await selectCut(next.id);
  else await editor.showCut(null);
  precord(before, '컷 삭제');
  scheduleSave();
}

/* ================= 컷 정보 ================= */
const cutNo = $<HTMLInputElement>('cutNo'), cutDur = $<HTMLInputElement>('cutDur');
const cutDia = new RichField($<HTMLDivElement>('cutDialogue'), '대사'), cutMemo = new RichField($<HTMLDivElement>('cutMemo'), '메모 (고칠 점)');
/* ================= 그림 위 글 (샷 번호·대사·메모) ================= */
const overlay = new TextOverlay($('canvasWrap'), $('view') as HTMLCanvasElement, editor);
editor.onPaint = () => overlay.place();
/** 대사(d)·메모(m)를 고쳤을 때: 컷에 넣고 다른 쪽 칸에도 보여 준다 */
function setCutText(kind: 'd' | 'm', text: string, spans: import('./model').ColorSpan[], from: 'side' | 'ovl') {
  const c = current();
  if (!c) return;
  if (kind === 'd') c.dialogue = text; else c.memo = text;
  c.tc = { ...(c.tc || {}), [kind]: spans };
  c.modified = true; cutMod.checked = true;
  renderCutMeta();
  scheduleSave();
  if (from === 'ovl') (kind === 'd' ? cutDia : cutMemo).set(text, spans);
  else overlay.refresh();
}
overlay.onEdit = (k, t, sp) => setCutText(k, t, sp, 'ovl');
/* ================= 수정 기록 (저작권 증빙) ================= */
let logChain: Promise<void> = Promise.resolve();
setLogSink((e) => {
  const p = project;
  if (!p.log) p.log = [];
  p.log.push(e);
  logChain = logChain.then(async () => { const prev = p.log!.length > 1 ? p.log![p.log!.indexOf(e) - 1]?.h || '' : ''; e.h = await chain(prev, e); }).catch(() => {});
  scheduleSave();
});
{
  const tagNow = () => { const c = current(); return c ? c.tag || c.no : null; };
  cutDia.logKey = overlay.dia.logKey = () => (tagNow() ? `컷 ${tagNow()} 대사` : null);
  cutMemo.logKey = overlay.memo.logKey = () => (tagNow() ? `컷 ${tagNow()} 메모` : null);
}
overlay.buildBar((m, ms) => toast(m, ms));
const docsWin = new DocsWindow({
  project: () => project,
  changed: () => scheduleSave(),
  gotoCut: (no) => { const c = project.cuts.find((x) => x.no.toUpperCase() === no.toUpperCase()) || project.cuts.find((x) => x.no.toUpperCase().startsWith(no.toUpperCase())); if (!c) return false; selectCut(c.id); return true; },
  toast: (m, ms) => toast(m, ms),
  cutsEdited: (cs) => {
    for (const c of cs) updateCutThumbLight(c);
    const c = current();
    if (c && cs.includes(c)) { cutDia.set(c.dialogue, c.tc?.d); cutMemo.set(c.memo, c.tc?.m); cutMod.checked = true; overlay.refresh(); }
  },
});
const cutMod = $<HTMLInputElement>('cutModified');
function fillCutInfo() {
  const c = current();
  renderTakes();
  for (const el of [cutNo, cutDur, cutMod]) el.disabled = !c;
  cutDia.disabled = cutMemo.disabled = !c;
  cutNo.value = c?.no || '';
  cutDur.value = c ? String(round3(c.duration)) : '';
  fillFrames();
  cutDia.set(c?.dialogue || '', c?.tc?.d);
  cutMemo.set(c?.memo || '', c?.tc?.m);
  overlay.show(c || null);
  cutMod.checked = !!c?.modified;
  $<HTMLInputElement>('baseVisible').checked = c ? c.baseVisible : true;
  const cs = $<HTMLSelectElement>('cutStatus');
  cs.disabled = !c;
  cs.value = c?.status || '';
  renderRetakeInfo(c);
  renderShotInfo();
  renderCamBox();
  if (keyCut !== (c?.id || '')) {
    keyCut = c?.id || '';
    if (kg) kg.sel = -1;
    let t0 = 0;
    if (c && !tl.hidden) {
      const { starts } = layoutCuts(project.cuts);
      const lt = tlp.t - starts[project.cuts.indexOf(c)];
      if (lt >= 0 && lt < durOf(c)) t0 = Math.round(lt * fpsOf()) / fpsOf();
    }
    editor.keyT = t0;
    if (c) editor.setKeyTime(t0);
  }
  renderKeyBox();
}
/* ---- 오브젝트 키 ---- */
let keyCut = '';
function keyLayer(): ImageLayer | null {
  const c = current();
  if (!c) return null;
  if (editor.selImg && c.layers.includes(editor.selImg)) return editor.selImg;
  const a = editor.activeLayer();
  return a && a.kind === 'image' ? a : null;
}
/* ================= 🔗 맞추기 (컨스트레인) ================= */
/** ① 기준 = 바로 앞에 고른 오브젝트, ② 맞출 것 = 지금 고른 오브젝트 */
function conPair(): { a: ImageLayer | null; b: ImageLayer | null } {
  const c = current();
  const b = editor.selImg && c?.layers.includes(editor.selImg) ? editor.selImg : null;
  // 이미 b를 따라가는 것은 기준 후보가 아니다 (기준을 다시 고른 경우)
  const a = editor.prevImg && c?.layers.includes(editor.prevImg) && editor.prevImg !== b && editor.prevImg.con?.src !== b?.id ? editor.prevImg : null;
  return { a, b };
}
function renderConBox() {
  const c = current();
  const { a, b } = conPair();
  const src = b?.con && c ? c.layers.find((x) => x.id === b.con!.src) : undefined;
  const esc = (t: string) => t.replace(/[&<>]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch]!));
  $('conPair').innerHTML = `<span style="color:#e9783c">① 기준</span>: ${a ? esc(a.name) : '<span class="dim">먼저 고른 오브젝트 없음</span>'}<br><span style="color:#4b8cf5">② 맞출 것</span>: ${b ? esc(b.name) : '<span class="dim">고른 오브젝트 없음</span>'}`
    + (b?.con ? `<br><span style="color:#2e9e5b">🔗 지금 ${src ? esc(src.name) : '(없어진 오브젝트)'}을(를) 따라가는 중 · ${[b.con.p && '위치', b.con.r && '회전', b.con.s && '크기'].filter(Boolean).join('·')}${b.con.off ? ' · 간격 유지' : ''}</span>` : '');
  const fol = b && c ? c.layers.filter((x) => x.kind === 'image' && x.con?.src === b.id) : [];
  if (fol.length) $('conPair').innerHTML += `<br><span style="color:#2e9e5b">🔗 이 오브젝트를 따라가는 것: ${fol.map((x) => esc(x.name)).join(', ')}</span>`;
  $('conInfo').textContent = b?.con || fol.length ? '🔗 연결됨' : '';
  ($('conOnce') as HTMLButtonElement).disabled = ($('conLink') as HTMLButtonElement).disabled = !(a && b);
  ($('conSwap') as HTMLButtonElement).disabled = !(a && b);
  ($('conCut') as HTMLButtonElement).disabled = !b?.con;
}
const conOpts = () => ({ p: $<HTMLInputElement>('conP').checked, r: $<HTMLInputElement>('conR').checked, s: $<HTMLInputElement>('conS').checked, off: $<HTMLInputElement>('conOff').checked });
for (const [id, link] of [['conOnce', false], ['conLink', true]] as const) {
  $(id).addEventListener('click', () => {
    const { a, b } = conPair();
    if (!a || !b) { toast('기준 오브젝트를 먼저 누르고, 맞출 오브젝트를 다음에 누르세요'); return; }
    const err = editor.conMatch(a, b, conOpts(), link);
    if (err) { toast(err, 3500); return; }
    renderLayers();
    renderKeyBox();
    scheduleSave();
    toast(link ? `🔗 ${b.name} → ${a.name} 따라가기` : `⤵ ${b.name}을(를) ${a.name}에 맞췄습니다`, 2200);
  });
}
$('conSwap').addEventListener('click', () => {
  const { a, b } = conPair();
  if (!a || !b) return;
  editor.selImg = a; // 앞에 고른 것이 b가 된다
  const c = current();
  if (c) c.activeLayerId = a.id;
  editor.render();
  renderLayers();
  renderKeyBox();
});
$('conCut').addEventListener('click', () => {
  const { b } = conPair();
  if (!b?.con) return;
  editor.conUnlink(b);
  renderKeyBox();
  scheduleSave();
  toast('✂ 따라가기를 풀었습니다 (지금 자리에 둠)', 2000);
});
{
  const box = $('conBox');
  const sync = () => { editor.conHint = !box.classList.contains('folded'); editor.render(); };
  new MutationObserver(sync).observe(box, { attributes: true, attributeFilter: ['class'] });
  setTimeout(sync, 0);
}

function renderKeyBox() {
  renderConBox();
  const c = current();
  const l = keyLayer();
  const fps = fpsOf();
  const nf = c ? Math.max(1, Math.round(durOf(c) * fps)) : 1;
  const sl = $<HTMLInputElement>('keyT');
  sl.max = String(nf);
  const f = Math.round(editor.keyT * fps);
  sl.value = String(f);
  $('keyTV').textContent = `${f}f · ${round3(editor.keyT)}초`;
  const ks = l?.keys || [];
  const on = ks.some((k) => Math.abs(k.t - editor.keyT) < 1e-3);
  $('keyInfo').textContent = l ? `${l.name} · 키 ${ks.length}개${on ? ' · ◆ 이 시간' : ''}` : '오브젝트 선택 안 됨';
  for (const id of ['keyAdd', 'keyPrev', 'keyNext', 'keyDel', 'keyEase']) ($(id) as HTMLButtonElement).disabled = !l;
  ($('keyDel') as HTMLButtonElement).disabled = !on;
  $<HTMLSelectElement>('keyEase').value = l?.kease === 'linear' ? 'linear' : 'ease';
  const bar = $('keyBar');
  bar.textContent = '';
  const dur = c ? durOf(c) : 1;
  for (const k of ks) {
    const d = document.createElement('div');
    d.className = 'kd' + (Math.abs(k.t - editor.keyT) < 1e-3 ? ' on' : '');
    d.style.left = `${Math.min(100, (k.t / dur) * 100)}%`;
    d.title = `${round3(k.t)}초`;
    d.addEventListener('click', () => { editor.setKeyTime(k.t); renderKeyBox(); });
    bar.appendChild(d);
  }
  const h = document.createElement('div');
  h.className = 'kh';
  h.style.left = `${Math.min(100, (editor.keyT / dur) * 100)}%`;
  bar.appendChild(h);
  // 키가 있는 오브젝트 바로 고르기
  const ob = $('keyObjs');
  ob.textContent = '';
  for (const L of c?.layers || []) {
    if (L.kind !== 'image' || !L.keys?.length) continue;
    const b = document.createElement('button');
    b.className = 'mini' + (L === l ? ' on' : '');
    b.textContent = `🔑 ${L.name} (${L.keys.length})`;
    b.title = '이 오브젝트 고르기';
    b.addEventListener('click', () => selectObj(L));
    ob.appendChild(b);
  }
  // 타임라인 재생 막대를 키 시간에 맞춘다
  if (c && !tl.hidden && !tlp.playing) {
    const { starts } = layoutCuts(project.cuts);
    const i = project.cuts.indexOf(c);
    const want = (starts[i] ?? 0) + editor.keyT;
    if (i >= 0 && Math.abs(want - tlp.t) > 1e-4) { tlp.t = want; moveHead(); if (tlp.shown) tlDraw(); }
  }
  kg?.draw();
}
/* ---- 레이어 우클릭: 레이어 안의 객체 고르기 ---- */
function closeCtx() { document.querySelectorAll('.ctxmenu').forEach((m) => m.remove()); }
document.addEventListener('pointerdown', (e) => { if (!(e.target as HTMLElement).closest('.ctxmenu')) closeCtx(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeCtx(); });
function layerMenu(l: Layer, x: number, y: number) {
  closeCtx();
  const c = current();
  if (!c) return;
  const m = document.createElement('div');
  m.className = 'ctxmenu';
  const head = document.createElement('div');
  head.className = 'ctxhead';
  m.appendChild(head);
  const add = (label: string, fn: () => void, thumb?: HTMLCanvasElement) => {
    const b = document.createElement('button');
    if (thumb) b.appendChild(thumb);
    b.appendChild(document.createTextNode(label));
    b.addEventListener('click', () => { closeCtx(); fn(); });
    m.appendChild(b);
  };
  if (l.kind === 'image') {
    head.textContent = `🖼 ${l.name}`;
    add(`👆 이 ${l.keys?.length ? '오브젝트(🔑 키 ' + l.keys.length + '개)' : '이미지'} 고르기`, () => selectObj(l));
  } else if (l.kind === 'text') {
    head.textContent = `🅣 ${l.name} · 글자 ${l.items.length}개`;
    for (const it of l.items) add(`🅣 ${(it.text || '').slice(0, 20) || '(빈 글자)'}`, () => { if (editor.tool !== 'select') setTool('select'); editor.selectTextItem(l, it); });
    if (!l.items.length) head.textContent += ' (없음)';
  } else {
    const list = editor.listStrokes(l);
    head.textContent = `✏ ${l.name} · 그림 덩어리 ${list.length}개${list.length >= 80 ? '+' : ''}`;
    list.forEach((k, i) => {
      // 작은 미리보기
      const t = document.createElement('canvas');
      const sc = Math.min(1, 40 / Math.max(k.w, k.h));
      t.width = Math.max(1, Math.round(k.w * sc)); t.height = Math.max(1, Math.round(k.h * sc));
      t.getContext('2d')!.drawImage(l.canvas!, k.x, k.y, k.w, k.h, 0, 0, t.width, t.height);
      add(`획 ${i + 1} · ${k.w}×${k.h}`, () => {
        if (editor.tool !== 'select') setTool('select');
        if (editor.liftStroke(l, k.sx, k.sy)) toast('✏ 획을 골랐습니다. 끌어서 옮기고, 🧩 오브젝트로 누르면 키를 넣을 수 있어요', 3000);
      }, t);
    });
    if (!list.length) head.textContent += ' (비어 있음)';
  }
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 6) + 'px';
  m.style.top = Math.min(y, innerHeight - r.height - 6) + 'px';
}
function selectObj(L: ImageLayer) {
  const c = current();
  if (!c || !c.layers.includes(L)) return;
  if (editor.tool !== 'select') setTool('select');
  editor.selImg = L;
  c.activeLayerId = L.id;
  renderLayers();
  editor.render();
  renderKeyBox();
}
/** 재생 막대가 지금 컷 안이면 키 시간을 맞춘다 */
function syncKeyFromHead() {
  const c = current();
  if (!c) return;
  const { starts } = layoutCuts(project.cuts);
  const i = project.cuts.indexOf(c);
  if (i < 0) return;
  const lt = tlp.t - starts[i];
  if (lt < -1e-6 || lt >= durOf(c)) return;
  if (Math.abs(lt - editor.keyT) < 1e-4) return;
  editor.setKeyTime(Math.max(0, lt));
  renderKeyBox();
}
/** S: 타임라인 재생 막대 위치에 키 */
function keyAtHead() {
  const c = current();
  const l = keyLayer();
  if (!c || !l) { toast('선택 도구(V)나 우클릭으로 이미지·오브젝트를 먼저 고르세요'); return; }
  if (tlp.playing) tlPause();
  let lt = editor.keyT;
  if (!tl.hidden) {
    const { starts } = layoutCuts(project.cuts);
    const r = tlp.t - starts[project.cuts.indexOf(c)];
    if (r < -1e-6 || r >= durOf(c) + 1e-6) { toast('재생 막대가 지금 컷 밖에 있습니다. 컷 안으로 옮긴 뒤 S를 누르세요', 3000); return; }
    lt = Math.round(Math.max(0, r) * fpsOf()) / fpsOf();
  }
  editor.keyT = lt;
  editor.setKey(l);
  toast(`◆ ${l.name} · ${Math.round(lt * fpsOf())}f 에 키`, 1400);
}
async function gotoKey(c: Cut, L: ImageLayer, t: number) {
  tlExit(false);
  if (c.id !== project.currentCutId) await selectCut(c.id);
  editor.setKeyTime(t);
  selectObj(L);
}
$<HTMLInputElement>('keyT').addEventListener('input', (e) => {
  editor.setKeyTime(+(e.target as HTMLInputElement).value / fpsOf());
  renderKeyBox();
});
$('keyBar').addEventListener('pointerdown', (e) => {
  const c = current();
  if (!c || (e.target as HTMLElement).classList.contains('kd')) return;
  const r = $('keyBar').getBoundingClientRect();
  const t = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * durOf(c);
  editor.setKeyTime(Math.round(t * fpsOf()) / fpsOf());
  renderKeyBox();
});
$('keyAdd').addEventListener('click', () => {
  const l = keyLayer();
  if (!l) { toast('선택 도구(V)로 이미지·오브젝트를 먼저 고르세요'); return; }
  editor.setKey(l);
  if ((l.keys?.length || 0) === 1) toast('◆ 첫 키. 시간을 옮기고 움직인 뒤 키를 하나 더 넣으면 움직임이 생깁니다', 3200);
});
kg = new KeyGraph(editor, keyLayer, () => current(), () => fpsOf(), () => renderKeyBox(), (before) => {
  const s0 = psnap();
  const m = editor.cut && s0.meta.get(editor.cut);
  if (m) m.cam = cloneCam(before);
  if (editor.cut) editor.cut.modified = true;
  precord(s0, '카메라 키');
  renderCamBox();
  layoutTimeline();
  scheduleSave();
});
$('keyGraphBtn').addEventListener('click', () => kg!.show(!(kg!.open && kg!.target === 'obj'), 'obj'));
$('camGraphBtn').addEventListener('click', () => {
  if (!current()?.cam) { toast('먼저 🎥 ＋ 넣기로 카메라를 넣으세요'); return; }
  kg!.show(!(kg!.open && kg!.target === 'cam'), 'cam');
});
$<HTMLInputElement>('camBoth').addEventListener('change', (e) => { editor.camBoth = (e.target as HTMLInputElement).checked; });
$('keyDel').addEventListener('click', () => { const l = keyLayer(); if (l) editor.delKey(l); });
function keyNav(d: number) {
  const l = keyLayer();
  const ks = l?.keys || [];
  const t = editor.keyT;
  const k = d > 0 ? ks.find((x) => x.t > t + 1e-3) : [...ks].reverse().find((x) => x.t < t - 1e-3);
  if (!k) return;
  editor.setKeyTime(k.t);
  renderKeyBox();
}
$('keyPrev').addEventListener('click', () => keyNav(-1));
$('keyNext').addEventListener('click', () => keyNav(1));
$<HTMLSelectElement>('keyEase').addEventListener('change', (e) => {
  const l = keyLayer();
  if (!l) return;
  const before = psnap();
  l.kease = (e.target as HTMLSelectElement).value === 'linear' ? 'linear' : undefined;
  precord(before, '키 움직임');
  scheduleSave();
});
/** 샷(같은 번호로 이어진 패널 전부) 이름 바꾸기 */
function renameShot(c: Cut) {
  const shot = shotOf(project, c);
  const nv = prompt(`샷 이름 (지금 ${c.no} · 패널 ${shot.length}개)`, c.no)?.trim();
  if (!nv || nv === c.no) return;
  const i0 = project.cuts.indexOf(shot[0]);
  const prev = project.cuts[i0 - 1], next = project.cuts[i0 + shot.length];
  if ((prev?.no === nv || next?.no === nv) && !confirm(`바로 앞이나 뒤 샷도 ${nv} 이라서 한 샷으로 합쳐집니다. 계속할까요?`)) return;
  const b = psnap();
  for (const x of shot) { x.no = nv; x.modified = true; }
  relabel(project);
  precord(b, '샷 이름');
  renderCuts();
  fillCutInfo();
  renderTimeline();
  scheduleSave();
  toast(`✏ 샷 이름을 ${nv} (으)로 바꿨습니다`);
}
$('btnShotName').addEventListener('click', () => { const c = current(); if (c) renameShot(c); });
$('btnShotPrev').addEventListener('click', () => { const c = current(); if (c) moveShot(c, -1); });
$('btnShotNext').addEventListener('click', () => { const c = current(); if (c) moveShot(c, 1); });
$('btnRenum').addEventListener('click', () => {
  const b = psnap();
  if (renumberShots()) { precord(b, '번호 정리'); renderCuts(); renderTimeline(); fillCutInfo(); scheduleSave(); toast('🔢 샷 번호를 앞에서부터 다시 매겼습니다'); }
  else toast('번호가 이미 차례대로입니다', 1200);
});
function renderShotInfo() {
  const c = current();
  const shot = c ? shotOf(project, c) : [];
  $('shotInfo').textContent = shot.length > 1
    ? `샷 ${c!.no} · 패널 ${shot.indexOf(c!) + 1}/${shot.length} · 샷 길이 ${round3(shot.reduce((t, x) => t + durOf(x), 0))}초`
    : c ? '패널 1개 (＋ 패널로 동작 나누기)' : '';
  ($('btnPanelSplit') as HTMLButtonElement).disabled = shot.length < 2 || shot.indexOf(c!) === 0;
  for (const id of ['btnPanelAdd', 'btnPanelAdd2', 'btnShotName', 'btnShotPrev', 'btnShotNext']) ($(id) as HTMLButtonElement).disabled = !c;
}
$<HTMLSelectElement>('cutStatus').addEventListener('change', (e) => {
  const c = current();
  if (!c) return;
  const before = psnap();
  c.status = (e.target as HTMLSelectElement).value as CutStatus;
  precord(before, '상태');
  renderCuts();
  scheduleSave();
});
/* ---- 카메라 ---- */
function renderCamBox() {
  const c = current();
  const cam = c?.cam;
  let info = '없음';
  if (c && cam) {
    const z = cam.a.w / cam.b.w;
    const mv = Math.hypot(cam.b.x - cam.a.x, cam.b.y - cam.a.y) > c.w * 0.01;
    info = [Math.abs(z - 1) > 0.02 ? (z > 1 ? `줌 인 ×${z.toFixed(2)}` : `줌 아웃 ×${(1 / z).toFixed(2)}`) : '', mv ? '이동' : ''].filter(Boolean).join(' · ') || '고정';
  }
  if (c && cam) { const [ta, tb] = camTimes(c); info += ` · ${Math.round(ta * fpsOf())}f→${Math.round(tb * fpsOf())}f`; }
  $('camInfo').textContent = info;
  kg?.draw();
  const ed = editor.tool === 'camera';
  $('camEdit').textContent = ed ? '✔ 편집 끝' : cam ? '편집' : '＋ 넣기';
  $('camEdit').classList.toggle('on', ed);
  ($('camEdit') as HTMLButtonElement).disabled = !c;
  for (const id of ['camEase', 'camSwap', 'camDel']) ($(id) as HTMLButtonElement).disabled = !cam;
  $<HTMLSelectElement>('camEase').value = cam?.ease || 'ease';
  $<HTMLSelectElement>('camMove').value = cam?.move || 'custom';
  $<HTMLInputElement>('camShake').value = String(Math.round((cam?.shake || 0) * 100));
  ($('camMove') as HTMLSelectElement).disabled = !c;
  renderTrans();
}
/* ---- 카메라 용어 ---- */
const camMoveSel = $<HTMLSelectElement>('camMove');
for (const [k, v] of Object.entries(CAM_MOVES)) { const o = document.createElement('option'); o.value = k; o.textContent = '🎬 ' + v; camMoveSel.appendChild(o); }
function applyMove() {
  const c = current();
  if (!c) return;
  const move = camMoveSel.value as CamMove;
  if (move === 'custom') { if (c.cam) { const before = psnap(); c.cam.move = 'custom'; precord(before, '카메라'); } renderCamBox(); editor.render(); return; }
  const before = psnap();
  const shake = c.cam?.shake || 0;
  const ta = c.cam?.ta, tb = c.cam?.tb;
  c.cam = camPreset(c, move, +$<HTMLSelectElement>('camAmt').value);
  if (shake) c.cam.shake = shake;
  if (ta != null) c.cam.ta = ta;
  if (tb != null) c.cam.tb = tb;
  c.modified = true;
  precord(before, '카메라');
  renderCamBox();
  renderCutMeta();
  layoutTimeline();
  editor.render();
  scheduleSave();
}
camMoveSel.addEventListener('change', applyMove);
$('camAmt').addEventListener('change', () => { if (camMoveSel.value !== 'custom') applyMove(); });
const camShake = $<HTMLInputElement>('camShake');
camShake.addEventListener('pointerdown', pBegin);
camShake.addEventListener('input', () => {
  const c = current();
  if (!c) return;
  pBegin();
  if (!c.cam) c.cam = camPreset(c, 'fix', 0.3);
  c.cam.shake = +camShake.value / 100;
  editor.render();
  scheduleSave();
});
camShake.addEventListener('change', () => { pCommit('흔들림'); renderCamBox(); layoutTimeline(); });
/* ---- 전환: 페이드·화이트·디졸브 ---- */
function renderTrans() {
  const c = current();
  const ti = $<HTMLSelectElement>('trIn'), to = $<HTMLSelectElement>('trOut');
  ti.value = c?.tin?.k || '';
  to.value = c?.tout?.k || '';
  $<HTMLInputElement>('trInD').value = String(c?.tin?.d ?? 0.5);
  $<HTMLInputElement>('trOutD').value = String(c?.tout?.d ?? 0.5);
  for (const el of [ti, to]) el.disabled = !c;
  ($('trInD') as HTMLInputElement).disabled = !c?.tin;
  ($('trOutD') as HTMLInputElement).disabled = !c?.tout;
  $('trInfo').textContent = c ? transText(c) || '없음' : '';
}
function setTrans() {
  const c = current();
  if (!c) return;
  const before = psnap();
  const fit = (v: number) => Math.max(0.04, Math.min(durOf(c), isFinite(v) ? v : 0.5));
  const ki = $<HTMLSelectElement>('trIn').value, ko = $<HTMLSelectElement>('trOut').value;
  c.tin = ki ? { k: ki as Trans['k'], d: round3(fit(+$<HTMLInputElement>('trInD').value)) } : null;
  c.tout = ko ? { k: ko as Trans['k'], d: round3(fit(+$<HTMLInputElement>('trOutD').value)) } : null;
  c.modified = true;
  precord(before, '전환');
  renderTrans();
  layoutTimeline();
  renderCutMeta();
  scheduleSave();
  if (ki === 'dissolve' && project.cuts.indexOf(c) === 0) toast('첫 컷은 앞 컷이 없어서 디졸브가 보이지 않습니다', 3000);
}
for (const id of ['trIn', 'trOut', 'trInD', 'trOutD']) $(id).addEventListener('change', setTrans);
$('camEdit').addEventListener('click', () => {
  if (editor.tool === 'camera') setTool(lastTool === 'camera' ? 'pen' : lastTool);
  else { setTool('camera'); toast('🎥 초록 = 시작, 빨강 = 끝. 안쪽을 끌어 옮기고 모서리로 크기를 바꾸세요. ▶ 재생에서 움직임을 봅니다.', 4500); }
});
$<HTMLSelectElement>('camEase').addEventListener('change', (e) => {
  const c = current();
  if (!c?.cam) return;
  const before = psnap();
  c.cam.ease = (e.target as HTMLSelectElement).value as 'ease' | 'linear';
  // 기본 움직임을 바꾸면 따로 고친 이즈·기울기는 지운다
  delete c.cam.eo; delete c.cam.ei; delete c.cam.yo; delete c.cam.yi;
  precord(before, '카메라');
  kg?.draw();
  scheduleSave();
});
$('camSwap').addEventListener('click', () => {
  const c = current();
  if (!c?.cam) return;
  const before = psnap();
  [c.cam.a, c.cam.b] = [c.cam.b, c.cam.a];
  // 이즈도 앞뒤를 바꾼다
  const m = c.cam;
  [m.eo, m.ei, m.yo, m.yi] = [m.ei, m.eo, m.yi, m.yo];
  precord(before, '카메라');
  editor.render();
  renderCamBox();
  scheduleSave();
});
$('camDel').addEventListener('click', () => { editor.removeCam(); renderCamBox(); });
function onInfo(fn: (c: Cut) => void, markMod = true) {
  return () => {
    const c = current();
    if (!c) return;
    fn(c);
    if (markMod) { c.modified = true; cutMod.checked = true; }
    renderCutMeta();
    scheduleSave();
  };
}
cutNo.addEventListener('focus', pBegin);
cutNo.addEventListener('change', () => { pCommit('컷 번호'); renderCuts(); });
cutNo.addEventListener('input', onInfo((c) => {
  // 같은 샷의 패널은 번호를 함께 바꾼다
  const v = cutNo.value.trim();
  if (!v) return;
  for (const x of shotOf(project, c)) x.no = v;
  relabel(project);
  for (const x of shotOf(project, c)) updateCutThumbLight(x);
  renderShotInfo();
}, false));
let durOwn: Own[] | null = null;
for (const el of [cutDur, $('cutFrames')]) {
  el.addEventListener('focus', () => { durOwn = capOwners(); });
  el.addEventListener('input', () => { if (durOwn) { relayClips(durOwn); layoutTimeline(); } });
  el.addEventListener('blur', () => { durOwn = null; });
  el.addEventListener('focus', pBegin);
  el.addEventListener('change', () => { pCommit('시간'); renderCuts(); });
}
cutDur.addEventListener('input', onInfo((c) => { const v = parseFloat(cutDur.value); if (!isNaN(v) && v >= 0) c.duration = v; fillFrames(); }));
/* ---- 시간: 초 ↔ 프레임 ---- */
const cutFrames = $<HTMLInputElement>('cutFrames');
const projFps = $<HTMLSelectElement>('projFps');
const round3 = (v: number) => Math.round(v * 1000) / 1000;
const fpsOf = () => project.fps || 24;
function durLabel(c: Cut) { return `${round3(c.duration)}초 · ${Math.round(c.duration * fpsOf())}f`; }
function fillFrames() {
  const c = current();
  fillSound();
  cutFrames.disabled = !c;
  cutFrames.value = c ? String(Math.round(c.duration * fpsOf())) : '';
  projFps.value = String(fpsOf());
  $<HTMLSelectElement>('tlFps').value = String(fpsOf());
  const total = project.cuts.reduce((t, x) => t + durOf(x), 0);
  $('totalDur').textContent = project.cuts.length ? `전체 ${project.cuts.length}컷 · ${fmtTime(total, fpsOf())} (${Math.round(total * fpsOf())}프레임)` : '';
  layoutTimeline();
  if (c) renderShotInfo();
}
cutFrames.addEventListener('input', onInfo((c) => {
  const f = parseInt(cutFrames.value, 10);
  if (!isNaN(f) && f >= 0) { c.duration = round3(f / fpsOf()); cutDur.value = String(c.duration); }
  fillFrames();
}));
function setFps(v: number) {
  const old = fpsOf();
  project.fps = v || 24;
  projFps.value = $<HTMLSelectElement>('tlFps').value = String(fpsOf());
  if (old !== fpsOf()) toast(`초당 ${fpsOf()}프레임으로 바꿨습니다. 컷 길이(초)는 그대로, 내보내는 영상도 ${fpsOf()}fps`, 2500);
  fillFrames();
  renderCuts();
  if (!tl.hidden) renderTimeline();
  scheduleSave();
}
projFps.addEventListener('change', () => setFps(+projFps.value));
$<HTMLSelectElement>('tlFps').addEventListener('change', (e) => setFps(+(e.target as HTMLSelectElement).value));

/* ---- 컷 사운드 ---- */
let previewAudio: HTMLAudioElement | null = null;
function stopPreview() {
  if (previewAudio) { previewAudio.pause(); URL.revokeObjectURL(previewAudio.src); previewAudio = null; }
  $('sndPlay').textContent = '▶';
}
function fillSound() {
  const c = current();
  $('soundName').textContent = c?.sound ? c.soundName || '소리' : '없음';
  for (const id of ['sndPlay', 'sndFit', 'sndDel']) ($(id) as HTMLButtonElement).disabled = !c?.sound;
  ($('sndAdd') as HTMLButtonElement).disabled = !c;
  $('sndAdd').textContent = c?.sound ? '바꾸기' : '＋ 넣기';
}
function audioDuration(b: Blob): Promise<number> {
  return new Promise((res) => {
    const a = new Audio();
    const url = URL.createObjectURL(b);
    a.preload = 'metadata';
    a.onloadedmetadata = () => { res(isFinite(a.duration) ? a.duration : 0); URL.revokeObjectURL(url); };
    a.onerror = () => { res(0); URL.revokeObjectURL(url); };
    a.src = url;
  });
}
$('sndAdd').addEventListener('click', () => $('fileSound').click());
$<HTMLInputElement>('fileSound').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const f = inp.files?.[0];
  inp.value = '';
  const c = current();
  if (!f || !c) return;
  const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'audio/mpeg' });
  const len = await audioDuration(blob);
  if (!len) { toast('이 소리 파일은 재생할 수 없는 형식입니다 (mp3·wav·m4a 추천)', 4000); return; }
  stopPreview();
  const before = psnap();
  c.sound = blob;
  c.soundName = f.name;
  precord(before, '사운드');
  c.modified = true;
  fillCutInfo();
  renderCuts();
  scheduleSave();
  const longer = len > durOf(c) + 0.05;
  toast(`🔊 ${f.name} (${round3(len)}초)` + (longer ? ' · 컷보다 길어요. "길이 맞추기"로 컷 길이를 늘릴 수 있습니다' : ''), 4000);
});
$('sndPlay').addEventListener('click', () => {
  const c = current();
  if (previewAudio) { stopPreview(); return; }
  if (!c?.sound) return;
  previewAudio = new Audio(URL.createObjectURL(c.sound));
  previewAudio.onended = stopPreview;
  previewAudio.play().catch(() => stopPreview());
  $('sndPlay').textContent = '⏹';
});
$('sndFit').addEventListener('click', async () => {
  const c = current();
  if (!c?.sound) return;
  const len = await audioDuration(c.sound);
  if (!len) return;
  // 프레임 단위로 올림
  const before = psnap();
  c.duration = round3(Math.ceil(len * fpsOf() - 0.001) / fpsOf());
  c.modified = true;
  precord(before, '시간');
  fillCutInfo();
  renderCuts();
  scheduleSave();
  toast(`컷 길이를 ${c.duration}초 (${Math.round(c.duration * fpsOf())}프레임)로 맞췄습니다`);
});
$('sndDel').addEventListener('click', () => {
  const c = current();
  if (!c?.sound || !confirm(`이 컷의 소리(${c.soundName})를 뺄까요?`)) return;
  stopPreview();
  const before = psnap();
  c.sound = null;
  c.soundName = '';
  precord(before, '사운드');
  fillCutInfo();
  renderCuts();
  scheduleSave();
});

/* ---- 재생 ---- */
const player = new Player();
$('btnPlay').addEventListener('click', () => {
  editor.commitTextEdit();
  if (!project.cuts.length) { toast('재생할 컷이 없습니다'); return; }
  stopPreview();
  player.open(project, project.cuts, current(), exportBg(), fpsOf(), (c) => { if (c) selectCut(c.id); });
});
cutDia.onChange = (t, sp) => setCutText('d', t, sp, 'side');
cutMemo.onChange = (t, sp) => setCutText('m', t, sp, 'side');
cutMod.addEventListener('change', onInfo((c) => { c.modified = cutMod.checked; }, false));
$<HTMLInputElement>('baseVisible').addEventListener('change', (e) => {
  const c = current();
  if (!c) return;
  c.baseVisible = (e.target as HTMLInputElement).checked;
  editor.render();
  scheduleThumb();
  scheduleSave();
});

/* ================= 레이어 ================= */
function renderLayers() {
  const box = $('layers');
  box.innerHTML = '';
  const c = current();
  if (!c) return;
  const active = editor.activeLayer();
  for (const l of [...c.layers].reverse()) {
    const d = document.createElement('div');
    d.className = 'layer' + (l === active ? ' on' : '');
    d.innerHTML = `<button class="eye" title="보이기/숨기기">${l.visible ? '👁' : '—'}</button><input class="lname" /><span class="kind">${l.kind === 'draw' ? '그림' : l.kind === 'image' ? (l.keys?.length ? '🔑 키' : '이미지') : '글자'}</span>`;
    const name = d.querySelector('.lname') as HTMLInputElement;
    name.value = l.name;
    name.title = '레이어 이름 (눌러서 바꾸기 · Enter로 확정)';
    // 이름 칸을 누르면 줄 전체를 다시 그리지 않는다 (다시 그리면 글자 칸이 사라져 입력이 안 됨)
    name.addEventListener('pointerdown', (e) => e.stopPropagation());
    name.addEventListener('click', (e) => {
      e.stopPropagation();
      if (c.activeLayerId !== l.id) { c.activeLayerId = l.id; box.querySelectorAll('.layer').forEach((x) => x.classList.remove('on')); d.classList.add('on'); editor.render(); }
    });
    name.addEventListener('keydown', (e) => { if (e.key === 'Enter') name.blur(); else if (e.key === 'Escape') { name.value = l.name; name.blur(); } e.stopPropagation(); });
    name.addEventListener('change', () => {
      const v = name.value.trim();
      if (!v) { name.value = l.name; return; }
      l.name = v;
      scheduleSave();
      toast(`✎ 레이어 이름: ${v}`, 1200);
    });
    d.querySelector('.eye')!.addEventListener('click', (e) => {
      e.stopPropagation();
      l.visible = !l.visible;
      renderLayers();
      editor.render();
      scheduleThumb();
      scheduleSave();
    });
    d.addEventListener('click', () => { c.activeLayerId = l.id; renderLayers(); });
    d.addEventListener('contextmenu', (e) => { e.preventDefault(); c.activeLayerId = l.id; renderLayers(); layerMenu(l, e.clientX, e.clientY); });
    box.appendChild(d);
  }
  $<HTMLInputElement>('layerOpacity').value = String(Math.round((active?.opacity ?? 1) * 100));
}
$('btnAddDraw').addEventListener('click', () => editor.addLayer('draw'));
function renderUnderDim() {
  $('btnUnderDim').classList.toggle('on', editor.underDim);
  $<HTMLInputElement>('underAlpha').value = String(Math.round(editor.underAlpha * 100));
  $('underAlphaV').textContent = Math.round(editor.underAlpha * 100) + '%';
}
$('btnUnderDim').addEventListener('click', () => {
  editor.underDim = !editor.underDim;
  localStorage.setItem('underDim', editor.underDim ? '1' : '0');
  renderUnderDim();
  editor.render();
  toast(editor.underDim ? '◐ 지금 레이어 아래를 흐리게 봅니다 (화면에서만)' : '◐ 아래 흐리게 끔', 1600);
});
$<HTMLInputElement>('underAlpha').addEventListener('input', (e) => {
  editor.underAlpha = +(e.target as HTMLInputElement).value / 100;
  localStorage.setItem('underAlpha', String(editor.underAlpha));
  renderUnderDim();
  editor.render();
});
renderUnderDim();
$('btnAddText').addEventListener('click', () => editor.addLayer('text'));
let opBefore = -1;
$<HTMLInputElement>('layerOpacity').addEventListener('change', () => {
  const l = editor.activeLayer();
  if (l && l.kind === 'image' && opBefore >= 0) editor.autoKey(l, opBefore);
  opBefore = -1;
});
$<HTMLInputElement>('layerOpacity').addEventListener('input', (e) => {
  const l = editor.activeLayer();
  if (!l) return;
  if (opBefore < 0) opBefore = l.opacity;
  l.opacity = +(e.target as HTMLInputElement).value / 100;
  editor.render();
  scheduleThumb();
  scheduleSave();
});
function moveLayer(d: number) {
  const c = current(), l = editor.activeLayer();
  if (!c || !l) return;
  const i = c.layers.indexOf(l), j = i + d;
  if (j < 0 || j >= c.layers.length) return;
  c.layers.splice(i, 1);
  c.layers.splice(j, 0, l);
  renderLayers();
  editor.render();
  scheduleThumb();
  scheduleSave();
}
$('btnLayerUp').addEventListener('click', () => moveLayer(1));
$('btnLayerDown').addEventListener('click', () => moveLayer(-1));
$('btnLayerClear').addEventListener('click', () => {
  const l = editor.activeLayer();
  if (l && confirm(l.kind === 'image' ? `"${l.name}" 이미지를 지울까요? (실행 취소 가능)` : `"${l.name}" 레이어를 비울까요? (실행 취소 가능)`)) editor.clearActiveLayer();
});
$('btnLayerDel').addEventListener('click', () => {
  const c = current(), l = editor.activeLayer();
  if (!c || !l) return;
  if (c.layers.length <= 1) { toast('레이어가 하나뿐이라 지울 수 없습니다'); return; }
  if (!confirm(`"${l.name}" 레이어를 삭제할까요? (실행 취소 가능)`)) return;
  editor.removeLayer(l);
});

/* ================= 도구 ================= */
const SWATCHES = ['#e53935', '#1e88e5', '#43a047', '#fdd835', '#fb8c00', '#8e24aa', '#000000', '#ffffff'];
const sw = $('swatches');
const colorIn = $<HTMLInputElement>('color');
const sizeIn = $<HTMLInputElement>('size');
function setColor(c: string) {
  editor.color = c;
  colorIn.value = c;
  sw.querySelectorAll('button').forEach((b) => b.classList.toggle('on', (b as HTMLElement).dataset.c === c));
  updateSizeDot();
  editor.applyColorToSelection();
  localStorage.setItem('color', c);
}
/* ---- 팔레트: 기본 색 + 내가 넣은 색 ---- */
function loadPalette(): string[] {
  try { const a = JSON.parse(localStorage.getItem('palette') || '[]'); return Array.isArray(a) ? a : []; } catch { return []; }
}
function renderSwatches() {
  sw.innerHTML = '';
  const mine = loadPalette();
  for (const c of [...SWATCHES, ...mine]) {
    const b = document.createElement('button');
    b.dataset.c = c;
    b.style.background = c;
    const own = mine.includes(c) && !SWATCHES.includes(c);
    b.title = own ? `${c} (길게 누르거나 오른쪽 클릭: 팔레트에서 지우기)` : c;
    if (own) b.classList.add('mine');
    b.addEventListener('click', () => setColor(c));
    if (own) b.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (!confirm(`${c} 색을 팔레트에서 지울까요?`)) return;
      localStorage.setItem('palette', JSON.stringify(loadPalette().filter((x) => x !== c)));
      renderSwatches();
    });
    b.classList.toggle('on', c === editor.color);
    sw.appendChild(b);
  }
}
renderSwatches();
$('btnAddColor').addEventListener('click', () => {
  const c = editor.color.toLowerCase();
  const mine = loadPalette();
  if (SWATCHES.includes(c) || mine.includes(c)) { toast('이미 팔레트에 있는 색입니다'); return; }
  mine.push(c);
  while (mine.length > 24) mine.shift();
  localStorage.setItem('palette', JSON.stringify(mine));
  renderSwatches();
  toast(`팔레트에 ${c} 을(를) 넣었습니다`);
});
colorIn.addEventListener('input', () => setColor(colorIn.value));

function setTool(t: Tool) {
  if (t !== 'lasso' && editor.float) editor.lassoCommit();
  if (t !== 'text') editor.commitTextEdit();
  if (t !== 'text' && t !== 'select') editor.selText = null;
  if (t !== 'select') editor.selImg = null;
  if (t === 'camera') unfold('cam');
  editor.render();
  editor.tool = t;
  overlay.setInteractive(t === 'select' || t === 'text' || t === 'hand');
  if (t !== 'picker' && t !== 'camera') lastTool = t;
  if (t === 'camera') { editor.ensureCam(); layoutTimeline(); }
  document.querySelectorAll<HTMLElement>('[data-tool]').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  $('view').style.cursor = t === 'picker' ? 'crosshair' : '';
  if (t === 'pen' || t === 'eraser' || t === 'shape') { const k = t === 'eraser' ? 'eraser' : 'pen'; sizeIn.min = '1'; sizeIn.max = k === 'pen' ? '80' : '200'; sizeIn.value = String(editor.sizes[k]); }
  else if (t === 'text') { sizeIn.min = '8'; sizeIn.max = '200'; sizeIn.value = String(editor.textSize); }
  sizeIn.disabled = t === 'hand' || t === 'select' || t === 'picker' || t === 'fill' || t === 'lasso' || t === 'camera';
  updateSizeDot();
  renderCamBox();
}
document.querySelectorAll<HTMLElement>('[data-tool]').forEach((b) => b.addEventListener('click', (e) => {
  if (b.dataset.held) { delete b.dataset.held; e.preventDefault(); return; } // 길게 눌러 전체 지운 뒤의 클릭은 무시
  setTool(b.dataset.tool as Tool);
}));
/* 지우개 버튼을 길게(0.8초) 누르면 지금 레이어만 비우기
   탭: 길게 누르면 브라우저가 누르기를 가로채(pointercancel) 끊기므로, 버튼은 touch-action: none으로 두고
   떼기는 창 전체에서 받는다 */
{
  const eb = document.querySelector<HTMLElement>('[data-tool="eraser"]')!;
  let t = 0, sx = 0, sy = 0, pid = -1;
  const stop = () => { clearTimeout(t); t = 0; pid = -1; eb.classList.remove('holding'); };
  eb.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    sx = e.clientX; sy = e.clientY; pid = e.pointerId;
    try { eb.setPointerCapture(e.pointerId); } catch { /* 없음 */ }
    eb.classList.add('holding');
    clearTimeout(t);
    t = window.setTimeout(() => {
      stop();
      eb.dataset.held = '1';
      setTimeout(() => delete eb.dataset.held, 800);
      const l = editor.activeLayer();
      if (!l) { toast('지울 레이어가 없습니다'); return; }
      if (l.kind === 'image') { toast(`🖼 '${l.name}'은 이미지 레이어라 비우지 않았습니다 (그림 레이어를 고르고 다시)`, 3500); return; }
      editor.clearActiveLayer();
      toast(`🧽 '${l.name}' 레이어를 비웠습니다 (다른 레이어는 그대로 · 되돌리기로 복구)`, 3500);
      navigator.vibrate?.(30);
    }, 800);
  });
  eb.addEventListener('pointermove', (e) => { if (t && e.pointerId === pid && Math.hypot(e.clientX - sx, e.clientY - sy) > 16) stop(); });
  window.addEventListener('pointerup', (e) => { if (e.pointerId === pid) stop(); }, true);
  // 브라우저가 가로채(pointercancel) pointerup이 안 와도, 손·펜을 떼면 touchend는 온다
  window.addEventListener('touchend', () => { if (t) stop(); }, true);
}
sizeIn.addEventListener('input', () => {
  const v = +sizeIn.value;
  if (editor.tool === 'pen' || editor.tool === 'eraser') editor.sizes[editor.tool] = v;
  else if (editor.tool === 'shape') editor.sizes.pen = v;
  else if (editor.tool === 'text') editor.textSize = v;
  if (editor.tool === 'pen') { brushSizes[editor.brush] = v; localStorage.setItem('brushSizes', JSON.stringify(brushSizes)); }
  updateSizeDot();
  localStorage.setItem('sizes', JSON.stringify({ ...editor.sizes, text: editor.textSize }));
});
// 크기 숫자 입력: 범위 안으로 맞춰 막대와 같게 적용
{
  const sv = $<HTMLInputElement>('sizeVal');
  const apply = () => {
    const v = Math.round(+sv.value);
    if (!isFinite(v) || sv.value === '') return;
    sizeIn.value = String(Math.max(+sizeIn.min, Math.min(+sizeIn.max, v)));
    sizeIn.dispatchEvent(new Event('input'));
  };
  sv.addEventListener('input', apply);
  sv.addEventListener('change', () => { apply(); sv.value = sizeIn.value; });
  sv.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter' || e.key === 'Escape') { sv.value = sizeIn.value; sv.blur(); } });
  sv.addEventListener('focus', () => sv.select());
}
function updateSizeDot() {
  const v = +sizeIn.value;
  const sv = $<HTMLInputElement>('sizeVal');
  if (document.activeElement !== sv) sv.value = String(v);
  sv.min = sizeIn.min; sv.max = sizeIn.max;
  const dot = $('sizeDot');
  const d = Math.max(4, Math.min(26, v / 2));
  dot.style.width = dot.style.height = d + 'px';
  dot.style.background = editor.tool === 'eraser' ? '#fff' : editor.color;
}
/* ---- 붓 종류 · 필압 ---- */
let brushSizes: Partial<Record<BrushKind, number>> = {};
try { brushSizes = JSON.parse(localStorage.getItem('brushSizes') || '{}') || {}; } catch { /* 무시 */ }
const brushSel = $<HTMLSelectElement>('brushKind');
for (const k of BRUSH_KINDS) {
  const o = document.createElement('option');
  o.value = k;
  o.textContent = BRUSHES[k].label;
  brushSel.appendChild(o);
}
brushSel.value = editor.brush;
brushSel.addEventListener('change', () => {
  const k = brushSel.value as BrushKind;
  editor.brush = k;
  localStorage.setItem('brush', k);
  // 붓 종류를 바꿔도 지금 크기는 그대로 (붓마다 따로 기억하면 바꿀 때마다 크기가 달라져 헷갈린다)
  setTool('pen');
});
function renderPressure() {
  const b = $('btnPressure');
  b.textContent = editor.pressureOn ? '필압 켬' : '필압 끔';
  b.classList.toggle('on', editor.pressureOn);
}
$('btnPressure').addEventListener('click', () => {
  editor.pressureOn = !editor.pressureOn;
  localStorage.setItem('pressure', editor.pressureOn ? '1' : '0');
  renderPressure();
  toast(editor.pressureOn ? '필압 켬: 세게 누르면 굵게' : '필압 끔: 늘 같은 굵기');
});
renderPressure();

/* ---- 펜 설정: 시작·끝 굵기, 손떨림 보정 ---- */
const dlgPenOpt = $<HTMLDialogElement>('dlgPenOpt');
const penOpts: [string, 'taperIn' | 'taperOut' | 'smoothing'][] = [['optTaperIn', 'taperIn'], ['optTaperOut', 'taperOut'], ['optSmooth', 'smoothing']];
function renderPenOpt() {
  for (const [id, key] of penOpts) {
    $<HTMLInputElement>(id).value = String(editor[key]);
    $(id + 'V').textContent = String(editor[key]);
  }
}
for (const [id, key] of penOpts) {
  $<HTMLInputElement>(id).addEventListener('input', () => {
    editor[key] = +$<HTMLInputElement>(id).value;
    localStorage.setItem(key, String(editor[key]));
    renderPenOpt();
  });
}
$('btnPenOpt').addEventListener('click', () => { renderPenOpt(); $<HTMLInputElement>('optShape').checked = editor.autoShape; dlgPenOpt.showModal(); });
$<HTMLInputElement>('optShape').addEventListener('change', (e) => {
  editor.autoShape = (e.target as HTMLInputElement).checked;
  localStorage.setItem('autoShape', editor.autoShape ? '1' : '0');
});
/* 곡선 정리 (툴바 〰 · 설정 창) */
function renderCurve() {
  $('btnCurve').classList.toggle('on', editor.curveOn);
  $<HTMLInputElement>('optCurve').checked = editor.curveOn;
  $<HTMLInputElement>('optCurveK').value = String(editor.curveK);
  $('optCurveKV').textContent = String(editor.curveK);
  $<HTMLInputElement>('optCurveFair').value = String(editor.curveFair);
  $('optCurveFairV').textContent = String(editor.curveFair);
  $<HTMLInputElement>('optCurveKeep').value = String(editor.curveKeep);
  $('optCurveKeepV').textContent = String(editor.curveKeep);
  $<HTMLInputElement>('optCurveCorner').value = String(editor.curveCorner);
  $('optCurveCornerV').textContent = String(editor.curveCorner);
}
$<HTMLInputElement>('optCurveCorner').addEventListener('input', (e) => {
  editor.curveCorner = +(e.target as HTMLInputElement).value;
  localStorage.setItem('curveCorner', String(editor.curveCorner));
  renderCurve();
});
$<HTMLInputElement>('optCurveKeep').addEventListener('input', (e) => {
  editor.curveKeep = +(e.target as HTMLInputElement).value;
  localStorage.setItem('curveKeep', String(editor.curveKeep));
  renderCurve();
});
function setCurve(on: boolean, say = false) {
  editor.curveOn = on;
  localStorage.setItem('curveOn', on ? '1' : '0');
  renderCurve();
  if (say) toast(on ? `〰 곡선 정리 켬 (세기 ${editor.curveK}): 펜을 떼면 매끈하게` : '〰 곡선 정리 끔: 그린 그대로', 2000);
}
$('btnCurve').addEventListener('click', () => setCurve(!editor.curveOn, true));
$<HTMLInputElement>('optCurve').addEventListener('change', (e) => setCurve((e.target as HTMLInputElement).checked));
$<HTMLInputElement>('optCurveK').addEventListener('input', (e) => {
  editor.curveK = +(e.target as HTMLInputElement).value;
  localStorage.setItem('curveK', String(editor.curveK));
  renderCurve();
});
$<HTMLInputElement>('optCurveFair').addEventListener('input', (e) => {
  editor.curveFair = +(e.target as HTMLInputElement).value;
  localStorage.setItem('curveFair', String(editor.curveFair));
  renderCurve();
});
renderCurve();
$('optClose').addEventListener('click', () => dlgPenOpt.close());
$('optReset').addEventListener('click', () => {
  for (const [, key] of penOpts) { editor[key] = 0; localStorage.setItem(key, '0'); }
  renderPenOpt();
});

/* ---- 도형·미러·뒤집어 보기·올가미 ---- */
const shapeSel = $<HTMLSelectElement>('shapeKind');
shapeSel.value = editor.shapeKind;
shapeSel.addEventListener('change', () => { editor.shapeKind = shapeSel.value as ShapeKind; localStorage.setItem('shapeKind', editor.shapeKind); setTool('shape'); });
const mirrorSel = $<HTMLSelectElement>('mirrorSel');
mirrorSel.value = editor.mirror;
mirrorSel.addEventListener('change', () => {
  editor.mirror = mirrorSel.value as MirrorMode;
  localStorage.setItem('mirror', editor.mirror);
  renderMirror();
  editor.render();
  if (editor.mirror !== 'off' && !localStorage.getItem('ui.mirrorHint')) { localStorage.setItem('ui.mirrorHint', '1'); toast('🪞 보라색 동그라미(기준점)를 끌면 대칭 위치를 옮길 수 있어요. ⊕ 버튼은 가운데로', 5000); }
});
function renderMirror() {
  mirrorSel.classList.toggle('on', editor.mirror !== 'off');
  const b = $('btnMirrorCenter');
  b.hidden = editor.mirror === 'off';
  const moved = Math.abs(editor.mirrorAt.x - 0.5) > 1e-3 || Math.abs(editor.mirrorAt.y - 0.5) > 1e-3;
  b.classList.toggle('on', moved);
}
$('btnMirrorCenter').addEventListener('click', () => { editor.setMirrorAt(0.5, 0.5); renderMirror(); toast('🪞 대칭 기준점을 가운데로'); });
renderMirror();
function toggleFlip() {
  editor.flipView = !editor.flipView;
  $('btnFlipView').classList.toggle('on', editor.flipView);
  editor.render();
  toast(editor.flipView ? '화면을 좌우로 뒤집어 봅니다 (그림은 그대로)' : '원래 방향으로 봅니다');
}
$('btnFlipView').addEventListener('click', toggleFlip);
$('lsFlipX').addEventListener('click', () => editor.lassoFlip('x'));
$('lsFlipY').addEventListener('click', () => editor.lassoFlip('y'));
$('lsDel').addEventListener('click', () => editor.lassoDelete());
$('lsObj').addEventListener('click', () => { editor.lassoToObject().catch((e) => toast(String(e))); });
$('lsCancel').addEventListener('click', () => editor.lassoCancel());
$('lsOk').addEventListener('click', () => editor.lassoCommit());

/* ---- 보기 가이드: 어니언 스킨 · 화면비 · 세이프 영역 ---- */
const dlgGuide = $<HTMLDialogElement>('dlgGuide');
function renderGuide() {
  const o = editor.onion, g = editor.guide;
  $<HTMLInputElement>('onOn').checked = o.on;
  $<HTMLInputElement>('onPrev').checked = o.prev;
  $<HTMLInputElement>('onNext').checked = o.next;
  $<HTMLInputElement>('onShot').checked = o.shot;
  $<HTMLInputElement>('onAlpha').value = String(Math.round(o.alpha * 100));
  $('onAlphaV').textContent = Math.round(o.alpha * 100) + '%';
  $<HTMLSelectElement>('gdAspect').value = g.aspect;
  $<HTMLInputElement>('gdSafe').checked = g.safe;
  $<HTMLInputElement>('gdCenter').checked = g.center;
  $('btnGuide').classList.toggle('on', o.on || !!g.aspect || g.safe || g.center);
}
$('btnGuide').addEventListener('click', () => { renderGuide(); dlgGuide.showModal(); });
$('gdClose').addEventListener('click', () => dlgGuide.close());
const chk = (id: string) => $<HTMLInputElement>(id).checked;
for (const id of ['onOn', 'onPrev', 'onNext', 'onShot']) $(id).addEventListener('change', () => { editor.setOnion({ on: chk('onOn'), prev: chk('onPrev'), next: chk('onNext'), shot: chk('onShot') }); renderGuide(); });
$('onAlpha').addEventListener('input', () => { editor.setOnion({ alpha: +$<HTMLInputElement>('onAlpha').value / 100 }); renderGuide(); });
for (const id of ['gdAspect', 'gdSafe', 'gdCenter']) $(id).addEventListener('change', () => { editor.setGuide({ aspect: $<HTMLSelectElement>('gdAspect').value, safe: chk('gdSafe'), center: chk('gdCenter') }); renderGuide(); });
renderGuide();

/* ---- 타임라인 ---- */
const tl = $('timeline');
// 어디든 길게 누르면 뜨는 브라우저 메뉴(복사·이미지 저장 등)를 막는다 (글자 칸은 그대로, 앱 자체 메뉴는 각자 띄운다)
document.addEventListener('contextmenu', (e) => {
  const t = e.target as HTMLElement;
  if (t.closest('input:not([type="range"]), textarea, select')) return;
  e.preventDefault();
});
let tlPx = +(localStorage.getItem('tlZoom') || 40); // 1초당 화면 px
let tlBlocks: { c: Cut; el: HTMLElement }[] = [];
let tlShots: { cuts: Cut[]; el: HTMLElement }[] = [];
/* ---- 클립 따라오기: 클립이 시작하는 컷을 기억했다가, 컷 길이·순서가 바뀐 뒤 그 컷 기준 같은 자리로 ---- */
interface Own { k: AnyClip; c: Cut | null; i: number; off: number }
function capOwners(skip?: Set<AnyClip>): Own[] | null {
  if (!followOn) return null;
  const { starts, total } = layoutCuts(project.cuts);
  const out: Own[] = [];
  for (const k of allClips()) {
    if (skip?.has(k)) continue;
    if (!project.cuts.length || k.start >= total - 1e-6) { out.push({ k, c: null, i: -1, off: k.start - total }); continue; }
    const i = idxAt(starts, k.start);
    out.push({ k, c: project.cuts[i], i, off: k.start - starts[i] });
  }
  return out;
}
function relayClips(own: Own[] | null) {
  if (!own) return;
  const { starts, total } = layoutCuts(project.cuts);
  for (const o of own) {
    let st: number;
    if (!o.c) st = total + o.off;
    else { const j = project.cuts.indexOf(o.c); st = j >= 0 ? starts[j] + o.off : (starts[o.i] ?? total); }
    o.k.start = Math.max(0, round3(st));
  }
  audioKey = '';
}
/** 샷 번호를 앞에서부터 다시 매긴다 (첫 샷 번호의 앞글자·자릿수를 따른다) */
function renumberShots(): boolean {
  if (!project.cuts.length) return false;
  const m = /^(.*?)(\d+)$/.exec(project.cuts[0].no || '');
  const pre = m ? m[1] : 'C', wd = m ? Math.max(3, m[2].length) : 3;
  // 샷 묶음을 먼저 다 구한 뒤 번호를 매긴다 (매기는 중에 앞 샷과 번호가 같아져 합쳐지지 않게)
  const shots: Cut[][] = [];
  for (let i = 0; i < project.cuts.length;) { const sh = shotOf(project, project.cuts[i]); shots.push(sh); i += sh.length; }
  let ch = false;
  shots.forEach((sh, n) => {
    const no = pre + String(n + 1).padStart(wd, '0');
    for (const x of sh) if (x.no !== no) { x.no = no; ch = true; }
  });
  relabel(project);
  return ch;
}
/** 순서가 바뀐 뒤: 번호 자동이면 다시 매기기 */
function afterOrder() { if (autoNum) renumberShots(); else relabel(project); }
/** 샷을 앞/뒤 샷과 자리 바꾸기 */
function moveShot(c: Cut, dir: -1 | 1) {
  const shot = shotOf(project, c);
  const i0 = project.cuts.indexOf(shot[0]), i1 = i0 + shot.length;
  const nb = dir < 0 ? (i0 > 0 ? shotOf(project, project.cuts[i0 - 1]) : null) : (i1 < project.cuts.length ? shotOf(project, project.cuts[i1]) : null);
  if (!nb) { toast(dir < 0 ? '맨 앞 샷입니다' : '맨 뒤 샷입니다', 1200); return; }
  const b = psnap();
  const own = capOwners();
  const rest = project.cuts.filter((x) => !shot.includes(x));
  const at = dir < 0 ? rest.indexOf(nb[0]) : rest.indexOf(nb[nb.length - 1]) + 1;
  rest.splice(at, 0, ...shot);
  project.cuts.splice(0, project.cuts.length, ...rest);
  relayClips(own);
  afterOrder();
  precord(b, '샷 자리');
  renderCuts();
  renderTimeline();
  fillCutInfo();
  scheduleSave();
}
function freeTrack(kind: Kind, a: number, b: number): number {
  const n = trackCount(kind);
  for (let tr = 0; tr < n; tr++) if (!clipsOf(kind).some((k) => k.track === tr && k.start < b && k.start + k.len > a)) return tr;
  if (kind === 'a') project.atracks = n + 1; else project.vtracks = n + 1;
  return n;
}
/** ✂ 재생 막대 위치에서 자르기: 고른 것이 있으면 그것만, 없으면 그 자리의 그림·영상·사운드 모두 */
async function splitAtHead() {
  if (tl.hidden) { toast('타임라인을 열고 재생 막대를 자를 곳에 두세요'); return; }
  if (tlp.playing) tlPause();
  const fps = fpsOf(), t = round3(Math.round(tlp.t * fps) / fps), eps = 1 / fps;
  const only = msel.size > 0;
  const { starts } = layoutCuts(project.cuts);
  const i = idxAt(starts, t);
  const c = project.cuts[i];
  const lt = c ? round3(t - starts[i]) : 0;
  const cutOk = !!c && (!only || msel.has('c:' + c.id)) && lt >= eps - 1e-6 && lt <= durOf(c) - eps + 1e-6;
  const hit = (k: AnyClip) => k.start < t - eps / 2 && k.start + k.len > t + eps / 2;
  const clipsHit = allClips().filter((k) => hit(k) && (!only || msel.has('k:' + k.id)));
  if (!cutOk && !clipsHit.length) { toast('재생 막대 자리에 자를 것이 없습니다 (그림·영상·사운드 블록 안에 재생 막대를 두세요)', 3000); return; }
  const b = psnap();
  await guard('자르는 중…', async () => {
    if (cutOk) {
      await st.flushProject(project);
      // 컷 사운드는 자유 사운드 클립으로 바꿔서 함께 자른다 (뒤쪽 소리도 계속 나오게)
      if (c.sound) {
        const len = Math.min((await audioDuration(c.sound)) || durOf(c), durOf(c));
        const nk: AudioClip = { id: uid(), blob: c.sound, name: c.soundName || '컷 사운드', start: starts[i], track: freeTrack('a', starts[i], starts[i] + len), offset: 0, len: round3(len), vol: 1 };
        (project.clips ||= []).push(nk);
        if (hit(nk)) clipsHit.push(nk);
        c.sound = null;
        c.soundName = '';
      }
      const c2 = cloneCut(c, c.no);
      c2.duration = round3(c.duration - lt);
      c.duration = lt;
      c2.cam = null;
      c2.tin = null;
      c2.tout = c.tout;
      c.tout = null;
      for (const l of c2.layers) if (l.kind === 'image' && l.keys?.length) l.keys = l.keys.map((k) => ({ ...k, t: round3(k.t - lt) }));
      project.cuts.splice(i + 1, 0, c2);
      await makeThumb(c2);
    }
    for (const k of clipsHit) {
      const cut = round3(t - k.start);
      const k2 = { ...k, id: uid(), start: t, offset: round3(k.offset + cut), len: round3(k.len - cut) };
      k.len = cut;
      if (kindOf(k) === 'v') project.vclips!.push(k2 as VideoClip); else project.clips!.push(k2 as AudioClip);
    }
    afterOrder();
    precord(b, '자르기');
  });
  renderCuts();
  audioKey = '';
  renderTimeline();
  fillCutInfo();
  scheduleSave();
  toast(`✂ 잘랐습니다 (${[cutOk ? '그림 1' : '', clipsHit.length ? `영상·사운드 ${clipsHit.length}` : ''].filter(Boolean).join(' · ')})`, 2000);
}
/** 고른 것 지우기 (클립·컷) */
async function deleteSelection(): Promise<void> {
  const ks = selectedClips();
  const cs = project.cuts.filter((c) => msel.has('c:' + c.id));
  if (!ks.length && !cs.length) return;
  if (cs.length && !confirm(`컷 ${cs.length}개${ks.length ? `, 영상·사운드 ${ks.length}개` : ''}를 지울까요? (↶ 되돌리기 가능)`)) return;
  const b = psnap();
  const own = capOwners(new Set(ks));
  project.clips = (project.clips || []).filter((k) => !ks.includes(k));
  project.vclips = (project.vclips || []).filter((k) => !ks.includes(k));
  if (cs.length) {
    project.cuts.splice(0, project.cuts.length, ...project.cuts.filter((c) => !cs.includes(c)));
    relayClips(own);
    afterOrder();
    if (!project.cuts.some((c) => c.id === project.currentCutId)) {
      project.currentCutId = '';
      renderCuts();
      if (project.cuts[0]) await selectCut(project.cuts[0].id); else await editor.showCut(null);
    }
  }
  msel.clear();
  selClip = '';
  precord(b, '지우기');
  renderCuts();
  audioKey = '';
  renderTimeline();
  renderVcPanel();
  scheduleSave();
}
function renderTimeline() {
  if (tl.hidden) return;
  const track = $('tlTrack');
  track.innerHTML = '';
  tlBlocks = [];
  tlShots = [];
  let i = 0;
  while (i < project.cuts.length) {
    const shot = shotOf(project, project.cuts[i]);
    i += shot.length;
    if (shot.length > 1) {
      const el = document.createElement('div');
      el.className = 'tlshot';
      el.textContent = `샷 ${shot[0].no}`;
      el.title = '두 번 눌러 샷 이름 바꾸기';
      el.addEventListener('dblclick', () => renameShot(shot[0]));
      setupBlockDrag(el, () => shotOf(project, shot[0]));
      track.appendChild(el);
      tlShots.push({ cuts: shot, el });
    }
  }
  for (const c of project.cuts) {
    const b = document.createElement('div');
    b.className = 'tlb' + (c.status ? ' st-' + c.status : '') + (c.id === project.currentCutId ? ' on' : '') + (msel.has('c:' + c.id) ? ' msel' : '');
    b.dataset.id = c.id;
    b.innerHTML = '<img alt="" /><div class="lb"></div><div class="edge" title="끌어서 길이 바꾸기"></div>';
    if (c.thumbUrl) b.querySelector('img')!.src = c.thumbUrl;
    setupBlockDrag(b, () => [c]);
    b.addEventListener('click', (e) => {
      if (b.dataset.dragged) { delete b.dataset.dragged; return; }
      if ((e.target as HTMLElement).classList.contains('edge')) return;
      if (addKey(e)) { const key = 'c:' + c.id; if (msel.has(key)) msel.delete(key); else msel.add(key); paintSel(); return; }
      if (msel.size || selClip) { msel.clear(); selClip = ''; paintSel(); renderVcPanel(); }
      // 미리보기 중이면 한 번 누르기는 고르기만: 미리보기·자막은 그대로, 재생 막대만 그 컷으로
      if (tlp.shown) {
        const { starts } = layoutCuts(project.cuts);
        const s0 = starts[project.cuts.indexOf(c)] ?? 0;
        if (!(tlp.t >= s0 - 1e-6 && tlp.t < s0 + durOf(c) - 1e-6)) tlSeek(s0);
        selectCut(c.id);
        return;
      }
      tlExit(false);
      selectCut(c.id);
    });
    // 두 번 누르면 그 컷을 그리는 화면으로
    b.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).classList.contains('edge') || addKey(e)) return;
      tlExit(false);
      selectCut(c.id);
    });
    setupEdge(b.querySelector('.edge') as HTMLElement, c);
    track.appendChild(b);
    tlBlocks.push({ c, el: b });
  }
  layoutTimeline();
}
/** 위치·폭·글자만 다시 맞춘다 (끌기 중에도 가볍게) */
function layoutTimeline() {
  syncTakes();
  syncFreeBtn();
  if (tl.hidden) return;
  const fps = fpsOf();
  let x = 0;
  const start = new Map<Cut, number>();
  for (const { c, el } of tlBlocks) {
    if (c.gap && c.gap > 0) x += c.gap * tlPx; // 자유 배치 빈칸
    start.set(c, x);
    const w = durOf(c) * tlPx;
    el.style.left = x + 'px';
    el.style.width = Math.max(4, w - 2) + 'px';
    el.querySelector('.lb')!.textContent = `${c.tag || c.no} · ${round3(c.duration)}s/${Math.round(c.duration * fps)}f${c.cam ? ' 🎥' : ''}`;
    el.title = `${c.tag || c.no} · ${round3(c.duration)}초 (${Math.round(c.duration * fps)}프레임)${c.status ? ' · ' + STATUS_LABEL[c.status] : ''}${transText(c) ? ' · ' + transText(c) : ''}`;
    // 오브젝트 키 표시
    el.querySelectorAll('.kmk').forEach((t) => t.remove());
    const kmap = new Map<number, ImageLayer>();
    for (const L of c.layers) if (L.kind === 'image') for (const k of L.keys || []) { const ms = Math.round(k.t * 1000); if (!kmap.has(ms)) kmap.set(ms, L); }
    for (const [ms, L] of kmap) {
      const m = document.createElement('div');
      m.className = 'kmk';
      m.style.left = Math.min(w - 6, Math.max(5, (ms / 1000) * tlPx)) + 'px';
      m.title = `🔑 ${L.name} · ${Math.round((ms / 1000) * fps)}f (누르면 그 키로)`;
      m.addEventListener('click', (e) => { e.stopPropagation(); gotoKey(c, L, ms / 1000); });
      el.appendChild(m);
    }
    // 카메라 시작·끝 키 (끌어서 타이밍)
    // (끄는 중인 표시가 사라지지 않게 있던 것을 다시 쓴다)
    if (!c.cam) el.querySelectorAll('.cmk,.cbar').forEach((t) => t.remove());
    else {
      const [ta, tb] = camTimes(c);
      let bar = el.querySelector<HTMLElement>('.cbar');
      if (!bar) { bar = document.createElement('div'); bar.className = 'cbar'; el.appendChild(bar); }
      bar.style.left = ta * tlPx + 'px';
      bar.style.width = Math.max(1, (tb - ta) * tlPx) + 'px';
      ([['ta', ta, '시작'], ['tb', tb, '끝']] as const).forEach(([key, t, lab]) => {
        let m = el.querySelector<HTMLElement>(`.cmk[data-k="${key}"]`);
        if (!m) { m = document.createElement('div'); m.className = 'cmk'; m.dataset.k = key; setupCamKeyDrag(m, c, key); el.appendChild(m); }
        m.style.left = Math.min(w - 6, Math.max(5, t * tlPx)) + 'px';
        m.title = `🎥 카메라 ${lab} ${Math.round(t * fps)}f (좌우로 끌어서 타이밍 · 누르면 그래프)`;
      });
    }
    // 전환 표시
    el.querySelectorAll('.tri').forEach((t) => t.remove());
    if (c.tin) el.insertAdjacentHTML('beforeend', `<div class="tri in ${c.tin.k}" style="width:${Math.min(w, c.tin.d * tlPx)}px"></div>`);
    if (c.tout) el.insertAdjacentHTML('beforeend', `<div class="tri out ${c.tout.k}" style="width:${Math.min(w, c.tout.d * tlPx)}px"></div>`);
    x += w;
  }
  for (const s of tlShots) {
    const a = start.get(s.cuts[0]) ?? 0;
    const last = s.cuts[s.cuts.length - 1];
    const w = (start.get(last) ?? a) + durOf(last) * tlPx - a;
    s.el.style.left = a + 'px';
    s.el.style.width = Math.max(4, w - 2) + 'px';
  }
  const total = x / tlPx;
  const inner = $('tlInner');
  const clipEnd = Math.max(0, ...[...(project.clips || []), ...(project.vclips || [])].map((k) => k.start + k.len));
  const end = tlEnd();
  // 내용·아웃·재생 막대 중 가장 뒤보다도 여유를 두어 바깥(흐린 곳)이 보이고, 그 뒤에 아웃을 잡을 수 있게
  const far = Math.max(x / tlPx, bgmLen || 0, clipEnd, end, tlp.t);
  const width = far * tlPx + Math.max(160, $('tlScroll').clientWidth * 0.35);
  inner.style.width = width + 'px';
  $('tlEndMk').style.left = end * tlPx + 'px';
  $('tlInMk').style.width = tlIn() * tlPx + 'px';
  $('tlInMk').style.display = tlIn() > 0 ? '' : 'none';
  showDur();
  renderRuler(width / tlPx);
  renderAudioTracks(start);
  $('tlInfo').textContent = `${project.cuts.length}컷 · ${fmtTime(total, fps)} · 블록 오른쪽 끝을 끌면 길이가 바뀝니다`;
  $('tlSnd').classList.toggle('muted', !!project.mute?.snd);
  $('tlBgm').classList.toggle('muted', !!project.mute?.bgm);
  for (const [id, k] of [['muteSnd', 'snd'], ['muteBgm', 'bgm']] as const) {
    const off = !!project.mute?.[k];
    $(id).textContent = off ? '꺼짐' : '켬';
    $(id).classList.toggle('off', off);
  }
  moveHead();
}
/** 시간 눈금: 칸이 너무 촘촘하지 않게 간격을 고른다 */
function renderRuler(sec: number) {
  const r = $('tlRuler');
  r.innerHTML = '';
  const steps = [0.5, 1, 2, 5, 10, 15, 30, 60];
  const big = steps.find((s) => s * tlPx >= 60) || 60;
  const small = tlPx * (1 / fpsOf()) >= 6 ? 1 / fpsOf() : big / 5;
  const html: string[] = [];
  for (let t = 0; t <= sec + 1e-6; t += small) {
    const isBig = Math.abs(t / big - Math.round(t / big)) < 1e-6;
    html.push(`<div class="tk${isBig ? ' big' : ''}" style="left:${t * tlPx}px"></div>`);
    if (isBig) html.push(`<div class="tn" style="left:${t * tlPx}px">${fmtTime(t, fpsOf()).replace(/\+00$/, '')}</div>`);
    if (html.length > 6000) break;
  }
  r.innerHTML = html.join('');
}
/** 사운드 트랙: 컷 사운드(컷 시작에 놓임), 전체 음악 — 파형으로 */
let audioKey = '';
function renderAudioTracks(start: Map<Cut, number>) {
  const key = [tlPx, project.bgm ? project.bgmName : '', project.atracks, JSON.stringify(project.mute), selClip,
    ...[...(project.clips || []), ...(project.vclips || [])].map((k) => `${k.id}:${k.start}:${k.track}:${k.offset}:${k.len}`), project.vtracks, JSON.stringify(project.tnames),
    ...project.cuts.map((c) => `${c.id}:${c.sound ? c.soundName : ''}:${start.get(c)}:${c.duration}`)].join('|');
  if (key === audioKey) return;
  audioKey = key;
  const snd = $('tlSnd');
  snd.innerHTML = '';
  for (const c of project.cuts) {
    if (!c.sound) continue;
    const x = start.get(c) ?? 0;
    const d = document.createElement('div');
    d.className = 'tlclip snd';
    d.style.left = x + 'px';
    d.style.width = durOf(c) * tlPx + 'px';
    d.title = `${c.tag || c.no}: ${c.soundName}`;
    const cv = document.createElement('canvas');
    d.appendChild(cv);
    d.insertAdjacentHTML('beforeend', `<span class="nm">🔊 ${c.soundName.replace(/[<>&]/g, '')}</span>`);
    d.title += ' — 끌면 컷에서 떼어 따로 된 사운드 클립으로 옮깁니다';
    d.addEventListener('click', () => { if (d.dataset.dragged) { delete d.dataset.dragged; return; } tlExit(false); selectCut(c.id); });
    setupCutSoundDrag(d, c, x / tlPx);
    snd.appendChild(d);
    // 컷보다 긴 소리는 잘리는 부분을 어둡게
    drawWave(cv, c.sound, tlPx, '#7be08b').then((len) => {
      const w = len * tlPx;
      d.style.width = Math.max(4, w) + 'px';
      if (len > durOf(c) + 0.02) d.insertAdjacentHTML('beforeend', `<div class="over" style="left:${durOf(c) * tlPx}px;right:0" title="컷 길이를 넘어 잘리는 부분"></div>`);
    }).catch(() => {});
  }
  renderClipTracks();
  const bg = $('tlBgm');
  bg.innerHTML = '';
  if (project.bgm) {
    const d = document.createElement('div');
    d.className = 'tlclip bgm';
    d.style.left = '0px';
    d.style.width = Math.max(20, (bgmLen || 1) * tlPx) + 'px';
    const cv = document.createElement('canvas');
    d.appendChild(cv);
    d.insertAdjacentHTML('beforeend', `<span class="nm">🎵 ${project.bgmName.replace(/[<>&]/g, '')} (${round3(bgmLen)}초)</span>`);
    bg.appendChild(d);
    drawWave(cv, project.bgm, tlPx, '#8fc3ff').catch(() => {});
  }
}
/** 컷 사운드를 끌면: 컷에서 떼어 사운드 트랙의 따로 된 클립으로 (놓은 자리에). 손가락은 꾹 누른 뒤 끌기 */
function setupCutSoundDrag(d: HTMLElement, c: Cut, st0: number) {
  let sx = 0, sy = 0, down = false, moving = false, armed = false, lp = 0, pid = -1;
  let pan: ((ev: PointerEvent) => void) | null = null, panning = false;
  d.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    sx = e.clientX; sy = e.clientY; down = true; moving = false; panning = false; pid = e.pointerId;
    armed = e.pointerType !== 'touch';
    try { d.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    if (!armed) {
      pan = tlPanStart(e);
      lp = window.setTimeout(() => { if (down && !panning) { armed = true; d.classList.add('armed'); navigator.vibrate?.(15); } }, LONG_MS);
    }
  });
  d.addEventListener('pointermove', (e) => {
    if (!down || e.pointerId !== pid) return;
    if (!armed) {
      if (!panning && Math.hypot(e.clientX - sx, e.clientY - sy) > 8) { panning = true; clearTimeout(lp); }
      if (panning) pan?.(e);
      return;
    }
    if (!moving && Math.abs(e.clientX - sx) < 5) return;
    moving = true;
    d.style.left = Math.max(0, st0 * tlPx + (e.clientX - sx)) + 'px';
    d.style.opacity = '0.75';
  });
  const up = async (e: PointerEvent) => {
    if (!down || e.pointerId !== pid) return;
    down = false;
    clearTimeout(lp);
    d.classList.remove('armed');
    if (!moving) return;
    d.dataset.dragged = '1';
    const raw = Math.max(0, st0 + (e.clientX - sx) / tlPx);
    await detachCutSound(c, raw);
  };
  d.addEventListener('pointerup', up);
  d.addEventListener('pointercancel', (e) => { if (e.pointerId === pid) { down = false; clearTimeout(lp); d.classList.remove('armed'); audioKey = ''; layoutTimeline(); } });
}
async function detachCutSound(c: Cut, raw: number) {
  if (!c.sound) return;
  const blob = c.sound, name = c.soundName || '컷 사운드';
  const full = await audioDuration(blob).catch(() => 0);
  // 지금 들리던 만큼(컷 길이까지)만, 소리가 더 짧으면 소리 길이
  const len = round3(Math.max(1 / fpsOf(), Math.min(full || durOf(c), durOf(c))));
  const b = psnap();
  clipDur.set(blob, full || len);
  const start = Math.max(0, round3(snapStart(raw, len, new Set())));
  const nk: AudioClip = { id: uid(), blob, name: `${name} (${c.tag || c.no})`, start, track: freeTrack('a', start, start + len), offset: 0, len, vol: 1, fromCut: true };
  project.clips = [...(project.clips || []), nk];
  c.sound = null;
  c.soundName = '';
  precord(b, '컷 사운드 떼기');
  selClip = nk.id;
  audioKey = '';
  layoutTimeline();
  fillCutInfo();
  renderCuts();
  scheduleSave();
  // 옮겨 간 자리를 보여 주고 잠깐 반짝인다 (사라진 것처럼 보이지 않게)
  requestAnimationFrame(() => {
    const el = document.querySelector<HTMLElement>(`#timeline .tlclip[data-id="${nk.id}"]`);
    if (!el) return;
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    el.classList.add('flash');
    setTimeout(() => el.classList.remove('flash'), 1600);
  });
  toast('🔊 컷 사운드를 떼어 사운드 트랙으로 옮겼습니다 (반짝이는 초록 클립 · 되돌리기 Ctrl+Z)', 2500);
}
/** 타임라인의 🎥 시작·끝 표시를 끌어 카메라 타이밍 바꾸기 */
function setupCamKeyDrag(m: HTMLElement, c: Cut, key: 'ta' | 'tb') {
  let sx = 0, t0 = 0, before: PSnap | null = null, moved = false;
  m.addEventListener('click', (e) => e.stopPropagation());
  m.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    try { m.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    sx = e.clientX;
    t0 = camTimes(c)[key === 'ta' ? 0 : 1];
    before = psnap();
    moved = false;
  });
  m.addEventListener('pointermove', (e) => {
    if (!before || !c.cam) return;
    if (Math.abs(e.clientX - sx) > 2) moved = true;
    if (!moved) return;
    const fps = fpsOf(), [ta, tb] = camTimes(c);
    let t = Math.round((t0 + (e.clientX - sx) / tlPx) * fps) / fps;
    t = key === 'ta' ? Math.max(0, Math.min(tb - 1 / fps, t)) : Math.min(c.duration, Math.max(ta + 1 / fps, t));
    c.cam[key] = t;
    layoutTimeline();
    renderCamBox();
    if (tlp.shown && !tlp.playing) tlDraw();
  });
  const up = async () => {
    const b = before;
    before = null;
    if (!b) return;
    if (!moved) { tlExit(false); if (c.id !== project.currentCutId) await selectCut(c.id); kg?.show(true, 'cam'); return; }
    c.modified = true;
    precord(b, '카메라 타이밍');
    scheduleSave();
  };
  m.addEventListener('pointerup', up);
  m.addEventListener('pointercancel', up);
}
/** 그림(샷) 블록을 좌우로 끌어 다른 자리에 놓기 = 순서 바꾸기. 끄는 동안 놓을 자리가 벌어지고 뒤 샷이 밀린다 */
/** 손가락으로 타임라인 밀기. 타임라인은 손가락 기본 스크롤을 끄고 직접 움직인다 (S펜 끌기·상자 고르기를 위해) */
function tlPanStart(e: PointerEvent) {
  const sc = $('tlScroll'), body = document.querySelector<HTMLElement>('.tlbody')!;
  const x = e.clientX, y = e.clientY, l = sc.scrollLeft, t = body.scrollTop;
  return (ev: PointerEvent) => { if (tlPinching) return; sc.scrollLeft = l - (ev.clientX - x); body.scrollTop = t - (ev.clientY - y); };
}
/** 손가락: 꾹 누르면(0.35초) 끌기, 그냥 밀면 화면 밀기. 펜·마우스는 바로 끌기 */
const LONG_MS = 350;
function setupBlockDrag(el: HTMLElement, moving: () => Cut[]) {
  let sx = 0, down = false, drag = false, ins = -1;
  let sy = 0, finger = false, armed = false, panning = false, lp = 0;
  let pan: ((ev: PointerEvent) => void) | null = null;
  let take: Cut[] = [];
  let gap: HTMLElement | null = null;
  // 자유 배치 끌기: 순서는 그대로, 앞 빈칸(과 뒤 밀기 끔이면 다음 빈칸)만 바꾼다
  let free: { b: PSnap; own: Own[] | null; selK: AnyClip[]; g0: number; gn: number; next: Cut | null; s0: number; k0: number[]; pts: number[] } | null = null;
  const track = $('tlTrack');
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest('.edge,.kmk,.cmk')) return;
    sx = e.clientX; sy = e.clientY; down = true; drag = false;
    finger = e.pointerType === 'touch'; armed = !finger; panning = false;
    try { el.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    if (finger) {
      pan = tlPanStart(e);
      lp = window.setTimeout(() => { if (down && !panning) { armed = true; el.classList.add('armed'); navigator.vibrate?.(15); } }, LONG_MS);
    }
  });
  el.addEventListener('pointermove', (e) => {
    if (!down) return;
    if (finger && !armed) {
      if (!panning && Math.hypot(e.clientX - sx, e.clientY - sy) > 8) { panning = true; clearTimeout(lp); }
      if (panning) pan?.(e);
      return;
    }
    if (!drag && Math.abs(e.clientX - sx) < 8) return;
    if (!drag) {
      drag = true;
      // 이 블록이 고른 것 안이면 고른 컷 모두 함께
      const base = moving();
      const sel = project.cuts.filter((c) => msel.has('c:' + c.id));
      const set = new Set(base.some((c) => msel.has('c:' + c.id)) ? [...sel, ...base] : base);
      take = project.cuts.filter((c) => set.has(c));
      if (project.freePic) {
        // 이어진 컷 묶음만 시간 이동 (떨어진 묶음이면 이 블록 것만)
        const i0 = project.cuts.indexOf(take[0]);
        if (project.cuts.indexOf(take[take.length - 1]) - i0 !== take.length - 1) take = project.cuts.filter((c) => base.includes(c));
        const a = project.cuts.indexOf(take[0]), z = project.cuts.indexOf(take[take.length - 1]);
        const next = project.cuts[z + 1] || null;
        const selK = selectedClips();
        const { starts } = layoutCuts(project.cuts);
        const own = capOwners(new Set(selK));
        // 자석으로 붙을 곳: 움직이지 않는 컷 경계·클립 끝·재생 막대 (뒤 밀기 켬이면 뒤 컷도 함께 움직이니 앞쪽만)
        const still = project.cuts.filter((c, i) => i < a || (!rippleOn && i > z));
        const moved = new Set(project.cuts.filter((c, i) => i >= a && (rippleOn || i <= z)));
        const pts = [tlp.t, ...still.flatMap((c) => { const s = starts[project.cuts.indexOf(c)]; return [s, s + durOf(c)]; }),
          ...allClips().filter((k) => !selK.includes(k) && !own?.some((o) => o.k === k && o.c && moved.has(o.c))).flatMap((k) => [k.start, k.start + k.len])];
        free = { b: psnap(), own, selK, g0: take[0].gap || 0, gn: next?.gap || 0, next, s0: starts[a], k0: selK.map((k) => k.start), pts };
      }
      for (const t of tlBlocks) if (set.has(t.c)) t.el.classList.add('dragging');
      el.classList.add('dragging');
      if (!free) {
        gap = document.createElement('div');
        gap.className = 'tlins';
        track.appendChild(gap);
      }
    }
    const dx = e.clientX - sx;
    if (free) { freeMove(dx); return; }
    const rest = tlBlocks.filter((t) => !take.includes(t.c));
    const W = take.reduce((a, c) => a + durOf(c) * tlPx, 0);
    const pos: number[] = [];
    let acc = 0;
    for (const t of rest) { pos.push(acc); acc += durOf(t.c) * tlPx; }
    pos.push(acc);
    const first = tlBlocks.find((t) => t.c === take[0]);
    const gl = (first ? parseFloat(first.el.dataset.x0 || '') || first.el.offsetLeft : 0) + dx;
    if (first && !first.el.dataset.x0) for (const t of tlBlocks) t.el.dataset.x0 = String(t.el.offsetLeft);
    let best = 0, bd = Infinity;
    pos.forEach((q, j) => { const dd = Math.abs(gl - q); if (dd < bd) { bd = dd; best = j; } });
    ins = best;
    // 놓을 자리를 벌리고 뒤 블록은 민다
    rest.forEach((t, j) => { t.el.style.left = pos[j] + (j >= best ? W : 0) + 'px'; });
    let gx = gl;
    for (const c of take) { const t = tlBlocks.find((q) => q.c === c); if (t) { t.el.style.left = gx + 'px'; gx += durOf(c) * tlPx; } }
    gap!.style.left = pos[best] + 'px';
    gap!.style.width = W + 'px';
  });
  const up = () => {
    if (!down) return;
    down = false;
    clearTimeout(lp);
    el.classList.remove('armed');
    if (panning) { panning = false; el.dataset.dragged = '1'; setTimeout(() => delete el.dataset.dragged, 400); return; }
    for (const t of tlBlocks) { t.el.classList.remove('dragging'); delete t.el.dataset.x0; }
    gap?.remove();
    gap = null;
    if (!drag) return;
    el.dataset.dragged = '1';
    setTimeout(() => delete el.dataset.dragged, 400);
    if (free) {
      const f = free;
      free = null;
      if ((take[0].gap || 0) === f.g0 && (f.next?.gap || 0) === f.gn) { layoutTimeline(); return; }
      precord(f.b, '컷 시간 이동');
      renderCuts();
      audioKey = '';
      renderTimeline();
      scheduleSave();
      const g = take[0].gap || 0;
      toast(`↔ ${take[0].tag || take[0].no}${take.length > 1 ? ` 외 ${take.length - 1}개` : ''} · 앞 빈칸 ${Math.round(g * fpsOf())}f`, 1500);
      return;
    }
    const rest = project.cuts.filter((c) => !take.includes(c));
    const order = [...rest.slice(0, ins), ...take, ...rest.slice(ins)];
    if (ins < 0 || order.every((c, i) => c === project.cuts[i])) { layoutTimeline(); return; }
    const b = psnap();
    const selK = selectedClips();
    const own = capOwners(new Set(selK));
    const old0 = layoutCuts(project.cuts).starts[project.cuts.indexOf(take[0])];
    project.cuts.splice(0, project.cuts.length, ...order);
    relayClips(own);
    // 함께 고른 영상·사운드는 그림과 같은 만큼 옮긴다
    const dlt = layoutCuts(project.cuts).starts[project.cuts.indexOf(take[0])] - old0;
    for (const k of selK) k.start = Math.max(0, round3(k.start + dlt));
    afterOrder();
    precord(b, '순서');
    renderCuts();
    audioKey = '';
    renderTimeline();
    fillCutInfo();
    scheduleSave();
    toast(`↔ ${take[0].tag || take[0].no}${take.length > 1 ? ` 외 ${take.length - 1}개` : ''} 자리를 옮겼습니다${autoNum ? ' · 번호 정리' : ''}`, 1800);
  };
  /** 자유 배치: 끈 거리만큼 앞 빈칸을 늘리고 줄인다 (겹치지 않게, 프레임 단위, 자석) */
  function freeMove(dx: number) {
    const f = free!;
    const fps = fpsOf();
    const len = take.reduce((t, c) => t + durOf(c), 0);
    let dt = dx / tlPx;
    if (magnetOn) {
      // 묶음 앞·뒤 끝이 붙을 곳 가까이면 붙인다
      let best = 8 / tlPx, add = 0;
      for (const q of f.pts) for (const edge of [f.s0, f.s0 + len]) { const d = q - (edge + dt); if (Math.abs(d) < best) { best = Math.abs(d); add = d; } }
      dt += add;
    }
    dt = Math.round(dt * fps) / fps;
    let lo = -f.g0, hi = Infinity;
    if (!rippleOn && f.next) hi = f.gn;
    dt = Math.max(lo, Math.min(hi, dt));
    take[0].gap = round3(f.g0 + dt);
    if (!take[0].gap) delete take[0].gap;
    if (!rippleOn && f.next) { f.next.gap = round3(f.gn - dt); if (!f.next.gap) delete f.next.gap; }
    relayClips(f.own);
    f.selK.forEach((k, j) => { k.start = Math.max(0, round3(f.k0[j] + dt)); });
    layoutTimeline();
  }
  el.addEventListener('pointerup', up);
  el.addEventListener('pointercancel', up);
}
/* ===== 그림 자유 배치 켜고 끄기 ===== */
function syncFreeBtn() { $('tlFreePic').classList.toggle('on', !!project.freePic); }
$('tlFreePic').addEventListener('click', () => {
  const b = psnap();
  const own = capOwners();
  const on = !project.freePic;
  let n = 0;
  for (const c of project.cuts) {
    if (on) { if (c.gapOff) { c.gap = c.gapOff; n++; } delete c.gapOff; }
    else { if (c.gap) { c.gapOff = c.gap; n++; } delete c.gap; }
  }
  if (on) project.freePic = true; else delete project.freePic;
  relayClips(own);
  precord(b, on ? '자유 배치 켬' : '자유 배치 끔');
  stopPreview();
  audioKey = '';
  renderTimeline();
  scheduleSave();
  toast(on ? `↔ 자유 배치 켬: 컷 블록을 끌면 시간이 옮겨지고 사이에 빈칸이 생깁니다${n ? ` (빈칸 ${n}곳 되살림)` : ''} · 순서 바꾸기는 끄고` : `자유 배치 끔: 컷이 다시 이어 붙습니다${n ? ` (빈칸 ${n}곳은 기억해 둠)` : ''}`, 2600);
});
function setupEdge(edge: HTMLElement, c: Cut) {
  let sx = 0, d0 = 0, c0 = 0, before: PSnap | null = null, own: Own[] | null = null;
  edge.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    e.preventDefault();
    edge.setPointerCapture(e.pointerId);
    sx = e.clientX;
    d0 = c.duration;
    c0 = layoutCuts(project.cuts).starts[project.cuts.indexOf(c)] ?? 0;
    before = psnap();
    own = capOwners();
  });
  edge.addEventListener('pointermove', (e) => {
    if (!before || !edge.hasPointerCapture(e.pointerId)) return;
    let want = d0 + (e.clientX - sx) / tlPx;
    if (magnetOn) {
      // 재생 막대·클립 끝 가까이면 붙인다
      const tol = 8 / tlPx;
      for (const q of [tlp.t, ...allClips().flatMap((k) => [k.start, k.start + k.len])]) if (Math.abs(c0 + want - q) < tol) { want = q - c0; break; }
    }
    const f = Math.max(1, Math.round(want * fpsOf()));
    c.duration = round3(f / fpsOf());
    relayClips(own);
    layoutTimeline();
    if (c.id === project.currentCutId) { cutDur.value = String(c.duration); cutFrames.value = String(f); }
  });
  const up = () => {
    if (!before) return;
    const b = before;
    before = null;
    own = null;
    if (c.duration === d0) return;
    c.modified = true;
    precord(b, '시간');
    fillFrames();
    renderCuts();
    scheduleSave();
  };
  edge.addEventListener('pointerup', up);
  edge.addEventListener('pointercancel', up);
}
function setTimeline(on: boolean) {
  tl.hidden = !on;
  $('btnTimeline').classList.toggle('on', on);
  localStorage.setItem('timeline', on ? '1' : '0');
  if (!on) tlExit(false);
  audioKey = '';
  renderTimeline();
}
$('btnTimeline').addEventListener('click', () => setTimeline(tl.hidden));
const tlZoom = $<HTMLInputElement>('tlZoom');
tlZoom.value = String(tlPx);
/** 좌우 확대·축소. ax = 기준이 되는 화면 x(그 자리의 시간이 그대로 남는다), 없으면 재생 막대 */
function setTlZoom(px: number, ax?: number) {
  const sc = $('tlScroll');
  px = Math.max(+tlZoom.min, Math.min(+tlZoom.max, px));
  if (Math.abs(px - tlPx) < 1e-3) return;
  const r = sc.getBoundingClientRect();
  const innerL = $('tlInner').getBoundingClientRect().left;
  // 기준: 마우스 자리, 없으면 재생 막대(화면 안에 있을 때) 아니면 화면 가운데
  const hx = tlp.t * tlPx + innerL - r.left;
  const vx = ax !== undefined ? ax - r.left : hx >= 0 && hx <= sc.clientWidth ? hx : sc.clientWidth / 2;
  const t = (r.left + vx - innerL) / tlPx;
  tlPx = px;
  tlZoom.value = String(Math.round(px));
  localStorage.setItem('tlZoom', String(Math.round(px)));
  layoutTimeline();
  // 확대 뒤 그 시간이 다시 같은 화면 x(마우스 자리)에 오도록 스크롤을 맞춘다
  const innerL2 = $('tlInner').getBoundingClientRect().left;
  sc.scrollLeft = Math.max(0, sc.scrollLeft + (innerL2 + t * tlPx) - (r.left + vx));
}
tlZoom.addEventListener('input', () => setTlZoom(+tlZoom.value));
$('tlZoomOut').addEventListener('click', () => setTlZoom(tlPx / 1.4));
$('tlZoomIn').addEventListener('click', () => setTlZoom(tlPx * 1.4));
$('tlZoomFit').addEventListener('click', () => { const sc = $('tlScroll'); setTlZoom((sc.clientWidth - 40) / Math.max(1, tlEnd())); sc.scrollLeft = 0; });
// Ctrl(또는 Alt)+휠 = 확대·축소 (마우스 자리 기준)
let wheelAcc = 1, wheelX = 0, wheelRaf = 0;
$('tlScroll').addEventListener('wheel', (e) => {
  // 눈금 위에서는 휠만으로, 다른 곳은 Ctrl+휠로 (Alt+휠은 트랙 높이)
  if (e.altKey) return;
  if (!(e.ctrlKey || e.metaKey || (e.target as HTMLElement).closest('#tlRuler'))) return;
  e.preventDefault();
  // 휠 한 칸에 너무 튀지 않게(최대 ±25%), 한 화면 그림마다 한 번씩 모아서
  const dy = e.deltaMode === 1 ? e.deltaY * 33 : e.deltaY;
  wheelAcc *= Math.pow(1.0015, -Math.max(-150, Math.min(150, dy)));
  wheelX = e.clientX;
  if (!wheelRaf) wheelRaf = requestAnimationFrame(() => { wheelRaf = 0; const f = wheelAcc; wheelAcc = 1; setTlZoom(tlPx * f, wheelX); });
}, { passive: false });
// Alt+휠 = 사운드·영상 트랙 높이 (파형이 커진다). 기기마다 기억
let trH = Math.max(24, Math.min(160, +(localStorage.getItem('trackH') || 34) || 34));
// 트랙마다 따로 정한 높이 (snd·bgm·a0·v0… → px). 없으면 trH
let trHs: Record<string, number> = (() => { try { return JSON.parse(localStorage.getItem('trackHs') || '{}') || {}; } catch { return {}; } })();
let trRedraw = 0;
const clampH = (h: number) => Math.max(24, Math.min(160, Math.round(h)));
function applyTrackHs() {
  document.querySelectorAll<HTMLElement>('#timeline [data-trk]').forEach((el) => {
    const h = trHs[el.dataset.trk!];
    if (h) el.style.setProperty('--trh', h + 'px'); else el.style.removeProperty('--trh');
  });
}
/** Alt+휠: 트랙 위면 그 트랙만, 트랙 밖(눈금·그림 줄)이면 모든 트랙을 함께 */
function scaleTrackH(key: string | undefined, f: number) {
  if (key) {
    const h = clampH((trHs[key] || trH) * f);
    if (h === trHs[key]) return;
    trHs[key] = h;
  } else {
    trH = clampH(trH * f);
    for (const k of Object.keys(trHs)) trHs[k] = clampH(trHs[k] * f);
    $('timeline').style.setProperty('--trh', trH + 'px');
    localStorage.setItem('trackH', String(trH));
  }
  localStorage.setItem('trackHs', JSON.stringify(trHs));
  applyTrackHs();
  // 파형은 높이가 정해진 뒤 한 번에 다시 그린다
  clearTimeout(trRedraw);
  trRedraw = window.setTimeout(() => { audioKey = ''; renderTimeline(); }, 180);
}
/** 한 트랙 높이를 바로 정하기 (끌기·두 손가락) */
function setTrackHKey(key: string, h: number) {
  h = clampH(h);
  if (h === (trHs[key] || trH)) return;
  trHs[key] = h;
  localStorage.setItem('trackHs', JSON.stringify(trHs));
  applyTrackHs();
  clearTimeout(trRedraw);
  trRedraw = window.setTimeout(() => { audioKey = ''; renderTimeline(); }, 180);
}
/** 이름표 아래 끝 손잡이: 위아래로 끌면 그 트랙 높이 (손가락·펜·마우스). 두 번 누르면 기본 높이 */
function addTrackGrip(lab: HTMLElement, key: string) {
  if (lab.querySelector(':scope > .trgrip')) return;
  const g = document.createElement('div');
  g.className = 'trgrip';
  g.title = '위아래로 끌어 이 트랙 높이 바꾸기 (두 번 누르면 기본)';
  lab.appendChild(g);
  g.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const y0 = e.clientY, h0 = trHs[key] || trH, id = e.pointerId;
    g.classList.add('on');
    const mv = (ev: PointerEvent) => { if (ev.pointerId === id) setTrackHKey(key, h0 + ev.clientY - y0); };
    const up = (ev: PointerEvent) => {
      if (ev.pointerId !== id) return;
      g.classList.remove('on');
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', () => { delete trHs[key]; localStorage.setItem('trackHs', JSON.stringify(trHs)); applyTrackHs(); audioKey = ''; renderTimeline(); });
}
$('timeline').style.setProperty('--trh', trH + 'px');
applyTrackHs();
document.querySelectorAll<HTMLElement>('.tllabels > .tll-a[data-trk]').forEach((l) => addTrackGrip(l, l.dataset.trk!));
// 아래로 내려도 눈금자(와 재생 막대 손잡이)는 늘 위에 보이게: 세로 스크롤만큼 따라 내린다
{
  const body = document.querySelector<HTMLElement>('.tlbody')!;
  const stick = () => {
    const y = body.scrollTop, tr = y ? `translateY(${y}px)` : '';
    $('tlRuler').style.transform = tr;
    document.querySelector<HTMLElement>('.tll-ruler')!.style.transform = tr;
    document.querySelector<HTMLElement>('#tlHead .knob')!.style.transform = tr;
    $('tlRuler').classList.toggle('stuck', y > 0);
  };
  body.addEventListener('scroll', stick, { passive: true });
}
document.querySelector<HTMLElement>('.tlbody')!.addEventListener('wheel', (e) => {
  if (!e.altKey || e.ctrlKey || e.metaKey) return;
  e.preventDefault();
  const d = e.deltaY || e.deltaX; // Alt+휠을 가로 휠로 바꾸는 브라우저도 있다
  if (!d) return;
  // 이름표 칸이나 트랙 줄 위 → 그 트랙. 클립 위도 그 클립이 놓인 트랙
  const el = (e.target as HTMLElement).closest<HTMLElement>('[data-trk]');
  scaleTrackH(el?.dataset.trk, d < 0 ? 1.15 : 1 / 1.15);
}, { passive: false });
// 두 손가락 벌리기·오므리기 = 확대·축소
let tlPinching = false;
{
  const sc = $('tlScroll');
  let d0 = 0, px0 = 0;
  // 두 손가락: 가로로 벌리면 시간 확대·축소, 세로로 벌리면 그 자리 트랙 높이
  let vKey = '', vy0 = 0, vh0 = 0;
  const dist = (t: TouchList) => Math.abs(t[0].clientX - t[1].clientX);
  const distY = (t: TouchList) => Math.abs(t[0].clientY - t[1].clientY);
  sc.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 2) return;
    tlPinching = true; d0 = Math.max(20, dist(e.touches)); px0 = tlPx; vKey = '';
    if (distY(e.touches) > dist(e.touches) * 1.3) {
      const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2, my = (e.touches[0].clientY + e.touches[1].clientY) / 2;
      const el = (document.elementFromPoint(mx, my) as HTMLElement | null)?.closest<HTMLElement>('[data-trk]');
      if (el) { vKey = el.dataset.trk!; vy0 = Math.max(20, distY(e.touches)); vh0 = trHs[vKey] || trH; }
    }
  }, { passive: true });
  sc.addEventListener('touchmove', (e) => {
    if (!tlPinching || e.touches.length !== 2) return;
    e.preventDefault();
    if (vKey) { setTrackHKey(vKey, vh0 * Math.max(20, distY(e.touches)) / vy0); return; }
    setTlZoom(px0 * Math.max(20, dist(e.touches)) / d0, (e.touches[0].clientX + e.touches[1].clientX) / 2);
  }, { passive: false });
  const end = (e: TouchEvent) => { if (e.touches.length < 2) tlPinching = false; };
  sc.addEventListener('touchend', end);
  sc.addEventListener('touchcancel', end);
}
for (const [id, k] of [['muteSnd', 'snd'], ['muteBgm', 'bgm']] as const) {
  $(id).addEventListener('click', () => {
    project.mute = { ...(project.mute || { snd: false, bgm: false }), [k]: !project.mute?.[k] };
    layoutTimeline();
    scheduleSave();
    if (tlp.playing) tlp.audio.sync(project, project.cuts, layoutCuts(project.cuts).starts, tlp.t, true, true);
  });
}


/* ---- 클립 트랙: 사운드(아래)·영상(위), 컷과 상관없이 아무 시간에나 여러 줄로 겹쳐 ---- */
type AnyClip = AudioClip | VideoClip;
type Kind = 'a' | 'v';
let selClip = '';
const clipDur = new Map<Blob, number>();
const clipsOf = (kind: Kind): AnyClip[] => (kind === 'a' ? project.clips : project.vclips) || [];
const tnameDefault = (key: string) => key === 'pic' ? '그림' : key === 'snd' ? '컷 사운드' : key === 'bgm' ? '음악' : key[0] === 'a' ? `사운드 ${+key.slice(1) + 1}` : `영상 ${+key.slice(1) + 1}`;
const tname = (key: string) => project.tnames?.[key] || tnameDefault(key);
function trackMuted(kind: Kind, i: number) { return !!(kind === 'a' ? project.mute?.tr : project.mute?.vtr)?.[i]; }
function nameInput(key: string): HTMLInputElement {
  const inp = document.createElement('input');
  inp.className = 'tname';
  inp.dataset.key = key;
  inp.value = tname(key);
  inp.title = '눌러서 트랙 이름 바꾸기';
  return inp;
}
// 트랙 이름 바꾸기 (고정 트랙·클립 트랙 모두)
document.addEventListener('change', (e) => {
  const t = e.target as HTMLInputElement;
  if (!t.classList?.contains('tname')) return;
  const key = t.dataset.key!;
  const v = t.value.trim();
  project.tnames = { ...(project.tnames || {}) };
  if (!v || v === tnameDefault(key)) delete project.tnames[key]; else project.tnames[key] = v;
  t.value = tname(key);
  scheduleSave();
});
document.addEventListener('keydown', (e) => { const t = e.target as HTMLElement; if (t.classList?.contains('tname') && e.key === 'Enter') t.blur(); });
/** 트랙 i와 j를 맞바꾼다 (클립·이름·끄기 모두) */
function swapTracks(kind: Kind, i: number, j: number) {
  const b = psnap();
  for (const k of clipsOf(kind)) { if (k.track === i) k.track = j; else if (k.track === j) k.track = i; }
  const tn = { ...(project.tnames || {}) };
  const ki = kind + i, kj = kind + j;
  [tn[ki], tn[kj]] = [tn[kj], tn[ki]];
  for (const key of [ki, kj]) if (tn[key] === undefined) delete tn[key];
  project.tnames = tn;
  const mk = kind === 'a' ? 'tr' : 'vtr';
  const arr = [...((kind === 'a' ? project.mute?.tr : project.mute?.vtr) || [])];
  [arr[i], arr[j]] = [!!arr[j], !!arr[i]];
  project.mute = { ...(project.mute || { snd: false, bgm: false }), [mk]: arr };
  precord(b, '트랙 순서');
  audioKey = '';
  layoutTimeline();
  if (tlp.shown) tlDraw();
  scheduleSave();
}
/** 트랙 i를 지운다: 안의 클립도 지우고, 뒤 트랙 번호·이름·끄기를 하나씩 당긴다 */
function deleteTrack(kind: Kind, i: number) {
  const list = clipsOf(kind);
  const mine = list.filter((k) => k.track === i);
  const n = (kind === 'a' ? project.atracks : project.vtracks) || 1;
  const nm = tname(kind + i);
  if (mine.length && !confirm(`'${nm}' 트랙과 안의 클립 ${mine.length}개를 지울까요? (되돌리기 Ctrl+Z로 살릴 수 있어요)`)) return;
  const b = psnap();
  const rest = list.filter((k) => k.track !== i);
  for (const k of rest) if (k.track > i) k.track--;
  if (kind === 'a') project.clips = rest as AudioClip[]; else project.vclips = rest as VideoClip[];
  if (n > 1) {
    const tn = { ...(project.tnames || {}) };
    for (let j = i; j < n; j++) { const nx = tn[kind + (j + 1)]; if (nx === undefined) delete tn[kind + j]; else tn[kind + j] = nx; }
    delete tn[kind + (n - 1)];
    project.tnames = tn;
    const mk = kind === 'a' ? 'tr' : 'vtr';
    const arr = [...((kind === 'a' ? project.mute?.tr : project.mute?.vtr) || [])];
    arr.splice(i, 1);
    project.mute = { ...(project.mute || { snd: false, bgm: false }), [mk]: arr };
    if (kind === 'a') project.atracks = n - 1; else project.vtracks = n - 1;
  }
  if (mine.some((k) => k.id === selClip)) selClip = '';
  precord(b, '트랙 삭제');
  audioKey = '';
  layoutTimeline();
  if (tlp.shown) tlDraw();
  scheduleSave();
  toast(`🗑 '${nm}' 트랙을 지웠습니다` + (mine.length ? ` (클립 ${mine.length}개 포함)` : ''), 2500);
}
function renderClipTracks() {
  document.querySelectorAll<HTMLInputElement>('.tllabels > .tll .tname').forEach((i) => { if (document.activeElement !== i) i.value = tname(i.dataset.key!); });
  for (const kind of ['a', 'v'] as Kind[]) {
    const list = clipsOf(kind);
    const n = Math.max(1, (kind === 'a' ? project.atracks : project.vtracks) || 1, ...list.map((k) => k.track + 1));
    if (kind === 'a') project.atracks = n; else project.vtracks = n;
    const lab = $(kind === 'a' ? 'tlLabFree' : 'tlLabVid'), box = $(kind === 'a' ? 'tlFree' : 'tlVid');
    lab.innerHTML = '';
    box.innerHTML = '';
    const rows: HTMLElement[] = [];
    // 영상 트랙은 번호가 큰 줄이 위 (위에 겹친다)
    const order = [...Array(n).keys()];
    if (kind === 'v') order.reverse();
    for (const i of order) {
      const l = document.createElement('div');
      l.className = 'tll tll-a';
      const sp = document.createElement('span');
      sp.textContent = kind === 'a' ? '🎧 ' : '🎞 ';
      sp.appendChild(nameInput(kind + i));
      l.appendChild(sp);
      const m = document.createElement('button');
      m.className = 'mini' + (trackMuted(kind, i) ? ' off' : '');
      m.textContent = trackMuted(kind, i) ? '꺼짐' : '켬';
      m.title = '이 트랙 끄기/켜기';
      m.addEventListener('click', () => {
        const key = kind === 'a' ? 'tr' : 'vtr';
        const arr = [...((kind === 'a' ? project.mute?.tr : project.mute?.vtr) || [])];
        arr[i] = !arr[i];
        project.mute = { ...(project.mute || { snd: false, bgm: false }), [key]: arr };
        audioKey = '';
        layoutTimeline();
        if (tlp.shown) tlDraw();
        scheduleSave();
      });
      const add = document.createElement('button');
      add.className = 'mini';
      add.textContent = '＋';
      add.title = kind === 'a' ? '재생 막대 위치에 소리 넣기' : '재생 막대 위치에 동영상 넣기';
      add.addEventListener('click', () => { clipTarget = i; $(kind === 'a' ? 'fileClip' : 'fileVClip').click(); });
      // 위·아래로 트랙 옮기기 (영상은 번호가 큰 줄이 위)
      const upI = kind === 'v' ? i + 1 : i - 1, dnI = kind === 'v' ? i - 1 : i + 1;
      const mk = (txt: string, j: number, tip: string) => {
        const b = document.createElement('button');
        b.className = 'mini';
        b.textContent = txt;
        b.title = tip;
        b.disabled = j < 0 || j >= n;
        b.addEventListener('click', () => swapTracks(kind, i, j));
        return b;
      };
      l.append(mk('▲', upI, '이 트랙을 위로'), mk('▼', dnI, '이 트랙을 아래로'), m, add);
      if (n > 1 || list.some((k) => k.track === i)) {
        const del = document.createElement('button');
        del.className = 'mini';
        del.textContent = '🗑';
        del.title = '이 트랙 삭제 (안의 클립도 함께)';
        del.addEventListener('click', () => deleteTrack(kind, i));
        l.appendChild(del);
      }
      lab.appendChild(l);
      const row = document.createElement('div');
      row.className = 'tltrack' + (trackMuted(kind, i) ? ' muted' : '');
      l.dataset.trk = row.dataset.trk = kind + i;
      addTrackGrip(l, kind + i);
      if (trHs[kind + i]) { l.style.setProperty('--trh', trHs[kind + i] + 'px'); row.style.setProperty('--trh', trHs[kind + i] + 'px'); }
      box.appendChild(row);
      rows[i] = row;
      clipRows[kind] = rows;
    }
    for (const k of list) {
      const row = rows[k.track];
      if (!row) continue;
      const d = document.createElement('div');
      d.className = 'tlclip ' + (kind === 'a' ? 'fx' : 'vid') + (kind === 'a' && (k as AudioClip).fromCut ? ' fromcut' : '') + (msel.has('k:' + k.id) || (!msel.size && k.id === selClip) ? ' sel' : '');
      d.dataset.id = k.id;
      d.style.left = k.start * tlPx + 'px';
      d.style.width = Math.max(6, k.len * tlPx) + 'px';
      d.title = `${k.name} · ${round3(k.start)}초부터 ${round3(k.len)}초 (끌어서 옮기기 · 위아래로 트랙 바꾸기 · 양 끝을 끌어 자르기)`;
      if (kind === 'a') {
        const cv = document.createElement('canvas');
        d.appendChild(cv);
        drawWave(cv, k.blob, tlPx, (k as AudioClip).fromCut ? '#7be08b' : '#d6b8ff').then((dur) => { clipDur.set(k.blob, dur); }).catch(() => {});
        cv.style.left = -k.offset * tlPx + 'px';
      } else {
        videoThumb(k.blob).then((url) => { if (url) d.style.backgroundImage = `url(${url})`; });
      }
      d.insertAdjacentHTML('beforeend', `<span class="nm">${kind === 'a' ? '🎧' : '🎞'} ${k.name.replace(/[<>&]/g, '')}</span><div class="hl"></div><div class="hr"></div><button class="x" title="이 클립 빼기 (Delete)">✕</button>`);
      d.querySelector('.x')!.addEventListener('pointerdown', (e) => e.stopPropagation());
      d.querySelector('.x')!.addEventListener('click', (e) => { e.stopPropagation(); deleteClip(k.id); });
      setupClipDrag(d, k, kind, rows);
      row.appendChild(d);
    }
  }
  renderVcPanel();
}
/** 동영상 한 장면 (타임라인 클립 바탕) */
const vthumbs = new WeakMap<Blob, Promise<string>>();
function videoThumb(b: Blob): Promise<string> {
  let p = vthumbs.get(b);
  if (!p) {
    p = new Promise<string>((res) => {
      const v = document.createElement('video');
      v.muted = true;
      v.preload = 'auto';
      const url = URL.createObjectURL(b);
      v.src = url;
      const fail = () => { URL.revokeObjectURL(url); res(''); };
      v.addEventListener('error', fail, { once: true });
      v.addEventListener('loadeddata', () => {
        clipDur.set(b, v.duration);
        v.currentTime = Math.min(0.5, v.duration / 2);
        v.addEventListener('seeked', () => {
          const c = document.createElement('canvas');
          c.height = 60;
          c.width = Math.max(1, Math.round((60 * v.videoWidth) / (v.videoHeight || 1)));
          c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
          URL.revokeObjectURL(url);
          res(c.toDataURL('image/jpeg', 0.7));
        }, { once: true });
      }, { once: true });
    });
    vthumbs.set(b, p);
  }
  return p;
}
function videoInfo(b: Blob): Promise<{ dur: number; w: number; h: number }> {
  return new Promise((res) => {
    const v = document.createElement('video');
    v.preload = 'metadata';
    const url = URL.createObjectURL(b);
    v.onloadedmetadata = () => { res({ dur: isFinite(v.duration) ? v.duration : 0, w: v.videoWidth, h: v.videoHeight }); URL.revokeObjectURL(url); };
    v.onerror = () => { res({ dur: 0, w: 0, h: 0 }); URL.revokeObjectURL(url); };
    v.src = url;
  });
}
function findClip(id: string): { k: AnyClip; kind: Kind } | null {
  for (const kind of ['a', 'v'] as Kind[]) { const k = clipsOf(kind).find((x) => x.id === id); if (k) return { k, kind }; }
  return null;
}
function deleteClip(id: string) {
  const f = findClip(id);
  if (!f) return;
  const b = psnap();
  if (f.kind === 'a') project.clips = project.clips.filter((x) => x !== f.k);
  else project.vclips = project.vclips.filter((x) => x !== f.k);
  if (selClip === id) selClip = '';
  precord(b, '클립 빼기');
  audioKey = '';
  layoutTimeline();
  if (tlp.shown) tlDraw();
  scheduleSave();
}
const allClips = (): AnyClip[] => [...(project.clips || []), ...(project.vclips || [])];
const kindOf = (x: AnyClip): Kind => ('x' in x ? 'v' : 'a');
const trackCount = (kind: Kind) => (kind === 'a' ? project.atracks : project.vtracks) || 1;
const clipRows: Record<Kind, HTMLElement[]> = { a: [], v: [] };
function selectedClips(): AnyClip[] { return allClips().filter((k) => msel.has('k:' + k.id)); }
/** 고른 것 표시 */
function paintSel() {
  for (const t of tlBlocks) t.el.classList.toggle('msel', msel.has('c:' + t.c.id));
  document.querySelectorAll<HTMLElement>('.tlclip.fx, .tlclip.vid').forEach((x) => x.classList.toggle('sel', msel.has('k:' + x.dataset.id) || (!msel.size && x.dataset.id === selClip)));
  $('tlSelInfo').textContent = msel.size > 1 ? `${msel.size}개 선택 (함께 옮기기 · Delete로 지우기)` : '';
}
/** 고른 영상·사운드 클립을 1프레임(Shift면 설정한 프레임)씩 옮기기. 연달아 누른 것은 되돌리기 한 번으로 */
let nudgeT = 0;
function nudgeSel(dir: -1 | 1, big: boolean) {
  const ks = msel.size ? allClips().filter((k) => msel.has('k:' + k.id)) : allClips().filter((k) => k.id === selClip);
  if (!ks.length) { nudgeCutEdge(dir, big); return; }
  const fps = fpsOf();
  let n = big ? tlStepN : 1;
  // 맨 앞(0초)보다 앞으로는 못 간다
  if (dir < 0) n = Math.min(n, ...ks.map((k) => Math.round(k.start * fps)));
  if (n <= 0) { toast('맨 앞입니다', 900); return; }
  pBegin();
  for (const k of ks) k.start = Math.max(0, round3((Math.round(k.start * fps) + dir * n) / fps));
  clearTimeout(nudgeT);
  nudgeT = window.setTimeout(() => pCommit('클립 프레임 이동'), 700);
  audioKey = '';
  layoutTimeline();
  scheduleSave();
  const k0 = ks[0];
  $('tlSelInfo').textContent = `${ks.length > 1 ? ks.length + '개 ' : ''}${dir > 0 ? '→' : '←'} ${n}f · 시작 ${fmtTime(k0.start, fps)}`;
}
/** 컷 블록을 골랐으면: 그 컷의 시작 경계를 1프레임(Shift면 설정한 프레임) 옮긴다.
 *  앞 컷이 늘면 이 컷이 줄고(→), 반대도 같다(←). 이 컷 뒤의 시간은 그대로 */
function nudgeCutEdge(dir: -1 | 1, big: boolean) {
  const sel = project.cuts.filter((c) => msel.has('c:' + c.id));
  const c = sel.length ? sel[0] : current();
  if (!c) { toast('먼저 옮길 클립이나 컷을 누르세요', 1500); return; }
  const i = project.cuts.indexOf(c);
  if (i <= 0) { toast('첫 컷은 시작이 0초라 경계를 옮길 수 없습니다 (길이는 블록 오른쪽 끝을 끄세요)', 2500); return; }
  const prev = project.cuts[i - 1];
  const fps = fpsOf();
  const pf = Math.max(1, Math.round(durOf(prev) * fps)), cf = Math.max(1, Math.round(durOf(c) * fps));
  // 두 컷 모두 1프레임 넘게 남게
  let n = big ? tlStepN : 1;
  n = Math.min(n, dir > 0 ? cf - 1 : pf - 1);
  if (n <= 0) { toast(dir > 0 ? '이 컷이 1프레임이라 더 줄일 수 없습니다' : '앞 컷이 1프레임이라 더 줄일 수 없습니다', 1800); return; }
  const own = capOwners();
  pBegin();
  prev.duration = round3((pf + dir * n) / fps);
  c.duration = round3((cf - dir * n) / fps);
  prev.modified = c.modified = true;
  relayClips(own);
  clearTimeout(nudgeT);
  nudgeT = window.setTimeout(() => { pCommit('컷 경계 이동'); renderCuts(); }, 700);
  audioKey = '';
  fillFrames();
  scheduleSave();
  const s0 = layoutCuts(project.cuts).starts[i] ?? 0;
  $('tlSelInfo').textContent = `${c.tag || c.no} 시작 ${dir > 0 ? '→' : '←'} ${n}f · ${fmtTime(s0, fps)} (앞 ${prev.tag || prev.no} ${pf + dir * n}f · 이 컷 ${cf - dir * n}f)`;
}
/** 클립 위치를 화면에 (줄이 바뀌면 그 줄로) */
function refreshClipEls() {
  for (const x of allClips()) {
    const el = document.querySelector<HTMLElement>(`.tlclip[data-id="${x.id}"]`);
    if (!el) continue;
    el.style.left = x.start * tlPx + 'px';
    const row = clipRows[kindOf(x)][x.track];
    if (row && el.parentElement !== row) row.appendChild(el);
  }
}
/** 뒤 밀기: 옮기는 클립이 놓이는 자리부터 같은 트랙의 클립을 뒤로 민다 (겹치지 않게, 간격은 그대로) */
function pushAside(moving: Set<AnyClip>) {
  for (const kind of ['a', 'v'] as Kind[]) {
    for (let tr = 0; tr < trackCount(kind); tr++) {
      const mv = clipsOf(kind).filter((x) => moving.has(x) && x.track === tr);
      if (!mv.length) continue;
      const s0 = Math.min(...mv.map((x) => x.start)), e0 = Math.max(...mv.map((x) => x.start + x.len)), L = e0 - s0;
      const others = clipsOf(kind).filter((x) => !moving.has(x) && x.track === tr && x.start + x.len > s0 + 1e-6).sort((p, q) => p.start - q.start);
      let cur = e0;
      for (const x of others) {
        x.start = round3(x.start >= s0 - 1e-6 ? Math.max(x.start + L, cur) : Math.max(x.start, cur));
        cur = x.start + x.len;
      }
    }
  }
}
/** 자석: 컷 경계·재생 막대·다른 클립 끝 가까이면 붙인다 (시작·끝 둘 다 본다) */
function snapStart(raw: number, len: number, skip: Set<AnyClip>, orig?: Map<AnyClip, number>): number {
  const fps = fpsOf();
  const frame = Math.round(raw * fps) / fps;
  if (!magnetOn) return frame;
  const tol = 8 / tlPx;
  const { starts, total } = layoutCuts(project.cuts);
  const pts = [...starts, total, tlp.t];
  for (const x of allClips()) if (!skip.has(x)) { const st = orig?.get(x) ?? x.start; pts.push(st, st + x.len); }
  let best = frame, bd = tol;
  for (const q of pts) {
    if (Math.abs(q - raw) < bd) { bd = Math.abs(q - raw); best = q; }
    if (len > 0 && Math.abs(q - (raw + len)) < bd) { bd = Math.abs(q - (raw + len)); best = q - len; }
  }
  return best;
}
function setupClipDrag(d: HTMLElement, k: AnyClip, kind: Kind, rows: HTMLElement[]) {
  let mode: 'move' | 'l' | 'r' | '' = '';
  let sx = 0, sy = 0, s0 = 0, o0 = 0, l0 = 0, t0 = 0, before: PSnap | null = null, moved = false, added = false;
  let group: { x: AnyClip; kind: Kind; s: number; t: number }[] = [];
  let orig = new Map<AnyClip, number>();
  void rows;
  let wasSel = false;
  // 손가락: 꾹 누르면 끌기, 밀면 화면 밀기, 톡 누르면 고르기
  let fdown: PointerEvent | null = null, fpan: ((ev: PointerEvent) => void) | null = null, fpanning = false, flp = 0;
  // 끄는 동안은 창 전체에서 받는다: 트랙이 바뀌면 클립 요소를 다른 줄로 옮겨 붙이는데, 그때 요소의 포인터 붙잡기가 풀린다
  let pid = -1;
  const listen = (on: boolean) => {
    const f = on ? window.addEventListener : window.removeEventListener;
    f('pointermove', onMove);
    f('pointerup', up);
    f('pointercancel', up);
  };
  d.addEventListener('pointerdown', (e) => {
    if ((e.target as HTMLElement).classList.contains('x')) return;
    e.preventDefault();
    e.stopPropagation();
    try { d.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    if (pid !== -1) listen(false);
    pid = e.pointerId;
    listen(true);
    if (e.pointerType === 'touch') {
      fdown = e; fpanning = false; fpan = tlPanStart(e);
      flp = window.setTimeout(() => { if (fdown && !fpanning) { const e0 = fdown; fdown = null; d.classList.add('armed'); navigator.vibrate?.(15); begin(e0); } }, LONG_MS);
      return;
    }
    begin(e);
  });
  function begin(e: PointerEvent) {
    const cl = (e.target as HTMLElement).classList;
    mode = cl.contains('hl') ? 'l' : cl.contains('hr') ? 'r' : 'move';
    sx = e.clientX; sy = e.clientY; s0 = k.start; o0 = k.offset; l0 = k.len; t0 = k.track;
    before = psnap();
    moved = false;
    // 고르기 (Shift·Ctrl·☑ 여러 개 = 더하기/빼기)
    const key = 'k:' + k.id;
    added = addKey(e);
    wasSel = msel.has(key);
    // 더하기 고르기: 이미 고른 것은 끌지 않고 뗐을 때 뺀다 (끌면 함께 옮김)
    if (added) { if (!wasSel) msel.add(key); }
    else if (!msel.has(key)) { msel.clear(); msel.add(key); }
    selClip = k.id;
    paintSel();
    renderVcPanel();
    group = mode === 'move' ? selectedClips().filter((x) => x !== k).map((x) => ({ x, kind: kindOf(x), s: x.start, t: x.track })) : [];
    orig = new Map(allClips().map((x) => [x, x.start]));
  }
  function onMove(e: PointerEvent) {
    if (e.pointerId !== pid) return;
    if (fdown) {
      if (!fpanning && Math.hypot(e.clientX - fdown.clientX, e.clientY - fdown.clientY) > 8) { fpanning = true; clearTimeout(flp); }
      if (fpanning) fpan?.(e);
      return;
    }
    if (!mode) return;
    const dx = (e.clientX - sx) / tlPx;
    if (Math.abs(e.clientX - sx) + Math.abs(e.clientY - sy) > 3) moved = true;
    if (!moved) return;
    const full = clipDur.get(k.blob) ?? (o0 + l0);
    if (mode === 'move') {
      const moving = new Set<AnyClip>([k, ...group.map((g) => g.x)]);
      let delta = snapStart(s0 + dx, k.len, moving, orig) - s0;
      const minS = Math.min(s0, ...group.map((g) => g.s));
      if (minS + delta < 0) delta = -minS;
      // 밀려났던 클립은 처음 자리로 돌린 뒤 다시 민다
      for (const [x, st] of orig) if (!moving.has(x)) x.start = st;
      const n = trackCount(kind);
      // 손가락·마우스가 있는 줄 (트랙마다 높이가 달라서 줄 위치로 찾는다)
      let tr = t0;
      const rs = (clipRows[kind] || rows).map((r, i) => ({ i, b: r.getBoundingClientRect() })).filter((x) => x.b.height);
      const hit = rs.find((x) => e.clientY >= x.b.top - 1 && e.clientY < x.b.bottom + 1);
      if (hit) tr = hit.i;
      else if (rs.length && Math.abs(e.clientY - sy) > 4) {
        const top = rs.reduce((a, b) => (a.b.top < b.b.top ? a : b)), bot = rs.reduce((a, b) => (a.b.bottom > b.b.bottom ? a : b));
        if (e.clientY < top.b.top) tr = top.i; else if (e.clientY >= bot.b.bottom) tr = bot.i;
      }
      tr = Math.max(0, Math.min(n - 1, tr));
      k.start = round3(s0 + delta);
      k.track = tr;
      for (const g of group) {
        g.x.start = round3(g.s + delta);
        if (g.kind === kind) g.x.track = Math.max(0, Math.min(n - 1, g.t + (tr - t0)));
      }
      if (rippleOn) pushAside(moving);
      refreshClipEls();
    } else if (mode === 'r') {
      const end = snapStart(s0 + l0 + dx, 0, new Set([k]), orig);
      k.len = Math.max(0.04, Math.min(full - k.offset, end - s0));
      d.style.width = k.len * tlPx + 'px';
    } else {
      const ns = Math.min(s0 + l0 - 0.04, Math.max(s0 - o0, snapStart(s0 + dx, 0, new Set([k]), orig)));
      const dd = ns - s0;
      k.start = Math.max(0, ns);
      k.offset = o0 + dd;
      k.len = l0 - dd;
      d.style.left = k.start * tlPx + 'px';
      d.style.width = k.len * tlPx + 'px';
      const cv = d.querySelector('canvas') as HTMLElement | null;
      if (cv) cv.style.left = -k.offset * tlPx + 'px';
    }
    if (tlp.shown) tlDraw();
  }
  function up(e: PointerEvent) {
    if (e.pointerId !== pid) return;
    listen(false);
    pid = -1;
    d.classList.remove('armed');
    if (fdown) {
      // 손가락으로 톡 = 고르기만
      const e0 = fdown;
      fdown = null;
      clearTimeout(flp);
      if (fpanning) { fpanning = false; return; }
      begin(e0);
    }
    if (!mode) return;
    const m = mode;
    mode = '';
    const b = before;
    before = null;
    if (added && wasSel && !moved) { msel.delete('k:' + k.id); paintSel(); }
    // 여럿 중 하나를 그냥 누르면 그것만 고른다
    if (!moved && !added && m === 'move' && msel.size > 1) { msel.clear(); msel.add('k:' + k.id); paintSel(); }
    if (moved && b) { precord(b, group.length ? '여러 개 옮기기' : kind === 'a' ? '사운드 클립' : '영상 클립'); scheduleSave(); }
    audioKey = '';
    layoutTimeline();
    if (tlp.playing) tlp.audio.sync(project, project.cuts, layoutCuts(project.cuts).starts, tlp.t, true, true);
  }
}
/* ---- 선택한 영상 클립: 위치·크기·투명도·소리 ---- */
function renderVcPanel() {
  const f = selClip ? findClip(selClip) : null;
  const on = !!f && f.kind === 'v';
  $('vcPanel').hidden = !on;
  if (!on) return;
  const k = f!.k as VideoClip;
  $<HTMLInputElement>('vcSize').value = String(Math.round(k.w * 100));
  $<HTMLInputElement>('vcOp').value = String(Math.round((k.opacity ?? 1) * 100));
  $<HTMLInputElement>('vcAudio').checked = !!k.audio;
  const near = (a: number, b: number) => Math.abs(a - b) < 0.01;
  $<HTMLSelectElement>('vcPos').value = near(k.w, 1) && near(k.x, 0.5) && near(k.y, 0.5) ? 'full'
    : near(k.x, 0.5) && near(k.y, 0.5) ? 'c' : k.x < 0.5 ? (k.y < 0.5 ? 'tl' : 'bl') : (k.y < 0.5 ? 'tr' : 'br');
}
function selVideo(): VideoClip | null { const f = selClip ? findClip(selClip) : null; return f && f.kind === 'v' ? f.k as VideoClip : null; }
function vcChanged(label: string, b: PSnap) { precord(b, label); scheduleSave(); if (tlp.shown) tlDraw(); renderVcPanel(); }
$('vcPos').addEventListener('change', () => {
  const k = selVideo();
  if (!k) return;
  const b = psnap();
  const v = $<HTMLSelectElement>('vcPos').value;
  if (v === 'full') { k.w = 1; k.x = 0.5; k.y = 0.5; }
  else {
    if (k.w > 0.6) k.w = 0.35;
    // 높이 비율: 영상은 16:9로 어림, 화면 비율은 컷 비율
    const c0 = current() || project.cuts[0];
    const ar = c0 ? c0.w / c0.h : 16 / 9;
    const m = 0.03, hw = k.w / 2, hh = (k.w / 2) * ar * (9 / 16);
    k.x = v === 'c' ? 0.5 : v.endsWith('l') ? m + hw : 1 - m - hw;
    k.y = v === 'c' ? 0.5 : v.startsWith('t') ? m + hh : 1 - m - hh;
  }
  vcChanged('영상 위치', b);
});
for (const id of ['vcSize', 'vcOp']) {
  const el = $<HTMLInputElement>(id);
  el.addEventListener('pointerdown', pBegin);
  el.addEventListener('input', () => {
    const k = selVideo();
    if (!k) return;
    pBegin();
    if (id === 'vcSize') k.w = +el.value / 100; else k.opacity = +el.value / 100;
    if (tlp.shown) tlDraw();
  });
  el.addEventListener('change', () => { pCommit(id === 'vcSize' ? '영상 크기' : '영상 투명도'); scheduleSave(); renderVcPanel(); });
}
$('vcAudio').addEventListener('change', () => { const k = selVideo(); if (!k) return; const b = psnap(); k.audio = $<HTMLInputElement>('vcAudio').checked; vcChanged('영상 소리', b); });

let clipTarget = 0;
/** 재생 막대가 있으면 거기, 없으면 지금 컷 시작 */
function clipStartAt(): number {
  const { starts } = layoutCuts(project.cuts);
  const ci = project.cuts.findIndex((c) => c.id === project.currentCutId);
  return tlp.shown || tlp.t > 0 ? tlp.t : ci >= 0 ? starts[ci] : 0;
}
$<HTMLInputElement>('fileClip').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  const b = psnap();
  let at = clipStartAt();
  let added = 0;
  for (const f of files) {
    const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'audio/mpeg' });
    const len = await audioDuration(blob);
    if (!len) { toast(`${f.name}: 재생할 수 없는 형식입니다 (mp3·wav·m4a 추천)`, 4000); continue; }
    clipDur.set(blob, len);
    const k: AudioClip = { id: uid(), blob, name: f.name, start: round3(at), track: clipTarget, offset: 0, len, vol: 1 };
    project.clips = [...(project.clips || []), k];
    selClip = k.id;
    at += len; // 여러 개를 고르면 이어 붙인다
    added++;
  }
  if (!added) return;
  precord(b, '사운드 클립 넣기');
  audioKey = '';
  layoutTimeline();
  scheduleSave();
  toast(`🎧 ${tname('a' + clipTarget)} 트랙에 ${added}개 넣었습니다. 끌어서 옮기고, 위아래로 트랙을 바꾸고, 양 끝을 끌어 자를 수 있습니다.`, 4500);
});
$<HTMLInputElement>('fileVClip').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  await guard('동영상 넣는 중…', async () => {
    const b = psnap();
    let at = clipStartAt();
    let added = 0;
    for (const f of files) {
      const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'video/mp4' });
      const info = await videoInfo(blob);
      if (!info.dur || !info.w) { toast(`${f.name}: 이 브라우저에서 열 수 없는 동영상입니다 (mp4 H.264 추천)`, 4500); continue; }
      clipDur.set(blob, info.dur);
      const k: VideoClip = { id: uid(), blob, name: f.name, start: round3(at), track: clipTarget, offset: 0, len: info.dur, x: 0.5, y: 0.5, w: 1, opacity: 1, audio: true, vol: 1 };
      project.vclips = [...(project.vclips || []), k];
      selClip = k.id;
      at += info.dur;
      added++;
    }
    if (!added) return;
    precord(b, '영상 클립 넣기');
    audioKey = '';
    layoutTimeline();
    scheduleSave();
    tlSeek(clipStartAt());
    toast(`🎞 ${tname('v' + clipTarget)} 트랙에 동영상 ${added}개를 넣었습니다. 컷 그림 위에 겹쳐 보입니다. 위쪽에서 크기·위치·투명도를 바꿀 수 있어요.`, 5000);
  });
});
$('tlAddTrack').addEventListener('click', () => { const b = psnap(); project.atracks = (project.atracks || 2) + 1; precord(b, '트랙 추가'); audioKey = ''; layoutTimeline(); scheduleSave(); });
$('tlAddVTrack').addEventListener('click', () => { const b = psnap(); project.vtracks = (project.vtracks || 1) + 1; precord(b, '영상 트랙 추가'); audioKey = ''; layoutTimeline(); scheduleSave(); });

/* ---- 타임라인 재생 막대 · 미리보기 ---- */
const tlp = { dir: 1 as 1 | -1, t: 0, playing: false, raf: 0, last: 0, shown: false, drawing: false, cache: new ImgCache('base', 1600, 8), audio: new AudioSync(), pool: new VideoPool() };
const tlCv = $<HTMLCanvasElement>('tlPreview');
/** 그림(컷)이 끝나는 곳 */
const cutsEnd = () => layoutCuts(project.cuts).total;
/** 타임라인 전체 길이(재생·내보내기 구간): 정해 둔 길이, 없으면 그림·영상·사운드 중 가장 늦게 끝나는 곳 */
function tlEnd(): number {
  if ((project.duration || 0) > 0) return project.duration!;
  return contentEnd();
}
/** 그림·영상·사운드 중 가장 늦게 끝나는 곳 */
function contentEnd(): number {
  const clipEnd = Math.max(0, ...[...(project.clips || []), ...(project.vclips || [])].map((k) => k.start + k.len));
  return Math.max(cutsEnd(), clipEnd);
}
/** 인(시작점): 아웃보다 1프레임 이상 앞 */
function tlIn(): number { return Math.max(0, Math.min(tlEnd() - 1 / fpsOf(), project.inPoint || 0)); }
/** I·O 키 / 버튼: 재생 막대 자리를 인·아웃으로 */
function setInOut(which: 'in' | 'out', t: number | null) {
  const fps = fpsOf();
  if (t === null) { if (which === 'in') project.inPoint = 0; else project.duration = 0; }
  else {
    const f = Math.round(t * fps) / fps;
    if (which === 'in') {
      project.inPoint = f;
      if (f >= tlEnd()) project.duration = 0; // 아웃이 인보다 앞이면 아웃을 자동으로
    } else {
      project.duration = Math.max(f, (project.inPoint || 0) + 1 / fps);
    }
  }
  layoutTimeline();
  scheduleSave();
  toast(which === 'in' ? `인: ${fmtTime(tlIn(), fps)}` : `아웃: ${fmtTime(tlEnd(), fps)}`, 1200);
}
/** 1프레임 · Shift면 설정한 프레임만큼 재생 막대 옮기기 */
let tlStepN = Math.max(1, Math.min(999, +(localStorage.getItem('tlStepN') || 10)));
function stepHead(dir: -1 | 1, big: boolean) {
  if (tlp.playing) tlPause();
  const fps = fpsOf();
  const n = big ? tlStepN : 1;
  const f = Math.round(tlp.t * fps) + dir * n;
  tlSeek(f / fps);
  // 옮긴 자리 소리를 잠깐 (옮긴 프레임만큼, 0.07~0.3초)
  scrubSnd(Math.min(0.3, Math.max(0.07, n / fps)));
}
function parseDur(v: string, fps: number): number | null {
  v = v.trim();
  if (!v) return 0;
  let m: RegExpMatchArray | null;
  if ((m = v.match(/^(\d+)\s*f$/i))) return +m[1] / fps;
  if ((m = v.match(/^(?:(\d+):)?(\d+)(?:\+(\d+))?$/)) && (v.includes(':') || v.includes('+'))) return (+(m[1] || 0)) * 60 + +m[2] + (+(m[3] || 0)) / fps;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function showDur() {
  const inp = $<HTMLInputElement>('tlDur');
  if (document.activeElement !== inp) {
    inp.value = (project.duration || 0) > 0 ? fmtTime(tlEnd(), fpsOf()) : '';
    inp.placeholder = '끝 ' + fmtTime(tlEnd(), fpsOf());
  }
  const ii = $<HTMLInputElement>('tlInPt');
  if (document.activeElement !== ii) {
    ii.value = (project.inPoint || 0) > 0 ? fmtTime(tlIn(), fpsOf()) : '';
    ii.placeholder = '0:00+00';
  }
  $('tlRange').textContent = `= ${fmtTime(tlEnd() - tlIn(), fpsOf())}`;
}
function moveHead() {
  $('tlHead').style.left = tlp.t * tlPx + 'px';
  $('tlTime').textContent = fmtTime(tlp.t, fpsOf());
}
async function tlDraw() {
  if (tlp.drawing) return;
  tlp.drawing = true;
  try {
    const { starts } = layoutCuts(project.cuts);
    $('tlPreviewWrap').hidden = false;
    $('tlEdit').hidden = false;
    tlp.shown = true;
    const r = tlCv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.max(2, Math.round(r.width * dpr)), H = Math.max(2, Math.round(r.height * dpr));
    if (tlCv.width !== W || tlCv.height !== H) { tlCv.width = W; tlCv.height = H; }
    tlp.cache.bg = exportBg();
    const vclips = (project.vclips || []).filter((k) => !project.mute?.vtr?.[k.track]);
    const i = await paintAt(tlCv.getContext('2d')!, W, H, project.cuts, starts, tlp.t, tlp.cache,
      vclips.length ? { vclips, pool: tlp.pool, mode: tlp.playing ? 'play' : 'exact', sound: true } : undefined);
    const c = tlp.t < starts[i] + durOf(project.cuts[i] || ({} as Cut)) && tlp.t >= (starts[i] ?? 0) ? project.cuts[i] : undefined;
    const sub = $('tlPrevSub');
    sub.textContent = c?.dialogue.trim() || '';
    sub.hidden = !sub.textContent;
    document.querySelectorAll<HTMLElement>('#tlTrack .tlb').forEach((e) => e.classList.toggle('on', e.dataset.id === c?.id));
  } finally { tlp.drawing = false; }
}
$<HTMLInputElement>('tlStepN').value = String(tlStepN);
$<HTMLInputElement>('tlStepN').addEventListener('change', (e) => {
  const inp = e.target as HTMLInputElement;
  tlStepN = Math.max(1, Math.min(999, Math.round(+inp.value || 10)));
  inp.value = String(tlStepN);
  localStorage.setItem('tlStepN', String(tlStepN));
});
$<HTMLInputElement>('tlInPt').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); });
$<HTMLInputElement>('tlInPt').addEventListener('change', (e) => {
  const inp = e.target as HTMLInputElement;
  const v = parseDur(inp.value, fpsOf());
  if (v === null) { toast('인은 초(10), 시간(0:10+05), 프레임(245f) 중 하나로 적어 주세요', 3000); showDur(); return; }
  inp.blur();
  setInOut('in', v > 0 ? v : null);
});
$<HTMLInputElement>('tlDur').addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') (e.target as HTMLInputElement).blur(); });
$<HTMLInputElement>('tlDur').addEventListener('change', (e) => {
  const inp = e.target as HTMLInputElement;
  const v = parseDur(inp.value, fpsOf());
  if (v === null) { toast('전체 길이는 초(30), 시간(0:30+12), 프레임(732f) 중 하나로 적어 주세요', 3000); showDur(); return; }
  const ce = cutsEnd();
  project.duration = v > 0 ? Math.max(1, Math.round(v * fpsOf())) / fpsOf() : 0;
  if (v > 0 && project.duration <= (project.inPoint || 0)) project.duration = (project.inPoint || 0) + 1 / fpsOf();
  if (v > 0 && project.duration < ce - 1e-6) toast(`그림(${fmtTime(ce, fpsOf())})보다 짧습니다 — 재생·영상 내보내기는 ${fmtTime(project.duration, fpsOf())}에서 끊깁니다`, 3500);
  inp.blur();
  layoutTimeline();
  if (tlp.t > tlEnd()) tlSeek(tlEnd());
  scheduleSave();
});
let tlLoopOn = localStorage.getItem('tlLoop') === '1';
$('tlLoopBtn').classList.toggle('on', tlLoopOn);
$('tlLoopBtn').addEventListener('click', () => {
  tlLoopOn = !tlLoopOn;
  localStorage.setItem('tlLoop', tlLoopOn ? '1' : '0');
  $('tlLoopBtn').classList.toggle('on', tlLoopOn);
  toast(tlLoopOn ? '🔁 반복 재생 켬' : '반복 재생 끔', 1200);
});
function tlSeek(t: number) {
  const { total } = layoutCuts(project.cuts);
  void total;
  const fps = fpsOf();
  // 재생 막대는 인·아웃 밖으로도, 내용 끝 뒤로도 갈 수 있다 (거기서 인·아웃을 잡을 수 있게). 너무 멀리는 못 가게 10분 여유
  tlp.t = Math.max(0, Math.min(Math.max(tlEnd(), contentEnd()) + 600, t));
  void fps;
  // 눈금자 끝 가까이 가면 타임라인을 늘린다
  if ((tlp.t + 2) * tlPx > $('tlInner').offsetWidth) layoutTimeline(); else moveHead();
  // 재생 막대가 화면 밖으로 나가면 따라간다
  const sc = $('tlScroll'), x = tlp.t * tlPx;
  if (x < sc.scrollLeft + 20 || x > sc.scrollLeft + sc.clientWidth - 40) sc.scrollLeft = Math.max(0, x - sc.clientWidth * 0.3);
  tlDraw();
  if (!tlp.playing) syncKeyFromHead();
}
function tlLoop(now: number) {
  if (!tlp.playing) return;
  tlp.t += tlp.dir * (now - tlp.last) / 1000;
  tlp.last = now;
  if (tlp.dir < 0) {
    // 거꾸로: 그림만 (소리는 거꾸로 낼 수 없어 끈다)
    if (tlp.t <= tlIn()) {
      if (tlLoopOn) { tlp.t = tlEnd() - 1 / fpsOf(); tlSeek(tlp.t); tlp.raf = requestAnimationFrame(tlLoop); return; }
      tlp.t = tlIn(); tlPause(); tlSeek(tlp.t); return;
    }
    tlSeek(tlp.t);
    tlp.raf = requestAnimationFrame(tlLoop);
    return;
  }
  const { starts } = layoutCuts(project.cuts);
  const total = tlEnd();
  if (tlp.t >= total) {
    if (tlLoopOn) {
      tlp.t = tlIn();
      tlSeek(tlp.t);
      tlp.audio.sync(project, project.cuts, starts, tlp.t, true, true);
      tlp.raf = requestAnimationFrame(tlLoop);
      return;
    }
    tlp.t = total - 0.0001; tlPause(); tlSeek(tlp.t); return;
  }
  tlSeek(tlp.t);
  tlp.audio.sync(project, project.cuts, starts, tlp.t, true, false);
  tlp.raf = requestAnimationFrame(tlLoop);
}
function tlPlay(dir: 1 | -1 = 1) {
  if (!project.cuts.length) return;
  editor.commitTextEdit();
  stopPreview();
  const { starts } = layoutCuts(project.cuts);
  // 인~아웃 구간 밖이면 구간 처음(거꾸로면 끝)부터
  if (dir > 0 && (tlp.t >= tlEnd() - 0.02 || tlp.t < tlIn() - 1e-6)) tlp.t = tlIn();
  if (dir < 0 && (tlp.t <= tlIn() + 0.02 || tlp.t > tlEnd())) tlp.t = tlEnd() - 1 / fpsOf();
  tlp.dir = dir;
  tlp.playing = true;
  tlp.last = performance.now();
  $('tlPlay').textContent = dir > 0 ? '⏸' : '▶';
  $('tlRev').textContent = dir < 0 ? '⏸' : '◀';
  $('tlPlay').classList.toggle('on', dir > 0);
  $('tlRev').classList.toggle('on', dir < 0);
  if (dir > 0) tlp.audio.sync(project, project.cuts, starts, tlp.t, true, true);
  else tlp.audio.stop();
  cancelAnimationFrame(tlp.raf);
  tlp.raf = requestAnimationFrame(tlLoop);
}
function tlPause() {
  tlp.playing = false;
  cancelAnimationFrame(tlp.raf);
  tlp.audio.stop();
  tlp.pool.stop();
  $('tlPlay').textContent = '▶';
  $('tlRev').textContent = '◀';
  $('tlPlay').classList.remove('on');
  $('tlRev').classList.remove('on');
}
/** 미리보기를 닫는다. goEdit면 재생 막대가 있는 컷을 연다 */
function tlExit(goEdit: boolean) {
  tlPause();
  if (!tlp.shown) return;
  tlp.shown = false;
  $('tlPreviewWrap').hidden = true;
  $('tlEdit').hidden = true;
  if (goEdit && project.cuts.length) {
    const { starts } = layoutCuts(project.cuts);
    const c = project.cuts[idxAt(starts, tlp.t)];
    if (c) selectCut(c.id);
  }
  document.querySelectorAll<HTMLElement>('#tlTrack .tlb').forEach((e) => e.classList.toggle('on', e.dataset.id === project.currentCutId));
}
$('tlRev').addEventListener('click', () => {
  if (tlp.playing) { const was = tlp.dir; tlPause(); if (was < 0) return; }
  tlSeek(tlp.t);
  tlPlay(-1);
});
$('tlEndBtn').addEventListener('click', () => { if (tlp.playing) tlPause(); tlSeek(tlEnd()); });
$('tlPlay').addEventListener('click', () => {
  if (tlp.playing) { const was = tlp.dir; tlPause(); if (was > 0) return; }
  // 재생 막대를 아직 안 옮겼으면 지금 컷부터
  if (!tlp.shown) {
    const { starts } = layoutCuts(project.cuts);
    const i = project.cuts.findIndex((c) => c.id === project.currentCutId);
    if (i >= 0 && idxAt(starts, tlp.t) !== i) tlp.t = starts[i];
  }
  tlSeek(tlp.t);
  tlPlay();
});
$('tlStart').addEventListener('click', () => { tlSeek(tlIn()); if (tlp.playing && tlp.dir > 0) tlp.audio.sync(project, project.cuts, layoutCuts(project.cuts).starts, tlp.t, true, true); });
$('tlSetIn').addEventListener('click', () => setInOut('in', tlp.t));
$('tlNudgeL').addEventListener('click', (e) => nudgeSel(-1, e.shiftKey));
$('tlNudgeR').addEventListener('click', (e) => nudgeSel(1, e.shiftKey));
$('tlSetOut').addEventListener('click', () => setInOut('out', tlp.t));
$('tlClrIO').addEventListener('click', () => { project.inPoint = 0; project.duration = 0; layoutTimeline(); scheduleSave(); toast('인·아웃을 지웠습니다 (처음~끝 전체)', 1500); });
$('tlEdit').addEventListener('click', () => tlExit(true));
$('tlPreview').addEventListener('click', () => { if (tlp.playing) tlPause(); else tlPlay(); });
function scrubSnd(len?: number) {
  if (!$<HTMLInputElement>('tlScrubSnd').checked) return;
  tlp.audio.scrub(project, project.cuts, layoutCuts(project.cuts).starts, tlp.t, len);
}
// 눈금을 누르고 끌면 재생 막대가 따라온다
{
  const ruler = $('tlRuler');
  let dragging = false, was = false;
  // 자석이 켜져 있으면 컷·영상·사운드의 시작·끝(과 인·아웃)에 붙는다 (화면 10px 안)
  const at = (e: PointerEvent) => headSnap((e.clientX - $('tlInner').getBoundingClientRect().left) / tlPx);
  ruler.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    ruler.setPointerCapture(e.pointerId);
    dragging = true;
    was = tlp.playing;
    tlPause();
    tlSeek(at(e));
    scrubSnd();
  });
  ruler.addEventListener('pointermove', (e) => { if (dragging) { tlSeek(at(e)); scrubSnd(); } });
  const up = () => { if (!dragging) return; dragging = false; $('tlHead').classList.remove('snap'); if (was) tlPlay(); };
  ruler.addEventListener('pointerup', up);
  ruler.addEventListener('pointercancel', up);
}

/** 재생 막대가 붙을 자리: 컷 경계, 영상·사운드 클립 시작·끝, 인·아웃, 처음 */
function headEdges(): number[] {
  const { starts, total } = layoutCuts(project.cuts);
  const out = [0, total, ...starts, ...starts.map((s, i) => s + durOf(project.cuts[i]))];
  for (const k of [...(project.clips || []), ...(project.vclips || [])]) out.push(k.start, k.start + k.len);
  if ((project.inPoint || 0) > 0) out.push(project.inPoint!);
  if ((project.duration || 0) > 0) out.push(project.duration!);
  return out;
}
/** ↑ ↓ : 앞·뒤의 컷·영상·사운드 시작·끝(인·아웃 포함)으로 건너뛰기 */
function jumpEdge(dir: -1 | 1) {
  if (tlp.playing) tlPause();
  // 프레임 단위로 묶는다 (1프레임 안쪽으로 붙은 자리는 하나로, 바로 옆 프레임 자리도 하나로)
  const fps = fpsOf();
  const fs = [...new Set(headEdges().map((x) => Math.round(x * fps)))].sort((a, b) => a - b).filter((f, i, a) => i === 0 || f - a[i - 1] > 1);
  const cur = Math.round(tlp.t * fps);
  const to = dir > 0 ? fs.find((f) => f > cur + 1) : [...fs].reverse().find((f) => f < cur - 1);
  if (to === undefined) { toast(dir > 0 ? '뒤에 더 건너뛸 자리가 없습니다' : '맨 앞입니다', 1000); return; }
  tlSeek(to / fps);  scrubSnd(0.15);
}
function headSnap(t: number): number {
  const head = $('tlHead');
  if (!magnetOn) { head.classList.remove('snap'); return t; }
  const tol = 10 / tlPx;
  let best = t, bd = tol;
  for (const x of headEdges()) { const d = Math.abs(x - t); if (d < bd) { bd = d; best = x; } }
  head.classList.toggle('snap', best !== t);
  return best;
}

/* ---- 전체 음악 ---- */
let bgmLen = 0;
async function renderBgm() {
  $('bgmName').textContent = project.bgm ? project.bgmName || '음악' : '없음';
  ($('bgmDel') as HTMLButtonElement).disabled = !project.bgm;
  $<HTMLInputElement>('bgmVol').value = String(Math.round((project.bgmVol ?? 0.6) * 100));
  bgmLen = project.bgm ? await audioDuration(project.bgm) : 0;
  audioKey = '';
  layoutTimeline();
}
$('bgmAdd').addEventListener('click', () => $('fileBgm').click());
$<HTMLInputElement>('fileBgm').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const f = inp.files?.[0];
  inp.value = '';
  if (!f) return;
  const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'audio/mpeg' });
  const len = await audioDuration(blob);
  if (!len) { toast('이 소리 파일은 재생할 수 없는 형식입니다 (mp3·wav·m4a 추천)', 4000); return; }
  const before = psnap();
  project.bgm = blob;
  project.bgmName = f.name;
  precord(before, '음악');
  await renderBgm();
  scheduleSave();
  const total = project.cuts.reduce((t, c) => t + durOf(c), 0);
  toast(`🎵 ${f.name} (${round3(len)}초) — 재생·영상에 깔립니다` + (len < total ? ' · 영상보다 짧아요' : ''), 4000);
});
$('bgmDel').addEventListener('click', async () => {
  if (!project.bgm || !confirm(`전체 음악(${project.bgmName})을 뺄까요?`)) return;
  const before = psnap();
  project.bgm = null;
  project.bgmName = '';
  precord(before, '음악');
  await renderBgm();
  scheduleSave();
});
$<HTMLInputElement>('bgmVol').addEventListener('input', (e) => { project.bgmVol = +(e.target as HTMLInputElement).value / 100; scheduleSave(); });

/* ---- 투시 가이드 ---- */
const dlgPersp = $<HTMLDialogElement>('dlgPersp');
function renderPersp() {
  $('btnPersp').classList.toggle('on', editor.perspOn);
  $<HTMLInputElement>('perspShow').checked = editor.perspOn;
  const n = editor.cut?.persp?.n || editor.perspN;
  document.querySelectorAll<HTMLInputElement>('input[name="perspN"]').forEach((r) => { r.checked = +r.value === n; });
  $<HTMLInputElement>('perspRays').value = String(editor.perspRays);
  $<HTMLInputElement>('perspSnapIn').checked = editor.perspSnap;
  $('perspRaysV').textContent = String(editor.perspRays);
}
$('btnPersp').addEventListener('click', () => {
  // 처음 누르면 바로 켜고 설정 창을 연다
  if (!editor.perspOn) { editor.perspOn = true; localStorage.setItem('perspOn', '1'); editor.ensurePersp(); editor.render(); }
  renderPersp();
  dlgPersp.showModal();
});
$<HTMLInputElement>('perspShow').addEventListener('change', (e) => {
  editor.perspOn = (e.target as HTMLInputElement).checked;
  localStorage.setItem('perspOn', editor.perspOn ? '1' : '0');
  editor.ensurePersp();
  editor.render();
  renderPersp();
});
document.querySelectorAll<HTMLInputElement>('input[name="perspN"]').forEach((r) => r.addEventListener('change', () => {
  editor.setPerspN(+r.value as 1 | 2 | 3);
  renderPersp();
}));
$<HTMLInputElement>('perspRays').addEventListener('input', (e) => {
  editor.perspRays = +(e.target as HTMLInputElement).value;
  localStorage.setItem('perspRays', String(editor.perspRays));
  editor.render();
  renderPersp();
});
$('perspReset').addEventListener('click', () => { editor.resetPersp(); renderPersp(); });
$<HTMLInputElement>('perspSnapIn').addEventListener('change', (e) => {
  editor.perspSnap = (e.target as HTMLInputElement).checked;
  localStorage.setItem('perspSnap', editor.perspSnap ? '1' : '0');
});
$('perspClose').addEventListener('click', () => dlgPersp.close());
renderPersp();

/* ---- 펜 끝 모양 ---- */
document.querySelectorAll<HTMLInputElement>('input[name="penTip"]').forEach((r) => {
  r.checked = r.value === editor.tip;
  r.addEventListener('change', () => { editor.tip = r.value as 'round' | 'square'; localStorage.setItem('tip', editor.tip); });
});

$('btnUndo').addEventListener('click', () => doUndo());
$('btnRedo').addEventListener('click', () => doRedo());

const ovAlpha = $<HTMLInputElement>('overlayAlpha');
const viewBtns = [...document.querySelectorAll<HTMLButtonElement>('#views [data-view]')];
function setView(m: ViewMode) {
  viewBtns.forEach((b) => b.classList.toggle('on', b.dataset.view === m));
  $('comparePane').hidden = m !== 'side';
  $('mainLabel').hidden = m !== 'side';
  ovAlpha.hidden = m !== 'overlay';
  localStorage.setItem('viewMode', m);
  editor.setCompare(m);
}
viewBtns.forEach((b) => b.addEventListener('click', () => setView(b.dataset.view as ViewMode)));
setView(editor.compare);
ovAlpha.addEventListener('input', () => { editor.overlayAlpha = +ovAlpha.value / 100; editor.render(); });

/* 컷 목록·정보 칸 열고 닫기 (좁은 화면에서는 그림 위에 떠서 열린다) */
// 좁은 화면: 화면 크기(배율)를 키우면 쓸 수 있는 폭이 줄어 좁은 배치가 된다 (innerWidth는 배율로 보정됨)
const narrowMq = { matches: window.innerWidth <= 1400 };
function checkWidth() {
  document.body.classList.toggle('w1100', window.innerWidth <= 1100);
  const m = window.innerWidth <= 1400;
  if (m !== narrowMq.matches) { narrowMq.matches = m; applyPanels(); }
}
window.addEventListener('resize', checkWidth);
const panelKey = (id: string) => `ui.${id}.${narrowMq.matches ? 'narrow' : 'wide'}`;
function applyPanels() {
  for (const id of ['cutlist', 'side']) {
    const v = localStorage.getItem(panelKey(id));
    // 좁은 화면은 처음에 닫아 두고 그림을 넓게 쓴다
    $(id).classList.toggle('closed', v ? v === 'closed' : narrowMq.matches);
  }
  document.body.classList.toggle('narrow', narrowMq.matches);
}
function togglePanel(id: string) {
  const el = $(id);
  el.classList.toggle('closed');
  localStorage.setItem(panelKey(id), el.classList.contains('closed') ? 'closed' : 'open');
}
$('btnCuts').addEventListener('click', () => togglePanel('cutlist'));
$('btnSide').addEventListener('click', () => togglePanel('side'));
checkWidth();
applyPanels();
if (narrowMq.matches && !localStorage.getItem('ui.narrowHint')) {
  localStorage.setItem('ui.narrowHint', '1');
  setTimeout(() => toast('화면이 좁아서 ☰ 컷 목록과 ☷ 정보 칸은 그림 위에 떠서 열립니다. 그림 칸은 늘 넓게 쓰여요.', 6000), 1200);
}

const fingerIn = $<HTMLInputElement>('fingerDraw');
fingerIn.checked = localStorage.getItem('fingerDraw') === '1';
editor.fingerDraw = fingerIn.checked;
fingerIn.addEventListener('change', () => {
  editor.fingerDraw = fingerIn.checked;
  localStorage.setItem('fingerDraw', fingerIn.checked ? '1' : '0');
  updatePenInfo();
});
/* 터치 끄기 (툴바 🚫👆 · 입력 칸 체크) */
const touchOffIn = $<HTMLInputElement>('touchOff');
function setTouchOff(on: boolean, say = false) {
  editor.touchOff = on;
  touchOffIn.checked = on;
  $('btnTouchOff').classList.toggle('on', on);
  localStorage.setItem('touchOff', on ? '1' : '0');
  if (say) toast(on ? '🚫👆 터치 끔: 그림 칸은 펜(과 마우스)으로만 됩니다' : '👆 터치 켬: 손가락도 다시 됩니다', 2200);
}
setTouchOff(localStorage.getItem('touchOff') === '1');
touchOffIn.addEventListener('change', () => setTouchOff(touchOffIn.checked, true));
$('btnTouchOff').addEventListener('click', () => setTouchOff(!editor.touchOff, true));
$('rotInfo').addEventListener('click', () => editor.setRotation(0));
{
  const rg = $<HTMLInputElement>('rotGesture');
  rg.checked = editor.rotGesture;
  rg.addEventListener('change', () => { editor.rotGesture = rg.checked; localStorage.setItem('rotGesture', rg.checked ? '1' : '0'); });
}
function updatePenInfo() {
  $('penInfo').textContent = editor.penSeen
    ? (editor.fingerDraw ? 'S펜 감지됨. 손가락으로도 그립니다 (두 손가락은 이동·확대).' : 'S펜 감지됨. 손가락·손바닥은 화면 이동·확대만 합니다.')
    : 'S펜을 쓰면 손가락·손바닥은 자동으로 화면 이동만 합니다.';
}

/* ================= 프로젝트 이름 ================= */
const projName = $<HTMLInputElement>('projName');
function renderProjectHead() {
  projName.value = project.name;
  $('projVer').textContent = verTag(project.version);
  document.title = `${baseName(project)} - 콘티 편집기`;
}
projName.addEventListener('change', () => {
  project.name = projName.value.trim().replace(/[\\/:*?"<>|]/g, '_') || project.name;
  renderProjectHead();
  scheduleSave();
});

/* ================= 불러오기 ================= */
const dlgImport = $<HTMLDialogElement>('dlgImport');
$('btnImport').addEventListener('click', () => {
  $<HTMLInputElement>('impNew').checked = false;
  $('impNewWrap').hidden = !project.cuts.length;
  dlgImport.showModal();
});
/** "새 작업으로 불러오기"를 골랐으면 저장 여부를 묻고 빈 프로젝트로 바꾼다 */
async function startFreshIfAsked(): Promise<boolean> {
  if (!$<HTMLInputElement>('impNew').checked || !project.cuts.length) return true;
  if (!(await confirmLeave())) return false;
  await st.clearAutosave();
  await setProject(newProject());
  localStorage.removeItem('savedSig');
  return true;
}
$('impClose').addEventListener('click', () => dlgImport.close());
const impTarget = () => (document.querySelector('input[name="impTarget"]:checked') as HTMLInputElement).value as 'base' | 'ref';

$('impFolder').addEventListener('click', async () => {
  if (!st.hasFsAccess()) {
    toast('이 기기에서는 폴더를 직접 열 수 없어요. 이미지 파일을 여러 장 골라 주세요.');
    $('fileImages').click();
    return;
  }
  const dir = await st.pickDir('conti-import', 'read');
  if (!dir) return;
  dlgImport.close();
  await importMixed(await st.readDirFiles(dir));
});
$('impFiles').addEventListener('click', () => $('fileImages').click());
$<HTMLInputElement>('fileImages').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  dlgImport.close();
  await importMixed(files);
});
const isAud = (f: File) => f.type.startsWith('audio/') || /\.(mp3|wav|m4a|ogg|aac|flac)$/i.test(f.name);
const isVid = (f: File) => f.type.startsWith('video/') || /\.(mp4|mov|webm|m4v)$/i.test(f.name);
/** 그림·PDF·음성·생성 영상을 섞어 골라도 종류별로 나눠 넣는다 (그림 → 음성 → 영상 순서) */
async function importMixed(files: File[]) {
  const pdfs = files.filter(isPdf), auds = files.filter(isAud), vids = files.filter(isVid);
  const imgs = files.filter((f) => !isPdf(f) && !isAud(f) && !isVid(f) && (f.type.startsWith('image/') || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name)));
  if (imgs.length) {
    if (!(await startFreshIfAsked())) return;
    await guard('이미지 불러오는 중…', () => importFiles(imgs, impTarget()));
  }
  if (pdfs.length) {
    // 이 앱에서 내보낸 PDF = 리테이크, 아니면 쪽마다 새 컷으로 넣을지 묻는다
    const { pdfHasMap } = await import('./retake');
    const back: File[] = [], plain: File[] = [];
    for (const f of pdfs) ((await pdfHasMap(f).catch(() => false)) ? back : plain).push(f);
    if (back.length) await importRetake(back);
    if (plain.length) {
      if (confirm(`${plain.map((f) => f.name).join(', ')}

이 앱에서 내보낸 PDF가 아닙니다.
확인 = 쪽마다 새 컷 그림으로 넣기
취소 = 리테이크 표시로 지금 컷부터 얹기`)) await importPdfPages(plain);
      else await importRetake(plain);
    }
  }
  if (auds.length) await guard('음성 읽는 중…', () => importVoices(auds));
  if (vids.length) await guard('영상 읽는 중…', () => importTakes(vids));
}
$('impRetake').addEventListener('click', () => $('fileRetake').click());
$('impPdf').addEventListener('click', () => $('filePdf').click());
$<HTMLInputElement>('filePdf').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])].filter(isPdf);
  inp.value = '';
  if (!files.length) return;
  dlgImport.close();
  await importPdfPages(files);
});
/** 일반 PDF(다른 프로그램 콘티·스캔 등): 쪽 나누기 창에서 칸을 골라 컷마다 새 컷으로, 지금 컷 뒤에 차례로 */
async function importPdfPages(files: File[]) {
  if (!(await startFreshIfAsked())) return;
  let pages: SheetPage[] = [];
  await guard('PDF 여는 중…', async () => {
    const { pdfLoadPages } = await import('./retake');
    for (const f of files) pages.push(...(await pdfLoadPages(f, 3000, (m) => busy(true, `${f.name}: ${m}`))));
  });
  if (!pages.length) { toast('PDF에 쪽이 없습니다'); return; }
  sheet.pages = pages.map((pg) => ({ pg, boxes: [], on: [] }));
  sheet.name = files[0].name.replace(/\.pdf$/i, '');
  sheet.i = 0;
  sheetRecalc();
  dlgSheet.showModal();
  sheetDraw();
  pages = [];
}

/* ---- 📄 PDF 쪽 나누기 창 ---- */
const dlgSheet = $<HTMLDialogElement>('dlgSheet');
const shCv = $<HTMLCanvasElement>('shCanvas');
const sheet: { pages: { pg: SheetPage; boxes: Box[]; on: boolean[] }[]; i: number; name: string } = { pages: [], i: 0, name: '' };
function sheetRecalc() {
  const mode = $<HTMLSelectElement>('shMode').value;
  $('shGridOpts').hidden = mode !== 'grid';
  for (const p of sheet.pages) {
    const asp = p.pg.W / p.pg.H;
    if (mode === 'page') p.boxes = [{ x: 0, y: 0, w: 1, h: 1 }];
    else if (mode === 'grid') p.boxes = gridBoxes(Math.max(1, +$<HTMLInputElement>('shRows').value || 1), Math.max(1, +$<HTMLInputElement>('shCols').value || 1), (+$<HTMLInputElement>('shMargin').value || 0) / 100);
    else {
      p.boxes = detectBoxes(p.pg.small);
      if (!p.boxes.length) p.boxes = [{ x: 0, y: 0, w: 1, h: 1 }];
    }
    p.on = mode === 'auto' ? defaultOn(p.boxes, asp) : p.boxes.map(() => true);
  }
}
/** 이 쪽 앞까지 넣을 칸 수 (번호 매기기용) */
const sheetBefore = (i: number) => sheet.pages.slice(0, i).reduce((t, p) => t + p.on.filter(Boolean).length, 0);
function sheetDraw() {
  const p = sheet.pages[sheet.i];
  if (!p) return;
  const total = sheetBefore(sheet.pages.length);
  $('shPage').textContent = `${sheet.i + 1} / ${sheet.pages.length}쪽`;
  $('shTotal').textContent = `넣을 컷 ${total}개`;
  ($('shOk') as HTMLButtonElement).disabled = !total;
  ($('shPrev') as HTMLButtonElement).disabled = sheet.i === 0;
  ($('shNext') as HTMLButtonElement).disabled = sheet.i >= sheet.pages.length - 1;
  const src = p.pg.small;
  const maxW = Math.min(window.innerWidth * 0.86, 1000), maxH = window.innerHeight * 0.58;
  const k = Math.min(maxW / src.width, maxH / src.height);
  const dpr = window.devicePixelRatio || 1;
  shCv.style.width = Math.round(src.width * k) + 'px';
  shCv.style.height = Math.round(src.height * k) + 'px';
  shCv.width = Math.round(src.width * k * dpr);
  shCv.height = Math.round(src.height * k * dpr);
  const g = shCv.getContext('2d')!;
  g.drawImage(src, 0, 0, shCv.width, shCv.height);
  let n = sheetBefore(sheet.i);
  const W = shCv.width, H = shCv.height;
  p.boxes.forEach((b, j) => {
    const on = p.on[j];
    g.save();
    g.lineWidth = (on ? 3 : 2) * dpr;
    g.setLineDash(on ? [] : [6 * dpr, 4 * dpr]);
    g.strokeStyle = on ? '#ff8f00' : '#9e9e9e';
    g.fillStyle = on ? 'rgba(255,143,0,0.10)' : 'rgba(0,0,0,0.25)';
    g.fillRect(b.x * W, b.y * H, b.w * W, b.h * H);
    g.strokeRect(b.x * W, b.y * H, b.w * W, b.h * H);
    if (on) {
      n++;
      const t = String(n), fs = 15 * dpr;
      g.font = `bold ${fs}px sans-serif`;
      const tw = g.measureText(t).width + 10 * dpr;
      g.fillStyle = '#ff8f00';
      g.fillRect(b.x * W, b.y * H, tw, fs + 8 * dpr);
      g.fillStyle = '#fff';
      g.fillText(t, b.x * W + 5 * dpr, b.y * H + fs + 2 * dpr);
    }
    g.restore();
  });
}
shCv.addEventListener('click', (e) => {
  const p = sheet.pages[sheet.i];
  if (!p) return;
  const r = shCv.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  // 겹치면 작은 칸을 먼저
  let best = -1, ba = Infinity;
  p.boxes.forEach((b, j) => { if (x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h && b.w * b.h < ba) { ba = b.w * b.h; best = j; } });
  if (best < 0) return;
  p.on[best] = !p.on[best];
  sheetDraw();
});
$('shPrev').addEventListener('click', () => { if (sheet.i > 0) { sheet.i--; sheetDraw(); } });
$('shNext').addEventListener('click', () => { if (sheet.i < sheet.pages.length - 1) { sheet.i++; sheetDraw(); } });
for (const id of ['shMode', 'shRows', 'shCols', 'shMargin']) $(id).addEventListener('input', () => { sheetRecalc(); sheetDraw(); });
$('shAll').addEventListener('click', () => { const p = sheet.pages[sheet.i]; if (!p) return; const all = p.on.every(Boolean); p.on = p.on.map(() => !all); sheetDraw(); });
$('shCancel').addEventListener('click', () => { dlgSheet.close(); sheet.pages = []; });
$('shOk').addEventListener('click', async () => {
  const memo = $<HTMLInputElement>('shMemo').checked;
  dlgSheet.close();
  const pages = sheet.pages;
  sheet.pages = [];
  await guard('컷 만드는 중…', async () => {
    const b = psnap(true);
    if (!project.cuts.length && sheet.name) project.name = sheet.name.replace(/[\\/:*?"<>|\s]+/g, '_') || project.name;
    let at = project.cuts.findIndex((x) => x.id === project.currentCutId) + 1 || project.cuts.length;
    const made: Cut[] = [];
    let n = 0;
    const all = pages.reduce((t, p) => t + p.on.filter(Boolean).length, 0);
    for (const p of pages) {
      const sel = p.boxes.filter((_, j) => p.on[j]);
      if (!sel.length) continue;
      const bmp = await createImageBitmap(p.pg.blob);
      for (const bx of sel) {
        busy(true, `컷 만드는 중… ${++n}/${all}`);
        // 테두리 선이 들어가지 않게 조금 안쪽으로
        const full = bx.w >= 0.999 && bx.h >= 0.999;
        const ins = full ? 0 : Math.max(2, Math.round(Math.min(bx.w * p.pg.W, bx.h * p.pg.H) * 0.012));
        const sx = Math.round(bx.x * p.pg.W) + ins, sy = Math.round(bx.y * p.pg.H) + ins;
        const sw = Math.max(1, Math.round(bx.w * p.pg.W) - ins * 2), sh = Math.max(1, Math.round(bx.h * p.pg.H) - ins * 2);
        const k = Math.min(1, MAX_CUT / Math.max(sw, sh));
        const cv = document.createElement('canvas');
        cv.width = Math.round(sw * k);
        cv.height = Math.round(sh * k);
        const g = cv.getContext('2d')!;
        g.fillStyle = '#fff';
        g.fillRect(0, 0, cv.width, cv.height);
        g.drawImage(bmp, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
        const c = newCut(nextCutNo(project), cv.width, cv.height);
        c.base = await st.canvasToBlob(cv, 'image/jpeg', 0.92);
        c.baseName = `${sheet.name || 'PDF'} ${pages.indexOf(p) + 1}쪽 ${sel.indexOf(bx) + 1}번 칸`;
        if (memo) {
          const t = textFor(p, bx, sel);
          if (t) c.memo = `[PDF] ${t}`;
        }
        project.cuts.splice(at++, 0, c);
        made.push(c);
      }
      bmp.close();
    }
    if (!made.length) return;
    for (let i = 0; i < made.length; i++) { busy(true, `미리보기 만드는 중… ${i + 1}/${made.length}`); await makeThumb(made[i]); }
    afterOrder();
    precord(b, 'PDF 쪽 나누기');
    renderProjectHead();
    renderCuts();
    project.currentCutId = '';
    editor.cut = null;
    await selectCut(made[0].id);
    await saveNow();
    toast(`📄 PDF ${pages.length}쪽에서 컷 ${made.length}개를 만들었습니다 (지금 컷 뒤)` + (memo && made.some((c) => c.memo) ? ' · PDF 글자는 메모로' : ''), 5000);
  });
});
/** 칸 bx에 가장 가까운 PDF 글자들 (칸 안 또는 아래·옆) */
function textFor(p: { pg: SheetPage }, bx: Box, sel: Box[]): string {
  const dist = (t: { x: number; y: number; w: number; h: number }, b: Box) => {
    const cx = t.x + t.w / 2, cy = t.y + t.h / 2;
    const dx = Math.max(b.x - cx, 0, cx - (b.x + b.w)), dy = Math.max(b.y - cy, 0, cy - (b.y + b.h));
    return Math.hypot(dx, dy * 1.5);
  };
  const mine = p.pg.texts.filter((t) => {
    const d = dist(t, bx);
    return d < 0.2 && sel.every((o) => o === bx || dist(t, o) >= d);
  });
  mine.sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) * 0.5 ? a.x - b.x : a.y - b.y));
  let out = '', lastY = -1;
  for (const t of mine) {
    if (lastY >= 0) out += Math.abs(t.y - lastY) > t.h * 0.5 ? '\n' : ' ';
    out += t.s;
    lastY = t.y;
  }
  return out.trim();
}
$<HTMLInputElement>('fileRetake').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])].filter(isPdf);
  inp.value = '';
  if (!files.length) return;
  dlgImport.close();
  await importRetake(files);
});
const isPdf = (f: File) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

/** 리테이크 PDF: 컷마다 수정 표시만 레이어로 얹고, 표시가 있으면 상태를 '수정 필요'로 */
async function importRetake(files: File[]) {
  if (!project.cuts.length) { toast('먼저 콘티 작업을 열어 주세요. 리테이크 PDF는 지금 작업의 컷 위에 얹습니다.', 4000); return; }
  await guard('리테이크 PDF 읽는 중…', async () => {
    const { importRetakePdf, nextRound } = await import('./retake');
    const round = nextRound(project);
    const start = Math.max(0, project.cuts.findIndex((x) => x.id === project.currentCutId));
    const touched: Cut[] = [];
    let marked = 0, notes = 0, noMap = false;
    const missing: string[] = [];
    for (const f of files) {
      const r = await importRetakePdf(f, project, start, round, (s) => busy(true, s));
      for (const c of r.touched) if (!touched.includes(c)) touched.push(c);
      marked += r.marked; notes += r.notes; noMap ||= r.noMap; missing.push(...r.missing);
    }
    if (!touched.length) { toast('PDF에서 맞는 컷을 찾지 못했습니다' + (missing.length ? ` (${missing.slice(0, 5).join(', ')})` : '')); return; }
    renderCuts();
    project.currentCutId = '';
    editor.cut = null;
    const first = touched.find((c) => c.status === 'fix') || touched[0];
    await selectCut(first.id);
    await saveNow();
    toast(noMap
      ? `컷 번호 정보가 없는 PDF라 지금 컷부터 ${touched.length}컷에 쪽마다 차례로 얹었어요 (📄 레이어).`
      : `리테이크 R${round}: ${touched.length}컷에 얹음 · 표시 있는 컷 ${marked}개를 '수정 필요'로` + (notes ? ` · 댓글 ${notes}개를 메모로` : '') + (missing.length ? ` · 없는 컷 ${missing.length}개` : '') + '. 📄 레이어는 편집 화면에서만 보여요.', 6000);
  });
}
$('impProject').addEventListener('click', () => $('fileProject').click());
$<HTMLInputElement>('fileProject').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const f = inp.files?.[0];
  inp.value = '';
  if (!f) return;
  dlgImport.close();
  if (!(await confirmLeave())) return;
  await guard('프로젝트 여는 중…', async () => {
    const p = await st.projectFromFile(f);
    await setProject(p);
    for (const c of project.cuts) if (!c.thumbUrl) await makeThumb(c);
    renderCuts();
    await saveNow();
    await markSaved();
    toast(`${f.name} 을(를) 열었습니다 (${p.cuts.length}컷)`);
  });
});

/** 컷 긴 변 최대 크기 (휴대폰 사진 같은 큰 그림은 줄여서 컷을 만든다) */
const MAX_CUT = 2400;

async function importFiles(files: File[], target: 'base' | 'ref') {
  const { items, skipped } = pickLatest(files);
  if (!items.length) { toast('불러올 그림이 없습니다'); return; }
  if (!project.cuts.length) {
    const g = guessProjectName(files);
    if (g) project.name = g;
  }
  let created = 0, updated = 0;
  const touched: Cut[] = [];
  // 번호 없는 그림은 지금 컷 바로 뒤에 차례로 끼워 넣는다
  let looseAt = project.cuts.findIndex((x) => x.id === project.currentCutId) + 1 || project.cuts.length;
  for (let i = 0; i < items.length; i++) {
    busy(true, `불러오는 중… ${i + 1}/${items.length}`);
    const it = items[i];
    const blob = new Blob([await it.file.arrayBuffer()], { type: it.file.type || 'image/png' });
    const bmp = await createImageBitmap(blob);
    const no = it.no || nextCutNo(project);
    let c = project.cuts.find((x) => x.no === no);
    if (!c) {
      const k = Math.min(1, MAX_CUT / Math.max(bmp.width, bmp.height));
      c = newCut(no, Math.round(bmp.width * k), Math.round(bmp.height * k));
      const pos = project.cuts.findIndex((x) => cutOrder(x.no) > cutOrder(no));
      if (!it.no) project.cuts.splice(looseAt++, 0, c);
      else if (pos < 0) project.cuts.push(c);
      else {
        project.cuts.splice(pos, 0, c);
        if (pos < looseAt) looseAt++;
      }
      created++;
    } else updated++;
    if (target === 'base') {
      c.base = blob;
      c.baseName = it.file.name;
      if (!c.layers.some((l) => (l.kind === 'draw' && (l.blob || l.canvas)) || (l.kind === 'text' && l.items.length) || l.kind === 'image')) {
        const k = Math.min(1, MAX_CUT / Math.max(bmp.width, bmp.height));
        c.w = Math.round(bmp.width * k);
        c.h = Math.round(bmp.height * k);
      }
    } else {
      c.ref = blob;
      c.refName = it.file.name;
    }
    bmp.close();
    touched.push(c);
  }
  for (let i = 0; i < touched.length; i++) {
    busy(true, `미리보기 만드는 중… ${i + 1}/${touched.length}`);
    await makeThumb(touched[i]);
  }
  renderProjectHead();
  renderCuts();
  // 불러온 첫 컷으로 이동해서 바로 보이게 한다
  project.currentCutId = '';
  editor.cut = null;
  await selectCut(touched[0].id);
  await saveNow();
  toast(`${target === 'base' ? '원본' : '비교용'} ${items.length}장: 새 컷 ${created}, 갱신 ${updated}` + (skipped.length ? `, 건너뜀 ${skipped.length}` : ''), 4000);
}

/* ================= 이미지 넣기 · 붙여넣기 ================= */
const dlgPlace = $<HTMLDialogElement>('dlgPlace');
let pending: { blobs: Blob[]; names: string[] } | null = null;

function placeImages(blobs: Blob[], names: string[]) {
  if (!blobs.length) return;
  if (!current()) { pending = { blobs, names }; doPlace('newcut'); return; }
  pending = { blobs, names };
  const pv = $('placePreview');
  pv.innerHTML = '';
  for (const b of blobs.slice(0, 6)) {
    const im = document.createElement('img');
    im.src = URL.createObjectURL(b);
    im.onload = () => URL.revokeObjectURL(im.src);
    pv.appendChild(im);
  }
  $('placeInfo').textContent = blobs.length > 1 ? `${blobs.length}장` : names[0] || '';
  dlgPlace.showModal();
}
$('placeCancel').addEventListener('click', () => { pending = null; dlgPlace.close(); });
$('placeOnCut').addEventListener('click', () => doPlace('oncut'));
$('placeNewCut').addEventListener('click', () => doPlace('newcut'));

async function doPlace(where: 'oncut' | 'newcut') {
  const p = pending;
  pending = null;
  if (dlgPlace.open) dlgPlace.close();
  if (!p) return;
  await guard('이미지 넣는 중…', async () => {
    if (where === 'oncut') {
      for (let i = 0; i < p.blobs.length; i++) {
        const nm = (p.names[i] || '이미지').replace(/\.[^.]+$/, '').slice(0, 20);
        await editor.insertImage(p.blobs[i], nm);
      }
      setTool('select');
      toast('이미지를 올렸습니다. 끌어서 옮기고, 모서리로 크기, 위쪽 동그라미로 회전합니다.', 4000);
      return;
    }
    let at = project.cuts.findIndex((x) => x.id === project.currentCutId) + 1 || project.cuts.length;
    let last: Cut | null = null;
    for (let i = 0; i < p.blobs.length; i++) {
      const bm = await createImageBitmap(p.blobs[i]);
      const c = newCut(nextCutNo(project), bm.width, bm.height);
      bm.close();
      c.base = p.blobs[i];
      c.baseName = p.names[i] || '붙여넣기';
      project.cuts.splice(at++, 0, c);
      await makeThumb(c);
      last = c;
    }
    renderCuts();
    if (last) await selectCut(last.id);
    await saveNow();
    toast(`새 컷 ${p.blobs.length}개를 넣었습니다`);
  });
}

$('btnInsertImg').addEventListener('click', () => $('fileInsert').click());
$<HTMLInputElement>('fileInsert').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  const blobs = await Promise.all(files.map(async (f) => new Blob([await f.arrayBuffer()], { type: f.type || 'image/png' })));
  placeImages(blobs, files.map((f) => f.name));
});

$('btnPaste').addEventListener('click', async () => {
  if (!navigator.clipboard?.read) { toast('이 브라우저는 붙여넣기 버튼을 지원하지 않습니다. Ctrl+V를 써 보세요.'); return; }
  try {
    const items = await navigator.clipboard.read();
    const blobs: Blob[] = [];
    for (const it of items) {
      const type = it.types.find((t) => t.startsWith('image/'));
      if (type) blobs.push(await it.getType(type));
    }
    if (!blobs.length) { toast('클립보드에 이미지가 없습니다. 이미지를 "복사"한 뒤 눌러 주세요.'); return; }
    placeImages(blobs, blobs.map(() => '붙여넣기'));
  } catch (e) {
    console.error(e);
    toast('클립보드를 읽지 못했습니다. 브라우저가 묻는 "클립보드 허용"을 눌러 주세요.', 4000);
  }
});

window.addEventListener('paste', (e) => {
  if (typing()) return;
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'));
  if (!files.length) return;
  e.preventDefault();
  placeImages(files.map((f) => new Blob([f], { type: f.type })), files.map((f) => f.name || '붙여넣기'));
});

/* ================= 저장 ================= */
const writtenThisSession = new Set<string>();
async function saveProjectFile(bump: boolean): Promise<boolean> {
  if (!st.hasFsAccess()) {
    const ok = await guard('저장 중…', async () => {
      await saveNow();
      if (bump) { project.version++; renderProjectHead(); }
      const f = await st.projectToFile(project);
      st.download(f, `${baseName(project)}.ddsb`);
      await markSaved();
      return true;
    });
    if (ok) toast(`${baseName(project)}.ddsb 을(를) 내려받았습니다 (다운로드 폴더)`);
    return !!ok;
  }
  const dir = await st.getSaveDir(true);
  if (!dir) return false;
  return !!(await guard('저장 중…', async () => {
    const names = await st.listNames(dir);
    const re = new RegExp('^' + project.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '_V(\\d+)\\.ddsb$', 'i');
    const maxV = names.reduce((m, n) => { const r = n.match(re); return r ? Math.max(m, +r[1]) : m; }, 0);
    if (bump) project.version = Math.max(project.version, maxV) + 1;
    let name = `${baseName(project)}.ddsb`;
    if (!bump && names.includes(name) && !writtenThisSession.has(name)) {
      busy(false);
      const ok = confirm(`${name} 파일이 이미 있습니다.\n[확인] 덮어쓰기\n[취소] 새 버전 ${verTag(Math.max(project.version, maxV) + 1)} 으로 저장`);
      busy(true, '저장 중…');
      if (!ok) {
        project.version = Math.max(project.version, maxV) + 1;
        name = `${baseName(project)}.ddsb`;
      }
    }
    const blob = await st.projectToFile(project);
    await st.writeFile(dir, name, blob);
    writtenThisSession.add(name);
    renderProjectHead();
    await saveNow();
    await markSaved();
    toast(`저장했습니다: ${dir.name}\\${name}`);
    return true;
  }));
}
$('btnSave').addEventListener('click', () => saveProjectFile(false));

/* ================= 내보내기 ================= */
const dlgExport = $<HTMLDialogElement>('dlgExport');
let prepared: { key: string; files: File[] } | null = null;
$('btnExport').addEventListener('click', () => {
  editor.commitTextEdit();
  $('expModCount').textContent = String(project.cuts.filter((c) => c.modified).length);
  $('expStatus').textContent = '';
  $('expBg').textContent = exportBg() === 'ref'
    ? '배경: 3D 이미지 (지금 3D 보기라서). 3D가 없는 컷은 콘티로 나갑니다.'
    : '배경: 콘티 그림 (3D 보기에서 내보내면 3D 위에 그려 나갑니다)';
  prepared = null;
  renderVidOpts();
  dlgExport.showModal();
});
$('expClose').addEventListener('click', () => dlgExport.close());
const radio = (n: string) => (document.querySelector(`input[name="${n}"]:checked`) as HTMLInputElement).value;
function scopeCuts(): Cut[] {
  const s = radio('expScope');
  if (s === 'current') return current() ? [current()!] : [];
  if (s === 'modified') return project.cuts.filter((c) => c.modified);
  return project.cuts;
}
const exportBg = (): Bg => (editor.compare === '3d' ? 'ref' : 'base');
function vidSize(): [number, number] {
  const v = $<HTMLSelectElement>('vidSize').value;
  const even = (n: number) => Math.max(16, Math.min(3840, Math.round(n / 2) * 2));
  if (v === 'custom') return [even(+$<HTMLInputElement>('vidW').value || 1280), even(+$<HTMLInputElement>('vidH').value || 720)];
  const [w, h] = v.split('x').map(Number);
  return [w, h];
}
function vidKey() { return [vidSize().join('x'), $<HTMLSelectElement>('vidMode').value, ...['vidSubs', 'vidLabel', 'vidSound'].map((id) => $<HTMLInputElement>(id).checked)].join(','); }
{
  const m = $<HTMLSelectElement>('vidMode');
  m.value = localStorage.getItem('vidMode') || 'review';
  m.addEventListener('change', () => { localStorage.setItem('vidMode', m.value); prepared = null; $('expStatus').textContent = ''; });
}
function renderVidOpts() {
  const mp4 = radio('expFmt') === 'mp4';
  $('vidOpts').hidden = !mp4;
  $('expNotesWrap').hidden = mp4 || ['report', 'aipack', 'ddsb', 'pdftable', 'resolve'].includes(radio('expFmt'));
  $('resolveOpts').hidden = radio('expFmt') !== 'resolve';
  $('vidCustom').hidden = $<HTMLSelectElement>('vidSize').value !== 'custom';
  if (!mp4) return;
  const cuts = scopeCuts();
  const sec = cuts.length === project.cuts.length ? tlEnd() - tlIn() : cuts.reduce((t, c) => t + durOf(c), 0); // 모든 컷이면 인~아웃 구간
  const snd = cuts.filter((c) => c.sound).length;
  const mode = $<HTMLSelectElement>('vidMode').value;
  const [vw, vh] = vidSize();
  const modeInfo = mode === 'old' ? '' : mode === 'ai'
    ? '🤖 그림에 글자를 하나도 넣지 않고, 샷 목록(CSV)·샷 번호 자막·대사 자막(SRT)을 함께 저장합니다. '
    : `🔎 검토용은 그림 아래에 띠가 붙어 ${vw}×${vh + bandH(vh)} 크기가 됩니다${mode === 'both' ? ' · AI용 영상과 파일도 함께 만듭니다(시간 두 배)' : ''}. `;
  $('vidInfo').textContent = canEncodeVideo()
    ? modeInfo + `${cuts.length}컷 · ${fmtTime(sec, fpsOf())} · ${fpsOf()}fps · 소리 있는 컷 ${snd}개${project.bgm ? (cuts.length === project.cuts.length ? ' · 전체 음악 포함' : ' · 전체 음악은 "모든 컷"일 때만 들어갑니다') : ''}. 긴 영상은 만드는 데 몇 분 걸릴 수 있어요.`
    : '이 브라우저는 영상 만들기를 지원하지 않습니다. 크롬 최신판을 써 주세요.';
}
document.querySelectorAll('#dlgExport input, #dlgExport select').forEach((i) => i.addEventListener('change', renderVidOpts));
$<HTMLInputElement>('resolveDir').value = localStorage.getItem('resolveDir') || '';
function expKey() { return [$<HTMLInputElement>('resolveDir').value, radio('expScope'), radio('expFmt'), $<HTMLInputElement>('expNotes').checked, project.version, exportBg(), vidKey()].join('|'); }
document.querySelectorAll('#dlgExport input').forEach((i) => i.addEventListener('change', () => { prepared = null; $('expStatus').textContent = ''; }));

async function buildExport(): Promise<File[] | null> {
  syncTakes();
  const cuts = scopeCuts();
  const fmt = radio('expFmt');
  const notes = $<HTMLInputElement>('expNotes').checked;
  if (fmt === 'ddsb') {
    const b = await st.projectToFile(project);
    return [new File([b], `${baseName(project)}.ddsb`, { type: 'application/zip' })];
  }
  if (!cuts.length) { toast('내보낼 컷이 없습니다'); return null; }
  const prog = (i: number) => busy(true, `만드는 중… ${Math.min(i + 1, cuts.length)}/${cuts.length}`);
  if (fmt === 'mp4') {
    const [w, h] = vidSize();
    const mode = $<HTMLSelectElement>('vidMode').value;
    const opts: Parameters<typeof exportVideo>[1] = {
      w, h, fps: fpsOf(), bg: exportBg(),
      subs: $<HTMLInputElement>('vidSubs').checked, label: $<HTMLInputElement>('vidLabel').checked, sound: $<HTMLInputElement>('vidSound').checked && !project.mute?.snd,
      // 전체 음악은 모든 컷을 내보낼 때만 깐다 (일부만 내보내면 박자가 어긋나서)
      bgm: $<HTMLInputElement>('vidSound').checked && !project.mute?.bgm && cuts.length === project.cuts.length ? project.bgm : null, bgmVol: project.bgmVol,
      clips: $<HTMLInputElement>('vidSound').checked && cuts.length === project.cuts.length ? [
        ...(project.clips || []).filter((k) => !project.mute?.tr?.[k.track]),
        // 겹친 동영상의 소리도 함께
        ...(project.vclips || []).filter((k) => k.audio && !project.mute?.vtr?.[k.track]).map((k) => ({ id: k.id, blob: k.blob, name: k.name, start: k.start, track: -1, offset: k.offset, len: k.len, vol: k.vol })),
      ] : [],
      vclips: cuts.length === project.cuts.length ? (project.vclips || []).filter((k) => !project.mute?.vtr?.[k.track]) : [],
      // 모든 컷을 내보낼 때는 타임라인 '전체 길이'까지 (그림 뒤 사운드·영상 포함)
      endSec: cuts.length === project.cuts.length ? tlEnd() : undefined,
      startSec: cuts.length === project.cuts.length ? tlIn() : undefined,
    };
    const name = baseName(project);
    if (mode === 'old') {
      const blob = await exportVideo(cuts, opts, (m) => busy(true, m));
      return [new File([blob], `${name}_${w}x${h}.mp4`, { type: 'video/mp4' })];
    }
    const files: File[] = [];
    if (mode === 'review' || mode === 'both') {
      const blob = await exportVideo(cuts, { ...opts, band: true }, (m) => busy(true, (mode === 'both' ? '[1/2 검토용] ' : '') + m));
      files.push(new File([blob], `${name}_검토용_${w}x${h + bandH(h)}.mp4`, { type: 'video/mp4' }));
    }
    if (mode === 'ai' || mode === 'both') {
      // AI용: 그림 위에 글자 없이. 샷 정보는 따로 파일로
      const blob = await exportVideo(cuts, { ...opts, label: false, subs: false, band: false }, (m) => busy(true, (mode === 'both' ? '[2/2 AI용] ' : '') + m));
      files.push(new File([blob], `${name}_AI용_${w}x${h}.mp4`, { type: 'video/mp4' }));
      files.push(...shotListFiles(cuts, fpsOf(), name));
    }
    return files;
  }
  if (fmt === 'png') return exportPngs(project, cuts, notes, prog, exportBg());
  if (fmt === 'report') return [await exportRetakeReport(project, cuts, prog, exportBg())];
  if (fmt === 'aipack') return exportAiPack(project, cuts, fpsOf(), prog, exportBg());
  if (fmt === 'resolve') {
    const dir = $<HTMLInputElement>('resolveDir').value.trim();
    localStorage.setItem('resolveDir', dir);
    const { exportResolve } = await import('./resolve');
    return exportResolve(project, { fps: fpsOf(), bg: exportBg(), dir, progress: (m) => busy(true, m), dur: async (b, k) => clipDur.get(b) || (k === 'v' ? (await videoInfo(b)).dur : await audioDuration(b)) });
  }
  if (fmt === 'pdftable') return [await exportPdfTable(project, cuts, prog, exportBg())];
  return [await exportPdf(project, cuts, fmt === 'pdf6' ? 6 : 1, notes, prog, exportBg())];
}

$('expShare').addEventListener('click', async () => {
  const key = expKey();
  if (prepared && prepared.key === key) { await doShare(prepared.files); return; }
  const files = await guard('만드는 중…', buildExport);
  if (!files) return;
  prepared = { key, files };
  await doShare(files);
});
async function doShare(files: File[]) {
  if (!st.canShareFiles(files)) {
    $('expStatus').textContent = '이 기기·형식은 바로 공유가 안 됩니다. "파일로 저장"을 써 주세요.';
    return;
  }
  try {
    await navigator.share({ files, title: baseName(project) });
    $('expStatus').textContent = `공유했습니다 (${files.length}개 파일)`;
  } catch (e) {
    const n = (e as Error).name;
    if (n === 'AbortError') $('expStatus').textContent = '공유를 취소했습니다.';
    else $('expStatus').textContent = `준비가 끝났습니다. 📲 공유를 한 번 더 눌러 주세요. (${files.length}개 파일)`;
  }
}
$('expSave').addEventListener('click', async () => {
  const key = expKey();
  const files = prepared && prepared.key === key ? prepared.files : await guard('만드는 중…', buildExport);
  if (!files) return;
  prepared = { key, files };
  if (st.hasFsAccess()) {
    const dir = await st.pickDir('conti-export', 'readwrite');
    if (!dir) return;
    await guard('저장 중…', async () => {
      let skippedExisting = 0;
      for (const f of files) {
        if (await st.fileExists(dir, f.name)) {
          if (!confirm(`${f.name} 이(가) 이미 있습니다. 덮어쓸까요?`)) { skippedExisting++; continue; }
        }
        await st.writeFile(dir, f.name, f);
      }
      $('expStatus').textContent = `${dir.name} 폴더에 ${files.length - skippedExisting}개 저장했습니다.`;
    });
  } else {
    for (const f of files) st.download(f, f.name);
    $('expStatus').textContent = `${files.length}개 파일을 내려받았습니다 (다운로드 폴더).`;
  }
});
$('expCopy').addEventListener('click', async () => {
  const txt = notesText(project, scopeCuts());
  try {
    await navigator.clipboard.writeText(txt);
    $('expStatus').textContent = '메모 글을 복사했습니다. 채팅창에 붙여 넣으세요.';
  } catch {
    $('expStatus').textContent = '복사가 막혔습니다.';
  }
});

/* ================= 더 보기 ================= */
const dlgMenu = $<HTMLDialogElement>('dlgMenu');
$('btnMenu').addEventListener('click', () => {
  $('mnInfo').textContent = `${baseName(project)} · ${project.cuts.length}컷 · 고친 컷 ${project.cuts.filter((c) => c.modified).length}개`;
  ($('mnSaveFolder') as HTMLButtonElement).hidden = !st.hasFsAccess();
  renderBkDirBtn();
  dlgMenu.showModal();
});
$('mnClose').addEventListener('click', () => dlgMenu.close());
$('mnSaveNew').addEventListener('click', () => { dlgMenu.close(); saveProjectFile(true); });
$('mnSaveFolder').addEventListener('click', async () => {
  dlgMenu.close();
  const d = await st.setSaveDir();
  if (d) toast(`저장 폴더: ${d.name}`);
});
$('mnClearMarks').addEventListener('click', () => {
  if (!confirm('모든 컷의 "수정" 표시를 지울까요? (그림·메모는 그대로)')) return;
  for (const c of project.cuts) c.modified = false;
  dlgMenu.close();
  renderCuts();
  fillCutInfo();
  scheduleSave();
});
/* ---- 새로 만들기 (빈 장면) ---- */
const dlgNew = $<HTMLDialogElement>('dlgNew');
async function openNew() {
  dlgMenu.close();
  const has = project.cuts.length > 0;
  $<HTMLInputElement>('newName').value = has ? 'NEW_STB' : project.name;
  dlgNew.showModal();
}
async function doNew() {
  const name = $<HTMLInputElement>('newName').value.trim().replace(/[\\/:*?"<>|\s]+/g, '_') || 'CONTI_STB';
  const [w, h] = radio('newSize').split('x').map(Number);
  const n = Math.max(1, Math.min(200, Math.round(+$<HTMLInputElement>('newCount').value || 1)));
  dlgNew.close();
  if (!(await confirmLeave())) return;
  await st.clearAutosave();
  const p = newBlankProject(name, w, h, n);
  for (const c of p.cuts) await makeThumb(c);
  await setProject(p);
  await saveNow();
  await markSaved();
  toast(`새로 만들었습니다: ${name} (${n}컷, ${w}×${h})`);
}
$('mnNew').addEventListener('click', openNew);
$('btnNew').addEventListener('click', openNew);
$('emptyNew').addEventListener('click', openNew);
$('emptyImport').addEventListener('click', () => $('btnImport').click());
$('newCancel').addEventListener('click', () => dlgNew.close());
$('newGo').addEventListener('click', () => doNew());
$('mnFit').addEventListener('click', () => { dlgMenu.close(); editor.fit(); });
/* ---- 전체 화면 (주소창·즐겨찾기 줄 숨기기) ---- */
{
  const b = $('btnFull');
  const root = document.documentElement as HTMLElement & { webkitRequestFullscreen?: () => void };
  const doc = document as Document & { webkitFullscreenElement?: Element; webkitExitFullscreen?: () => void };
  const isFull = () => !!(document.fullscreenElement || doc.webkitFullscreenElement);
  if (!root.requestFullscreen && !root.webkitRequestFullscreen) b.hidden = true;
  const show = () => { b.classList.toggle('on', isFull()); b.title = isFull() ? '전체 화면 끝내기 (주소창 다시 보이기)' : '전체 화면: 주소창·즐겨찾기 줄 숨기기 (한 번 더 누르면 돌아옴)'; };
  b.addEventListener('click', async () => {
    try {
      if (isFull()) { if (document.exitFullscreen) await document.exitFullscreen(); else doc.webkitExitFullscreen?.(); }
      else if (root.requestFullscreen) await root.requestFullscreen({ navigationUI: 'hide' });
      else root.webkitRequestFullscreen?.();
    } catch { toast('이 브라우저에서는 전체 화면을 열 수 없습니다', 2000); }
  });
  document.addEventListener('fullscreenchange', () => { show(); requestAnimationFrame(() => editor.fit()); });
  document.addEventListener('webkitfullscreenchange', show);
  show();
}
/* ---- 화면 크기 (기기마다) ---- */
{
  const sel = $<HTMLSelectElement>('mnScale');
  sel.innerHTML = UI_SCALES.map((p) => `<option value="${p}">${p}%</option>`).join('');
  const show = () => { sel.value = String(Math.round(uiScale() * 100)); if (!sel.value) sel.value = '100'; };
  show();
  sel.addEventListener('change', () => { setUiScale(+sel.value); afterScale(); });
  // Ctrl+Alt+= / Ctrl+Alt+- / Ctrl+Alt+0
  window.addEventListener('keydown', (e) => {
    if (!(e.ctrlKey && e.altKey) || e.metaKey) return;
    const cur = Math.round(uiScale() * 100);
    let to = 0;
    if (e.code === 'Equal' || e.code === 'NumpadAdd') to = UI_SCALES.find((p) => p > cur) ?? cur;
    else if (e.code === 'Minus' || e.code === 'NumpadSubtract') to = [...UI_SCALES].reverse().find((p) => p < cur) ?? cur;
    else if (e.code === 'Digit0' || e.code === 'Numpad0') to = 100;
    if (!to) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (to !== cur) { setUiScale(to); afterScale(); }
    show();
  }, true);
  function afterScale() {
    toast(`화면 크기 ${Math.round(uiScale() * 100)}% (이 기기에만 · Ctrl+Alt+= / − / 0)`, 1800);
    requestAnimationFrame(() => { editor.fit(); if (!tl.hidden) { audioKey = ''; renderTimeline(); } });
  }
}

/* ================= 단축키 ================= */
const typing = () => {
  const a = document.activeElement as HTMLElement | null;
  return !!a && (a.isContentEditable || a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'color'].includes((a as HTMLInputElement).type)));
};
window.addEventListener('keydown', (e) => {
  if (!$('player').hidden) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); saveProjectFile(false); return; }
  if (typing()) { if (e.key === 'Escape') editor.commitTextEdit(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); if (e.shiftKey) doRedo(); else doUndo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); doRedo(); return; }
  // , . = 고른 클립 1프레임 · Shift(< >) = 설정한 프레임만큼 옮기기
  const nd = e.code === 'Comma' || e.key === ',' || e.key === '<' ? -1 : e.code === 'Period' || e.key === '.' || e.key === '>' ? 1 : 0;
  if (nd && !tl.hidden && !e.ctrlKey && !e.metaKey && !e.altKey) { e.preventDefault(); nudgeSel(nd, e.shiftKey); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  // 타임라인이 열려 있으면 I·O = 인·아웃 (Shift = 지우기). 스포이드는 버튼으로
  if ((k === 'i' || k === 'o') && !tl.hidden) { e.preventDefault(); setInOut(k === 'i' ? 'in' : 'out', e.shiftKey ? null : tlp.t); return; }
  if (k === 'p' || k === 'b') setTool('pen');
  else if (k === 'e') setTool('eraser');
  else if (k === 't') setTool('text');
  else if (k === 'h') setTool('hand');
  else if (k === 'v') setTool('select');
  else if (k === 'i') setTool('picker');
  else if (k === 'g') setTool('fill');
  else if (k === 'u') setTool('shape');
  else if (k === 'l') setTool('lasso');
  else if (k === 'c') setTool(editor.tool === 'camera' ? lastTool : 'camera');
  else if (k === 'm') toggleFlip();
  else if (k === 'd') overlay.toggle();
  else if (k === 'k') $('keyAdd').click();
  else if (k === 's') keyAtHead();
  else if (k === 'x' && !tl.hidden) splitAtHead();
  else if (k === 'enter' && editor.float) editor.lassoCommit();
  else if (k === 'escape' && editor.float) editor.lassoCancel();
  else if (k === 'enter') $('btnPlay').click();
  else if (k === '0') editor.fit();
  else if (k === ' ' && !tl.hidden) { e.preventDefault(); $('tlPlay').click(); }
  else if (k === 'escape' && tlp.shown) tlExit(true);
  else if (k === ' ') { editor.spaceDown = true; e.preventDefault(); }
  else if ((k === 'delete' || k === 'backspace') && msel.size && !tl.hidden && !editor.selText) deleteSelection();
  else if ((k === 'delete' || k === 'backspace') && selClip && !tl.hidden && !editor.selText) deleteClip(selClip);
  else if (k === 'delete' || k === 'backspace') editor.deleteSelectedText();
  else if (k === '[' || k === ']') { sizeIn.value = String(+sizeIn.value + (k === ']' ? 2 : -2)); sizeIn.dispatchEvent(new Event('input')); }
  else if ((k === 'arrowup' || k === 'arrowdown') && !tl.hidden) { e.preventDefault(); jumpEdge(k === 'arrowup' ? -1 : 1); }
  else if ((k === 'home' || k === 'end') && !tl.hidden) { e.preventDefault(); $(k === 'home' ? 'tlStart' : 'tlEndBtn').click(); }
  else if ((k === 'arrowleft' || k === 'arrowright') && !tl.hidden) { e.preventDefault(); stepHead(k === 'arrowleft' ? -1 : 1, e.shiftKey); }
  else if (k === 'arrowdown' || k === 'arrowup' || k === 'pagedown' || k === 'pageup') {
    e.preventDefault();
    const i = project.cuts.findIndex((c) => c.id === project.currentCutId);
    const n = project.cuts[i + (k === 'arrowdown' || k === 'pagedown' ? 1 : -1)];
    if (n) selectCut(n.id);
  }
});
window.addEventListener('keyup', (e) => { if (e.key === ' ') editor.spaceDown = false; });

/* ================= 시작 ================= */
async function setProject(p: Project) {
  for (const c of project.cuts) if (c.thumbUrl && !p.cuts.includes(c)) URL.revokeObjectURL(c.thumbUrl);
  project = p;
  relabel(p);
  pUndo = [];
  pRedo = [];
  pPending = null;
  editor.setProject(p);
  renderProjectHead();
  renderBgm();
  renderCuts();
  fillCutInfo();
  docsWin.reload();
  const first = current() || p.cuts[0];
  project.currentCutId = '';
  if (first) await selectCut(first.id);
  else { await editor.showCut(null); renderLayers(); }
}

async function start() {
  try {
    const s = JSON.parse(localStorage.getItem('sizes') || 'null');
    if (s) { editor.sizes.pen = s.pen || 6; editor.sizes.eraser = s.eraser || 30; editor.textSize = s.text || 48; }
  } catch { /* 무시 */ }
  setColor(localStorage.getItem('color') || '#e53935');
  setTool('pen');
  updatePenInfo();
  if (window.innerWidth < 900) $('side').classList.add('closed');
  let p: Project | null = null;
  try { p = await st.loadAutosave(); } catch (e) { console.error(e); toast('이전 작업을 불러오지 못했습니다'); }
  await setProject(p || newProject());
  if (localStorage.getItem('timeline') === '1') setTimeline(true);
  st.flushProject(project).then(() => { lastBackupSig = projectSig(project); });
  updateUndoBtns();
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !import.meta.env.DEV) {
    navigator.serviceWorker.register('./sw.js').catch(console.error);
  }
}
start();

/* ================= 레이아웃 크기 (칸 경계를 끌어서) ================= */
function setupSplit(bar: HTMLElement, target: HTMLElement, key: string, axis: 'x' | 'y', sign: 1 | -1, min: number, max: () => number) {
  const apply = (v: number | null) => {
    if (axis === 'x') { target.style.width = v == null ? '' : v + 'px'; }
    else { target.style.height = v == null ? '' : v + 'px'; target.style.maxHeight = v == null ? '' : 'none'; }
  };
  const saved = localStorage.getItem(key);
  if (saved) apply(Math.max(min, Math.min(max(), +saved)));
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { bar.setPointerCapture(e.pointerId); } catch { /* 합성 이벤트 */ }
    bar.classList.add('on');
    const r = target.getBoundingClientRect();
    const v0 = axis === 'x' ? r.width : r.height, p0 = axis === 'x' ? e.clientX : e.clientY;
    const mv = (ev: PointerEvent) => {
      const v = Math.round(Math.max(min, Math.min(max(), v0 + sign * ((axis === 'x' ? ev.clientX : ev.clientY) - p0))));
      apply(v);
      localStorage.setItem(key, String(v));
    };
    const up = () => { bar.classList.remove('on'); bar.removeEventListener('pointermove', mv); bar.removeEventListener('pointerup', up); bar.removeEventListener('pointercancel', up); };
    bar.addEventListener('pointermove', mv);
    bar.addEventListener('pointerup', up);
    bar.addEventListener('pointercancel', up);
  });
  bar.addEventListener('dblclick', () => { localStorage.removeItem(key); apply(null); toast('칸 크기를 처음대로 돌렸습니다', 1200); });
}
setupSplit($('splitL'), $('cutlist'), 'lay.cutlist', 'x', 1, 90, () => window.innerWidth * 0.45);
setupSplit($('splitR'), $('side'), 'lay.side', 'x', -1, 200, () => window.innerWidth * 0.5);
// 탭(좁은 화면)에서는 칸이 그림 위에 뜨므로 칸 왼쪽 끝 손잡이로
setupSplit($('sideGrip'), $('side'), 'lay.side', 'x', -1, 220, () => window.innerWidth * (document.body.classList.contains('narrow') ? 0.92 : 0.5));
/* 대사·메모 칸 높이 (아래 손잡이를 끌어서) */
document.querySelectorAll<HTMLElement>('.fgrip').forEach((g) => {
  const box = $(g.dataset.for!);
  const key = 'fh.' + g.dataset.for;
  const sv = +(localStorage.getItem(key) || 0);
  if (sv) box.style.height = sv + 'px';
  g.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    try { g.setPointerCapture(e.pointerId); } catch { /* 합성 */ }
    g.classList.add('on');
    const h0 = box.getBoundingClientRect().height, y0 = e.clientY;
    const mv = (ev: PointerEvent) => { const h = Math.round(Math.max(40, Math.min(window.innerHeight * 0.85, h0 + ev.clientY - y0))); box.style.height = h + 'px'; localStorage.setItem(key, String(h)); };
    const up = () => { g.classList.remove('on'); g.removeEventListener('pointermove', mv); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up); };
    g.addEventListener('pointermove', mv);
    g.addEventListener('pointerup', up);
    g.addEventListener('pointercancel', up);
  });
  g.addEventListener('dblclick', () => { localStorage.removeItem(key); box.style.height = ''; });
});
$('btnDocs').addEventListener('click', () => docsWin.toggle());
new MutationObserver(() => $('btnDocs').classList.toggle('on', !docsWin.win.hidden)).observe(docsWin.win, { attributes: true, attributeFilter: ['hidden'] });
$('ovlDiaGo').addEventListener('click', () => overlay.focus('d'));
$('ovlMemoGo').addEventListener('click', () => overlay.focus('m'));
setupSplit($('splitT'), tl, 'lay.timeline', 'y', -1, 90, () => window.innerHeight * 0.8);
setupSplit($('splitTL'), document.querySelector<HTMLElement>('.tllabels')!, 'lay.tllabels', 'x', 1, 70, () => Math.min(520, window.innerWidth * 0.5));

/* ================= 타임라인 편집 켬/끔 · 상자 선택 ================= */
function setupToggle(id: string, get: () => boolean, set: (v: boolean) => void, key: string, on: string, off: string) {
  const b = $(id);
  b.classList.toggle('on', get());
  b.addEventListener('click', () => {
    set(!get());
    if (key) localStorage.setItem(key, get() ? '1' : '0');
    b.classList.toggle('on', get());
    toast(get() ? on : off, 1600);
  });
}
setupToggle('tlRipple', () => rippleOn, (v) => { rippleOn = v; }, 'tlRipple', '🔗 뒤 밀기 켬: 끌어 놓으면 같은 트랙 뒤 클립이 밀립니다', '뒤 밀기 끔: 같은 트랙에서도 겹쳐 놓을 수 있습니다');
setupToggle('tlFollow', () => followOn, (v) => { followOn = v; }, 'tlFollow', '📎 클립 따라오기 켬: 컷 길이·순서가 바뀌면 그 컷의 영상·사운드가 함께 움직입니다', '클립 따라오기 끔: 영상·사운드는 제자리에 있습니다');
setupToggle('tlAutoNum', () => autoNum, (v) => { autoNum = v; }, 'tlAutoNum', '🔢 번호 자동 켬: 순서가 바뀌면 샷 번호를 다시 매깁니다', '번호 자동 끔');
setupToggle('tlMagnet', () => magnetOn, (v) => { magnetOn = v; }, 'tlMagnet', '🧲 자석 켬: 컷 경계·재생 막대·클립 끝에 붙습니다', '자석 끔: 프레임 단위로만 움직입니다');
setupToggle('tlMulti', () => multiMode, (v) => { multiMode = v; if (!v) { msel.clear(); paintSel(); } }, '', '☑ 여러 개 고르기: 누르는 것마다 더하거나 뺍니다', '여러 개 고르기 끔');
$('tlCutBtn').addEventListener('click', () => splitAtHead());
// 빈 곳을 끌어 상자로 여러 개 고르기 (PC)
{
  const inner = $('tlInner');
  let m0: { x: number; y: number } | null = null;
  let box: HTMLElement | null = null;
  let ipan: ((ev: PointerEvent) => void) | null = null;
  inner.addEventListener('pointerdown', (e) => {
    const t = e.target as HTMLElement;
    if (e.button !== 0 || t.closest('.tlb,.tlclip,.tlshot,#tlRuler,.kmk,.cmk,button,input')) return;
    if (e.pointerType === 'touch') { ipan = tlPanStart(e); try { inner.setPointerCapture(e.pointerId); } catch { /* 무시 */ } return; }
    if (!addKey(e) && msel.size) { msel.clear(); paintSel(); }
    m0 = { x: e.clientX, y: e.clientY };
    box = document.createElement('div');
    box.className = 'marq';
    inner.appendChild(box);
    try { inner.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
  });
  inner.addEventListener('pointermove', (e) => {
    if (ipan) { ipan(e); return; }
    if (!m0 || !box) return;
    const r = inner.getBoundingClientRect();
    box.style.left = Math.min(m0.x, e.clientX) - r.left + 'px';
    box.style.top = Math.min(m0.y, e.clientY) - r.top + 'px';
    box.style.width = Math.abs(e.clientX - m0.x) + 'px';
    box.style.height = Math.abs(e.clientY - m0.y) + 'px';
  });
  const up = () => {
    ipan = null;
    if (!m0 || !box) return;
    const r = box.getBoundingClientRect();
    box.remove();
    box = null;
    m0 = null;
    if (r.width < 4 && r.height < 4) return;
    const hit = (q: DOMRect) => q.right > r.left && q.left < r.right && q.bottom > r.top && q.top < r.bottom;
    for (const t of tlBlocks) if (hit(t.el.getBoundingClientRect())) msel.add('c:' + t.c.id);
    document.querySelectorAll<HTMLElement>('.tlclip.fx, .tlclip.vid').forEach((x) => { if (x.dataset.id && hit(x.getBoundingClientRect())) msel.add('k:' + x.dataset.id); });
    paintSel();
  };
  inner.addEventListener('pointerup', up);
  inner.addEventListener('pointercancel', up);
}


/* ================= 리테이크 기록 · 전후 비교 ================= */
function renderRetakeInfo(c: Cut | null) {
  const rs = c?.retakes || [];
  const page = c ? lastRetakePage(c) : null;
  $('rtBox').hidden = !rs.length && !page;
  if ($('rtBox').hidden) return;
  $('rtInfo').textContent = '리테이크 ' + (rs.length ? rs.map((r) => `R${r.r}${r.marked ? '●' : ''}`).join(' ') + ` · 최근 ${rs[rs.length - 1].date}` : '');
  ($('btnRtCmp') as HTMLButtonElement).disabled = !page;
}
const dlgRtCmp = $<HTMLDialogElement>('dlgRtCmp');
let rtcUrls: string[] = [];
function rtcFree() { rtcUrls.forEach((u) => URL.revokeObjectURL(u)); rtcUrls = []; }
async function rtcShow() {
  const c = current();
  if (!c) return;
  const pages = c.layers.filter((l): l is ImageLayer => l.kind === 'image' && !!l.note && (l.noteKind === 'page' || /칸/.test(l.name)));
  const sel = $<HTMLSelectElement>('rtcRound');
  const l = pages.find((x) => x.id === sel.value) || pages[pages.length - 1];
  if (!l) return;
  rtcFree();
  const a = URL.createObjectURL(l.blob);
  const b = URL.createObjectURL(await st.canvasToBlob(await compositeCut(c, 1600)));
  rtcUrls.push(a, b);
  $<HTMLImageElement>('rtcA').src = a;
  $<HTMLImageElement>('rtcB').src = b;
  $('rtcCapA').textContent = l.noteR ? `받은 칸 R${l.noteR}` : '받은 칸';
}
function rtcMode() {
  const wipe = radio('rtcMode') === 'wipe';
  $('rtcWrap').className = 'rtc ' + (wipe ? 'wipe' : 'side');
  $('rtcWipe').hidden = !wipe;
}
$('btnRtCmp').addEventListener('click', async () => {
  const c = current();
  if (!c) return;
  const pages = c.layers.filter((l): l is ImageLayer => l.kind === 'image' && !!l.note && (l.noteKind === 'page' || /칸/.test(l.name)));
  const sel = $<HTMLSelectElement>('rtcRound');
  sel.innerHTML = '';
  pages.forEach((l, i) => { const o = document.createElement('option'); o.value = l.id; o.textContent = l.noteR ? `R${l.noteR}` : `${i + 1}번째`; sel.appendChild(o); });
  sel.value = pages[pages.length - 1]?.id || '';
  sel.hidden = pages.length < 2;
  $('rtcTitle').textContent = `⇆ ${c.tag || c.no} 전·후 비교`;
  rtcMode();
  await rtcShow();
  dlgRtCmp.showModal();
});
$('rtcRound').addEventListener('change', () => rtcShow());
document.querySelectorAll('input[name="rtcMode"]').forEach((i) => i.addEventListener('change', rtcMode));
$('rtcWipe').addEventListener('input', (e) => $('rtcWrap').style.setProperty('--wipe', (e.target as HTMLInputElement).value + '%'));
$('rtcClose').addEventListener('click', () => dlgRtCmp.close());
dlgRtCmp.addEventListener('close', rtcFree);
$('rtcOk').addEventListener('click', () => {
  const c = current();
  if (!c) return;
  const b = psnap();
  c.status = 'ok';
  precord(b, '확정');
  dlgRtCmp.close();
  fillCutInfo();
  renderCuts();
  scheduleSave();
  toast(`${c.tag || c.no} 확정. 📄 리테이크 레이어는 레이어 목록에서 지울 수 있어요.`, 3000);
});

/* ================= 대본에서 대사 채우기 ================= */
const dlgScript = $<HTMLDialogElement>('dlgScript');
$('mnScript').addEventListener('click', () => { dlgMenu.close(); scPreview(); dlgScript.showModal(); });
$('scClose').addEventListener('click', () => dlgScript.close());
$('scFile').addEventListener('click', () => $('fileScript').click());
$<HTMLInputElement>('fileScript').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const f = inp.files?.[0];
  inp.value = '';
  if (!f) return;
  $<HTMLTextAreaElement>('scText').value = await f.text();
  scPreview();
});
$('scText').addEventListener('input', () => scPreview());
['scSpeaker', 'scDir', 'scOver'].forEach((id) => $(id).addEventListener('change', () => scPreview()));

/** 대본 줄을 컷에 나눠 놓는다: 컷마다 넣을 대사·연기 지시 */
function scPlan() {
  const lines = parseScript($<HTMLTextAreaElement>('scText').value);
  const sp = $<HTMLInputElement>('scSpeaker').checked;
  const byNo = new Map<string, ScriptLine[]>();
  for (const l of lines) { if (!byNo.has(l.no)) byNo.set(l.no, []); byNo.get(l.no)!.push(l); }
  const plan = new Map<Cut, { d: string[]; dir: string[] }>();
  const missing: string[] = [];
  for (const [no, ls] of byNo) {
    const shot = project.cuts.filter((c) => c.no === no);
    if (!shot.length) { missing.push(no); continue; }
    ls.forEach((l, i) => {
      const c = shot.length === ls.length && shot.length > 1 ? shot[i] : shot[0];
      if (!plan.has(c)) plan.set(c, { d: [], dir: [] });
      const e = plan.get(c)!;
      e.d.push((sp && l.speaker ? `${l.speaker}: ` : '') + l.text.replace(/\n/g, ' '));
      if (l.direction) e.dir.push(`[연기] ${l.speaker ? l.speaker + ' · ' : ''}${l.direction}`);
    });
  }
  return { lines, plan, missing };
}
function scPreview() {
  const { lines, plan, missing } = scPlan();
  const over = $<HTMLInputElement>('scOver').checked;
  const busyCuts = [...plan.keys()].filter((c) => c.dialogue.trim()).length;
  $('scPreview').textContent = !lines.length ? '아직 읽은 대사가 없습니다.'
    : `대사 ${lines.length}줄 → 컷 ${plan.size}개` + (busyCuts ? ` (이미 대사가 있는 ${busyCuts}컷은 ${over ? '바꿉니다' : '건너뜁니다'})` : '') + (missing.length ? ` · 작업에 없는 컷 ${missing.length}개: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ' …' : ''}` : '');
}
$('scApply').addEventListener('click', () => {
  const { plan } = scPlan();
  if (!plan.size) { toast('넣을 대사가 없습니다'); return; }
  const over = $<HTMLInputElement>('scOver').checked, dirOn = $<HTMLInputElement>('scDir').checked;
  const b = psnap(true);
  let n = 0;
  for (const [c, e] of plan) {
    if (c.dialogue.trim() && !over) continue;
    const od = c.dialogue, om = c.memo;
    c.dialogue = e.d.join('\n');
    if (dirOn) for (const d of e.dir) if (!c.memo.includes(d)) c.memo = c.memo.trim() ? `${c.memo.trim()}\n${d}` : d;
    if (c.tc) c.tc = { d: shiftSpans(c.tc.d, od, c.dialogue), m: shiftSpans(c.tc.m, om, c.memo) };
    c.modified = true;
    n++;
  }
  if (!n) { toast('바꾼 컷이 없습니다 (이미 대사가 있는 컷은 건너뜀)'); return; }
  precord(b, '대본 대사 채우기');
  logEvent({ where: '컷 대사 (여러 컷)', note: `대사집에서 대사 채우기: ${n}컷 (불러온 글)` });
  dlgScript.close();
  fillCutInfo();
  renderCuts();
  scheduleSave();
  toast(`📜 ${n}컷에 대사를 넣었습니다. 되돌리기(Ctrl+Z)로 한 번에 되돌릴 수 있어요.`, 4000);
});

/* ================= 음성 파일 한 번에 ================= */
const dlgVoice = $<HTMLDialogElement>('dlgVoice');
$('mnVoice').addEventListener('click', () => { dlgMenu.close(); dlgVoice.showModal(); });
$('voClose').addEventListener('click', () => dlgVoice.close());
$('voPick').addEventListener('click', () => $('fileVoice').click());
$<HTMLInputElement>('fileVoice').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  dlgVoice.close();
  await guard('음성 읽는 중…', () => importVoices(files));
});
async function importVoices(files: File[]) {
  const fit = $<HTMLInputElement>('voFit').checked, replace = $<HTMLInputElement>('voReplace').checked;
  const fps = fpsOf();
  const groups = new Map<string, { f: File; sub: number }[]>();
  const unknown: string[] = [];
  for (const f of files) {
    const v = voiceNo(f.name);
    if (!v) { unknown.push(f.name); continue; }
    if (!groups.has(v.no)) groups.set(v.no, []);
    groups.get(v.no)!.push({ f, sub: v.sub });
  }
  const b = psnap();
  const own = capOwners();
  const later: { c: Cut; off: number; blob: Blob; name: string; len: number }[] = [];
  const missing: string[] = [];
  let cutsDone = 0, longer = 0, skipped = 0, bad = 0;
  let gi = 0;
  for (const [no, list] of groups) {
    busy(true, `음성 읽는 중… ${++gi}/${groups.size}`);
    const shot = project.cuts.filter((c) => c.no === no);
    if (!shot.length) { missing.push(no); continue; }
    const c = shot[0];
    if (c.sound && !replace) { skipped++; continue; }
    list.sort((x, y) => x.sub - y.sub || x.f.name.localeCompare(y.f.name));
    let off = 0, first = true;
    for (const { f } of list) {
      const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'audio/mpeg' });
      const len = await audioDuration(blob);
      if (!len) { bad++; continue; }
      if (first) { c.sound = blob; c.soundName = f.name; first = false; }
      else later.push({ c, off, blob, name: f.name, len });
      off += len + 0.2;
    }
    if (first) continue;
    c.modified = true;
    cutsDone++;
    const need = Math.ceil((off - 0.2 + 0.5) * fps) / fps;
    const have = shot.reduce((t, x) => t + durOf(x), 0);
    if (fit && need > have + 1e-6) {
      const last = shot[shot.length - 1];
      last.duration = round3(durOf(last) + (need - have));
      longer++;
    }
  }
  relayClips(own);
  const { starts } = layoutCuts(project.cuts);
  for (const k of later) {
    const i = project.cuts.indexOf(k.c);
    const start = round3(starts[i] + k.off);
    clipDur.set(k.blob, k.len);
    project.clips = [...(project.clips || []), { id: uid(), blob: k.blob, name: k.name, start, track: freeTrack('a', start, start + k.len), offset: 0, len: round3(k.len), vol: 1 }];
  }
  if (!cutsDone) { toast('넣은 음성이 없습니다' + (missing.length ? ` · 작업에 없는 컷: ${missing.slice(0, 6).join(', ')}` : '') + (skipped ? ` · 사운드가 이미 있는 컷 ${skipped}개는 건너뜀` : '') + (unknown.length ? ` · 컷 번호를 못 읽은 파일 ${unknown.length}개` : ''), 6000); return; }
  precord(b, '음성 한 번에 넣기');
  audioKey = '';
  stopPreview();
  renderCuts();
  layoutTimeline();
  fillCutInfo();
  scheduleSave();
  toast(`🎙 ${cutsDone}컷에 음성을 넣었습니다` + (later.length ? ` · 같은 컷의 다음 줄 ${later.length}개는 사운드 트랙에` : '') + (longer ? ` · 늘린 컷 ${longer}개` : '') + (skipped ? ` · 사운드가 이미 있어 건너뜀 ${skipped}` : '') + (missing.length ? ` · 작업에 없는 컷 ${missing.length}개` : '') + (unknown.length ? ` · 번호를 못 읽은 파일 ${unknown.length}개` : '') + (bad ? ` · 못 읽은 파일 ${bad}개` : ''), 7000);
}

/* ================= 생성 영상 판(테이크): 파일 이름의 컷 번호로 넣고, 컷마다 한 판을 골라 깐다 ================= */
const UP_TEST = /(?:^|[\s._-])(?:up|upscaled?|업스케일|x[24]|[24]x|1080p?|2160p?|4k)(?=$|[\s._-])/i;
const UP_STRIP = /[\s._-]*(?:up|upscaled?|업스케일|x[24]|[24]x|1080p?|2160p?|4k)(?=$|[\s._-])/gi;
const stem = (n: string) => n.replace(/\.[^.]+$/, '');
const takeBase = (n: string) => stem(n).replace(UP_STRIP, '').toLowerCase();
const isUpName = (n: string) => UP_TEST.test(stem(n));
/** 판을 가진 컷 (샷 안에서 판이 있는 패널, 없으면 첫 패널) */
function takeHead(c: Cut): Cut {
  const sh = shotOf(project, c);
  return sh.find((x) => x.takes?.length) || sh[0];
}
/** 0 = 영상 없음, 1 = 고르는 중, 2 = 확정 */
function takeState(c: Cut): number {
  const h = takeHead(c);
  return !h.takes?.length ? 0 : h.takeOk ? 2 : 1;
}
/** 판 컷이 차지하는 시간 (그 패널부터 샷 끝까지) */
function takeSpan(h: Cut): { st: number; dur: number } {
  const { starts } = layoutCuts(project.cuts);
  const sh = shotOf(project, h);
  const i = project.cuts.indexOf(h);
  return { st: starts[i] ?? 0, dur: sh.slice(sh.indexOf(h)).reduce((a, x) => a + durOf(x), 0) };
}
/** 깔린 판 클립을 컷 자리에 붙인다 (컷을 옮기거나 길이를 바꿔도 따라온다) */
function syncTakes() {
  const vc = project.vclips || [];
  if (!vc.some((k) => k.cut)) return;
  for (const k of vc) {
    if (!k.cut) continue;
    const h = project.cuts.find((c) => c.id === k.cut);
    if (!h) continue;
    const t = h.takes?.find((x) => x.id === h.take);
    const { st, dur } = takeSpan(h);
    k.start = round3(st);
    k.len = round3(Math.max(0.04, Math.min(dur, (t?.dur ?? k.len + k.offset) - k.offset)));
  }
}
/** 판 클립을 놓을 영상 트랙: 판 클립이 있는 트랙 중 비어 있는 곳, 없으면 빈 트랙 */
function takeTrack(a: number, b: number, self?: VideoClip): number {
  const free = (tr: number) => !project.vclips.some((k) => k !== self && k.track === tr && k.start < b - 1e-6 && k.start + k.len > a + 1e-6);
  const used = [...new Set(project.vclips.filter((k) => k.cut).map((k) => k.track))].sort((x, y) => x - y);
  for (const tr of used) if (free(tr)) return tr;
  const tr = freeTrack('v', a, b);
  project.tnames = { ...(project.tnames || {}) };
  if (!project.tnames['v' + tr]) project.tnames['v' + tr] = '🎬 생성 영상';
  return tr;
}
/** h 컷에 판 t를 깐다 (null이면 걷어내고 콘티 그림으로) */
function placeTake(h: Cut, t: Take | null) {
  const old = project.vclips.find((k) => k.cut === h.id);
  if (!t) { if (old) project.vclips = project.vclips.filter((k) => k !== old); h.take = ''; h.takeOk = false; return; }
  const { st, dur } = takeSpan(h);
  const len = round3(Math.max(0.04, Math.min(t.dur, dur)));
  clipDur.set(t.blob, t.dur);
  if (old) {
    const k = { ...old, blob: t.blob, name: t.name, start: round3(st), offset: 0, len };
    project.vclips = project.vclips.map((x) => (x === old ? k : x));
  } else {
    const k: VideoClip = { id: uid(), blob: t.blob, name: t.name, start: round3(st), track: 0, offset: 0, len, x: 0.5, y: 0.5, w: 1, opacity: 1, audio: false, vol: 1, cut: h.id };
    k.track = takeTrack(st, st + len, k);
    project.vclips = [...project.vclips, k];
  }
  if (h.take !== t.id) h.takeOk = false;
  h.take = t.id;
}
/** 샷 길이를 영상 길이에 맞춘다 (마지막 패널을 늘이거나 줄인다) */
function fitShotTo(h: Cut, sec: number) {
  const fps = fpsOf();
  const sh = shotOf(project, h);
  const rest = sh.slice(sh.indexOf(h));
  const last = rest[rest.length - 1];
  const others = rest.slice(0, -1).reduce((a, x) => a + durOf(x), 0);
  const want = Math.round(sec * fps) / fps - others;
  if (want >= 1 / fps) last.duration = round3(want);
}

const dlgTake = $<HTMLDialogElement>('dlgTake');
$('mnTake').addEventListener('click', () => { dlgMenu.close(); takeForce = null; dlgTake.showModal(); });
$('tkClose').addEventListener('click', () => dlgTake.close());
$('tkPick').addEventListener('click', () => $('fileTake').click());
let takeForce: Cut | null = null; // 오른쪽 칸에서 넣을 때: 이름과 상관없이 지금 샷에
$<HTMLInputElement>('fileTake').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  dlgTake.close();
  await guard('영상 읽는 중…', () => importTakes(files, takeForce));
  takeForce = null;
});
async function importTakes(files: File[], force: Cut | null = null) {
  if (!project.cuts.length) { toast('먼저 콘티 작업을 열어 주세요. 생성 영상은 컷 번호로 찾아 넣습니다.', 4000); return; }
  const fit = $<HTMLInputElement>('tkFit').checked, show = $<HTMLInputElement>('tkShow').checked;
  const b = psnap();
  const own = capOwners();
  const unknown: string[] = [], missing = new Set<string>();
  let added = 0, ups = 0, bad = 0;
  const show1 = new Map<Cut, Take>(); // 깔 판
  const date = new Date().toLocaleDateString('sv-SE');
  const sorted = files.slice().sort((x, y) => x.name.localeCompare(y.name, undefined, { numeric: true }));
  let i = 0;
  for (const f of sorted) {
    busy(true, `영상 읽는 중… ${++i}/${sorted.length}`);
    let h: Cut | null = force ? takeHead(force) : null;
    if (!h) {
      const v = voiceNo(f.name);
      if (!v) { unknown.push(f.name); continue; }
      const c = project.cuts.find((x) => x.no === v.no);
      if (!c) { missing.add(v.no); continue; }
      h = takeHead(c);
    }
    const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'video/mp4' });
    const info = await videoInfo(blob);
    if (!info.dur || !info.w) { bad++; continue; }
    const list = h.takes || [];
    const up = isUpName(f.name);
    // 업스케일 본(이름에 up·4k·x2 …)이나 같은 이름 파일은 그 판을 바꿔 끼운다
    const same = list.find((x) => x.name === f.name) || (up ? list.find((x) => takeBase(x.src || x.name) === takeBase(f.name)) : undefined);
    if (same) {
      const nt: Take = { ...same, blob, name: f.name, dur: info.dur, w: info.w, h: info.h, date, up: up || same.up, src: same.src || (up ? same.name : undefined) };
      h.takes = list.map((x) => (x === same ? nt : x));
      if (h.take === same.id) show1.set(h, nt);
      ups++;
    } else {
      const nt: Take = { id: uid(), no: 1 + Math.max(0, ...list.map((x) => x.no)), blob, name: f.name, date, dur: info.dur, w: info.w, h: info.h, up: up || undefined };
      h.takes = [...list, nt];
      if (show || !h.take) show1.set(h, nt);
      added++;
    }
    h.modified = true;
  }
  if (!added && !ups) {
    toast('넣은 영상이 없습니다' + (missing.size ? ` · 작업에 없는 컷: ${[...missing].slice(0, 6).join(', ')}` : '') + (unknown.length ? ` · 컷 번호를 못 읽은 파일 ${unknown.length}개 (C007_v1.mp4처럼)` : '') + (bad ? ` · 열 수 없는 영상 ${bad}개 (mp4 H.264 추천)` : ''), 6000);
    return;
  }
  let fitted = 0;
  if (fit) for (const [h, t] of show1) { const before = takeSpan(h).dur; fitShotTo(h, t.dur); if (Math.abs(takeSpan(h).dur - before) > 1e-6) fitted++; }
  relayClips(own);
  for (const [h, t] of show1) placeTake(h, t);
  precord(b, '생성 영상 넣기');
  audioKey = '';
  stopPreview();
  renderCuts();
  layoutTimeline();
  fillCutInfo();
  scheduleSave();
  toast((added ? `🎬 생성 영상 ${added}판을 넣었습니다` : '🎬 새 판은 없습니다') + (ups ? ` · 바꿔 끼운 판(업스케일 등) ${ups}개` : '') + (fitted ? ` · 길이를 맞춘 컷 ${fitted}개` : '') + (missing.size ? ` · 작업에 없는 컷 ${missing.size}개` : '') + (unknown.length ? ` · 번호를 못 읽은 파일 ${unknown.length}개` : '') + (bad ? ` · 열 수 없는 영상 ${bad}개` : ''), 7000);
}

/* ---- 오른쪽 칸: 이 샷의 판 ---- */
const takeVideo = $<HTMLVideoElement>('takeVideo');
let takeUrl = '';
function previewTake(t: Take | null) {
  if (takeUrl) { URL.revokeObjectURL(takeUrl); takeUrl = ''; }
  takeVideo.hidden = !t;
  if (!t) { takeVideo.removeAttribute('src'); takeVideo.load(); return; }
  takeUrl = URL.createObjectURL(t.blob);
  takeVideo.src = takeUrl;
  takeVideo.play().catch(() => {});
}
function renderTakes() {
  const c = current();
  const box = $('takeList');
  box.innerHTML = '';
  if (!c) { $('takeInfo').textContent = ''; return; }
  const h = takeHead(c);
  const list = h.takes || [];
  $('takeInfo').textContent = !list.length ? '없음 (콘티 그림)' : h.takeOk ? `확정 · ${list.length}판` : `고르는 중 · ${list.length}판`;
  ($('takeOkBtn') as HTMLButtonElement).disabled = !h.take;
  $('takeOkBtn').textContent = h.takeOk ? '✓ 확정됨 (풀기)' : '✓ 이 판으로 확정';
  ($('takeHide') as HTMLButtonElement).disabled = !h.take;
  ($('takeCmp') as HTMLButtonElement).disabled = list.length < 2;
  $('takeReroll').classList.toggle('on', !!h.reroll);
  for (const t of list) {
    const r = document.createElement('div');
    r.className = 'row tkrow' + (h.take === t.id ? ' on' : '');
    const res = `${t.w}×${t.h}`;
    r.innerHTML = `<button class="mini grow tkpick" title="이 판을 타임라인에 깔기"></button><button class="mini tkstar" title="별점 (누를 때마다 ☆→★→★★→★★★)"></button><button class="mini tkplay" title="여기서 미리 보기">▶</button><button class="mini tkdel" title="이 판 지우기">🗑</button><input class="tknote" placeholder="메모 (예: 손 깨짐, 표정 좋음)" />`;
    r.querySelector('.tkpick')!.textContent = `${h.take === t.id ? (h.takeOk ? '✅' : '●') : '○'} T${t.no} · ${round3(t.dur)}초 · ${res}${t.up ? ' ⬆업스케일' : ''}`;
    const sb = r.querySelector('.tkstar') as HTMLButtonElement;
    sb.textContent = t.star ? '★'.repeat(t.star) : '☆';
    sb.addEventListener('click', () => { t.star = ((t.star || 0) + 1) % 4; renderTakes(); renderTakeCmp(); scheduleSave(); });
    const ni = r.querySelector('.tknote') as HTMLInputElement;
    ni.value = t.note || '';
    ni.addEventListener('change', () => { t.note = ni.value.trim() || undefined; scheduleSave(); renderTakeCmp(); });
    ni.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') ni.blur(); });
    (r.querySelector('.tkpick') as HTMLElement).title = `${t.name}${t.src ? ` (원본: ${t.src})` : ''} · ${t.date}`;
    r.querySelector('.tkpick')!.addEventListener('click', () => {
      if (h.take === t.id) { previewTake(t); return; }
      const b = psnap(); placeTake(h, t); precord(b, '판 고르기'); afterTake(); previewTake(t);
    });
    r.querySelector('.tkplay')!.addEventListener('click', () => previewTake(t));
    r.querySelector('.tkdel')!.addEventListener('click', () => {
      if (!confirm(`T${t.no} (${t.name}) 판을 지울까요? (되돌리기 가능)`)) return;
      const b = psnap();
      h.takes = list.filter((x) => x !== t);
      if (h.take === t.id) placeTake(h, h.takes[h.takes.length - 1] || null);
      precord(b, '판 지우기'); afterTake(); previewTake(null);
    });
    box.appendChild(r);
  }
  renderTakeCmp();
}
/* ---- ▦ 판 나란히 보기 ---- */
const dlgTakeCmp = $<HTMLDialogElement>('dlgTakeCmp');
const tcUrls: string[] = [];
let tcVids: HTMLVideoElement[] = [];
function tcCleanup() { tcVids.forEach((v) => v.pause()); tcVids = []; while (tcUrls.length) URL.revokeObjectURL(tcUrls.pop()!); }
function renderTakeCmp() {
  if (!dlgTakeCmp.open) return;
  const c = current();
  if (!c) return;
  const h = takeHead(c);
  const grid = $('tcGrid');
  // 영상은 그대로 두고 아래 글자만 고친다
  grid.querySelectorAll<HTMLElement>('.tccell').forEach((cell) => {
    const t = (h.takes || []).find((x) => x.id === cell.dataset.id);
    if (!t) return;
    cell.classList.toggle('on', h.take === t.id);
    cell.querySelector('.tcname')!.textContent = `${h.take === t.id ? (h.takeOk ? '✅' : '●') : '○'} T${t.no} ${t.star ? '★'.repeat(t.star) : ''}`;
    cell.querySelector('.tcnote')!.textContent = t.note || '';
  });
  $('tcInfo').textContent = `${c.tag || c.no} · ${(h.takes || []).length}판${h.takeOk ? ' · 확정됨' : ''}`;
}
function openTakeCmp() {
  const c = current();
  if (!c) return;
  const h = takeHead(c);
  const list = (h.takes || []).slice();
  if (list.length < 2) { toast('비교할 판이 2개 이상 있어야 합니다'); return; }
  // 별점 높은 판, 그다음 최근 판 순으로 4개까지
  const show = list.sort((a, b) => (b.star || 0) - (a.star || 0) || b.no - a.no).slice(0, 4).sort((a, b) => a.no - b.no);
  tcCleanup();
  stopPreview();
  const grid = $('tcGrid');
  grid.innerHTML = '';
  grid.style.gridTemplateColumns = `repeat(${show.length <= 2 ? show.length : 2}, 1fr)`;
  for (const t of show) {
    const cell = document.createElement('div');
    cell.className = 'tccell';
    cell.dataset.id = t.id;
    const v = document.createElement('video');
    v.playsInline = true; v.muted = true; v.loop = false; v.preload = 'auto';
    const u = URL.createObjectURL(t.blob); tcUrls.push(u); v.src = u;
    tcVids.push(v);
    cell.innerHTML = `<div class="tchead"><b class="tcname"></b><span class="grow"></span><button class="mini tcstar" title="별점">★</button><button class="mini tcsnd" title="이 판 소리 듣기">🔈</button><button class="mini tcpick" title="이 판 고르기">고르기</button><button class="mini tcok" title="이 판으로 확정">✓ 확정</button></div><div class="tcnote dim small"></div>`;
    cell.insertBefore(v, cell.querySelector('.tcnote'));
    cell.querySelector('.tcstar')!.addEventListener('click', () => { t.star = ((t.star || 0) + 1) % 4; scheduleSave(); renderTakes(); renderTakeCmp(); });
    // 소리는 한 판만 (누른 판만 켜고 나머지는 끈다)
    cell.querySelector('.tcsnd')!.addEventListener('click', () => {
      const on = v.muted;
      tcVids.forEach((x) => { x.muted = true; });
      if (on) v.muted = false;
      grid.querySelectorAll('.tcsnd').forEach((btn, i) => (btn.textContent = tcVids[i].muted ? '🔈' : '🔊'));
    });
    cell.querySelector('.tcpick')!.addEventListener('click', () => { const b = psnap(); placeTake(h, t); precord(b, '판 고르기'); afterTake(); renderTakeCmp(); });
    cell.querySelector('.tcok')!.addEventListener('click', () => { const b = psnap(); if (h.take !== t.id) placeTake(h, t); h.takeOk = true; precord(b, '판 확정'); afterTake(); renderTakeCmp(); toast(`✅ T${t.no}로 확정`); });
    grid.appendChild(cell);
  }
  const longest = () => Math.max(...tcVids.map((x) => x.duration || 0));
  tcVids.forEach((v) => {
    v.addEventListener('timeupdate', () => { if (v === tcVids.reduce((a, b) => ((b.duration || 0) > (a.duration || 0) ? b : a))) $<HTMLInputElement>('tcSeek').value = String(Math.round((v.currentTime / (longest() || 1)) * 1000)); });
    v.addEventListener('ended', () => {
      if (tcVids.every((x) => x.ended || x.paused)) {
        if ($<HTMLInputElement>('tcLoop').checked) tcVids.forEach((x) => { x.currentTime = 0; x.play().catch(() => {}); });
        else $('tcPlay').textContent = '▶ 같이 재생';
      }
    });
  });
  $('tcPlay').textContent = '▶ 같이 재생';
  dlgTakeCmp.showModal();
  renderTakeCmp();
}
$('tcPlay').addEventListener('click', () => {
  const playing = tcVids.some((v) => !v.paused && !v.ended);
  if (playing) { tcVids.forEach((v) => v.pause()); $('tcPlay').textContent = '▶ 같이 재생'; return; }
  const restart = tcVids.every((v) => v.ended);
  tcVids.forEach((v) => { if (restart) v.currentTime = 0; v.play().catch(() => {}); });
  $('tcPlay').textContent = '⏸ 멈춤';
});
$<HTMLInputElement>('tcSeek').addEventListener('input', (e) => {
  const L = Math.max(...tcVids.map((x) => x.duration || 0));
  const t = (+(e.target as HTMLInputElement).value / 1000) * L;
  tcVids.forEach((v) => { v.currentTime = Math.min(t, Math.max(0, (v.duration || 0) - 0.01)); });
});
$('tcClose').addEventListener('click', () => dlgTakeCmp.close());
dlgTakeCmp.addEventListener('close', tcCleanup);
$('takeCmp').addEventListener('click', openTakeCmp);
$('takeReroll').addEventListener('click', () => {
  const c = current(); if (!c) return;
  const h = takeHead(c);
  h.reroll = !h.reroll;
  renderTakes(); renderCuts(); scheduleSave();
  toast(h.reroll ? '🔁 다시 뽑을 샷으로 표시 (컷 목록 필터 "🔁 다시 뽑을 샷"으로 모아 보기)' : '🔁 다시 뽑기 표시 풂', 2500);
});
function afterTake() { audioKey = ''; stopPreview(); renderCuts(); layoutTimeline(); renderTakes(); scheduleSave(); if (tlp.shown) tlDraw(); }
$('takeAdd').addEventListener('click', () => { const c = current(); if (!c) return; takeForce = c; $('fileTake').click(); });
$('takeOkBtn').addEventListener('click', () => { const c = current(); if (!c) return; const h = takeHead(c); if (!h.take) return; const b = psnap(); h.takeOk = !h.takeOk; precord(b, h.takeOk ? '판 확정' : '판 확정 풀기'); afterTake(); });
$('takeHide').addEventListener('click', () => { const c = current(); if (!c) return; const h = takeHead(c); const b = psnap(); placeTake(h, null); precord(b, '판 걷기'); afterTake(); previewTake(null); });
/** 컷 목록 위: 영상 진행 (샷 단위) */
function renderTakeSum() {
  const el = $('takeSum');
  const n = [0, 0, 0];
  for (let i = 0; i < project.cuts.length;) { const sh = shotOf(project, project.cuts[i]); n[takeState(sh[0])]++; i += sh.length; }
  el.hidden = !(n[1] + n[2]);
  el.innerHTML = `🎬 <b class="ok">${n[2]}</b> 확정 · <b class="mid">${n[1]}</b> 고르는 중 · ${n[0]} 없음`;
  el.title = `샷 ${n[0] + n[1] + n[2]}개 중 생성 영상 확정 ${n[2]}, 고르는 중 ${n[1]}, 아직 없음 ${n[0]}`;
}

/* ================= 캐릭터 기준 그림 ================= */
const dlgChars = $<HTMLDialogElement>('dlgChars');
$('mnChars').addEventListener('click', () => { dlgMenu.close(); renderChars(); dlgChars.showModal(); });
$('chClose').addEventListener('click', () => dlgChars.close());
$('chAdd').addEventListener('click', () => $('fileChars').click());
$<HTMLInputElement>('fileChars').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  for (const f of files) {
    const blob = new Blob([await f.arrayBuffer()], { type: f.type || 'image/png' });
    project.chars = [...(project.chars || []), { id: uid(), name: stem(f.name).replace(/^.*?_?(?:CHR|캐릭터)_/i, ''), blob }];
  }
  renderChars();
  scheduleSave();
});
const chUrls: string[] = [];
function renderChars() {
  const box = $('chList');
  box.innerHTML = '';
  while (chUrls.length) URL.revokeObjectURL(chUrls.pop()!);
  const list = project.chars || [];
  if (!list.length) { box.innerHTML = '<p class="dim small">아직 없습니다. ＋ 그림 넣기로 확정 캐릭터 그림을 넣으세요.</p>'; return; }
  for (const x of list) {
    const r = document.createElement('div');
    r.className = 'row chrow';
    const url = URL.createObjectURL(x.blob);
    chUrls.push(url);
    r.innerHTML = `<img alt="" /><input title="캐릭터 이름 (대사·메모에서 이 이름을 찾습니다)" /><button class="mini" title="지우기">🗑</button>`;
    r.querySelector('img')!.src = url;
    const inp = r.querySelector('input')!;
    inp.value = x.name;
    inp.addEventListener('change', () => { x.name = inp.value.trim() || x.name; scheduleSave(); });
    r.querySelector('button')!.addEventListener('click', () => { project.chars = (project.chars || []).filter((y) => y !== x); renderChars(); scheduleSave(); });
    box.appendChild(r);
  }
}

/* ================= 폴더 자동 백업 (PC) ================= */
async function bkDirHandle(ask: boolean) {
  const h = await st.kvGet<any>('handle:bkDir');
  if (!h) return null;
  if ((await h.queryPermission?.({ mode: 'readwrite' })) === 'granted') return h;
  if (ask && (await h.requestPermission?.({ mode: 'readwrite' })) === 'granted') return h;
  return null;
}
/** 고른 폴더의 _자동백업 안에 프로젝트마다 5칸을 돌려 가며 저장한다 */
async function folderBackup(ask = false): Promise<string | null> {
  if (localStorage.getItem('bkDirOn') !== '1' || !project.cuts.length) return null;
  const h = await bkDirHandle(ask);
  if (!h) return null;
  const sub = await h.getDirectoryHandle('_자동백업', { create: true });
  const key = 'bkDirSlot:' + project.name;
  const slot = (+(localStorage.getItem(key) || '0') % 5) + 1;
  const name = `${project.name}_자동백업_${slot}.ddsb`;
  await st.writeFile(sub, name, await st.projectToFile(project));
  localStorage.setItem(key, String(slot));
  return `${h.name}\\_자동백업\\${name}`;
}
async function renderBkDirBtn() {
  const on = localStorage.getItem('bkDirOn') === '1';
  const h = on ? await st.kvGet<any>('handle:bkDir') : null;
  const ok = h ? (await h.queryPermission?.({ mode: 'readwrite' })) === 'granted' : false;
  const btn = $('mnBkDir') as HTMLButtonElement;
  btn.hidden = !st.hasFsAccess();
  btn.textContent = !on ? '📁 폴더 자동 백업 (PC): 꺼짐' : ok ? `📁 폴더 자동 백업: 켜짐 (${h.name}) — 누르면 끄기` : `📁 폴더 자동 백업: 권한 필요 (${h?.name || ''}) — 누르면 다시 허락`;
}
$('mnBkDir').addEventListener('click', async () => {
  const on = localStorage.getItem('bkDirOn') === '1';
  if (on) {
    const h = await st.kvGet<any>('handle:bkDir');
    if (h && (await h.queryPermission?.({ mode: 'readwrite' })) !== 'granted') {
      if (await bkDirHandle(true)) { const w = await folderBackup(); toast(w ? `다시 켰습니다: ${w}` : '다시 켰습니다'); }
      renderBkDirBtn();
      return;
    }
    if (!confirm('폴더 자동 백업을 끌까요? (이미 저장된 백업 파일은 그대로 둡니다)')) return;
    localStorage.setItem('bkDirOn', '0');
    renderBkDirBtn();
    return;
  }
  const d = await st.pickDir('conti-backup', 'readwrite');
  if (!d) return;
  await st.kvSet('handle:bkDir', d);
  localStorage.setItem('bkDirOn', '1');
  const w = await guard('백업 중…', () => folderBackup());
  renderBkDirBtn();
  toast(`📁 10분마다 바뀐 내용을 ${d.name}\\_자동백업 에 저장합니다 (프로젝트마다 5개를 돌려 씀)` + (w ? ` · 첫 백업: ${w}` : ''), 6000);
});


/* ================= 위쪽 기능 묶음 (펼치기·접기) ================= */
{
  const bar = $('subbar');
  const tabs = [...document.querySelectorAll<HTMLButtonElement>('#ftabs .ftab')];
  const open = (t: string) => {
    bar.hidden = !t;
    tabs.forEach((b) => b.classList.toggle('on', b.dataset.tab === t));
    bar.querySelectorAll<HTMLElement>('.subtab').forEach((d) => { d.hidden = d.dataset.tab !== t; });
    localStorage.setItem('ui.tab', t);
    // 접혀 있는 묶음 안의 도구를 쓰는 중이면 묶음 단추에 점을 찍는다
    markTabs();
  };
  tabs.forEach((b) => b.addEventListener('click', () => open(bar.hidden || !b.classList.contains('on') ? b.dataset.tab! : '')));
  $('subClose').addEventListener('click', () => open(''));
  function markTabs() {
    for (const b of tabs) {
      const box = bar.querySelector<HTMLElement>(`.subtab[data-tab="${b.dataset.tab}"]`);
      b.classList.toggle('has', !!box?.querySelector('.tool.on') && (bar.hidden || !b.classList.contains('on')));
    }
  }
  new MutationObserver(markTabs).observe(bar, { subtree: true, attributes: true, attributeFilter: ['class'] });
  open(localStorage.getItem('ui.tab') || '');
}

/* ================= 오른쪽 칸: 기능별 접기·펼치기 ================= */
{
  const boxes = [...document.querySelectorAll<HTMLElement>('#side .fold')];
  const saved: Record<string, boolean> = JSON.parse(localStorage.getItem('ui.fold') || '{}');
  // 처음에는 자주 쓰는 것만 펼친다
  const def: Record<string, boolean> = { cut: false, text: false, layer: false, snd: true, cam: true, tr: true, key: true, con: true, input: true };
  const set = (b: HTMLElement, closed: boolean) => {
    b.classList.toggle('folded', closed);
    saved[b.dataset.fold!] = closed;
    localStorage.setItem('ui.fold', JSON.stringify(saved));
  };
  for (const b of boxes) {
    const k = b.dataset.fold!;
    b.classList.toggle('folded', saved[k] ?? def[k] ?? false);
    const h = b.querySelector('h3')!;
    h.title = '눌러서 접기/펼치기';
    h.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button, input, select, label')) return;
      set(b, !b.classList.contains('folded'));
    });
  }
  $('foldOpen').addEventListener('click', () => boxes.forEach((b) => set(b, false)));
  $('foldClose').addEventListener('click', () => boxes.forEach((b) => set(b, true)));
}
/** 도구를 쓰면 그 상자를 펼친다 (카메라 → 🎥) */
function unfold(k: string) {
  const b = document.querySelector<HTMLElement>(`#side .fold[data-fold="${k}"]`);
  if (b?.classList.contains('folded')) b.querySelector('h3')!.click();
}

/* ================= 영상 소리 분리 ================= */
$('vcDetach').addEventListener('click', async () => {
  const k = selVideo();
  if (!k) return;
  const ok = await guard('소리 읽는 중…', async () => {
    const buf = await bufferOf(k.blob);
    if (!buf) { toast('이 영상에는 떼어 낼 소리가 없거나 읽을 수 없는 형식입니다', 4000); return false; }
    const b = psnap();
    clipDur.set(k.blob, buf.duration);
    const start = k.start;
    const nk: AudioClip = { id: uid(), blob: k.blob, name: `${k.name} (소리)`, start, track: freeTrack('a', start, start + k.len), offset: k.offset, len: k.len, vol: k.vol ?? 1 };
    project.clips = [...(project.clips || []), nk];
    k.audio = false;
    precord(b, '영상 소리 분리');
    audioKey = '';
    selClip = nk.id;
    layoutTimeline();
    renderVcPanel();
    scheduleSave();
    return true;
  });
  if (ok) toast('🔊 영상 소리를 사운드 트랙의 클립으로 떼어 냈습니다. 따로 옮기고 자르고 크기를 바꿀 수 있어요. (되돌리기: Ctrl+Z)', 4500);
});

/** 위쪽 줄이 넘치면 단추 이름을 숨겨 한 줄로 */
{
  const tb = $('topbar');
  const fit = () => {
    tb.classList.remove('compact');
    const kids = [...tb.children] as HTMLElement[];
    const wraps = () => kids.some((k) => k.offsetParent && k.offsetTop > kids[0].offsetTop + 8);
    if (wraps() || tb.scrollWidth > tb.clientWidth + 2) tb.classList.add('compact');
  };
  new ResizeObserver(fit).observe(document.body);
  fit();
}

/* ================= S펜을 가까이 대면(호버) 버튼 설명 띄우기 ================= */
// 안드로이드는 title 말풍선이 없어서 직접 띄운다. 맨 위 층(popover)이라 열린 창 위에도 보인다.
{
  const tip = document.createElement('div');
  tip.id = 'tip';
  tip.setAttribute('popover', 'manual');
  tip.setAttribute('role', 'tooltip');
  document.body.appendChild(tip);
  const canPop = typeof tip.showPopover === 'function';
  let cur: HTMLElement | null = null, timer = 0, hideT = 0;
  const textOf = (el: HTMLElement) => (el.getAttribute('title') || el.getAttribute('aria-label') || el.dataset.tip || '').trim();
  const hide = () => {
    clearTimeout(timer); clearTimeout(hideT);
    cur = null;
    if (tip.classList.contains('on')) { tip.classList.remove('on'); if (canPop) try { tip.hidePopover(); } catch { /* 무시 */ } }
  };
  const show = (el: HTMLElement) => {
    const t = textOf(el);
    if (!t || !el.isConnected) return;
    tip.textContent = t;
    if (canPop) { try { tip.hidePopover(); } catch { /* 무시 */ } try { tip.showPopover(); } catch { /* 무시 */ } }
    tip.classList.add('on');
    const r = el.getBoundingClientRect(), tr = tip.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight;
    let x = r.left + r.width / 2 - tr.width / 2;
    x = Math.max(6, Math.min(vw - tr.width - 6, x));
    let y = r.bottom + 8;
    if (y + tr.height > vh - 6) y = r.top - tr.height - 8; // 아래 자리가 없으면 위로
    tip.style.left = Math.round(x) + 'px';
    tip.style.top = Math.round(Math.max(6, y)) + 'px';
    clearTimeout(hideT);
    hideT = window.setTimeout(hide, 6000);
  };
  const over = (e: PointerEvent) => {
    if (e.pointerType !== 'pen' || e.buttons) return; // 펜이 닿지 않고 떠 있을 때만
    const el = (e.target as HTMLElement | null)?.closest<HTMLElement>('[title], [aria-label], [data-tip]');
    if (el === cur) return;
    hide();
    if (!el || !textOf(el)) return;
    cur = el;
    timer = window.setTimeout(() => { if (cur === el) show(el); }, 250);
  };
  document.addEventListener('pointerover', over, true);
  document.addEventListener('pointermove', over, true);
  document.addEventListener('pointerout', (e) => {
    if (e.pointerType !== 'pen' || !cur) return;
    const to = e.relatedTarget as Node | null;
    if (!to || !cur.contains(to)) hide();
  }, true);
  for (const ev of ['pointerdown', 'scroll', 'keydown'] as const) document.addEventListener(ev, hide, true);
}

/* ================= ★ 자주 쓰는 펜 ================= */
interface PenPreset {
  name: string; brush: BrushKind; size: number; color: string; pressure: boolean; tip: 'round' | 'square';
  taperIn: number; taperOut: number; smoothing: number;
  curveOn: boolean; curveK: number; curveFair: number; curveKeep: number; curveCorner: number;
}
{
  const dlg = $<HTMLDialogElement>('dlgPresets');
  const load = (): PenPreset[] => { try { const a = JSON.parse(localStorage.getItem('penPresets') || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
  const save = (a: PenPreset[]) => localStorage.setItem('penPresets', JSON.stringify(a));
  const now = (name: string): PenPreset => ({
    name, brush: editor.brush, size: editor.sizes.pen, color: editor.color, pressure: editor.pressureOn, tip: editor.tip,
    taperIn: editor.taperIn, taperOut: editor.taperOut, smoothing: editor.smoothing,
    curveOn: editor.curveOn, curveK: editor.curveK, curveFair: editor.curveFair, curveKeep: editor.curveKeep, curveCorner: editor.curveCorner,
  });
  const apply = (p: PenPreset) => {
    if (BRUSH_KINDS.includes(p.brush)) { editor.brush = p.brush; brushSel.value = p.brush; localStorage.setItem('brush', p.brush); }
    editor.sizes.pen = p.size;
    brushSizes[editor.brush] = p.size;
    localStorage.setItem('brushSizes', JSON.stringify(brushSizes));
    setColor(p.color);
    editor.pressureOn = p.pressure; localStorage.setItem('pressure', p.pressure ? '1' : '0'); renderPressure();
    editor.tip = p.tip; localStorage.setItem('tip', p.tip);
    document.querySelectorAll<HTMLInputElement>('input[name="penTip"]').forEach((r) => { r.checked = r.value === p.tip; });
    for (const k of ['taperIn', 'taperOut', 'smoothing', 'curveK', 'curveFair', 'curveKeep', 'curveCorner'] as const) {
      editor[k] = p[k]; localStorage.setItem(k, String(p[k]));
    }
    editor.curveOn = p.curveOn; localStorage.setItem('curveOn', p.curveOn ? '1' : '0');
    renderCurve();
    setTool('pen');
    toast(`★ '${p.name}' 펜으로 바꿨습니다`, 1500);
  };
  const render = () => {
    const list = $('presetList');
    list.innerHTML = '';
    const a = load();
    if (!a.length) { list.innerHTML = '<p class="dim small">아직 없습니다. 지금 펜을 맞춰 두고 이름을 적어 저장하세요.</p>'; return; }
    a.forEach((p, i) => {
      const row = document.createElement('div');
      row.className = 'presetrow';
      const b = document.createElement('button');
      b.className = 'presetbtn';
      b.innerHTML = `<i style="background:${p.color}"></i><b></b><span class="dim small"></span>`;
      b.querySelector('b')!.textContent = p.name;
      b.querySelector('span')!.textContent = `${BRUSHES[p.brush]?.label || p.brush} · ${p.size}px${p.curveOn ? ' · 〰' + p.curveK : ''}`;
      b.addEventListener('click', () => { apply(p); dlg.close(); });
      const up = document.createElement('button');
      up.textContent = '⟳';
      up.title = '지금 펜으로 덮어쓰기';
      up.addEventListener('click', () => { const x = load(); x[i] = now(p.name); save(x); render(); toast(`'${p.name}'을 지금 펜으로 바꿨습니다`); });
      const del = document.createElement('button');
      del.textContent = '🗑';
      del.title = '지우기';
      del.addEventListener('click', () => { if (!confirm(`'${p.name}' 펜을 지울까요?`)) return; save(load().filter((_, j) => j !== i)); render(); });
      row.append(b, up, del);
      list.appendChild(row);
    });
  };
  $('btnPresets').addEventListener('click', () => { render(); dlg.showModal(); });
  $('presetClose').addEventListener('click', () => dlg.close());
  $('presetAdd').addEventListener('click', () => {
    const inp = $<HTMLInputElement>('presetName');
    const a = load();
    const name = inp.value.trim() || `펜 ${a.length + 1}`;
    a.push(now(name));
    save(a);
    inp.value = '';
    render();
    toast(`★ '${name}' 저장`);
  });
}

/* ================= ☁ 구글 드라이브 이어하기 ================= */
// 기기를 바꿔도 따라가는 설정 (펜·프리셋·그리기 도움·타임라인 버릇). 폴더 경로·창 배치·연결 정보는 기기마다 따로
const SYNC_SETTING_KEYS = ['penPresets', 'brush', 'brushSizes', 'sizes', 'color', 'palette', 'pressure', 'tip', 'smoothing', 'taperIn', 'taperOut',
  'curveOn', 'curveK', 'curveFair', 'curveKeep', 'curveCorner', 'autoShape', 'shapeKind', 'mirror', 'mirrorAt', 'onion', 'guide',
  'perspOn', 'perspN', 'perspRays', 'perspSnap', 'underDim', 'underAlpha', 'touchOff', 'fingerDraw', 'rotGesture',
  'tlAutoNum', 'tlFollow', 'tlLoop', 'tlMagnet', 'tlRipple', 'tlStepN', 'syncAuto'];
/** 설정 맞추기. 다른 기기 설정을 받았으면: 직접 누른 때는 새로고침해서 바로 적용, 자동일 때는 알려만 준다 */
async function syncSettingsNow(byUser: boolean) {
  try {
    if (!(await sync.syncSettings(SYNC_SETTING_KEYS))) return;
    if (byUser) { toast('☁ 다른 기기의 펜·설정을 받았습니다 — 적용하려고 다시 엽니다', 2000); await saveNowNoSync(); setTimeout(() => location.reload(), 1200); }
    else toast('☁ 다른 기기의 펜·설정을 받았습니다 — 새로고침하면 적용됩니다', 5000);
  } catch (e) { console.warn('설정 맞추기 실패', e); }
}
// 공개용 클라이언트 ID (비밀 아님 — 승인된 주소에서만 로그인 창이 열린다). 다른 ID를 쓰려면 대화창에서 바꾼다
const DEFAULT_GCLIENT = '986506485797-5cgn1oq8epebvpgodsckmulspeo5mk3p.apps.googleusercontent.com';
const gClient = () => localStorage.getItem('gClientId') || DEFAULT_GCLIENT;
let lastInput = Date.now();
for (const ev of ['pointerdown', 'pointermove', 'keydown']) window.addEventListener(ev, () => { lastInput = Date.now(); }, { passive: true, capture: true });
const sync = new DriveSync({
  clientId: gClient,
  getProject: () => project,
  applyProject: async (p) => {
    const cur = project.currentCutId;
    await setProject(p);
    if (cur && p.cuts.some((c) => c.id === cur)) { project.currentCutId = ''; await selectCut(cur); }
    await st.autosave(project);
  },
  onState: (s) => renderSync(s),
});
function renderSync(s: SyncState = sync.state) {
  const b = $('btnSync');
  b.textContent = s.busy ? '☁…' : !s.linked ? '☁' : !s.connected ? '☁⚠' : s.remoteNewer ? '☁⬇' : '☁✓';
  b.classList.toggle('on', s.connected);
  b.title = !s.linked ? '구글 드라이브 이어하기 (PC ↔ 탭) — 설정' : !s.connected ? '구글 연결이 끝났습니다 — 눌러서 다시 연결' : s.remoteNewer ? '다른 기기에서 바꾼 것이 있습니다 — 눌러서 받기' : `맞춤 ${s.last ? new Date(s.last).toLocaleTimeString() : ''} — 눌러서 지금 맞추기`;
  $('syState').textContent = `${s.connected ? '🟢 연결됨' : s.linked ? '🟡 다시 연결 필요' : '⚪ 연결 안 됨'}${s.last ? ' · 마지막 맞춤 ' + new Date(s.last).toLocaleString() : ''}${s.msg ? ' · ' + s.msg : ''}`;
}
async function syncNow(pull = true) {
  try {
    if (!sync.ok) await sync.connect();
    await saveNowNoSync();
    await sync.sync(pull);
    await syncSettingsNow(true);
    if (sync.state.msg) toast('☁ ' + sync.state.msg, 2500);
  } catch (e) { toast('☁ ' + (e as Error).message, 5000); }
}
async function saveNowNoSync() { syncHold = true; try { await saveNow(); } finally { syncHold = false; } }
let syncHold = false, syncT = 0;
function afterSaveSync() {
  if (syncHold || localStorage.getItem('syncAuto') === '0' || !sync.ok) return;
  clearTimeout(syncT);
  syncT = window.setTimeout(() => { sync.sync(Date.now() - lastInput > 30_000).then(() => syncSettingsNow(false)).catch(() => {}); }, 15_000);
}
// 1분마다 다른 기기 변경 확인 · 30초 넘게 손대지 않았으면 받아 온다
setInterval(async () => {
  if (document.visibilityState !== 'visible' || localStorage.getItem('syncAuto') === '0' || !sync.ok) return;
  try {
    if (await sync.peek() && Date.now() - lastInput > 30_000) { await sync.sync(true); toast('☁ 다른 기기에서 바꾼 것을 받았습니다', 2500); }
  } catch { /* 표시만 */ }
}, 60_000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && sync.ok) sync.peek().catch(() => {}); });
const dlgSync = $<HTMLDialogElement>('dlgSync');
function openSync() {
  $<HTMLInputElement>('syClient').value = localStorage.getItem('gClientId') || '';
  $<HTMLInputElement>('syClient').placeholder = DEFAULT_GCLIENT;
  $<HTMLInputElement>('syAuto').checked = localStorage.getItem('syncAuto') !== '0';
  $('syOrigin').textContent = location.origin;
  renderSync();
  dlgSync.showModal();
}
$('mnSync').addEventListener('click', () => { dlgMenu.close(); openSync(); });
$('btnSync').addEventListener('click', () => { if (!sync.state.linked) openSync(); else void syncNow(true); });
$('syClose').addEventListener('click', () => dlgSync.close());
const setClient = () => { const v = $<HTMLInputElement>('syClient').value.trim(); if (v) localStorage.setItem('gClientId', v); else localStorage.removeItem('gClientId'); };
$<HTMLInputElement>('syClient').addEventListener('change', setClient);
$<HTMLInputElement>('syAuto').addEventListener('change', (e) => localStorage.setItem('syncAuto', (e.target as HTMLInputElement).checked ? '1' : '0'));
$('syConnect').addEventListener('click', async () => {
  setClient();
  try { await sync.connect(); toast('☁ 구글 드라이브에 연결했습니다'); await syncNow(true); } catch (e) { toast('☁ ' + (e as Error).message, 5000); }
});
$('syNow').addEventListener('click', () => void syncNow(true));
$('syList').addEventListener('click', async () => {
  const box = $('syRemote');
  try {
    if (!sync.ok) await sync.connect();
    box.textContent = '목록 받는 중…';
    const list = await sync.listRemote();
    box.innerHTML = '';
    if (!list.length) { box.textContent = '드라이브에 올라간 프로젝트가 없습니다. 다른 기기에서 먼저 "지금 맞추기"를 누르세요.'; return; }
    for (const r of list) {
      const b = document.createElement('button');
      b.textContent = `${r.name}  ·  ${new Date(r.modified).toLocaleString()}${r.name === project.name ? '  (지금 연 것)' : ''}`;
      b.addEventListener('click', async () => {
        if (r.name === project.name) { void syncNow(true); return; }
        if (!(await confirmLeave())) return;
        await guard('드라이브에서 여는 중…', async () => {
          const p = await sync.openRemote(r.name);
          await st.clearAutosave();
          await setProject(p);
          for (const c of project.cuts) if (!c.thumbUrl) await makeThumb(c);
          renderCuts();
          await saveNowNoSync();
          await markSaved();
        });
        box.innerHTML = '';
        dlgSync.close();
        toast(`☁ 드라이브에서 열었습니다: ${r.name}`);
        await syncSettingsNow(true);
      });
      box.appendChild(b);
    }
  } catch (e) { box.textContent = ''; toast('☁ ' + (e as Error).message, 5000); }
});
$('syOff').addEventListener('click', () => { sync.disconnect(); });
renderSync();
