import './style.css';
import { cutOrder, newBlankProject, newCut, newProject, nextCutNo, uid, verTag, type Cut, type Project } from './model';
import { Editor, type Tool, type ViewMode } from './editor';
import * as st from './storage';
import { guessProjectName, pickLatest } from './importer';
import { compositeCut, type Bg } from './render';
import { BRUSHES, BRUSH_KINDS, type BrushKind } from './brushes';
import { Player, durOf, fmtTime } from './player';
import { exportVideo, canEncodeVideo } from './video';
import { baseName, exportPdf, exportPngs, notesText } from './exporter';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

let project: Project = newProject();
const editor = new Editor($('view') as HTMLCanvasElement, $('cmpCanvas') as HTMLCanvasElement, {
  change: (kind) => {
    if (kind === 'layers') renderLayers();
    else { scheduleThumb(); renderCutMeta(); }
    scheduleSave();
  },
  history: () => {
    ($('btnUndo') as HTMLButtonElement).disabled = !editor.canUndo();
    ($('btnRedo') as HTMLButtonElement).disabled = !editor.canRedo();
  },
  zoom: (pct) => { $('zoomInfo').textContent = editor.cut ? `${pct}%` : ''; },
  pen: () => { updatePenInfo(); toast('S펜을 찾았습니다. 이제 손가락은 화면 이동·확대만 합니다.'); },
  pick: (hex) => { setColor(hex); setTool(lastTool); toast(`색을 집었습니다: ${hex}`); },
  shape: (name) => toast(`✨ ${name}(으)로 바꿨습니다 (펜을 떼면 확정 · 되돌리기로 취소)`, 1800),
});
let lastTool: Tool = 'pen';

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
  return JSON.stringify([p.name, p.fps, p.cuts.map((c) => [
    c.id, c.no, c.memo, c.dialogue, c.duration, c.modified, c.persp, c.w, c.h, c.base?.size ?? 0, c.ref?.size ?? 0, c.sound?.size ?? 0, c.baseVisible,
    c.layers.map((l) => [l.id, l.visible, l.opacity, l.kind === 'draw' ? [l.blob?.size ?? 0, l.rev !== l.savedRev]
      : l.kind === 'image' ? [l.x, l.y, l.w, l.h, l.rot] : l.items]),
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
  if (ans === 'discard') return true;
  return saveProjectFile(false);
}

/* ================= 자동 저장 ================= */
let saveTimer = 0;
let saving: Promise<void> | null = null;
function scheduleSave(ms = 1500) {
  clearTimeout(saveTimer);
  saveTimer = window.setTimeout(saveNow, ms);
}
async function saveNow() {
  clearTimeout(saveTimer);
  if (saving) await saving;
  saving = st.autosave(project).catch((e) => { console.error(e); toast('자동 저장 실패: ' + e.message, 5000); });
  await saving;
  saving = null;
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
function renderCuts() {
  cutsEl.innerHTML = '';
  for (const c of project.cuts) cutsEl.appendChild(cutEl(c));
  $('empty').hidden = project.cuts.length > 0;
  renderCutMeta();
}
function cutEl(c: Cut): HTMLElement {
  const d = document.createElement('div');
  d.className = 'cut' + (c.id === project.currentCutId ? ' on' : '');
  d.dataset.id = c.id;
  d.innerHTML = `<img alt="" /><div class="meta"><span class="handle" title="끌어서 순서 바꾸기">⠿</span><span class="no"></span><span class="dur"></span></div>`;
  const img = d.querySelector('img')!;
  if (c.thumbUrl) img.src = c.thumbUrl;
  d.querySelector('.no')!.textContent = c.no;
  d.querySelector('.dur')!.textContent = durLabel(c);
  if (c.modified) d.insertAdjacentHTML('beforeend', '<span class="mod">수정</span>');
  if (c.ref) d.insertAdjacentHTML('beforeend', '<span class="ref">비교</span>');
  if (c.sound) d.querySelector('.meta')!.insertAdjacentHTML('beforeend', '<span class="snd" title="사운드 있음">🔊</span>');
  d.addEventListener('click', () => selectCut(c.id));
  setupDrag(d.querySelector('.handle') as HTMLElement, c);
  return d;
}
function updateCutThumb(c: Cut) {
  const el = cutsEl.querySelector(`[data-id="${c.id}"]`);
  if (el) el.replaceWith(cutEl(c));
}
function renderCutMeta() {
  // 현재 컷의 썸네일 칸만 갱신(번호·시간·수정 표시)
  const c = current();
  if (c) updateCutThumbLight(c);
}
function updateCutThumbLight(c: Cut) {
  const el = cutsEl.querySelector(`[data-id="${c.id}"]`);
  if (!el) return;
  el.querySelector('.no')!.textContent = c.no;
  el.querySelector('.dur')!.textContent = durLabel(c);
  const mod = el.querySelector('.mod');
  if (c.modified && !mod) el.insertAdjacentHTML('beforeend', '<span class="mod">수정</span>');
  if (!c.modified && mod) mod.remove();
}

async function selectCut(id: string) {
  if (editor.cut && editor.cut.id === id) return;
  project.currentCutId = id;
  cutsEl.querySelectorAll('.cut').forEach((e) => e.classList.toggle('on', (e as HTMLElement).dataset.id === id));
  const c = current();
  fillCutInfo();
  renderLayers();
  await editor.showCut(c);
  renderLayers();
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
      const from = project.cuts.indexOf(c);
      project.cuts.splice(from, 1);
      let to = project.cuts.findIndex((x) => x.id === over!.dataset.id);
      if (after) to++;
      project.cuts.splice(to, 0, c);
      over = null;
      renderCuts();
      scheduleSave();
    }
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', () => { over?.classList.remove('dropbefore', 'dropafter'); over = null; handle.closest('.cut')?.classList.remove('dragging'); });
}

$('btnAddCut').addEventListener('click', () => addBlankCut());
$('btnCutAddTop').addEventListener('click', () => addBlankCut());
async function addBlankCut() {
  const c = newCut(nextCutNo(project));
  const idx = project.cuts.findIndex((x) => x.id === project.currentCutId);
  project.cuts.splice(idx + 1, 0, c);
  await makeThumb(c);
  renderCuts();
  await selectCut(c.id);
  scheduleSave();
  toast(`${c.no} 컷을 추가했습니다`);
}
$('btnDupCut').addEventListener('click', () => guard('복제 중…', async () => {
  const s = current();
  if (!s) return;
  await st.flushProject(project);
  const c: Cut = {
    ...s, id: uid(), no: s.no + '_2', thumbUrl: '', modified: true, persp: s.persp ? JSON.parse(JSON.stringify(s.persp)) : null,
    layers: s.layers.map((l) => (l.kind === 'draw'
      ? { ...l, id: uid(), canvas: null, rev: 0, savedRev: 0 }
      : l.kind === 'image' ? { ...l, id: uid() }
        : { ...l, id: uid(), items: l.items.map((t) => ({ ...t, id: uid() })) })),
  };
  c.activeLayerId = c.layers[c.layers.length - 1]?.id || '';
  project.cuts.splice(project.cuts.indexOf(s) + 1, 0, c);
  await makeThumb(c);
  renderCuts();
  await selectCut(c.id);
}));
$('btnDelCut').addEventListener('click', () => deleteCurrentCut());
$('btnCutDelTop').addEventListener('click', () => deleteCurrentCut());
async function deleteCurrentCut() {
  const c = current();
  if (!c || !confirm(`${c.no} 컷을 삭제할까요?`)) return;
  const i = project.cuts.indexOf(c);
  project.cuts.splice(i, 1);
  const next = project.cuts[Math.min(i, project.cuts.length - 1)];
  project.currentCutId = '';
  renderCuts();
  if (next) await selectCut(next.id);
  else await editor.showCut(null);
  scheduleSave();
}

/* ================= 컷 정보 ================= */
const cutNo = $<HTMLInputElement>('cutNo'), cutDur = $<HTMLInputElement>('cutDur');
const cutDia = $<HTMLTextAreaElement>('cutDialogue'), cutMemo = $<HTMLTextAreaElement>('cutMemo');
const cutMod = $<HTMLInputElement>('cutModified');
function fillCutInfo() {
  const c = current();
  for (const el of [cutNo, cutDur, cutDia, cutMemo, cutMod]) el.disabled = !c;
  cutNo.value = c?.no || '';
  cutDur.value = c ? String(round3(c.duration)) : '';
  fillFrames();
  cutDia.value = c?.dialogue || '';
  cutMemo.value = c?.memo || '';
  cutMod.checked = !!c?.modified;
  $<HTMLInputElement>('baseVisible').checked = c ? c.baseVisible : true;
}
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
cutNo.addEventListener('input', onInfo((c) => { c.no = cutNo.value.trim() || c.no; }, false));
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
  const total = project.cuts.reduce((t, x) => t + durOf(x), 0);
  $('totalDur').textContent = project.cuts.length ? `전체 ${project.cuts.length}컷 · ${fmtTime(total, fpsOf())} (${Math.round(total * fpsOf())}프레임)` : '';
}
cutFrames.addEventListener('input', onInfo((c) => {
  const f = parseInt(cutFrames.value, 10);
  if (!isNaN(f) && f >= 0) { c.duration = round3(f / fpsOf()); cutDur.value = String(c.duration); }
  fillFrames();
}));
projFps.addEventListener('change', () => {
  project.fps = +projFps.value || 24;
  fillFrames();
  renderCuts();
  scheduleSave();
});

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
  c.sound = blob;
  c.soundName = f.name;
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
  c.duration = round3(Math.ceil(len * fpsOf() - 0.001) / fpsOf());
  c.modified = true;
  fillCutInfo();
  renderCuts();
  scheduleSave();
  toast(`컷 길이를 ${c.duration}초 (${Math.round(c.duration * fpsOf())}프레임)로 맞췄습니다`);
});
$('sndDel').addEventListener('click', () => {
  const c = current();
  if (!c?.sound || !confirm(`이 컷의 소리(${c.soundName})를 뺄까요?`)) return;
  stopPreview();
  c.sound = null;
  c.soundName = '';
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
  player.open(project.cuts, current(), exportBg(), fpsOf(), (c) => { if (c) selectCut(c.id); });
});
cutDia.addEventListener('input', onInfo((c) => { c.dialogue = cutDia.value; }));
cutMemo.addEventListener('input', onInfo((c) => { c.memo = cutMemo.value; }));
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
    d.innerHTML = `<button class="eye" title="보이기/숨기기">${l.visible ? '👁' : '—'}</button><input class="lname" /><span class="kind">${l.kind === 'draw' ? '그림' : l.kind === 'image' ? '이미지' : '글자'}</span>`;
    const name = d.querySelector('.lname') as HTMLInputElement;
    name.value = l.name;
    name.addEventListener('change', () => { l.name = name.value; scheduleSave(); });
    d.querySelector('.eye')!.addEventListener('click', (e) => {
      e.stopPropagation();
      l.visible = !l.visible;
      renderLayers();
      editor.render();
      scheduleThumb();
      scheduleSave();
    });
    d.addEventListener('click', () => { c.activeLayerId = l.id; renderLayers(); });
    box.appendChild(d);
  }
  $<HTMLInputElement>('layerOpacity').value = String(Math.round((active?.opacity ?? 1) * 100));
}
$('btnAddDraw').addEventListener('click', () => editor.addLayer('draw'));
$('btnAddText').addEventListener('click', () => editor.addLayer('text'));
$<HTMLInputElement>('layerOpacity').addEventListener('input', (e) => {
  const l = editor.activeLayer();
  if (!l) return;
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
  if (t !== 'text') editor.commitTextEdit();
  if (t !== 'text' && t !== 'select') editor.selText = null;
  if (t !== 'select') editor.selImg = null;
  editor.render();
  editor.tool = t;
  if (t !== 'picker') lastTool = t;
  document.querySelectorAll<HTMLElement>('#tools .tool').forEach((b) => b.classList.toggle('on', b.dataset.tool === t));
  $('view').style.cursor = t === 'picker' ? 'crosshair' : '';
  if (t === 'pen' || t === 'eraser') { sizeIn.min = '1'; sizeIn.max = t === 'pen' ? '80' : '200'; sizeIn.value = String(editor.sizes[t]); }
  else if (t === 'text') { sizeIn.min = '8'; sizeIn.max = '200'; sizeIn.value = String(editor.textSize); }
  sizeIn.disabled = t === 'hand' || t === 'select' || t === 'picker';
  updateSizeDot();
}
document.querySelectorAll<HTMLElement>('#tools .tool').forEach((b) => b.addEventListener('click', () => setTool(b.dataset.tool as Tool)));
sizeIn.addEventListener('input', () => {
  const v = +sizeIn.value;
  if (editor.tool === 'pen' || editor.tool === 'eraser') editor.sizes[editor.tool] = v;
  else if (editor.tool === 'text') editor.textSize = v;
  if (editor.tool === 'pen') { brushSizes[editor.brush] = v; localStorage.setItem('brushSizes', JSON.stringify(brushSizes)); }
  updateSizeDot();
  localStorage.setItem('sizes', JSON.stringify({ ...editor.sizes, text: editor.textSize }));
});
function updateSizeDot() {
  const v = +sizeIn.value;
  $('sizeVal').textContent = String(v);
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
  editor.sizes.pen = brushSizes[k] ?? BRUSHES[k].size;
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
$('optClose').addEventListener('click', () => dlgPenOpt.close());
$('optReset').addEventListener('click', () => {
  for (const [, key] of penOpts) { editor[key] = 0; localStorage.setItem(key, '0'); }
  renderPenOpt();
});

/* ---- 투시 가이드 ---- */
const dlgPersp = $<HTMLDialogElement>('dlgPersp');
function renderPersp() {
  $('btnPersp').classList.toggle('on', editor.perspOn);
  $<HTMLInputElement>('perspShow').checked = editor.perspOn;
  const n = editor.cut?.persp?.n || editor.perspN;
  document.querySelectorAll<HTMLInputElement>('input[name="perspN"]').forEach((r) => { r.checked = +r.value === n; });
  $<HTMLInputElement>('perspRays').value = String(editor.perspRays);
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
$('perspClose').addEventListener('click', () => dlgPersp.close());
renderPersp();

/* ---- 펜 끝 모양 ---- */
document.querySelectorAll<HTMLInputElement>('input[name="penTip"]').forEach((r) => {
  r.checked = r.value === editor.tip;
  r.addEventListener('change', () => { editor.tip = r.value as 'round' | 'square'; localStorage.setItem('tip', editor.tip); });
});

$('btnUndo').addEventListener('click', () => editor.undo());
$('btnRedo').addEventListener('click', () => editor.redo());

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

$('btnCuts').addEventListener('click', () => { $('cutlist').classList.toggle('closed'); });
$('btnSide').addEventListener('click', () => { $('side').classList.toggle('closed'); });

const fingerIn = $<HTMLInputElement>('fingerDraw');
fingerIn.checked = localStorage.getItem('fingerDraw') === '1';
editor.fingerDraw = fingerIn.checked;
fingerIn.addEventListener('change', () => {
  editor.fingerDraw = fingerIn.checked;
  localStorage.setItem('fingerDraw', fingerIn.checked ? '1' : '0');
  updatePenInfo();
});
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
  if (!(await startFreshIfAsked())) return;
  await guard('폴더 읽는 중…', async () => importFiles(await st.readDirFiles(dir), impTarget()));
});
$('impFiles').addEventListener('click', () => $('fileImages').click());
$<HTMLInputElement>('fileImages').addEventListener('change', async (e) => {
  const inp = e.target as HTMLInputElement;
  const files = [...(inp.files || [])];
  inp.value = '';
  if (!files.length) return;
  dlgImport.close();
  if (!(await startFreshIfAsked())) return;
  await guard('이미지 불러오는 중…', () => importFiles(files, impTarget()));
});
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
function vidKey() { return [vidSize().join('x'), ...['vidSubs', 'vidLabel', 'vidSound'].map((id) => $<HTMLInputElement>(id).checked)].join(','); }
function renderVidOpts() {
  const mp4 = radio('expFmt') === 'mp4';
  $('vidOpts').hidden = !mp4;
  $('expNotesWrap').hidden = mp4;
  $('vidCustom').hidden = $<HTMLSelectElement>('vidSize').value !== 'custom';
  if (!mp4) return;
  const cuts = scopeCuts();
  const sec = cuts.reduce((t, c) => t + durOf(c), 0);
  const snd = cuts.filter((c) => c.sound).length;
  $('vidInfo').textContent = canEncodeVideo()
    ? `${cuts.length}컷 · ${fmtTime(sec, fpsOf())} · ${fpsOf()}fps · 소리 있는 컷 ${snd}개. 긴 영상은 만드는 데 몇 분 걸릴 수 있어요.`
    : '이 브라우저는 영상 만들기를 지원하지 않습니다. 크롬 최신판을 써 주세요.';
}
document.querySelectorAll('#dlgExport input, #dlgExport select').forEach((i) => i.addEventListener('change', renderVidOpts));
function expKey() { return [radio('expScope'), radio('expFmt'), $<HTMLInputElement>('expNotes').checked, project.version, exportBg(), vidKey()].join('|'); }
document.querySelectorAll('#dlgExport input').forEach((i) => i.addEventListener('change', () => { prepared = null; $('expStatus').textContent = ''; }));

async function buildExport(): Promise<File[] | null> {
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
    const blob = await exportVideo(cuts, {
      w, h, fps: fpsOf(), bg: exportBg(),
      subs: $<HTMLInputElement>('vidSubs').checked, label: $<HTMLInputElement>('vidLabel').checked, sound: $<HTMLInputElement>('vidSound').checked,
    }, (m) => busy(true, m));
    return [new File([blob], `${baseName(project)}_${w}x${h}.mp4`, { type: 'video/mp4' })];
  }
  if (fmt === 'png') return exportPngs(project, cuts, notes, prog, exportBg());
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

/* ================= 단축키 ================= */
const typing = () => {
  const a = document.activeElement as HTMLElement | null;
  return !!a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && !['range', 'checkbox', 'radio', 'color'].includes((a as HTMLInputElement).type)));
};
window.addEventListener('keydown', (e) => {
  if (!$('player').hidden) return;
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === 's') { e.preventDefault(); saveProjectFile(false); return; }
  if (typing()) { if (e.key === 'Escape') editor.commitTextEdit(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'z') { e.preventDefault(); e.shiftKey ? editor.redo() : editor.undo(); return; }
  if ((e.ctrlKey || e.metaKey) && k === 'y') { e.preventDefault(); editor.redo(); return; }
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  if (k === 'p' || k === 'b') setTool('pen');
  else if (k === 'e') setTool('eraser');
  else if (k === 't') setTool('text');
  else if (k === 'h') setTool('hand');
  else if (k === 'v') setTool('select');
  else if (k === 'i') setTool('picker');
  else if (k === 'enter') $('btnPlay').click();
  else if (k === '0') editor.fit();
  else if (k === ' ') { editor.spaceDown = true; e.preventDefault(); }
  else if (k === 'delete' || k === 'backspace') editor.deleteSelectedText();
  else if (k === '[' || k === ']') { sizeIn.value = String(+sizeIn.value + (k === ']' ? 2 : -2)); sizeIn.dispatchEvent(new Event('input')); }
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
  editor.setProject(p);
  renderProjectHead();
  renderCuts();
  fillCutInfo();
  const first = current() || p.cuts[0];
  project.currentCutId = '';
  if (first) await selectCut(first.id);
  else { await editor.showCut(null); renderLayers(); }
}

async function start() {
  try {
    const s = JSON.parse(localStorage.getItem('sizes') || 'null');
    if (s) { editor.sizes.pen = s.pen || 6; editor.sizes.eraser = s.eraser || 30; editor.textSize = s.text || 48; }
    if (brushSizes[editor.brush]) editor.sizes.pen = brushSizes[editor.brush]!;
  } catch { /* 무시 */ }
  setColor(localStorage.getItem('color') || '#e53935');
  setTool('pen');
  updatePenInfo();
  if (window.innerWidth < 900) $('side').classList.add('closed');
  let p: Project | null = null;
  try { p = await st.loadAutosave(); } catch (e) { console.error(e); toast('이전 작업을 불러오지 못했습니다'); }
  await setProject(p || newProject());
  if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  if ('serviceWorker' in navigator && location.protocol !== 'file:' && !import.meta.env.DEV) {
    navigator.serviceWorker.register('./sw.js').catch(console.error);
  }
}
start();
