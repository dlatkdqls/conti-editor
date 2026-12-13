// 편집 화면: 그리기(S펜 필압), 지우개, 글자, 화면 이동·확대, 실행 취소
import { applyCon, camMoveShort, conChain, conPose, defaultCam, makeCon, poseAt, type ObjCon, type ObjKey, newDrawLayer, newImageLayer, newTextLayer, shotOf, uid, type Cam, type CamRect, type Persp, type Cut, type DrawLayer, type ImageLayer, type Layer, type Project, type TextItem, type TextLayer } from './model';
import { bitmap, compositeCut, drawImageLayer, drawText, textBox } from './render';
import { flushLayer } from './storage';
import { cleanCurve, outline, recognize } from './shapes';
import { BRUSHES, BRUSH_KINDS, brushWidth, oilBristles, pencilPattern, type BrushKind, type Pt } from './brushes';

export type Tool = 'select' | 'pen' | 'eraser' | 'text' | 'hand' | 'picker' | 'fill' | 'shape' | 'lasso' | 'camera';
export const ASPECTS: Record<string, number> = { '16:9': 16 / 9, '1.85': 1.85, '2.39': 2.39, '4:3': 4 / 3, '1:1': 1, '9:16': 9 / 16, '4:5': 4 / 5 };
export type ShapeKind = 'line' | 'arrow' | 'rect' | 'ellipse';
export type MirrorMode = 'off' | 'x' | 'y' | 'xy';
/** 보기: 콘티만, 3D만, 나란히(왼쪽 3D·오른쪽 콘티), 겹쳐(콘티 위에 3D 반투명) */
export type ViewMode = 'base' | '3d' | 'side' | 'overlay';
export type CompareMode = ViewMode;
const VIEWS: ViewMode[] = ['base', '3d', 'side', 'overlay'];
const savedView = localStorage.getItem('viewMode') as ViewMode | null;

type Action =
  | { t: 'raster'; layer: DrawLayer; x: number; y: number; before: ImageData; after: ImageData }
  | { t: 'text'; layer: TextLayer; before: TextItem[]; after: TextItem[] }
  | { t: 'img'; layer: ImageLayer; before: Geo; after: Geo }
  | { t: 'layers'; before: Layer[]; after: Layer[] }
  | { t: 'keys'; layer: ImageLayer; before: ObjKey[]; after: ObjKey[]; gb: Geo & { op: number }; ga: Geo & { op: number } }
  | { t: 'con'; layer: ImageLayer; before?: ObjCon; after?: ObjCon; gb: Geo; ga: Geo }
  | { t: 'multi'; list: Action[] };

type Geo = { x: number; y: number; w: number; h: number; rot: number };
const geo = (l: ImageLayer): Geo => ({ x: l.x, y: l.y, w: l.w, h: l.h, rot: l.rot });

interface History { undo: Action[]; redo: Action[] }

const MAX_HISTORY = 50;
const KEEP_LOADED = 3; // 메모리에 올려 두는 컷 수

const cloneItems = (a: TextItem[]) => a.map((t) => ({ ...t }));

export interface EditorEvents {
  change: (kind: 'content' | 'layers') => void;
  history: () => void;
  zoom: (pct: number) => void;
  pen: () => void;
  pick: (hex: string) => void;
  shape?: (name: string) => void;
  mirrorMoved?: () => void;
  /** 손가락 톡: 2 = 되돌리기, 3 = 다시 하기 */
  tap?: (fingers: number) => void;
  /** 화면 회전이 바뀜 (도) */
  rotated?: (deg: number) => void;
  lasso?: (active: boolean) => void;
  /** 우클릭으로 객체를 골랐을 때 (null = 빈 곳) */
  picked?: (l: Layer | null) => void;
  /** 오브젝트 키가 바뀌었을 때 */
  keys?: () => void;
  /** 올가미로 떼어 낸 부분을 오브젝트로 만들었을 때 */
  object?: (l: ImageLayer) => void;
  /** 카메라 프레임을 바꿨을 때 (바꾸기 전 값) */
  cam?: (before: Cam | null) => void;
}

const lsj = <T>(k: string, d: T): T => { try { return { ...d, ...JSON.parse(localStorage.getItem(k) || '{}') }; } catch { return d; } };

export class Editor {
  project: Project | null = null;
  cut: Cut | null = null;
  tool: Tool = 'pen';
  color = '#e53935';
  sizes: Record<'pen' | 'eraser', number> = { pen: 6, eraser: 30 };
  textSize = 48;
  compare: ViewMode = savedView && VIEWS.includes(savedView) ? savedView : 'base';
  overlayAlpha = 0.5;
  fingerDraw = false;
  /** 터치 끄기: 그림 칸에서 손가락·손바닥 입력을 모두 무시 (펜·마우스만) */
  touchOff = false;
  brush: BrushKind = BRUSH_KINDS.includes(localStorage.getItem('brush') as BrushKind) ? localStorage.getItem('brush') as BrushKind : 'pen';
  pressureOn = localStorage.getItem('pressure') !== '0';
  /** 시작·끝을 가늘게 하는 길이(0~100), 손떨림 보정(0~10) */
  taperIn = +(localStorage.getItem('taperIn') || 0);
  taperOut = +(localStorage.getItem('taperOut') || 0);
  smoothing = +(localStorage.getItem('smoothing') || 0);
  /** 펜을 떼지 않고 멈추면 직선·원·세모·네모로 바꾼다 */
  autoShape = localStorage.getItem('autoShape') !== '0';
  /** 펜을 떼면 곡선 정리 (웨이브 등), 세기 1~10 */
  curveOn = localStorage.getItem('curveOn') === '1';
  curveK = +(localStorage.getItem('curveK') || 5);
  /** 곡률 고르게 0~10 (굽은 정도가 들쭉날쭉한 곳을 고르게) */
  curveFair = +(localStorage.getItem('curveFair') ?? 5);
  /** 시작·끝 살리기 0~20 (양 끝을 화면 세기×5px만큼 그린 그대로 둔다) */
  curveKeep = +(localStorage.getItem('curveKeep') ?? 4);
  /** 꺾임 살리기 0~20 (0 = 끔, 올릴수록 덜 꺾인 곳까지 살린다) */
  curveCorner = +(localStorage.getItem('curveCorner') ?? 10);
  /** 펜 끝 모양 */
  tip: 'round' | 'square' = localStorage.getItem('tip') === 'square' ? 'square' : 'round';
  /** 투시 가이드 */
  perspOn = localStorage.getItem('perspOn') === '1';
  perspN: 1 | 2 | 3 = (+(localStorage.getItem('perspN') || 2) as 1 | 2 | 3) || 2;
  perspRays = +(localStorage.getItem('perspRays') || 36);
  private vpDrag: { id: number; i: number } | null = null;
  /** 미러 그리기 */
  mirror: MirrorMode = (['off', 'x', 'y', 'xy'].includes(localStorage.getItem('mirror') || '') ? localStorage.getItem('mirror') : 'off') as MirrorMode;
  /** 대칭 기준점 (컷 비율 0~1, 가운데 0.5) — 보라색 동그라미를 끌어 옮긴다 */
  mirrorAt: { x: number; y: number } = (() => { try { const v = JSON.parse(localStorage.getItem('mirrorAt') || ''); if (isFinite(v.x) && isFinite(v.y)) return v; } catch { /* 없음 */ } return { x: 0.5, y: 0.5 }; })();
  /** 화면만 좌우로 뒤집어 보기 */
  flipView = false;
  /** 화면 회전(라디안) — 그림은 그대로, 보는 각도만. 두 손가락으로 돌린다 */
  rot = 0;
  /** 지금 레이어 아래(밑그림·콘티 그림 포함)를 흐리게 보기 — 화면에서만, 저장·내보내기는 그대로 */
  underDim = localStorage.getItem('underDim') === '1';
  underAlpha = +(localStorage.getItem('underAlpha') || 0.3);
  rotGesture = localStorage.getItem('rotGesture') !== '0';
  /** 손가락 톡 판정 */
  private tapS: { t0: number; max: number; moved: boolean; start: Map<number, { x: number; y: number }>; view: { scale: number; ox: number; oy: number; rot: number } } | null = null;
  /** 투시 스냅: 선을 소실점 방향으로 */
  perspSnap = localStorage.getItem('perspSnap') === '1';
  shapeKind: ShapeKind = (['line', 'arrow', 'rect', 'ellipse'].includes(localStorage.getItem('shapeKind') || '') ? localStorage.getItem('shapeKind') : 'line') as ShapeKind;
  fillTol = 40;
  /** 펜을 누른 뒤 따로 처리하는 끌기 (도형·올가미·카메라 등) */
  private drag: { id: number; move: (e: PointerEvent) => void; up: (e: PointerEvent, cancelled: boolean) => void } | null = null;
  private shapeDrag: { a: { x: number; y: number }; b: { x: number; y: number } } | null = null;
  private lassoPath: { x: number; y: number }[] | null = null;
  float: {
    layer: DrawLayer; canvas: HTMLCanvasElement; x: number; y: number; w: number; h: number; rot: number; fx: number; fy: number;
    before: ImageData;
  } | null = null;
  penSeen = localStorage.getItem('penSeen') === '1';
  /** 어니언 스킨: 앞(빨강)·뒤(초록) 컷을 옅게 */
  onion = lsj('onion', { on: false, prev: true, next: true, alpha: 0.3, shot: false });
  /** 화면비 가이드·세이프 영역 */
  guide = lsj('guide', { aspect: '', safe: false, center: false });
  private onionCache = new Map<Cut, { key: Blob | null; cv: Promise<HTMLCanvasElement> }>();
  private camDrag: { which: 'a' | 'b'; mode: 'move' | 'scale'; start: CamRect; px: number; py: number; before: Cam; both?: boolean; other?: CamRect } | null = null;

  private ctx: CanvasRenderingContext2D;
  private cmpCtx: CanvasRenderingContext2D;
  private dpr = 1;
  private scale = 1;
  private ox = 0;
  private oy = 0;
  private fitted = false;
  /** 직접 확대·이동하기 전까지는 화면 크기가 바뀌면 다시 맞춘다 */
  private autoFit = true;
  private viewW = 0;
  private viewH = 0;
  private lastW = 0;
  private lastH = 0;
  private baseBmp: ImageBitmap | null = null;
  private refBmp: ImageBitmap | null = null;
  private hist = new Map<string, History>();
  private loaded: Cut[] = [];
  private raf = 0;
  private loadToken = 0;

  // 입력 상태
  private touches = new Map<number, { x: number; y: number }>();
  private gesture: { cx: number; cy: number; dist: number; scale: number; ox: number; oy: number; a: number; rot: number; lx: number; ly: number } | null = null;
  private stroke: {
    id: number; layer: DrawLayer; erase: boolean; pts: Pt[]; kind: BrushKind;
    pattern: CanvasPattern | string | null; bristles: string[];
    sx: number; sy: number; rawX: number; rawY: number;
    mir: MirrorMode; snapO: { x: number; y: number } | null; snapD: { x: number; y: number } | null;
    shaped: boolean; holdX: number; holdY: number; holdTimer: number;
    minX: number; minY: number; maxX: number; maxY: number; pointerType: string;
  } | null = null;
  private scratch = document.createElement('canvas');
  /** 반투명 붓은 여기에 진하게 그려 두고, 화면·레이어에는 투명도를 줘서 얹는다 (획이 길어져도 느려지지 않게) */
  private strokeBuf = document.createElement('canvas');
  private panDrag: { id: number; x: number; y: number; ox: number; oy: number; rc?: boolean; p?: { x: number; y: number } } | null = null;
  private penDown = false;
  private textDrag: { id: number; item: TextItem; layer: TextLayer; dx: number; dy: number; before: TextItem[]; moved: boolean; sx: number; sy: number } | null = null;

  // 이미지 선택·변형
  private _selImg: ImageLayer | null = null;
  /** 지금 고른 것 바로 앞에 고른 오브젝트 (Maya처럼 먼저 고른 것 = 맞추기 기준) */
  prevImg: ImageLayer | null = null;
  private lastImg: ImageLayer | null = null;
  get selImg(): ImageLayer | null { return this._selImg; }
  set selImg(l: ImageLayer | null) {
    if (l && l !== this.lastImg) { this.prevImg = this.lastImg; this.lastImg = l; }
    this._selImg = l;
  }
  /** 기준(①)·맞출 것(②) 표시를 그림 칸에 보일지 (🔗 맞추기 상자가 열려 있을 때) */
  conHint = false;
  private imgBmp = new WeakMap<ImageLayer, ImageBitmap>();
  private imgDrag: { id: number; mode: 'move' | 'scale' | 'rotate'; layer: ImageLayer; before: Geo; px: number; py: number; d0: number; a0: number } | null = null;

  // 글자 편집
  selText: { item: TextItem; layer: TextLayer } | null = null;
  private textEdit: { item: TextItem; layer: TextLayer; before: TextItem[]; isNew: boolean } | null = null;

  constructor(private view: HTMLCanvasElement, private cmp: HTMLCanvasElement, private ev: EditorEvents) {
    this.ctx = view.getContext('2d')!;
    this.cmpCtx = cmp.getContext('2d')!;
    const ro = new ResizeObserver(() => this.resize());
    ro.observe(view.parentElement!);
    ro.observe(cmp.parentElement!);
    view.addEventListener('pointerdown', (e) => this.onDown(e));
    view.addEventListener('pointermove', (e) => this.onMove(e));
    view.addEventListener('pointerup', (e) => this.onUp(e));
    view.addEventListener('pointercancel', (e) => this.onUp(e, true));
    view.addEventListener('lostpointercapture', (e) => { if (this.stroke?.id === e.pointerId) this.onUp(e); });
    view.addEventListener('wheel', (e) => this.onWheel(e), { passive: false });
    view.addEventListener('contextmenu', (e) => e.preventDefault());
    this.setupTextPanel();
  }

  /* ================= 컷 열기 ================= */
  setProject(p: Project) {
    this.project = p;
    this.hist.clear();
    this.loaded = [];
    this.cut = null;
    this.selText = null;
    this.closeTextPanel(false);
  }

  async showCut(cut: Cut | null) {
    if (this.float) this.lassoCommit();
    this.commitTextEdit();
    this.selText = null;
    this.selImg = null;
    this.prevImg = this.lastImg = null;
    const token = ++this.loadToken;
    this.cut = cut;
    this.baseBmp = null;
    this.refBmp = null;
    if (!cut) { this.render(); this.ev.history(); return; }
    for (const l of cut.layers) {
      if (l.kind === 'draw') await this.ensureCanvas(cut, l);
      else if (l.kind === 'image' && !this.imgBmp.has(l)) this.imgBmp.set(l, await bitmap(l.blob));
    }
    const base = cut.base ? await bitmap(cut.base) : null;
    const ref = cut.ref ? await bitmap(cut.ref) : null;
    if (token !== this.loadToken) return;
    this.baseBmp = base;
    this.refBmp = ref;
    const lab = document.getElementById('compareLabel');
    if (lab) lab.textContent = cut.refName ? `3D: ${cut.refName}` : '3D 이미지';
    this.loaded = [cut, ...this.loaded.filter((c) => c !== cut)];
    while (this.loaded.length > KEEP_LOADED) await this.unload(this.loaded.pop()!);
    // 크기가 다른 컷으로 바뀌었거나 직접 확대하지 않았으면 화면에 맞춘다
    const sizeChanged = this.lastW !== cut.w || this.lastH !== cut.h;
    this.lastW = cut.w;
    this.lastH = cut.h;
    if (!this.fitted || this.autoFit || sizeChanged) this.fit();
    this.ensurePersp();
    this.render();
    this.ev.history();
  }

  private async ensureCanvas(cut: Cut, l: DrawLayer) {
    if (l.canvas) return;
    const c = document.createElement('canvas');
    c.width = cut.w;
    c.height = cut.h;
    if (l.blob) c.getContext('2d')!.drawImage(await bitmap(l.blob), 0, 0);
    l.canvas = c;
  }

  private async unload(cut: Cut) {
    for (const l of cut.layers) {
      if (l.kind !== 'draw' || !l.canvas) continue;
      await flushLayer(l);
      if (l.rev === l.savedRev && this.cut !== cut) l.canvas = null;
    }
    this.hist.delete(cut.id);
  }

  /* ================= 레이어 ================= */
  activeLayer(): Layer | null {
    const c = this.cut;
    if (!c) return null;
    return c.layers.find((l) => l.id === c.activeLayerId) || c.layers[c.layers.length - 1] || null;
  }

  private drawTarget(): DrawLayer | null {
    const c = this.cut!;
    const a = this.activeLayer();
    if (a?.kind === 'draw') return a;
    // 글자 레이어가 골라져 있으면 가장 위의 그림 레이어를 쓴다
    for (let i = c.layers.length - 1; i >= 0; i--) {
      const l = c.layers[i];
      if (l.kind === 'draw') { c.activeLayerId = l.id; this.ev.change('layers'); return l; }
    }
    const nl = newDrawLayer('그림');
    nl.canvas = document.createElement('canvas');
    nl.canvas.width = c.w;
    nl.canvas.height = c.h;
    c.layers.push(nl);
    c.activeLayerId = nl.id;
    this.ev.change('layers');
    return nl;
  }

  private textTarget(): TextLayer {
    const c = this.cut!;
    const a = this.activeLayer();
    if (a?.kind === 'text') return a;
    for (let i = c.layers.length - 1; i >= 0; i--) {
      const l = c.layers[i];
      if (l.kind === 'text') { c.activeLayerId = l.id; this.ev.change('layers'); return l; }
    }
    const nl = newTextLayer('글자');
    c.layers.push(nl);
    c.activeLayerId = nl.id;
    this.ev.change('layers');
    return nl;
  }

  addLayer(kind: 'draw' | 'text') {
    const c = this.cut;
    if (!c) return;
    const n = c.layers.filter((l) => l.kind === kind).length + 1;
    let l: Layer;
    if (kind === 'draw') {
      const d = newDrawLayer(`그림 ${n}`);
      d.canvas = document.createElement('canvas');
      d.canvas.width = c.w;
      d.canvas.height = c.h;
      l = d;
    } else l = newTextLayer(`글자 ${n}`);
    const idx = c.layers.findIndex((x) => x.id === c.activeLayerId);
    c.layers.splice(idx >= 0 ? idx + 1 : c.layers.length, 0, l);
    c.activeLayerId = l.id;
    this.ev.change('layers');
    this.render();
  }

  clearActiveLayer() {
    const c = this.cut;
    const l = this.activeLayer();
    if (!c || !l) return;
    if (l.kind === 'draw' && l.canvas) {
      const g = l.canvas.getContext('2d')!;
      const before = g.getImageData(0, 0, c.w, c.h);
      g.clearRect(0, 0, c.w, c.h);
      const after = g.getImageData(0, 0, c.w, c.h);
      this.push({ t: 'raster', layer: l, x: 0, y: 0, before, after });
      l.rev++;
    } else if (l.kind === 'image') {
      this.removeLayer(l);
      return;
    } else if (l.kind === 'text') {
      const before = cloneItems(l.items);
      l.items = [];
      this.push({ t: 'text', layer: l, before, after: [] });
    }
    this.contentChanged();
  }

  /* ================= 실행 취소 ================= */
  private h(): History {
    const id = this.cut!.id;
    let h = this.hist.get(id);
    if (!h) { h = { undo: [], redo: [] }; this.hist.set(id, h); }
    return h;
  }
  private push(a: Action) {
    const h = this.h();
    (a as Action & { at?: number }).at = Date.now();
    h.undo.push(a);
    if (h.undo.length > MAX_HISTORY) h.undo.shift();
    h.redo = [];
    this.ev.history();
  }
  canUndo() { return !!this.cut && (this.hist.get(this.cut.id)?.undo.length || 0) > 0; }
  canRedo() { return !!this.cut && (this.hist.get(this.cut.id)?.redo.length || 0) > 0; }
  /** 마지막 그림 작업 시각 (컷 단위 되돌리기와 섞어 쓰기용) */
  undoAt(): number { const a = this.cut && this.hist.get(this.cut.id)?.undo.slice(-1)[0]; return a ? (a as Action & { at?: number }).at || 0 : 0; }
  redoAt(): number { const a = this.cut && this.hist.get(this.cut.id)?.redo.slice(-1)[0]; return a ? (a as Action & { at?: number }).at || 0 : 0; }
  undo() { if (this.float) { this.lassoCancel(); return; } this.step(true); }
  redo() { this.step(false); }
  private step(isUndo: boolean) {
    if (!this.cut) return;
    this.commitTextEdit();
    const h = this.h();
    const a = (isUndo ? h.undo : h.redo).pop();
    if (!a) return;
    (isUndo ? h.redo : h.undo).push(a);
    this.apply(a, isUndo);
    this.ev.history();
    this.contentChanged();
  }
  private apply(a: Action, isUndo: boolean) {
    if (a.t === 'multi') { for (const x of isUndo ? a.list.slice().reverse() : a.list) this.apply(x, isUndo); return; }
    if (a.t === 'raster') {
      if (a.layer.canvas) {
        a.layer.canvas.getContext('2d')!.putImageData(isUndo ? a.before : a.after, a.x, a.y);
        a.layer.rev++;
      }
    } else if (a.t === 'text') {
      a.layer.items = cloneItems(isUndo ? a.before : a.after);
      this.selText = null;
    } else if (a.t === 'img') {
      Object.assign(a.layer, isUndo ? a.before : a.after);
    } else if (a.t === 'con') {
      const v = isUndo ? a.before : a.after;
      if (v) a.layer.con = { ...v }; else delete a.layer.con;
      Object.assign(a.layer, isUndo ? a.gb : a.ga);
      this.ev.keys?.();
    } else if (a.t === 'keys') {
      a.layer.keys = (isUndo ? a.before : a.after).map((k) => ({ ...k }));
      const g = isUndo ? a.gb : a.ga;
      Object.assign(a.layer, { x: g.x, y: g.y, w: g.w, h: g.h, rot: g.rot, opacity: g.op });
      this.ev.keys?.();
    } else {
      const c = this.cut!;
      c.layers = (isUndo ? a.before : a.after).slice();
      if (!c.layers.some((l) => l.id === c.activeLayerId)) c.activeLayerId = c.layers[c.layers.length - 1]?.id || '';
      if (this.selImg && !c.layers.includes(this.selImg)) this.selImg = null;
      this.ev.change('layers');
    }
  }

  /** 이 컷의 그림(그리기 레이어)을 모두 지운다 — 이미지·글자는 그대로, 되돌리기 한 번에 돌아온다. 지운 레이어 수 */
  clearAllDrawing(): number {
    const c = this.cut;
    if (!c) return 0;
    if (this.float) this.lassoCommit();
    const list: Action[] = [];
    for (const l of c.layers) {
      if (l.kind !== 'draw' || !l.canvas) continue;
      const g = l.canvas.getContext('2d')!;
      const before = g.getImageData(0, 0, c.w, c.h);
      if (!before.data.some((v, i) => (i & 3) === 3 && v)) continue; // 이미 빈 레이어
      g.clearRect(0, 0, c.w, c.h);
      list.push({ t: 'raster', layer: l, x: 0, y: 0, before, after: g.getImageData(0, 0, c.w, c.h) });
      l.rev++;
    }
    if (!list.length) return 0;
    this.push({ t: 'multi', list });
    this.contentChanged();
    return list.length;
  }

  private contentChanged() {
    if (this.cut) this.cut.modified = true;
    this.render();
    this.ev.change('content');
  }

  /* ================= 화면 ================= */
  private resize() {
    this.dpr = window.devicePixelRatio || 1;
    for (const c of [this.view, this.cmp]) {
      const r = c.parentElement!.getBoundingClientRect();
      if (!r.width) continue;
      c.width = Math.round(r.width * this.dpr);
      c.height = Math.round(r.height * this.dpr);
    }
    const r = this.view.parentElement!.getBoundingClientRect();
    const dw = r.width - this.viewW, dh = r.height - this.viewH;
    const had = this.viewW > 0;
    this.viewW = r.width;
    this.viewH = r.height;
    // 칸이 크게 바뀌면(화면 돌리기, 칸 열고 닫기, 타임라인) 확대해 둔 상태여도 다시 맞춘다
    const big = had && (Math.abs(dw) > Math.max(40, this.viewW * 0.08) || Math.abs(dh) > Math.max(40, this.viewH * 0.08));
    if (this.cut && (!this.fitted || this.autoFit || big)) { this.fit(); return; }
    // 확대해 둔 상태면 배율은 두고 가운데만 유지한다
    if (had) { this.ox += dw / 2; this.oy += dh / 2; }
    this.render();
  }

  fit() {
    const r = this.view.getBoundingClientRect();
    if (!this.cut || !r.width) return;
    const m = 24;
    const hadRot = this.rot !== 0;
    this.rot = 0;
    if (hadRot) this.ev.rotated?.(0);
    this.scale = Math.min((r.width - m * 2) / this.cut.w, (r.height - m * 2) / this.cut.h);
    this.ox = (r.width - this.cut.w * this.scale) / 2;
    this.oy = (r.height - this.cut.h * this.scale) / 2;
    this.fitted = true;
    this.autoFit = true;
    this.render();
  }

  setCompare(mode: CompareMode) {
    this.compare = mode;
    // 패널 크기가 바뀐 뒤 다시 맞춘다
    requestAnimationFrame(() => { this.resize(); this.fit(); });
  }

  render() {
    if (this.raf) return;
    this.raf = requestAnimationFrame(() => { this.raf = 0; this.paint(); });
  }

  private paint() {
    const g = this.ctx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#18181a';
    g.fillRect(0, 0, this.view.width, this.view.height);
    const c = this.cut;
    if (c) {
      this.applyCons();
      this.viewTransform(g);
      if (this.flipView) { g.translate(c.w, 0); g.scale(-1, 1); }
      g.shadowColor = 'rgba(0,0,0,0.5)';
      g.shadowBlur = 12;
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.w, c.h);
      g.shadowBlur = 0;
      g.imageSmoothingQuality = 'high';
      if (this.compare === '3d' && this.refBmp) this.drawContain(g, this.refBmp, c);
      else if (this.baseBmp && c.baseVisible) {
        if (this.underDim) g.globalAlpha = this.underAlpha;
        g.drawImage(this.baseBmp, 0, 0, c.w, c.h);
        g.globalAlpha = 1;
      }
      if (this.compare === 'overlay' && this.refBmp) {
        g.globalAlpha = this.overlayAlpha;
        this.drawContain(g, this.refBmp, c);
        g.globalAlpha = 1;
      }
      if (this.onion.on) this.paintOnion(g, c);
      const actI = this.underDim ? c.layers.findIndex((l) => l.id === c.activeLayerId) : -1;
      for (const [li, l] of c.layers.entries()) {
        if (!l.visible) continue;
        g.globalAlpha = l.opacity * (li < actI ? this.underAlpha : 1);
        if (l.kind === 'draw') {
          if (l.canvas) g.drawImage(l.canvas, 0, 0);
          if (this.stroke && this.stroke.layer === l && this.isBuf(this.stroke)) { g.globalAlpha = l.opacity * this.bufAlpha(); g.drawImage(this.strokeBuf, 0, 0); }
        }
        else if (l.kind === 'image') {
          const b = this.imgBmp.get(l);
          if (b) drawImageLayer(g, l, b);
          else bitmap(l.blob).then((bm) => { this.imgBmp.set(l, bm); this.render(); });
        } else for (const t of l.items) if (t.text) drawText(g, t);
        g.globalAlpha = 1;
      }
      if (this.float) this.paintFloat(g);
      if (this.shapeDrag) this.paintShapePreview(g);
      if (this.lassoPath) this.paintLassoPath(g);
      if (this.mirror !== 'off') this.paintMirrorAxis(g, c);
      if (this.perspOn) this.paintPersp(g, c);
      if (this.guide.aspect || this.guide.safe || this.guide.center) this.paintGuide(g, c);
      if (c.cam || this.tool === 'camera') this.paintCam(g, c);
      if (this.selImg && c.layers.includes(this.selImg)) { this.paintConHint(g, c, this.selImg); this.paintImgSel(g, this.selImg); }
      const sel = this.textEdit || this.selText;
      if (sel) {
        const b = textBox(g, sel.item);
        g.strokeStyle = '#4b8cf5';
        g.lineWidth = 2 / this.scale;
        g.setLineDash([6 / this.scale, 4 / this.scale]);
        g.strokeRect(b.x - 6, b.y - 4, b.w + 12, b.h + 8);
        g.setLineDash([]);
      }
    }
    this.paintCompare();
    this.ev.zoom(Math.round(this.scale * 100));
    this.onPaint?.();
  }
  /** 화면을 다시 그릴 때마다 (그림 위 글자 칸 자리 맞추기용) */
  onPaint: (() => void) | null = null;
  /** 컷 좌표 → 캔버스 영역 화면 좌표 변환 (배율·회전·이동) */
  viewMatrix() { return { scale: this.scale, rot: this.rot, ox: this.ox, oy: this.oy }; }

  private paintCompare() {
    if (this.compare !== 'side') return;
    const g = this.cmpCtx;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.fillStyle = '#18181a';
    g.fillRect(0, 0, this.cmp.width, this.cmp.height);
    const c = this.cut;
    if (!c) return;
    if (!this.refBmp) {
      g.fillStyle = '#9a9aa3';
      g.font = `${14 * this.dpr}px sans-serif`;
      g.textAlign = 'center';
      g.fillText('이 컷에는 3D 이미지가 없습니다', this.cmp.width / 2, this.cmp.height / 2);
      g.textAlign = 'start';
      return;
    }
    this.viewTransform(g);
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.w, c.h);
    this.drawContain(g, this.refBmp, c);
  }

  /** 비율이 다른 비교 그림도 찌그러지지 않게 컷 안에 맞춘다 */
  private drawContain(g: CanvasRenderingContext2D, b: ImageBitmap, c: Cut) {
    const s = Math.min(c.w / b.width, c.h / b.height);
    const w = b.width * s, h = b.height * s;
    g.drawImage(b, (c.w - w) / 2, (c.h - h) / 2, w, h);
  }

  /* ================= 입력 ================= */
  private toCut(e: { clientX: number; clientY: number }) {
    const r = this.view.getBoundingClientRect();
    const dx = e.clientX - r.left - this.ox, dy = e.clientY - r.top - this.oy;
    const co = Math.cos(this.rot), si = Math.sin(this.rot);
    const x = (co * dx + si * dy) / this.scale, y = (-si * dx + co * dy) / this.scale;
    return { x: this.flipView && this.cut ? this.cut.w - x : x, y };
  }
  /** 컷 좌표 → 캔버스 영역 기준 화면 좌표 (회전·뒤집어 보기 포함) */
  private toScreen(x: number, y: number) {
    const fx = this.flipView && this.cut ? this.cut.w - x : x;
    const co = Math.cos(this.rot) * this.scale, si = Math.sin(this.rot) * this.scale;
    return { x: this.ox + co * fx - si * y, y: this.oy + si * fx + co * y };
  }
  /** 캔버스에 화면 변환(배율·회전·이동)을 건다 */
  private viewTransform(g: CanvasRenderingContext2D) {
    const k = this.dpr * this.scale, co = Math.cos(this.rot) * k, si = Math.sin(this.rot) * k;
    g.setTransform(co, si, -si, co, this.dpr * this.ox, this.dpr * this.oy);
  }
  /** 화면 회전을 정한다 (가운데 기준) */
  setRotation(rad: number) {
    const r = this.view.getBoundingClientRect();
    const cx = r.width / 2, cy = r.height / 2;
    // 화면 가운데 아래 있던 컷 점이 그대로 가운데 오게
    const dx = cx - this.ox, dy = cy - this.oy, d = rad - this.rot, co = Math.cos(d), si = Math.sin(d);
    this.ox = cx - (co * dx - si * dy);
    this.oy = cy - (si * dx + co * dy);
    this.rot = rad;
    this.autoFit = false;
    this.ev.rotated?.((rad * 180) / Math.PI);
    this.render();
  }

  private onDown(e: PointerEvent) {
    if (!this.cut) return;
    const type = e.pointerType;
    if (type === 'touch' && this.touchOff) { e.preventDefault(); return; }
    // 스포이드 (PC에서는 펜을 든 채 Alt+클릭도 된다)
    // 대칭 기준점 끌기
    if (this.hitMirror(e) && !(type === 'touch' && (this.penDown || this.touches.size)) && !(type === 'mouse' && e.button !== 0)) { this.mirrorDown(e); return; }
    // 투시 소실점 끌기
    if (this.perspOn && this.cut.persp && !(type === 'touch' && (this.penDown || this.touches.size)) && !(type === 'mouse' && e.button !== 0)) {
      const i = this.hitVP(e);
      if (i >= 0) { this.vpDrag = { id: e.pointerId, i }; this.capture(e.pointerId); return; }
    }
    if (this.tool === 'picker' || (type === 'mouse' && e.altKey && e.button === 0 && this.tool === 'pen')) {
      if (type === 'touch' && this.penDown) return;
      this.pickAt(e);
      return;
    }
    if (type === 'pen') {
      if (!this.penSeen) { this.penSeen = true; localStorage.setItem('penSeen', '1'); this.ev.pen(); }
      this.penDown = true;
      // 펜이 닿으면 진행 중인 손가락 동작은 취소 (손바닥 무시)
      this.touches.clear();
      this.gesture = null;
      if (this.stroke && this.stroke.pointerType === 'touch') this.cancelStroke();
    }
    if (type === 'touch') {
      if (this.penDown) return; // 펜을 쓰는 동안 손바닥 무시
      if (!this.touches.size) this.tapS = { t0: performance.now(), max: 0, moved: false, start: new Map(), view: { scale: this.scale, ox: this.ox, oy: this.oy, rot: this.rot } };
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.tapS) { this.tapS.start.set(e.pointerId, { x: e.clientX, y: e.clientY }); this.tapS.max = Math.max(this.tapS.max, this.touches.size); }
      const fingerDraws = this.fingerDraw || !this.penSeen;
      if (this.touches.size >= 2) {
        if (this.stroke) this.cancelStroke();
        this.textDrag = null;
        this.startGesture();
        return;
      }
      if (!fingerDraws || this.tool === 'hand') { this.startGesture(); return; }
    }
    if (type === 'mouse' && (e.button === 1 || e.button === 2 || this.tool === 'hand' || this.spaceDown)) {
      // 우클릭: 끌면 화면 이동, 그냥 떼면 그 자리 객체 고르기
      this.panDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: this.ox, oy: this.oy, rc: e.button === 2, p: this.toCut(e) };
      this.capture(e.pointerId);
      return;
    }
    if (type === 'mouse' && e.button !== 0) return;
    if (this.tool === 'hand') {
      this.panDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: this.ox, oy: this.oy };
      this.capture(e.pointerId);
      return;
    }
    this.capture(e.pointerId);
    const p = this.toCut(e);
    if (this.float) { this.floatDown(e, p); return; }
    if (this.tool === 'camera') { this.camDown(e, p); return; }
    if (this.tool === 'fill') { this.fillAt(p); return; }
    if (this.tool === 'shape') { this.shapeDown(e, p); return; }
    if (this.tool === 'lasso') { this.lassoDown(e, p); return; }
    if (this.tool === 'text') { this.textDown(e, p); return; }
    if (this.tool === 'select') { this.selectDown(e, p); return; }
    // 펜 옆 버튼·뒤쪽 지우개는 지우개로
    const erase = this.tool === 'eraser' || (type === 'pen' && ((e.buttons & 32) !== 0 || (e.buttons & 2) !== 0));
    this.startStroke(e, p, erase);
  }

  private onMove(e: PointerEvent) {
    if (this.drag && this.drag.id === e.pointerId) { this.drag.move(e); return; }
    if (this.vpDrag && this.vpDrag.id === e.pointerId && this.cut?.persp) {
      const ps = this.cut.persp, p = this.toCut(e);
      ps.vps[this.vpDrag.i] = { x: p.x, y: p.y };
      // 2점·3점: 1·2번 소실점은 같은 지평선 위에 둔다
      if (ps.n >= 2 && this.vpDrag.i < 2) ps.vps[1 - this.vpDrag.i].y = p.y;
      this.render();
      return;
    }
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const st = this.tapS?.start.get(e.pointerId);
      if (st && Math.hypot(e.clientX - st.x, e.clientY - st.y) > 14) this.tapS!.moved = true;
      if (this.gesture) { this.moveGesture(); return; }
    }
    if (this.panDrag && this.panDrag.id === e.pointerId) {
      this.autoFit = false;
      this.ox = this.panDrag.ox + e.clientX - this.panDrag.x;
      this.oy = this.panDrag.oy + e.clientY - this.panDrag.y;
      this.render();
      return;
    }
    if (this.imgDrag && this.imgDrag.id === e.pointerId) { this.selectMove(e); return; }
    if (this.textDrag && this.textDrag.id === e.pointerId) {
      const p = this.toCut(e);
      const d = this.textDrag;
      if (Math.hypot(e.clientX - d.sx, e.clientY - d.sy) > 4) d.moved = true;
      d.item.x = p.x - d.dx;
      d.item.y = p.y - d.dy;
      this.render();
      return;
    }
    if (this.stroke && this.stroke.id === e.pointerId) {
      if (this.stroke.shaped) return; // 모양으로 바뀐 뒤에는 펜을 뗄 때까지 그대로
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ce of evs.length ? evs : [e]) this.addPoint(ce);
      this.holdCheck(e, false);
      this.render();
    }
  }

  private onUp(e: PointerEvent, cancelled = false) {
    if (this.drag && this.drag.id === e.pointerId) {
      const d = this.drag;
      this.drag = null;
      if (e.pointerType === 'pen') this.penDown = false;
      d.up(e, cancelled);
      return;
    }
    if (this.vpDrag && this.vpDrag.id === e.pointerId) {
      this.vpDrag = null;
      if (e.pointerType === 'pen') this.penDown = false;
      this.ev.change('layers');
      return;
    }
    if (e.pointerType === 'pen') this.penDown = false;
    if (e.pointerType === 'touch') {
      this.touches.delete(e.pointerId);
      if (this.gesture) {
        if (this.touches.size === 0) this.gesture = null;
        else this.startGesture();
      }
      // 두·세 손가락으로 짧게 톡 (움직이지 않고 0.35초 안) → 되돌리기·다시 하기
      if (!this.touches.size && this.tapS) {
        const t = this.tapS;
        this.tapS = null;
        if (!cancelled && !t.moved && t.max >= 2 && t.max <= 3 && performance.now() - t.t0 < 350) {
          // 톡 하는 사이 살짝 움직인 화면은 되돌려 놓는다
          Object.assign(this, { scale: t.view.scale, ox: t.view.ox, oy: t.view.oy, rot: t.view.rot });
          this.render();
          this.ev.tap?.(t.max);
          return;
        }
      }
    }
    if (this.panDrag && this.panDrag.id === e.pointerId) {
      const d = this.panDrag;
      this.panDrag = null;
      if (d.rc && d.p && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) { this.ox = d.ox; this.oy = d.oy; this.selectAt(d.p); }
      return;
    }
    if (this.imgDrag && this.imgDrag.id === e.pointerId) {
      const d = this.imgDrag;
      this.imgDrag = null;
      const after = geo(d.layer);
      if (JSON.stringify(after) !== JSON.stringify(d.before)) {
        // 키가 있는 오브젝트는 지금 시간에 키를 자동으로 넣는다
        if (d.layer.keys?.length) this.setKey(d.layer, { ...d.before, op: d.layer.opacity });
        else this.push({ t: 'img', layer: d.layer, before: d.before, after });
        this.contentChanged();
      }
      return;
    }
    if (this.textDrag && this.textDrag.id === e.pointerId) {
      const d = this.textDrag;
      this.textDrag = null;
      if (d.moved) {
        this.push({ t: 'text', layer: d.layer, before: d.before, after: cloneItems(d.layer.items) });
        this.contentChanged();
      } else if (this.tool === 'text') this.openTextPanel(d.item, d.layer, false);
      else this.render();
      return;
    }
    if (this.stroke && this.stroke.id === e.pointerId) {
      if (cancelled) this.cancelStroke();
      else this.endStroke();
    }
  }

  private onWheel(e: WheelEvent) {
    e.preventDefault();
    const r = this.view.getBoundingClientRect();
    if (e.ctrlKey || !e.shiftKey) {
      const k = Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015));
      this.zoomAt(e.clientX - r.left, e.clientY - r.top, k);
    } else {
      this.ox -= e.deltaY;
      this.render();
    }
  }

  zoomAt(sx: number, sy: number, k: number) {
    const ns = Math.min(16, Math.max(0.05, this.scale * k));
    k = ns / this.scale;
    this.ox = sx - (sx - this.ox) * k;
    this.oy = sy - (sy - this.oy) * k;
    this.scale = ns;
    this.autoFit = false;
    this.render();
  }

  spaceDown = false;

  private capture(id: number) {
    try { this.view.setPointerCapture(id); } catch { /* 이미 끝난 포인터 */ }
  }

  private startGesture() {
    const pts = [...this.touches.values()];
    if (!pts.length) return;
    const r = this.view.getBoundingClientRect();
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length - r.left;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length - r.top;
    const dist = pts.length > 1 ? Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) : 0;
    const a = pts.length > 1 ? Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) : 0;
    // 손가락 가운데 아래 점 (회전 전, 배율 1 기준)
    const dx = cx - this.ox, dy = cy - this.oy, co = Math.cos(this.rot), si = Math.sin(this.rot);
    const lx = (co * dx + si * dy) / this.scale, ly = (-si * dx + co * dy) / this.scale;
    this.gesture = { cx, cy, dist, scale: this.scale, ox: this.ox, oy: this.oy, a, rot: this.rot, lx, ly };
  }

  private moveGesture() {
    const g = this.gesture!;
    const pts = [...this.touches.values()];
    const r = this.view.getBoundingClientRect();
    const cx = pts.reduce((s, p) => s + p.x, 0) / pts.length - r.left;
    const cy = pts.reduce((s, p) => s + p.y, 0) / pts.length - r.top;
    let ns = g.scale;
    if (pts.length > 1 && g.dist > 0) {
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      ns = Math.min(16, Math.max(0.05, g.scale * (d / g.dist)));
    }
    let nr = g.rot;
    if (this.rotGesture && pts.length > 1) {
      nr = g.rot + (Math.atan2(pts[1].y - pts[0].y, pts[1].x - pts[0].x) - g.a);
      // 0·90·180·270도 근처(7도 안)면 딱 맞춘다
      const q = Math.round(nr / (Math.PI / 2)) * (Math.PI / 2);
      if (Math.abs(nr - q) < (7 * Math.PI) / 180) nr = q;
      nr = Math.atan2(Math.sin(nr), Math.cos(nr));
    }
    const rotChanged = Math.abs(nr - this.rot) > 1e-6;
    this.scale = ns;
    this.rot = nr;
    this.autoFit = false;
    const co = Math.cos(nr) * ns, si = Math.sin(nr) * ns;
    this.ox = cx - (co * g.lx - si * g.ly);
    this.oy = cy - (si * g.lx + co * g.ly);
    if (rotChanged) this.ev.rotated?.((nr * 180) / Math.PI);
    this.render();
  }

  /* ---- 붓질 ---- */
  private startStroke(e: PointerEvent, p: { x: number; y: number }, erase: boolean) {
    this.commitTextEdit();
    this.selText = null;
    const layer = this.drawTarget();
    if (!layer || !layer.canvas) return;
    if (!layer.visible) { layer.visible = true; this.ev.change('layers'); }
    const c = this.cut!;
    if (this.scratch.width !== c.w || this.scratch.height !== c.h) {
      this.scratch.width = c.w;
      this.scratch.height = c.h;
    }
    const sg = this.scratch.getContext('2d')!;
    sg.clearRect(0, 0, c.w, c.h);
    sg.drawImage(layer.canvas, 0, 0);
    const kind: BrushKind = erase ? 'pen' : this.brush;
    if (!erase && BRUSHES[kind].mode === 'path') {
      if (this.strokeBuf.width !== c.w || this.strokeBuf.height !== c.h) { this.strokeBuf.width = c.w; this.strokeBuf.height = c.h; }
      else this.strokeBuf.getContext('2d')!.clearRect(0, 0, c.w, c.h);
    }
    const lg = layer.canvas.getContext('2d')!;
    this.stroke = {
      id: e.pointerId, layer, erase, pts: [], kind,
      pattern: kind === 'pencil' ? pencilPattern(lg, this.color) : null,
      bristles: kind === 'oil' ? oilBristles(this.color) : [],
      sx: NaN, sy: NaN, rawX: 0, rawY: 0, mir: this.mirror, snapO: null, snapD: null, shaped: false, holdX: e.clientX, holdY: e.clientY, holdTimer: 0,
      minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, pointerType: e.pointerType,
    };
    this.addPoint(e);
    this.holdCheck(e, true);
    this.render();
  }

  /** 필압 (0~1). 필압을 끄거나 펜이 아니면 1 */
  private pressure(e: PointerEvent): number {
    if (e.pointerType !== 'pen' || !this.pressureOn) return 1;
    return e.pressure || 0.5;
  }

  private addPoint(e: PointerEvent) {
    const raw = this.toCut(e);
    this.addPointAt(raw.x, raw.y, this.pressure(e));
  }

  /** 손떨림 보정 세기 (0이면 손 움직임 그대로) */
  private smoothK(): number { return Math.min(0.92, (this.smoothing / 10) * 0.9); }
  private taperLen(v: number): number { return v * 4; }

  private addPointAt(rx: number, ry: number, pr: number) {
    const s = this.stroke!;
    const ps = this.cut?.persp;
    if (!s.erase && this.perspOn && this.perspSnap && ps) {
      if (!s.snapO) s.snapO = { x: rx, y: ry };
      else {
        if (!s.snapD) {
          const mx = rx - s.snapO.x, my = ry - s.snapO.y, ml = Math.hypot(mx, my);
          if (ml < 12 / this.scale) return; // 방향이 정해질 때까지 기다린다
          const cands: { x: number; y: number }[] = ps.vps.map((v) => { const dx = v.x - s.snapO!.x, dy = v.y - s.snapO!.y, l = Math.hypot(dx, dy) || 1; return { x: dx / l, y: dy / l }; });
          if (ps.n === 1) cands.push({ x: 1, y: 0 }, { x: 0, y: 1 });
          if (ps.n === 2) cands.push({ x: 0, y: 1 });
          let best = cands[0], bd = -1;
          for (const d of cands) { const v = Math.abs((d.x * mx + d.y * my) / ml); if (v > bd) { bd = v; best = d; } }
          s.snapD = best;
        }
        const t = (rx - s.snapO.x) * s.snapD.x + (ry - s.snapO.y) * s.snapD.y;
        rx = s.snapO.x + s.snapD.x * t;
        ry = s.snapO.y + s.snapD.y * t;
      }
    }
    s.rawX = rx; s.rawY = ry;
    // 손떨림 보정: 펜 끝을 따라가는 점을 조금 늦게 따라가게 한다
    const k = this.smoothK();
    if (isNaN(s.sx) || !k) { s.sx = rx; s.sy = ry; }
    else { s.sx += (rx - s.sx) * (1 - k); s.sy += (ry - s.sy) * (1 - k); }
    const p = { x: s.sx, y: s.sy };
    const base = s.erase ? this.sizes.eraser : this.sizes.pen;
    const prev = s.pts[s.pts.length - 1] || null;
    const d = prev ? prev.d + Math.hypot(p.x - prev.x, p.y - prev.y) : 0;
    let w = s.erase ? base * (pr === 1 ? 1 : 0.15 + 0.85 * Math.pow(pr, 0.9)) : brushWidth(s.kind, base, pr, p.x, p.y, prev);
    // 시작을 가늘게
    if (!s.erase && this.taperIn > 0) w *= Math.min(1, 0.08 + 0.92 * (d / this.taperLen(this.taperIn)));
    s.pts.push({ x: p.x, y: p.y, w, p: pr, d });
    const r = w / 2 + (s.kind === 'brush' ? w * 0.4 : s.kind === 'water' ? w * 0.8 : 0) + 3;
    s.minX = Math.min(s.minX, p.x - r); s.minY = Math.min(s.minY, p.y - r);
    s.maxX = Math.max(s.maxX, p.x + r); s.maxY = Math.max(s.maxY, p.y + r);
    if (this.isBuf(s)) { this.bufPoint(); return; }
    const g = s.layer.canvas!.getContext('2d')!;
    const n = s.pts.length;
    if (n === 1) {
      if (s.kind === 'oil') return;
      g.save();
      this.segStyle(g, w);
      this.mir(g, () => {
        g.beginPath();
        if (this.capOf(s) === 'square') g.rect(p.x - w / 2, p.y - w / 2, w, w);
        else g.arc(p.x, p.y, w / 2, 0, Math.PI * 2);
        g.fill();
      });
      g.restore();
    } else if (n === 2) {
      const a0 = s.pts[0];
      this.piece(g, a0, null, { x: (a0.x + p.x) / 2, y: (a0.y + p.y) / 2 }, (a0.w + w) / 2);
    } else {
      // 중간점을 잇는 곡선으로 부드럽게
      const a0 = s.pts[n - 3], b0 = s.pts[n - 2], c0 = s.pts[n - 1];
      this.piece(g, { x: (a0.x + b0.x) / 2, y: (a0.y + b0.y) / 2 }, b0, { x: (b0.x + c0.x) / 2, y: (b0.y + c0.y) / 2 }, (a0.w + b0.w + c0.w) / 3);
    }
  }

  /** 조각 방식 획을 처음부터 다시 그린다 */
  private redrawSeg() {
    const s = this.stroke!;
    const g = s.layer.canvas!.getContext('2d')!;
    const r = this.bbox();
    if (r.w <= 0 || r.h <= 0) return;
    g.clearRect(r.x, r.y, r.w, r.h);
    g.drawImage(this.scratch, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    const P = s.pts, n = P.length;
    const mid = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    this.piece(g, P[0], null, mid(P[0], P[1]), (P[0].w + P[1].w) / 2);
    for (let k = 2; k < n; k++) this.piece(g, mid(P[k - 2], P[k - 1]), P[k - 1], mid(P[k - 1], P[k]), (P[k - 2].w + P[k - 1].w + P[k].w) / 3);
    this.piece(g, mid(P[n - 2], P[n - 1]), null, P[n - 1], P[n - 1].w);
  }

  /** 조각 그리기용 공통 설정 */
  private segStyle(g: CanvasRenderingContext2D, w: number) {
    const s = this.stroke!;
    g.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
    g.strokeStyle = this.color;
    g.fillStyle = this.color;
    g.lineCap = this.capOf(s);
    g.lineJoin = this.capOf(s) === 'square' ? 'miter' : 'round';
    if (s.kind === 'brush' && !s.erase) { g.shadowColor = this.color; g.shadowBlur = w * 0.35; }
  }

  /** 한 조각(from → ctrl → to)을 그린다. 유화는 붓털 여러 가닥 */
  private piece(g: CanvasRenderingContext2D, from: { x: number; y: number }, ctrl: { x: number; y: number } | null, to: { x: number; y: number }, w: number) {
    const s = this.stroke!;
    g.save();
    this.segStyle(g, w);
    this.mir(g, () => {
    if (s.kind === 'oil' && !s.erase) {
      const dx = to.x - from.x, dy = to.y - from.y;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len, ny = dx / len;
      const n = s.bristles.length;
      g.globalAlpha = 0.85;
      g.lineWidth = Math.max(1, (w / n) * 1.8);
      for (let i = 0; i < n; i++) {
        const o = (i / (n - 1) - 0.5) * w * 0.9;
        g.strokeStyle = s.bristles[i];
        g.beginPath();
        g.moveTo(from.x + nx * o, from.y + ny * o);
        if (ctrl) g.quadraticCurveTo(ctrl.x + nx * o, ctrl.y + ny * o, to.x + nx * o, to.y + ny * o);
        else g.lineTo(to.x + nx * o, to.y + ny * o);
        g.stroke();
      }
    } else {
      g.lineWidth = w;
      g.beginPath();
      g.moveTo(from.x, from.y);
      if (ctrl) g.quadraticCurveTo(ctrl.x, ctrl.y, to.x, to.y);
      else g.lineTo(to.x, to.y);
      g.stroke();
    }
    });
    g.restore();
  }

  private isBuf(st: NonNullable<Editor['stroke']>): boolean { return !st.erase && BRUSHES[st.kind].mode === 'path'; }

  /** 반투명 붓의 투명도 */
  private bufAlpha(): number {
    const s = this.stroke!;
    if (s.kind === 'marker') return 0.4;
    if (s.kind === 'water') return 0.3;
    const n = Math.min(s.pts.length, 60);
    let t = 0;
    for (let i = s.pts.length - n; i < s.pts.length; i++) t += s.pts[i].p;
    return 0.35 + 0.6 * (n ? t / n : 1);
  }

  /** 반투명 붓: 새로 들어온 조각만 버퍼에 진하게 그린다 */
  private bufPoint() {
    const s = this.stroke!;
    const g = this.strokeBuf.getContext('2d')!;
    const P = s.pts, n = P.length;
    g.save();
    g.strokeStyle = s.pattern || this.color;
    g.fillStyle = s.pattern || this.color;
    g.lineCap = this.capOf(s);
    g.lineJoin = this.capOf(s) === 'square' ? 'miter' : 'round';
    if (s.kind === 'water') { g.shadowColor = this.color; g.shadowBlur = P[n - 1].w * 0.5; }
    const mid = (a: Pt, b: Pt) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    this.mir(g, () => this.bufPiece(g, P, n, mid));
    g.restore();
  }

  private bufPiece(g: CanvasRenderingContext2D, P: Pt[], n: number, mid: (a: Pt, b: Pt) => { x: number; y: number }) {
    const s = this.stroke!;
    g.beginPath();
    if (n === 1) { if (this.capOf(s) === 'square') g.rect(P[0].x - P[0].w / 2, P[0].y - P[0].w / 2, P[0].w, P[0].w); else g.arc(P[0].x, P[0].y, P[0].w / 2, 0, Math.PI * 2); g.fill(); return; }
    if (n === 2) { const m = mid(P[0], P[1]); g.moveTo(P[0].x, P[0].y); g.lineTo(m.x, m.y); g.lineWidth = (P[0].w + P[1].w) / 2; }
    else {
      const m1 = mid(P[n - 3], P[n - 2]), m2 = mid(P[n - 2], P[n - 1]);
      g.moveTo(m1.x, m1.y);
      g.quadraticCurveTo(P[n - 2].x, P[n - 2].y, m2.x, m2.y);
      g.lineWidth = (P[n - 3].w + P[n - 2].w + P[n - 1].w) / 3;
    }
    g.stroke();
  }

  /** 반투명 붓 획을 끝낸다: 마지막 조각을 잇고 버퍼를 레이어에 얹는다 */
  private redrawPath(_final: boolean) {
    const s = this.stroke!;
    const P = s.pts, n = P.length;
    const bg = this.strokeBuf.getContext('2d')!;
    if (n >= 2) {
      bg.save();
      bg.strokeStyle = s.pattern || this.color;
      bg.lineCap = this.capOf(s);
      bg.lineWidth = P[n - 1].w;
      if (s.kind === 'water') { bg.shadowColor = this.color; bg.shadowBlur = P[n - 1].w * 0.5; }
      this.mir(bg, () => {
        bg.beginPath();
        bg.moveTo((P[n - 2].x + P[n - 1].x) / 2, (P[n - 2].y + P[n - 1].y) / 2);
        bg.lineTo(P[n - 1].x, P[n - 1].y);
        bg.stroke();
      });
      bg.restore();
    }
    const r = this.bbox();
    if (r.w <= 0 || r.h <= 0) return;
    const g = s.layer.canvas!.getContext('2d')!;
    g.save();
    g.globalAlpha = this.bufAlpha();
    g.drawImage(this.strokeBuf, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    g.restore();
    bg.clearRect(r.x, r.y, r.w, r.h);
  }

  /** 화면에 보이는 색을 집는다 */
  private pickAt(e: PointerEvent) {
    const r = this.view.getBoundingClientRect();
    const x = Math.round((e.clientX - r.left) * this.dpr), y = Math.round((e.clientY - r.top) * this.dpr);
    const d = this.ctx.getImageData(Math.max(0, x), Math.max(0, y), 1, 1).data;
    const hex = '#' + [d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('');
    this.ev.pick(hex);
  }

  private bbox() {
    const s0 = this.stroke!, c = this.cut!;
    const s = { minX: s0.minX, minY: s0.minY, maxX: s0.maxX, maxY: s0.maxY };
    const ax = this.mirAxis(c);
    if (s0.mir === 'x' || s0.mir === 'xy') { s.minX = Math.min(s.minX, 2 * ax.x - s0.maxX); s.maxX = Math.max(s.maxX, 2 * ax.x - s0.minX); }
    if (s0.mir === 'y' || s0.mir === 'xy') { s.minY = Math.min(s.minY, 2 * ax.y - s0.maxY); s.maxY = Math.max(s.maxY, 2 * ax.y - s0.minY); }
    const x = Math.max(0, Math.floor(s.minX)), y = Math.max(0, Math.floor(s.minY));
    const x2 = Math.min(c.w, Math.ceil(s.maxX)), y2 = Math.min(c.h, Math.ceil(s.maxY));
    return { x, y, w: x2 - x, h: y2 - y };
  }

  /* ================= 미러 그리기 ================= */
  /** draw()를 그린 뒤, 미러가 켜져 있으면 대칭 위치에도 그린다 */
  private mir(g: CanvasRenderingContext2D, draw: () => void, mode: MirrorMode = this.stroke?.mir || 'off') {
    draw();
    if (mode === 'off' || !this.cut) return;
    const ax = this.mirAxis(this.cut);
    const vs: [number, number][] = mode === 'x' ? [[-1, 1]] : mode === 'y' ? [[1, -1]] : [[-1, 1], [1, -1], [-1, -1]];
    for (const [sx, sy] of vs) {
      g.save();
      g.translate(sx < 0 ? 2 * ax.x : 0, sy < 0 ? 2 * ax.y : 0);
      g.scale(sx, sy);
      draw();
      g.restore();
    }
  }

  private paintMirrorAxis(g: CanvasRenderingContext2D, c: Cut) {
    g.save();
    g.strokeStyle = 'rgba(156,39,176,0.75)';
    g.lineWidth = 1.5 / this.scale;
    g.setLineDash([8 / this.scale, 6 / this.scale]);
    g.beginPath();
    const ax = this.mirAxis(c);
    if (this.mirror === 'x' || this.mirror === 'xy') { g.moveTo(ax.x, 0); g.lineTo(ax.x, c.h); }
    if (this.mirror === 'y' || this.mirror === 'xy') { g.moveTo(0, ax.y); g.lineTo(c.w, ax.y); }
    g.stroke();
    // 기준점 손잡이: 끌어서 옮긴다
    g.setLineDash([]);
    g.fillStyle = 'rgba(156,39,176,0.9)';
    g.strokeStyle = '#fff';
    g.lineWidth = 2 / this.scale;
    g.beginPath();
    g.arc(ax.x, ax.y, 9 / this.scale, 0, Math.PI * 2);
    g.fill();
    g.stroke();
    g.beginPath();
    g.moveTo(ax.x - 5 / this.scale, ax.y); g.lineTo(ax.x + 5 / this.scale, ax.y);
    g.moveTo(ax.x, ax.y - 5 / this.scale); g.lineTo(ax.x, ax.y + 5 / this.scale);
    g.stroke();
    g.restore();
  }

  /** 대칭 기준점 (컷 좌표) */
  private mirAxis(c: Cut) { return { x: c.w * this.mirrorAt.x, y: c.h * this.mirrorAt.y }; }

  /** 대칭 기준점을 정한다 (컷 비율). 저장하고 다시 그린다 */
  setMirrorAt(x: number, y: number) {
    this.mirrorAt = { x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) };
    localStorage.setItem('mirrorAt', JSON.stringify(this.mirrorAt));
    this.render();
  }

  private hitMirror(e: PointerEvent): boolean {
    if (this.mirror === 'off' || !this.cut) return false;
    const r = this.view.getBoundingClientRect(), ax = this.mirAxis(this.cut);
    const q = this.toScreen(ax.x, ax.y), sx = r.left + q.x, sy = r.top + q.y;
    return Math.hypot(e.clientX - sx, e.clientY - sy) < (e.pointerType === 'mouse' ? 14 : 26);
  }

  /** 기준점 끌기: 가운데 가까이 오면 가운데에 붙는다 */
  private mirrorDown(e: PointerEvent) {
    const c = this.cut!;
    this.capture(e.pointerId);
    this.drag = {
      id: e.pointerId,
      move: (ev) => {
        const p = this.toCut(ev), snap = 14 / this.scale;
        let x = p.x, y = p.y;
        if (Math.abs(x - c.w / 2) < snap) x = c.w / 2;
        if (Math.abs(y - c.h / 2) < snap) y = c.h / 2;
        this.setMirrorAt(x / c.w, y / c.h);
      },
      up: () => this.ev.mirrorMoved?.(),
    };
  }

  /* ================= 어니언 스킨 ================= */
  private onionImg(c: Cut, color: string): Promise<HTMLCanvasElement> {
    const hit = this.onionCache.get(c);
    if (hit && hit.key === c.thumb) return hit.cv;
    const cv = (async () => {
      const src = await compositeCut(c, 1280);
      const g = src.getContext('2d')!;
      const d = g.getImageData(0, 0, src.width, src.height);
      const r = parseInt(color.slice(1, 3), 16), gg = parseInt(color.slice(3, 5), 16), b = parseInt(color.slice(5, 7), 16);
      const a = d.data;
      // 밝은 곳은 투명, 어두운 선만 한 가지 색으로
      for (let i = 0; i < a.length; i += 4) {
        const lum = (a[i] * 3 + a[i + 1] * 6 + a[i + 2]) / 10;
        a[i] = r; a[i + 1] = gg; a[i + 2] = b; a[i + 3] = Math.max(0, 255 - lum) * 1.15;
      }
      g.putImageData(d, 0, 0);
      return src;
    })();
    this.onionCache.set(c, { key: c.thumb, cv });
    if (this.onionCache.size > 8) this.onionCache.delete(this.onionCache.keys().next().value as Cut);
    return cv;
  }
  private paintOnion(g: CanvasRenderingContext2D, c: Cut) {
    const p = this.project;
    if (!p) return;
    const list = this.onion.shot ? shotOf(p, c) : p.cuts;
    const i = list.indexOf(c);
    const want: [Cut | undefined, string][] = [];
    if (this.onion.prev) want.push([list[i - 1], '#e53935']);
    if (this.onion.next) want.push([list[i + 1], '#2e9d4a']);
    for (const [n, color] of want) {
      if (!n) continue;
      const hit = this.onionCache.get(n);
      const ready = hit && hit.key === n.thumb ? (hit as { done?: HTMLCanvasElement }).done : undefined;
      if (ready) {
        g.globalAlpha = this.onion.alpha;
        g.drawImage(ready, 0, 0, c.w, c.h);
        g.globalAlpha = 1;
      } else {
        this.onionImg(n, color).then((cv) => { const h = this.onionCache.get(n); if (h) (h as { done?: HTMLCanvasElement }).done = cv; this.render(); });
      }
    }
  }
  setOnion(o: Partial<Editor['onion']>) {
    Object.assign(this.onion, o);
    localStorage.setItem('onion', JSON.stringify(this.onion));
    this.render();
  }

  /* ================= 화면비·세이프 영역 ================= */
  /** 컷 안에 들어가는 화면비 영역 */
  aspectRect(c: Cut): { x: number; y: number; w: number; h: number } {
    const r = ASPECTS[this.guide.aspect];
    if (!r) return { x: 0, y: 0, w: c.w, h: c.h };
    let w = c.w, h = c.w / r;
    if (h > c.h) { h = c.h; w = c.h * r; }
    return { x: (c.w - w) / 2, y: (c.h - h) / 2, w, h };
  }
  private paintGuide(g: CanvasRenderingContext2D, c: Cut) {
    const R = this.aspectRect(c);
    const px = 1 / this.scale;
    g.save();
    if (this.guide.aspect) {
      g.fillStyle = 'rgba(0,0,0,0.45)';
      g.beginPath();
      g.rect(0, 0, c.w, c.h);
      g.rect(R.x, R.y, R.w, R.h);
      g.fill('evenodd');
      g.strokeStyle = 'rgba(255,200,0,0.9)';
      g.lineWidth = 2 * px;
      g.strokeRect(R.x, R.y, R.w, R.h);
      g.fillStyle = 'rgba(255,200,0,0.95)';
      g.font = `bold ${12 * px}px sans-serif`;
      g.textBaseline = 'top';
      g.fillText(this.guide.aspect, R.x + 4 * px, R.y + 4 * px);
    }
    if (this.guide.safe) {
      g.setLineDash([6 * px, 4 * px]);
      g.lineWidth = 1.5 * px;
      for (const [k, col, lab] of [[0.9, 'rgba(0,170,255,0.85)', '액션 세이프 90%'], [0.8, 'rgba(255,80,160,0.85)', '타이틀 세이프 80%']] as const) {
        const w = R.w * k, h = R.h * k;
        g.strokeStyle = col;
        g.strokeRect(R.x + (R.w - w) / 2, R.y + (R.h - h) / 2, w, h);
        g.fillStyle = col;
        g.font = `${11 * px}px sans-serif`;
        g.textBaseline = 'top';
        g.fillText(lab, R.x + (R.w - w) / 2 + 4 * px, R.y + (R.h - h) / 2 + 3 * px);
      }
      g.setLineDash([]);
    }
    if (this.guide.center) {
      g.strokeStyle = 'rgba(0,0,0,0.35)';
      g.lineWidth = 1 * px;
      g.beginPath();
      for (const k of [1 / 3, 2 / 3]) {
        g.moveTo(R.x + R.w * k, R.y); g.lineTo(R.x + R.w * k, R.y + R.h);
        g.moveTo(R.x, R.y + R.h * k); g.lineTo(R.x + R.w, R.y + R.h * k);
      }
      g.stroke();
      const cx = R.x + R.w / 2, cy = R.y + R.h / 2, s = Math.min(R.w, R.h) * 0.04;
      g.strokeStyle = 'rgba(229,57,53,0.9)';
      g.lineWidth = 1.5 * px;
      g.beginPath();
      g.moveTo(cx - s, cy); g.lineTo(cx + s, cy); g.moveTo(cx, cy - s); g.lineTo(cx, cy + s);
      g.stroke();
    }
    g.restore();
  }
  setGuide(o: Partial<Editor['guide']>) {
    Object.assign(this.guide, o);
    localStorage.setItem('guide', JSON.stringify(this.guide));
    this.render();
  }

  /* ================= 카메라 움직임 ================= */
  private camBox(c: Cut, r: CamRect) { const h = (r.w * c.h) / c.w; return { x: r.x - r.w / 2, y: r.y - h / 2, w: r.w, h }; }
  /** 카메라 프레임을 끌 때 두 프레임을 같이 옮기기 */
  camBoth = false;
  ensureCam(): Cam | null {
    const c = this.cut;
    if (!c) return null;
    if (!c.cam) {
      const before = null;
      c.cam = defaultCam(c);
      this.ev.cam?.(before);
      this.contentChanged();
    }
    return c.cam;
  }
  removeCam() {
    const c = this.cut;
    if (!c?.cam) return;
    const before = JSON.parse(JSON.stringify(c.cam));
    c.cam = null;
    this.ev.cam?.(before);
    this.contentChanged();
  }
  private paintCam(g: CanvasRenderingContext2D, c: Cut) {
    const cam = c.cam;
    if (!cam) return;
    const px = 1 / this.scale;
    const edit = this.tool === 'camera';
    const A = this.camBox(c, cam.a), B = this.camBox(c, cam.b);
    g.save();
    g.globalAlpha = edit ? 1 : 0.55;
    // 중간 프레임들
    g.strokeStyle = 'rgba(80,80,80,0.5)';
    g.lineWidth = 1 * px;
    g.setLineDash([4 * px, 4 * px]);
    for (const k of [0.25, 0.5, 0.75]) {
      const w = cam.a.w * Math.pow(cam.b.w / cam.a.w, k), x = cam.a.x + (cam.b.x - cam.a.x) * k, y = cam.a.y + (cam.b.y - cam.a.y) * k;
      const r = this.camBox(c, { x, y, w });
      g.strokeRect(r.x, r.y, r.w, r.h);
    }
    g.setLineDash([]);
    for (const [r, col, lab] of [[A, '#2e9d4a', '시작'], [B, '#e53935', '끝']] as const) {
      g.strokeStyle = col;
      g.lineWidth = 3 * px;
      g.strokeRect(r.x, r.y, r.w, r.h);
      g.fillStyle = col;
      g.font = `bold ${14 * px}px sans-serif`;
      g.textBaseline = 'bottom';
      g.fillText('🎥 ' + lab, r.x + 4 * px, r.y - 3 * px);
      if (edit) {
        const s = 12 * px;
        for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]]) {
          g.fillStyle = '#fff';
          g.fillRect(x - s / 2, y - s / 2, s, s);
          g.strokeStyle = col;
          g.lineWidth = 2 * px;
          g.strokeRect(x - s / 2, y - s / 2, s, s);
        }
      }
    }
    // 가운데 ✛ (줌 중심)
    if (edit) {
      for (const [r, col] of [[cam.a, '#2e9d4a'], [cam.b, '#e53935']] as const) {
        const s = 10 * px;
        g.strokeStyle = '#fff';
        g.lineWidth = 5 * px;
        g.beginPath(); g.moveTo(r.x - s, r.y); g.lineTo(r.x + s, r.y); g.moveTo(r.x, r.y - s); g.lineTo(r.x, r.y + s); g.stroke();
        g.strokeStyle = col;
        g.lineWidth = 2.5 * px;
        g.stroke();
      }
    }
    // 화살표: 시작 가운데 → 끝 가운데
    const ax = cam.a.x, ay = cam.a.y, bx = cam.b.x, by = cam.b.y;
    const L = Math.hypot(bx - ax, by - ay);
    g.strokeStyle = '#1e88e5';
    g.fillStyle = '#1e88e5';
    g.lineWidth = 3 * px;
    if (L > 4 * px) {
      const ang = Math.atan2(by - ay, bx - ax), hs = Math.min(L * 0.4, 22 * px);
      g.beginPath(); g.moveTo(ax, ay); g.lineTo(bx - Math.cos(ang) * hs * 0.6, by - Math.sin(ang) * hs * 0.6); g.stroke();
      g.beginPath();
      g.moveTo(bx, by);
      g.lineTo(bx - Math.cos(ang - 0.45) * hs, by - Math.sin(ang - 0.45) * hs);
      g.lineTo(bx - Math.cos(ang + 0.45) * hs, by - Math.sin(ang + 0.45) * hs);
      g.closePath(); g.fill();
    }
    // 카메라 용어
    const mv = camMoveShort(cam.move);
    if (mv || cam.shake) {
      g.font = `bold ${15 * px}px sans-serif`;
      g.textBaseline = 'top';
      const txt = '🎥 ' + [mv, cam.shake ? '흔들림' : ''].filter(Boolean).join(' + ');
      const tw = g.measureText(txt).width;
      g.fillStyle = 'rgba(0,0,0,0.6)';
      g.fillRect(A.x + 4 * px, A.y + 4 * px, tw + 10 * px, 22 * px);
      g.fillStyle = '#fff';
      g.fillText(txt, A.x + 9 * px, A.y + 8 * px);
    }
    // 줌 표시
    const z = cam.a.w / cam.b.w;
    if (Math.abs(z - 1) > 0.02) {
      g.font = `bold ${13 * px}px sans-serif`;
      g.textBaseline = 'top';
      g.fillStyle = '#1e88e5';
      g.fillText(z > 1 ? `줌 인 ×${z.toFixed(2)}` : `줌 아웃 ×${(1 / z).toFixed(2)}`, bx + 6 * px, by + 6 * px);
    }
    g.restore();
  }
  private camDown(e: PointerEvent, p: { x: number; y: number }) {
    const c = this.cut!;
    const cam = this.ensureCam()!;
    const tol = (e.pointerType === 'touch' ? 22 : 12) / this.scale;
    let hit: { which: 'a' | 'b'; mode: 'move' | 'scale' } | null = null;
    for (const which of ['b', 'a'] as const) {
      const r = this.camBox(c, cam[which]);
      for (const [x, y] of [[r.x, r.y], [r.x + r.w, r.y], [r.x, r.y + r.h], [r.x + r.w, r.y + r.h]]) {
        if (Math.hypot(p.x - x, p.y - y) < tol) { hit = { which, mode: 'scale' }; break; }
      }
      if (hit) break;
    }
    // 가운데 ✛ (줌 중심): 작은 프레임부터
    const order = (cam.a.w <= cam.b.w ? ['a', 'b'] : ['b', 'a']) as ('a' | 'b')[];
    if (!hit) for (const which of order) if (Math.hypot(p.x - cam[which].x, p.y - cam[which].y) < tol * 1.4) { hit = { which, mode: 'move' }; break; }
    // 안쪽을 끌면 그 자리를 덮는 작은 프레임을 옮긴다 (줌 중심 옮기기)
    if (!hit) {
      for (const which of order) {
        const r = this.camBox(c, cam[which]);
        if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) { hit = { which, mode: 'move' }; break; }
      }
    }
    if (!hit) return;
    const o = hit.which === 'a' ? 'b' : 'a';
    // Shift 또는 '두 프레임 같이' 켬: 두 프레임을 함께 옮긴다
    const both = hit.mode === 'move' && (e.shiftKey || this.camBoth);
    this.camDrag = { ...hit, start: { ...cam[hit.which] }, px: p.x, py: p.y, before: JSON.parse(JSON.stringify(cam)), both, other: { ...cam[o] } };
    this.drag = {
      id: e.pointerId,
      move: (ev) => {
        const d = this.camDrag, cm = this.cut?.cam;
        if (!d || !cm) return;
        const q = this.toCut(ev);
        const r = cm[d.which];
        if (d.mode === 'move') {
          r.x = d.start.x + (q.x - d.px); r.y = d.start.y + (q.y - d.py);
          if (d.both && d.other) { const r2 = cm[d.which === 'a' ? 'b' : 'a']; r2.x = d.other.x + (q.x - d.px); r2.y = d.other.y + (q.y - d.py); }
        }
        else {
          // 가운데 기준으로 크기 (비율 고정)
          const d0 = Math.max(1, Math.hypot(d.px - d.start.x, d.py - d.start.y));
          const d1 = Math.hypot(q.x - d.start.x, q.y - d.start.y);
          r.w = Math.max(40, Math.min(c.w * 4, d.start.w * (d1 / d0)));
        }
        this.render();
      },
      up: (_ev, cancelled) => {
        const d = this.camDrag;
        this.camDrag = null;
        if (!d || !this.cut?.cam) return;
        if (cancelled) { this.cut.cam = d.before; this.render(); return; }
        this.ev.cam?.(d.before);
        this.contentChanged();
      },
    };
  }

  /* ================= 채우기 ================= */
  /** 보이는 그림 전체를 기준으로 닫힌 영역을 찾아, 지금 그림 레이어에 칠한다 */
  private fillAt(p: { x: number; y: number }) {
    const c = this.cut!;
    const layer = this.drawTarget();
    if (!layer?.canvas) return;
    const X = Math.floor(p.x), Y = Math.floor(p.y);
    if (X < 0 || Y < 0 || X >= c.w || Y >= c.h) return;
    // 지금 화면에 보이는 그림을 한 장으로
    const cv = document.createElement('canvas');
    cv.width = c.w; cv.height = c.h;
    const g = cv.getContext('2d', { willReadFrequently: true })!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, c.w, c.h);
    if (this.compare === '3d' && this.refBmp) this.drawContain(g, this.refBmp, c);
    else if (this.baseBmp && c.baseVisible) g.drawImage(this.baseBmp, 0, 0, c.w, c.h);
    for (const l of c.layers) {
      if (!l.visible) continue;
      g.globalAlpha = l.opacity;
      if (l.kind === 'draw' && l.canvas) g.drawImage(l.canvas, 0, 0);
      else if (l.kind === 'image') { const b = this.imgBmp.get(l); if (b) drawImageLayer(g, l, b); }
      else if (l.kind === 'text') for (const t of l.items) if (t.text) drawText(g, t);
      g.globalAlpha = 1;
    }
    const src = new Uint32Array(g.getImageData(0, 0, c.w, c.h).data.buffer);
    const W = c.w, H = c.h;
    const t0 = src[Y * W + X];
    const tol = this.fillTol;
    const near = (v: number) => {
      const dr = (v & 255) - (t0 & 255), dg = ((v >> 8) & 255) - ((t0 >> 8) & 255), db = ((v >> 16) & 255) - ((t0 >> 16) & 255);
      return Math.abs(dr) <= tol && Math.abs(dg) <= tol && Math.abs(db) <= tol;
    };
    const mask = new Uint8Array(W * H);
    const stack = [X, Y];
    let minX = X, maxX = X, minY = Y, maxY = Y, count = 0;
    while (stack.length) {
      const y = stack.pop()!, x0 = stack.pop()!;
      let x = x0;
      while (x >= 0 && !mask[y * W + x] && near(src[y * W + x])) x--;
      x++;
      let up = false, dn = false;
      while (x < W && !mask[y * W + x] && near(src[y * W + x])) {
        mask[y * W + x] = 1; count++;
        if (x < minX) minX = x; if (x > maxX) maxX = x; if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (y > 0) { const m = !mask[(y - 1) * W + x] && near(src[(y - 1) * W + x]); if (m && !up) { stack.push(x, y - 1); up = true; } else if (!m) up = false; }
        if (y < H - 1) { const m = !mask[(y + 1) * W + x] && near(src[(y + 1) * W + x]); if (m && !dn) { stack.push(x, y + 1); dn = true; } else if (!m) dn = false; }
        x++;
      }
    }
    if (!count) return;
    // 경계 틈이 남지 않게 1~2픽셀 넓힌다
    const bx = Math.max(0, minX - 2), by = Math.max(0, minY - 2), bw = Math.min(W, maxX + 3) - bx, bh = Math.min(H, maxY + 3) - by;
    const mc = document.createElement('canvas');
    mc.width = bw; mc.height = bh;
    const mg = mc.getContext('2d')!;
    const id = mg.createImageData(bw, bh);
    const col = this.color.match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
    const [r, gg, b] = col ? [1, 2, 3].map((i) => parseInt(col[i], 16)) : [0, 0, 0];
    for (let y = 0; y < bh; y++) for (let x = 0; x < bw; x++) {
      const gx = x + bx, gy = y + by;
      let on = mask[gy * W + gx];
      if (!on) for (let dy = -2; dy <= 2 && !on; dy++) for (let dx = -2; dx <= 2 && !on; dx++) {
        const nx = gx + dx, ny = gy + dy;
        if (nx >= 0 && ny >= 0 && nx < W && ny < H && mask[ny * W + nx]) on = 1;
      }
      if (on) { const k = (y * bw + x) * 4; id.data[k] = r; id.data[k + 1] = gg; id.data[k + 2] = b; id.data[k + 3] = 255; }
    }
    mg.putImageData(id, 0, 0);
    const lg = layer.canvas.getContext('2d')!;
    const before = lg.getImageData(bx, by, bw, bh);
    lg.drawImage(mc, bx, by);
    const after = lg.getImageData(bx, by, bw, bh);
    this.push({ t: 'raster', layer, x: bx, y: by, before, after });
    layer.rev++;
    this.contentChanged();
  }

  /* ================= 도형 (직선·화살표·네모·원) ================= */
  private shapeDown(e: PointerEvent, p: { x: number; y: number }) {
    this.shapeDrag = { a: p, b: p };
    this.drag = {
      id: e.pointerId,
      move: (ev) => { if (this.shapeDrag) { this.shapeDrag.b = this.toCut(ev); this.render(); } },
      up: (_ev, cancelled) => {
        const d = this.shapeDrag;
        this.shapeDrag = null;
        if (!d || cancelled || Math.hypot(d.b.x - d.a.x, d.b.y - d.a.y) < 3) { this.render(); return; }
        const layer = this.drawTarget();
        if (!layer?.canvas) return;
        const lg = layer.canvas.getContext('2d')!;
        const c = this.cut!;
        const before = lg.getImageData(0, 0, c.w, c.h);
        lg.save();
        this.shapePath(lg, d.a, d.b, this.mirror);
        lg.restore();
        const after = lg.getImageData(0, 0, c.w, c.h);
        this.push({ t: 'raster', layer, x: 0, y: 0, before, after });
        layer.rev++;
        this.contentChanged();
      },
    };
  }

  private shapePath(g: CanvasRenderingContext2D, a: { x: number; y: number }, b: { x: number; y: number }, mode: MirrorMode) {
    const w = this.sizes.pen;
    g.strokeStyle = this.color;
    g.fillStyle = this.color;
    g.lineWidth = w;
    g.lineCap = this.tip === 'square' ? 'square' : 'round';
    g.lineJoin = this.tip === 'square' ? 'miter' : 'round';
    this.mir(g, () => {
      g.beginPath();
      const k = this.shapeKind;
      if (k === 'rect') g.rect(Math.min(a.x, b.x), Math.min(a.y, b.y), Math.abs(b.x - a.x), Math.abs(b.y - a.y));
      else if (k === 'ellipse') g.ellipse((a.x + b.x) / 2, (a.y + b.y) / 2, Math.abs(b.x - a.x) / 2, Math.abs(b.y - a.y) / 2, 0, 0, Math.PI * 2);
      else if (k === 'arrow') {
        // 머리 크기는 선 굵기에 맞추고, 선은 머리 밑동에서 멈춘다 (굵은 선 끝이 머리 밖으로 삐져나오지 않게)
        const len = Math.hypot(b.x - a.x, b.y - a.y) || 1;
        const ux = (b.x - a.x) / len, uy = (b.y - a.y) / len;
        const L = Math.min(len * 0.6, Math.max(w * 3.2, 16)), H = Math.max(w * 1.7, L * 0.55);
        const bx = b.x - ux * L, by = b.y - uy * L;
        g.moveTo(a.x, a.y);
        g.lineTo(bx + ux * Math.min(w * 0.5, L * 0.3), by + uy * Math.min(w * 0.5, L * 0.3));
        g.stroke();
        g.beginPath();
        g.moveTo(b.x, b.y);
        g.lineTo(bx - uy * H, by + ux * H);
        g.lineTo(bx + ux * L * 0.18, by + uy * L * 0.18);
        g.lineTo(bx + uy * H, by - ux * H);
        g.closePath();
        g.fill();
        return;
      } else {
        g.moveTo(a.x, a.y);
        g.lineTo(b.x, b.y);
      }
      g.stroke();
    }, mode);
  }

  private paintShapePreview(g: CanvasRenderingContext2D) {
    const d = this.shapeDrag!;
    g.save();
    g.globalAlpha = 0.85;
    this.shapePath(g, d.a, d.b, this.mirror);
    g.restore();
  }

  /* ================= 올가미 선택 ================= */
  private lassoDown(e: PointerEvent, p: { x: number; y: number }) {
    this.lassoPath = [p];
    this.drag = {
      id: e.pointerId,
      move: (ev) => { const q = this.toCut(ev); const l = this.lassoPath!; const last = l[l.length - 1]; if (Math.hypot(q.x - last.x, q.y - last.y) * this.scale > 2) { l.push(q); this.render(); } },
      up: (_ev, cancelled) => {
        const path = this.lassoPath;
        this.lassoPath = null;
        if (!path || cancelled || path.length < 3) { this.render(); return; }
        this.lift(path);
      },
    };
  }

  private paintLassoPath(g: CanvasRenderingContext2D) {
    const l = this.lassoPath!;
    g.save();
    g.lineWidth = 1.5 / this.scale;
    g.setLineDash([6 / this.scale, 4 / this.scale]);
    g.strokeStyle = '#4b8cf5';
    g.beginPath();
    l.forEach((q, i) => (i ? g.lineTo(q.x, q.y) : g.moveTo(q.x, q.y)));
    g.stroke();
    g.restore();
  }

  /** 올가미 안쪽 그림을 떼어 내 떠 있는 조각으로 */
  private lift(path: { x: number; y: number }[]) {
    const layer = this.drawTarget();
    if (!layer?.canvas) return;
    const c = this.cut!;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const q of path) { minX = Math.min(minX, q.x); minY = Math.min(minY, q.y); maxX = Math.max(maxX, q.x); maxY = Math.max(maxY, q.y); }
    const bx = Math.max(0, Math.floor(minX)), by = Math.max(0, Math.floor(minY));
    const bw = Math.min(c.w, Math.ceil(maxX)) - bx, bh = Math.min(c.h, Math.ceil(maxY)) - by;
    if (bw < 2 || bh < 2) return;
    const lg = layer.canvas.getContext('2d')!;
    const before = lg.getImageData(0, 0, c.w, c.h);
    const fc = document.createElement('canvas');
    fc.width = bw; fc.height = bh;
    const fg = fc.getContext('2d')!;
    const trace = (g: CanvasRenderingContext2D, ox: number, oy: number) => { g.beginPath(); path.forEach((q, i) => (i ? g.lineTo(q.x - ox, q.y - oy) : g.moveTo(q.x - ox, q.y - oy))); g.closePath(); };
    trace(fg, bx, by);
    fg.clip();
    fg.drawImage(layer.canvas, -bx, -by);
    lg.save();
    lg.globalCompositeOperation = 'destination-out';
    trace(lg, 0, 0);
    lg.fill();
    lg.restore();
    this.float = { layer, canvas: fc, x: bx, y: by, w: bw, h: bh, rot: 0, fx: 1, fy: 1, before };
    this.ev.lasso?.(true);
    this.render();
  }

  private floatLocal(p: { x: number; y: number }) {
    const f = this.float!;
    const cx = f.x + f.w / 2, cy = f.y + f.h / 2;
    const dx = p.x - cx, dy = p.y - cy, co = Math.cos(-f.rot), si = Math.sin(-f.rot);
    return { x: dx * co - dy * si, y: dx * si + dy * co, cx, cy };
  }

  private floatDown(e: PointerEvent, p: { x: number; y: number }) {
    const f = this.float!;
    const lp = this.floatLocal(p);
    const hs = (e.pointerType === 'mouse' ? 12 : 22) / this.scale;
    const rotH = { x: 0, y: -f.h / 2 - 30 / this.scale };
    const g0 = { x: f.x, y: f.y, w: f.w, h: f.h, rot: f.rot };
    let mode: 'move' | 'scale' | 'rotate' | null = null;
    if (Math.hypot(lp.x - rotH.x, lp.y - rotH.y) < hs) mode = 'rotate';
    else if (Math.abs(Math.abs(lp.x) - f.w / 2) < hs && Math.abs(Math.abs(lp.y) - f.h / 2) < hs) mode = 'scale';
    else if (Math.abs(lp.x) <= f.w / 2 && Math.abs(lp.y) <= f.h / 2) mode = 'move';
    if (!mode) { this.lassoCommit(); return; }
    const d0 = Math.hypot(p.x - lp.cx, p.y - lp.cy) || 1, a0 = Math.atan2(p.y - lp.cy, p.x - lp.cx);
    this.drag = {
      id: e.pointerId,
      move: (ev) => {
        const q = this.toCut(ev);
        if (mode === 'move') { f.x = g0.x + q.x - p.x; f.y = g0.y + q.y - p.y; }
        else if (mode === 'scale') {
          const k = Math.max(0.05, Math.hypot(q.x - lp.cx, q.y - lp.cy) / d0);
          f.w = g0.w * k; f.h = g0.h * k; f.x = lp.cx - f.w / 2; f.y = lp.cy - f.h / 2;
        } else f.rot = g0.rot + Math.atan2(q.y - lp.cy, q.x - lp.cx) - a0;
        this.render();
      },
      up: () => this.render(),
    };
  }

  private drawFloat(g: CanvasRenderingContext2D) {
    const f = this.float!;
    g.save();
    g.translate(f.x + f.w / 2, f.y + f.h / 2);
    g.rotate(f.rot);
    g.scale(f.fx, f.fy);
    g.drawImage(f.canvas, -f.w / 2, -f.h / 2, f.w, f.h);
    g.restore();
  }

  private paintFloat(g: CanvasRenderingContext2D) {
    const f = this.float!;
    this.drawFloat(g);
    const s = this.scale;
    g.save();
    g.translate(f.x + f.w / 2, f.y + f.h / 2);
    g.rotate(f.rot);
    g.strokeStyle = '#4b8cf5';
    g.lineWidth = 1.5 / s;
    g.setLineDash([6 / s, 4 / s]);
    g.strokeRect(-f.w / 2, -f.h / 2, f.w, f.h);
    g.setLineDash([]);
    g.beginPath(); g.moveTo(0, -f.h / 2); g.lineTo(0, -f.h / 2 - 30 / s); g.stroke();
    g.fillStyle = '#fff';
    const hr = 7 / s;
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) { g.beginPath(); g.rect((sx * f.w) / 2 - hr, (sy * f.h) / 2 - hr, hr * 2, hr * 2); g.fill(); g.stroke(); }
    g.beginPath(); g.arc(0, -f.h / 2 - 30 / s, hr, 0, Math.PI * 2); g.fill(); g.stroke();
    g.restore();
  }

  lassoFlip(axis: 'x' | 'y') { if (!this.float) return; if (axis === 'x') this.float.fx *= -1; else this.float.fy *= -1; this.render(); }

  /** 떠 있는 조각을 지운다 (잘라 내기) */
  lassoDelete() { if (!this.float) return; this.float.canvas.getContext('2d')!.clearRect(0, 0, this.float.canvas.width, this.float.canvas.height); this.lassoCommit(); }

  lassoCommit() {
    const f = this.float;
    if (!f) return;
    this.float = null;
    const lg = f.layer.canvas!.getContext('2d')!;
    const c = this.cut!;
    const fl = { ...f };
    this.float = fl;
    this.drawFloat(lg);
    this.float = null;
    const after = lg.getImageData(0, 0, c.w, c.h);
    this.push({ t: 'raster', layer: f.layer, x: 0, y: 0, before: f.before, after });
    f.layer.rev++;
    this.ev.lasso?.(false);
    this.contentChanged();
  }

  /** 떼어 낸 부분을 따로 움직일 수 있는 오브젝트(이미지 레이어)로 */
  async lassoToObject() {
    const f = this.float;
    const c = this.cut;
    if (!f || !c) return;
    this.float = null;
    const oc = document.createElement('canvas');
    oc.width = f.canvas.width;
    oc.height = f.canvas.height;
    const og = oc.getContext('2d')!;
    og.translate(oc.width / 2, oc.height / 2);
    og.scale(f.fx, f.fy);
    og.drawImage(f.canvas, -oc.width / 2, -oc.height / 2);
    const blob = await new Promise<Blob>((res, rej) => oc.toBlob((b) => (b ? res(b) : rej(new Error('변환 실패'))), 'image/png'));
    // 원래 레이어에서 빠진 그림은 한 번의 되돌리기로
    const lg = f.layer.canvas!.getContext('2d')!;
    this.push({ t: 'raster', layer: f.layer, x: 0, y: 0, before: f.before, after: lg.getImageData(0, 0, c.w, c.h) });
    f.layer.rev++;
    const n = c.layers.filter((l) => l.kind === 'image').length + 1;
    const l = newImageLayer(blob, f.x, f.y, f.w, f.h, `오브젝트 ${n}`);
    l.rot = f.rot;
    const before = c.layers.slice();
    c.layers.splice(c.layers.indexOf(f.layer) + 1, 0, l);
    c.activeLayerId = l.id;
    this.push({ t: 'layers', before, after: c.layers.slice() });
    this.selImg = l;
    this.ev.lasso?.(false);
    this.ev.change('layers');
    this.contentChanged();
    this.ev.object?.(l);
  }

  /* ================= 오브젝트 키 ================= */
  /** 지금 키 시간 (컷 안 초) */
  keyT = 0;
  setKeyTime(t: number) {
    const c = this.cut;
    if (!c) return;
    this.keyT = Math.max(0, t);
    for (const l of c.layers) {
      if (l.kind !== 'image' || !l.keys?.length) continue;
      const p = poseAt(l, this.keyT);
      Object.assign(l, { x: p.x, y: p.y, w: p.w, h: p.h, rot: p.rot, opacity: p.op });
    }
    this.render();
  }
  /** 지금 모습을 지금 시간의 키로 (같은 시간 키는 바꾼다). prev = 바꾸기 전 모습 (되돌리기용) */
  setKey(l: ImageLayer, prev?: Geo & { op: number }) {
    const before = (l.keys || []).map((k) => ({ ...k }));
    const t = Math.round(this.keyT * 1000) / 1000;
    const k: ObjKey = { t, x: l.x, y: l.y, w: l.w, h: l.h, rot: l.rot, op: l.opacity };
    const ks = (l.keys || []).filter((x) => Math.abs(x.t - t) > 1e-3);
    ks.push(k);
    ks.sort((a, b) => a.t - b.t);
    l.keys = ks;
    const cur = { ...geo(l), op: l.opacity };
    this.push({ t: 'keys', layer: l, before, after: ks.map((x) => ({ ...x })), gb: prev || cur, ga: cur });
    this.ev.keys?.();
    this.contentChanged();
  }
  delKey(l: ImageLayer) {
    const t = this.keyT;
    const before = (l.keys || []).map((k) => ({ ...k }));
    const ks = before.filter((x) => Math.abs(x.t - t) > 1e-3);
    if (ks.length === before.length) return false;
    const g = { ...geo(l), op: l.opacity };
    l.keys = ks;
    this.push({ t: 'keys', layer: l, before, after: ks.map((x) => ({ ...x })), gb: g, ga: g });
    this.setKeyTime(t);
    this.ev.keys?.();
    this.contentChanged();
    return true;
  }
  /** 그래프 창에서 키를 고친 뒤 (before = 고치기 전 키) */
  editKeys(l: ImageLayer, before: ObjKey[]) {
    const after = (l.keys || []).map((k) => ({ ...k }));
    if (JSON.stringify(after) === JSON.stringify(before)) return;
    const g = { ...geo(l), op: l.opacity };
    this.push({ t: 'keys', layer: l, before, after, gb: g, ga: g });
    this.setKeyTime(this.keyT);
    this.ev.keys?.();
    this.contentChanged();
  }
  /** 키 오브젝트 투명도를 바꾼 뒤 */
  autoKey(l: ImageLayer, prevOp: number) {
    if (l.keys?.length) this.setKey(l, { ...geo(l), op: prevOp });
  }

  lassoCancel() {
    const f = this.float;
    if (!f) return;
    this.float = null;
    f.layer.canvas!.getContext('2d')!.putImageData(f.before, 0, 0);
    this.ev.lasso?.(false);
    this.render();
  }

  private capOf(s: NonNullable<Editor['stroke']>): CanvasLineCap { return !s.erase && this.tip === 'square' ? 'square' : 'round'; }

  /* ---- 투시 가이드 ---- */
  static defaultPersp(c: Cut, n: 1 | 2 | 3): Persp {
    const hy = c.h * 0.42;
    const vps = n === 1 ? [{ x: c.w / 2, y: hy }]
      : n === 2 ? [{ x: c.w * 0.08, y: hy }, { x: c.w * 0.92, y: hy }]
        : [{ x: c.w * 0.08, y: hy }, { x: c.w * 0.92, y: hy }, { x: c.w / 2, y: c.h * 0.95 }];
    return { n, vps };
  }

  /** 이 컷의 투시를 n점으로 (기존 소실점은 살린다) */
  setPerspN(n: 1 | 2 | 3) {
    this.perspN = n;
    localStorage.setItem('perspN', String(n));
    const c = this.cut;
    if (!c) return;
    const d = Editor.defaultPersp(c, n);
    const old = c.persp?.vps || [];
    if (old.length === 1 && n >= 2) d.vps[0].y = d.vps[1].y = old[0].y; // 지평선 높이는 이어받기
    c.persp = { n, vps: d.vps.map((v, i) => (old[i] && !(old.length === 1 && n >= 2) ? { ...old[i] } : v)) };
    if (n >= 2) c.persp.vps[1].y = c.persp.vps[0].y;
    this.render();
    this.ev.change('layers');
  }

  resetPersp() {
    const c = this.cut;
    if (!c) return;
    c.persp = Editor.defaultPersp(c, this.perspN);
    this.render();
    this.ev.change('layers');
  }

  /** 가이드를 켰는데 이 컷에 소실점이 없으면 기본 위치로 만든다 */
  ensurePersp() {
    const c = this.cut;
    if (c && this.perspOn && !c.persp) { c.persp = Editor.defaultPersp(c, this.perspN); this.ev.change('layers'); }
  }

  private hitVP(e: PointerEvent): number {
    const ps = this.cut?.persp;
    if (!ps) return -1;
    const r = this.view.getBoundingClientRect();
    const lim = e.pointerType === 'mouse' ? 14 : 26;
    for (let i = ps.vps.length - 1; i >= 0; i--) {
      const v = ps.vps[i];
      const q = this.toScreen(v.x, v.y), sx = r.left + q.x, sy = r.top + q.y;
      if (Math.hypot(e.clientX - sx, e.clientY - sy) < lim) return i;
    }
    return -1;
  }

  private paintPersp(g: CanvasRenderingContext2D, c: Cut) {
    if (!c.persp) { c.persp = Editor.defaultPersp(c, this.perspN); }
    const ps = c.persp;
    const s = this.scale;
    const R = Math.max(c.w, c.h) * 6;
    const COL = ['#e53935', '#1e88e5', '#2e7d32'];
    g.save();
    g.lineWidth = 1 / s;
    // 지평선
    g.strokeStyle = 'rgba(255,152,0,0.9)';
    g.lineWidth = 1.6 / s;
    g.beginPath();
    const a = ps.vps[0], b = ps.vps[1] || { x: a.x + 1, y: a.y };
    const dx = b.x - a.x, dy = b.y - a.y, L = Math.hypot(dx, dy) || 1;
    g.moveTo(a.x - (dx / L) * R, a.y - (dy / L) * R);
    g.lineTo(a.x + (dx / L) * R, a.y + (dy / L) * R);
    g.stroke();
    // 소실점에서 뻗는 선
    g.lineWidth = 1 / s;
    const n = Math.max(4, this.perspRays);
    ps.vps.forEach((v, i) => {
      g.strokeStyle = COL[i] + '66';
      g.beginPath();
      for (let k = 0; k < n; k++) {
        const t = (k / n) * Math.PI * 2;
        g.moveTo(v.x, v.y);
        g.lineTo(v.x + Math.cos(t) * R, v.y + Math.sin(t) * R);
      }
      g.stroke();
    });
    // 1점 투시는 수평·수직 기준선도
    if (ps.n === 1) {
      g.strokeStyle = 'rgba(120,120,120,0.35)';
      g.beginPath();
      for (let k = 1; k < 6; k++) { const x = (c.w * k) / 6; g.moveTo(x, 0); g.lineTo(x, c.h); }
      g.stroke();
    }
    // 손잡이
    ps.vps.forEach((v, i) => {
      g.fillStyle = '#fff';
      g.strokeStyle = COL[i];
      g.lineWidth = 2.5 / s;
      g.beginPath();
      g.arc(v.x, v.y, 10 / s, 0, Math.PI * 2);
      g.fill();
      g.stroke();
      g.fillStyle = COL[i];
      g.font = `bold ${12 / s}px sans-serif`;
      g.textAlign = 'center';
      g.textBaseline = 'middle';
      g.fillText(String(i + 1), v.x, v.y + 0.5 / s);
    });
    g.restore();
  }

  /* ---- 멈추면 모양 만들기 ---- */
  private holdCheck(e: PointerEvent, start: boolean) {
    const s = this.stroke;
    if (!s || s.erase || !this.autoShape) return;
    if (!start && Math.hypot(e.clientX - s.holdX, e.clientY - s.holdY) < 5) return;
    s.holdX = e.clientX;
    s.holdY = e.clientY;
    clearTimeout(s.holdTimer);
    s.holdTimer = window.setTimeout(() => this.tryShape(s), 600);
  }

  private tryShape(s: NonNullable<Editor['stroke']>) {
    if (this.stroke !== s || s.shaped) return;
    const sh = recognize(s.pts);
    if (!sh) return;
    const ws = s.pts.map((q) => q.w).sort((a, b) => a - b);
    const w = ws[Math.floor(ws.length / 2)];
    const p = s.pts.reduce((t, q) => t + q.p, 0) / s.pts.length;
    const ol = outline(sh, Math.max(2, w * 0.3));
    let d = 0;
    const pts = ol.map((q, i) => { if (i) d += Math.hypot(q.x - ol[i - 1].x, q.y - ol[i - 1].y); return { x: q.x, y: q.y, w, p, d }; });
    this.replacePts(s, pts);
    s.shaped = true;
    this.render();
    this.ev.shape?.(sh.name);
  }

  /** 획의 점을 통째로 바꾸고 다시 그린다 (모양 만들기·곡선 정리) */
  private replacePts(s: NonNullable<Editor['stroke']>, pts: Pt[]) {
    const w = Math.max(...pts.map((q) => q.w));
    const r = w / 2 + (s.kind === 'brush' ? w * 0.4 : s.kind === 'water' ? w * 0.8 : 0) + 3;
    for (const q of pts) {
      s.minX = Math.min(s.minX, q.x - r); s.minY = Math.min(s.minY, q.y - r);
      s.maxX = Math.max(s.maxX, q.x + r); s.maxY = Math.max(s.maxY, q.y + r);
    }
    if (this.isBuf(s)) {
      const b = this.bbox();
      this.strokeBuf.getContext('2d')!.clearRect(b.x, b.y, b.w, b.h);
      s.pts = [];
      for (const q of pts) { s.pts.push(q); this.bufPoint(); }
    } else {
      s.pts = pts;
      this.redrawSeg();
    }
  }

  /**
   * 곡선 정리: 손떨림을 걷어 내고 매끈하게. 굵기·필압은 길이 비율로 옮긴다.
   * 날카롭게 꺾인 곳(숫자 3의 가운데 등)은 나눠서 따로 정리해 꺾임을 살린다.
   */
  private cleanStroke(s: NonNullable<Editor['stroke']>) {
    const n = s.pts.length;
    if (n < 6) return;
    const total = s.pts[n - 1].d;
    if (total * this.scale < 30) return; // 점·짧은 빗금은 그대로
    const eps = (1.5 + this.curveK) / this.scale; // 화면 2.5~21.5px 떨림을 걷는다
    const cuts = [0, ...this.findCorners(s.pts, eps), n - 1];
    const out: Pt[] = [];
    for (let c = 0; c + 1 < cuts.length; c++) {
      const seg = s.pts.slice(cuts[c], cuts[c + 1] + 1);
      const part = this.cleanSeg(seg, eps);
      out.push(...(out.length ? part.slice(1) : part));
    }
    let D = 0;
    out.forEach((q, i) => { if (i) D += Math.hypot(q.x - out[i - 1].x, q.y - out[i - 1].y); q.d = D; });
    this.replacePts(s, out);
  }

  /**
   * 꺾인 점 찾기: 앞뒤 win 길이를 본 방향이 thr도 넘게 바뀌는 곳 (가장 크게 꺾인 점 하나씩).
   * 둥근 물결 꼭대기는 넓게 볼수록 더 꺾여 보이지만 진짜 꺾임은 좁게 봐도 거의 같다 → 좁게 본 꺾임이 75% 이상이어야 꺾임
   */
  private findCorners(P: Pt[], eps: number): number[] {
    if (this.curveCorner <= 0) return [];
    const thr = ((125 - this.curveCorner * 4.5) * Math.PI) / 180; // 1 → 120도, 10 → 80도, 20 → 35도
    const n = P.length, total = P[n - 1].d;
    const win = Math.max(eps * 1.5, 10 / this.scale);
    const turnAt = (w: number) => {
      const t = new Float32Array(n);
      let a = 0, b = 0;
      for (let i = 0; i < n; i++) {
        const d = P[i].d;
        if (d < w || total - d < w) continue;
        while (a < i && P[a + 1].d <= d - w) a++;
        if (b < i) b = i;
        while (b < n - 1 && P[b].d < d + w) b++;
        const v1x = P[i].x - P[a].x, v1y = P[i].y - P[a].y, v2x = P[b].x - P[i].x, v2y = P[b].y - P[i].y;
        const l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
        if (l1 < w * 0.3 || l2 < w * 0.3) continue;
        t[i] = Math.acos(Math.max(-1, Math.min(1, (v1x * v2x + v1y * v2y) / (l1 * l2))));
      }
      return t;
    };
    const turn = turnAt(win), near = turnAt(win / 2);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      if (turn[i] < thr) continue;
      // 앞뒤 win 안에서 가장 크게 꺾인 점만
      let best = true;
      for (let k = i - 1; k >= 0 && P[i].d - P[k].d < win; k--) if (turn[k] > turn[i]) { best = false; break; }
      for (let k = i + 1; best && k < n && P[k].d - P[i].d < win; k++) if (turn[k] >= turn[i]) best = false;
      if (!best) continue;
      // 좁게 봐도 꺾여 있어야 (근처 몇 점 중 최대)
      let m = 0;
      for (let k = i; k >= 0 && P[i].d - P[k].d < win / 2; k--) m = Math.max(m, near[k]);
      for (let k = i; k < n && P[k].d - P[i].d < win / 2; k++) m = Math.max(m, near[k]);
      if (m < turn[i] * 0.75) continue;
      if (!out.length || P[i].d - P[out[out.length - 1]].d > win) out.push(i);
    }
    return out;
  }

  /** 획 한 조각 정리 (양 끝은 그 자리 그대로, keep 길이는 그린 모양을 살린다) */
  private cleanSeg(seg: Pt[], eps: number): Pt[] {
    const n = seg.length, d0 = seg[0].d, total = seg[n - 1].d - d0;
    if (n < 4 || total < eps * 2) return seg.map((q) => ({ ...q }));
    const xy = cleanCurve(seg, eps, Math.max(0.75, 1.5 / this.scale), (this.curveFair * 4) / this.scale);
    if (xy.length < 2) return seg.map((q) => ({ ...q }));
    let L = 0;
    const ds = xy.map((q, i) => (i ? (L += Math.hypot(q.x - xy[i - 1].x, q.y - xy[i - 1].y)) : 0));
    // 시작·끝 살리기: 양 끝 keep 길이는 그린 그대로, 그다음 keep 길이 동안 정리된 선으로 서서히 넘어간다
    const keep = Math.min((this.curveKeep * 5) / this.scale, total / 4);
    const wOf = (t: number) => {
      if (keep <= 0) return 1;
      const e = Math.min(t, total - t);
      const u = Math.min(1, Math.max(0, (e - keep) / keep));
      return u * u * (3 - 2 * u);
    };
    let j = 0;
    return xy.map((q, i) => {
      const t = L ? (ds[i] / L) * total : 0;
      while (j < n - 2 && seg[j + 1].d - d0 < t) j++;
      const a = seg[j], b = seg[j + 1], u = b.d > a.d ? Math.min(1, Math.max(0, (t - (a.d - d0)) / (b.d - a.d))) : 0;
      const k = wOf(t), ox = a.x + (b.x - a.x) * u, oy = a.y + (b.y - a.y) * u;
      return { x: ox + (q.x - ox) * k, y: oy + (q.y - oy) * k, w: a.w + (b.w - a.w) * u, p: a.p + (b.p - a.p) * u, d: 0 };
    });
  }

  private endStroke() {
    const s = this.stroke!;
    clearTimeout(s.holdTimer);
    // 마지막 조각을 끝점까지 잇는다
    // 보정 때문에 늦게 따라오던 점을 펜 끝까지 마저 잇는다
    if (!s.shaped && this.smoothK() && s.pts.length && Math.hypot(s.rawX - s.sx, s.rawY - s.sy) > 1) {
      const last = s.pts[s.pts.length - 1];
      for (let i = 0; i < 4; i++) this.addPointAt(s.rawX, s.rawY, last.p);
    }
    if (this.curveOn && !s.shaped && !s.erase) this.cleanStroke(s);
    const n = s.pts.length;
    const seg = s.erase || BRUSHES[s.kind].mode === 'seg';
    if (!seg) this.redrawPath(true);
    else if (s.shaped) { /* 이미 다 그렸다 */ }
    else if (!s.erase && this.taperOut > 0 && n >= 2) {
      // 끝을 가늘게: 굵기를 고친 뒤 획 전체를 다시 그린다
      const total = s.pts[n - 1].d, len = this.taperLen(this.taperOut);
      for (const q of s.pts) q.w *= Math.min(1, 0.08 + 0.92 * ((total - q.d) / len));
      this.redrawSeg();
    } else if (n >= 2) {
      const b = s.pts[n - 2], c = s.pts[n - 1];
      this.piece(s.layer.canvas!.getContext('2d')!, { x: (b.x + c.x) / 2, y: (b.y + c.y) / 2 }, null, c, c.w);
    }
    const r = this.bbox();
    this.stroke = null;
    if (r.w <= 0 || r.h <= 0) return;
    const before = this.scratch.getContext('2d')!.getImageData(r.x, r.y, r.w, r.h);
    const after = s.layer.canvas!.getContext('2d')!.getImageData(r.x, r.y, r.w, r.h);
    this.push({ t: 'raster', layer: s.layer, x: r.x, y: r.y, before, after });
    s.layer.rev++;
    this.contentChanged();
  }

  private cancelStroke() {
    const s = this.stroke;
    if (!s) return;
    clearTimeout(s.holdTimer);
    const r = this.bbox();
    if (r.w > 0 && r.h > 0) {
      const g = s.layer.canvas!.getContext('2d')!;
      g.clearRect(r.x, r.y, r.w, r.h);
      g.drawImage(this.scratch, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    }
    this.stroke = null;
    this.render();
  }

  /* ---- 이미지 넣기·선택 ---- */
  async insertImage(blob: Blob, name = '이미지'): Promise<ImageLayer | null> {
    const c = this.cut;
    if (!c) return null;
    this.commitTextEdit();
    const bm = await bitmap(blob);
    const k = Math.min(1, (c.w * 0.6) / bm.width, (c.h * 0.6) / bm.height);
    const w = bm.width * k, h = bm.height * k;
    const l = newImageLayer(blob, (c.w - w) / 2, (c.h - h) / 2, w, h, name);
    this.imgBmp.set(l, bm);
    const before = c.layers.slice();
    const idx = c.layers.findIndex((x) => x.id === c.activeLayerId);
    c.layers.splice(idx >= 0 ? idx + 1 : c.layers.length, 0, l);
    c.activeLayerId = l.id;
    this.push({ t: 'layers', before, after: c.layers.slice() });
    this.selImg = l;
    this.selText = null;
    this.ev.change('layers');
    this.contentChanged();
    return l;
  }

  removeLayer(l: Layer) {
    const c = this.cut;
    if (!c || c.layers.length <= 1) return;
    const before = c.layers.slice();
    c.layers = c.layers.filter((x) => x !== l);
    if (c.activeLayerId === l.id) c.activeLayerId = c.layers[c.layers.length - 1].id;
    if (this.selImg === l) this.selImg = null;
    this.push({ t: 'layers', before, after: c.layers.slice() });
    this.ev.change('layers');
    this.contentChanged();
  }

  private toLocal(l: ImageLayer, p: { x: number; y: number }) {
    const cx = l.x + l.w / 2, cy = l.y + l.h / 2;
    const dx = p.x - cx, dy = p.y - cy;
    const cs = Math.cos(-l.rot), sn = Math.sin(-l.rot);
    return { x: dx * cs - dy * sn, y: dx * sn + dy * cs };
  }

  private hitImage(p: { x: number; y: number }): ImageLayer | null {
    const c = this.cut!;
    for (let i = c.layers.length - 1; i >= 0; i--) {
      const l = c.layers[i];
      if (l.kind !== 'image' || !l.visible) continue;
      const q = this.toLocal(l, p);
      if (Math.abs(q.x) <= l.w / 2 && Math.abs(q.y) <= l.h / 2) return l;
    }
    return null;
  }

  private rotHandleDist() { return 34 / this.scale; }

  /* ================= 펜 획을 오브젝트처럼 ================= */
  /** 그 자리에 그림이 있는 맨 위 그림 레이어와 그 점 */
  private strokeAt(p: { x: number; y: number }): { layer: DrawLayer; x: number; y: number } | null {
    const c = this.cut!;
    const R = Math.max(2, Math.round(5 / this.scale));
    for (let i = c.layers.length - 1; i >= 0; i--) {
      const l = c.layers[i];
      if (l.kind !== 'draw' || !l.visible || !l.canvas) continue;
      const x0 = Math.max(0, Math.floor(p.x - R)), y0 = Math.max(0, Math.floor(p.y - R));
      const x1 = Math.min(c.w, Math.ceil(p.x + R)), y1 = Math.min(c.h, Math.ceil(p.y + R));
      if (x1 <= x0 || y1 <= y0) continue;
      const d = l.canvas.getContext('2d', { willReadFrequently: true })!.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let best = -1, bd = Infinity;
      for (let y = 0; y < y1 - y0; y++) for (let x = 0; x < x1 - x0; x++) {
        if (d[(y * (x1 - x0) + x) * 4 + 3] > 8) { const dd = Math.hypot(x0 + x - p.x, y0 + y - p.y); if (dd < bd) { bd = dd; best = y * (x1 - x0) + x; } }
      }
      if (best >= 0) return { layer: l, x: x0 + (best % (x1 - x0)), y: y0 + Math.floor(best / (x1 - x0)) };
    }
    return null;
  }
  /** 이어진 그림 덩어리 (2px 틈까지는 하나로) */
  private component(a: Uint8ClampedArray, W: number, H: number, sx: number, sy: number, seen: Uint8Array) {
    const px: number[] = [];
    const st = [sy * W + sx];
    seen[sy * W + sx] = 1;
    let x0 = sx, y0 = sy, x1 = sx, y1 = sy;
    const G = 2;
    while (st.length) {
      const i = st.pop()!;
      px.push(i);
      const x = i % W, y = (i / W) | 0;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      for (let dy = -G; dy <= G; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= H) continue;
        for (let dx = -G; dx <= G; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= W) continue;
          const j = yy * W + xx;
          if (seen[j] || a[j * 4 + 3] === 0) continue;
          seen[j] = 1;
          st.push(j);
        }
      }
    }
    return { px, x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
  }
  /** 레이어 안의 획 덩어리 목록 (큰 것부터) */
  listStrokes(l: DrawLayer): { x: number; y: number; w: number; h: number; sx: number; sy: number; n: number }[] {
    const c = this.cut;
    if (!c || !l.canvas) return [];
    const W = c.w, H = c.h;
    const a = l.canvas.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
    const seen = new Uint8Array(W * H);
    const out: { x: number; y: number; w: number; h: number; sx: number; sy: number; n: number }[] = [];
    for (let i = 0; i < W * H; i++) {
      if (seen[i] || a[i * 4 + 3] <= 8) continue;
      const k = this.component(a, W, H, i % W, (i / W) | 0, seen);
      if (k.px.length >= 12) out.push({ x: k.x, y: k.y, w: k.w, h: k.h, sx: i % W, sy: (i / W) | 0, n: k.px.length });
      if (out.length >= 80) break;
    }
    return out.sort((p, q) => q.n - p.n);
  }
  /** (sx,sy)가 속한 획 덩어리를 떼어 내 옮길 수 있게 (올가미와 같은 떠 있는 선택) */
  liftStroke(l: DrawLayer, sx: number, sy: number): boolean {
    const c = this.cut;
    if (!c || !l.canvas) return false;
    if (this.float) this.lassoCommit();
    const W = c.w, H = c.h;
    const lg = l.canvas.getContext('2d', { willReadFrequently: true })!;
    const before = lg.getImageData(0, 0, W, H);
    const a = before.data;
    if (a[(sy * W + sx) * 4 + 3] === 0) return false;
    const k = this.component(a, W, H, sx, sy, new Uint8Array(W * H));
    const fc = document.createElement('canvas');
    fc.width = k.w; fc.height = k.h;
    const fg = fc.getContext('2d')!;
    const fd = fg.createImageData(k.w, k.h);
    const after = new ImageData(new Uint8ClampedArray(a), W, H);
    for (const i of k.px) {
      const x = i % W, y = (i / W) | 0, j = ((y - k.y) * k.w + (x - k.x)) * 4;
      for (let q = 0; q < 4; q++) fd.data[j + q] = a[i * 4 + q];
      after.data[i * 4 + 3] = 0;
    }
    fg.putImageData(fd, 0, 0);
    lg.putImageData(after, 0, 0);
    c.activeLayerId = l.id;
    this.selImg = null;
    this.selText = null;
    this.float = { layer: l, canvas: fc, x: k.x, y: k.y, w: k.w, h: k.h, rot: 0, fx: 1, fy: 1, before };
    this.ev.lasso?.(true);
    this.ev.change('layers');
    this.render();
    return true;
  }
  /** 글자 하나 고르기 */
  selectTextItem(l: TextLayer, item: TextItem) {
    const c = this.cut;
    if (!c) return;
    c.activeLayerId = l.id;
    this.selImg = null;
    this.selText = { item, layer: l };
    this.ev.change('layers');
    this.render();
  }

  /** 그 자리에 실제로 그려진 맨 위 객체(레이어)를 고른다 */
  selectAt(p: { x: number; y: number }) {
    const c = this.cut;
    if (!c) return;
    const probe = document.createElement('canvas');
    probe.width = probe.height = 1;
    const pg = probe.getContext('2d', { willReadFrequently: true })!;
    const solid = (src: CanvasImageSource, sx: number, sy: number) => {
      pg.clearRect(0, 0, 1, 1);
      pg.drawImage(src, sx, sy, 1, 1, 0, 0, 1, 1);
      return pg.getImageData(0, 0, 1, 1).data[3] > 12;
    };
    const R = 6 / this.scale; // 가는 선도 잡히게 둘레를 조금 본다
    const near = (fn: (x: number, y: number) => boolean) => {
      for (const [dx, dy] of [[0, 0], [R, 0], [-R, 0], [0, R], [0, -R]]) if (fn(p.x + dx, p.y + dy)) return true;
      return false;
    };
    for (let i = c.layers.length - 1; i >= 0; i--) {
      const l = c.layers[i];
      if (!l.visible) continue;
      if (l.kind === 'text') {
        for (let j = l.items.length - 1; j >= 0; j--) {
          const t = l.items[j];
          const b = textBox(this.ctx, t);
          if (p.x >= b.x - 8 && p.x <= b.x + b.w + 8 && p.y >= b.y - 8 && p.y <= b.y + b.h + 8) {
            c.activeLayerId = l.id;
            this.selImg = null;
            this.ev.picked?.(l);
            this.selText = { item: t, layer: l };
            this.ev.change('layers');
            this.render();
            return;
          }
        }
      } else if (l.kind === 'image') {
        const bm = this.imgBmp.get(l);
        const hit = near((x, y) => {
          const q = this.toLocal(l, { x, y });
          if (Math.abs(q.x) > l.w / 2 || Math.abs(q.y) > l.h / 2) return false;
          if (!bm) return true;
          return solid(bm, Math.floor(((q.x + l.w / 2) / l.w) * bm.width), Math.floor(((q.y + l.h / 2) / l.h) * bm.height));
        });
        if (hit) {
          c.activeLayerId = l.id;
          this.selText = null;
          this.ev.picked?.(l);
          this.selImg = l;
          this.ev.change('layers');
          this.render();
          return;
        }
      } else if (l.canvas) {
        const cv = l.canvas;
        if (near((x, y) => x >= 0 && y >= 0 && x < cv.width && y < cv.height && solid(cv, Math.floor(x), Math.floor(y)))) {
          c.activeLayerId = l.id;
          this.selImg = null;
          this.selText = null;
          this.ev.picked?.(l);
          this.ev.change('layers');
          this.render();
          return;
        }
      }
    }
    this.ev.picked?.(null);
  }

  /** 선택한 이미지의 손잡이: 'rotate' | 'scale' | null */
  private hitHandle(l: ImageLayer, p: { x: number; y: number }, touchy: boolean): 'rotate' | 'scale' | null {
    const q = this.toLocal(l, p);
    const r = (touchy ? 22 : 12) / this.scale;
    if (Math.hypot(q.x, q.y - (-l.h / 2 - this.rotHandleDist())) <= r) return 'rotate';
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      if (Math.hypot(q.x - (sx * l.w) / 2, q.y - (sy * l.h) / 2) <= r) return 'scale';
    }
    return null;
  }

  private selectDown(e: PointerEvent, p: { x: number; y: number }) {
    this.commitTextEdit();
    const c = this.cut!;
    const touchy = e.pointerType !== 'mouse';
    let l = this.selImg && c.layers.includes(this.selImg) ? this.selImg : null;
    let mode: 'move' | 'scale' | 'rotate' = 'move';
    const h = l ? this.hitHandle(l, p, touchy) : null;
    if (h) mode = h;
    else {
      l = this.hitImage(p);
      if (!l) {
        const t = this.hitText(p);
        this.selImg = null;
        // 펜으로 그린 획: 이어진 덩어리를 떼어 내서 바로 옮긴다
        if (!t) {
          const hit = this.strokeAt(p);
          if (hit && this.liftStroke(hit.layer, hit.x, hit.y)) { this.floatDown(e, p); return; }
        }
        if (t) {
          this.selText = t;
          c.activeLayerId = t.layer.id;
          this.ev.change('layers');
          this.textDrag = { id: e.pointerId, item: t.item, layer: t.layer, dx: p.x - t.item.x, dy: p.y - t.item.y, before: cloneItems(t.layer.items), moved: false, sx: e.clientX, sy: e.clientY };
        } else this.selText = null;
        this.render();
        return;
      }
    }
    if (!l) return;
    this.selText = null;
    if (this.selImg !== l || c.activeLayerId !== l.id) { this.selImg = l; c.activeLayerId = l.id; this.ev.change('layers'); }
    const cx = l.x + l.w / 2, cy = l.y + l.h / 2;
    this.imgDrag = {
      id: e.pointerId, mode, layer: l, before: geo(l), px: p.x - l.x, py: p.y - l.y,
      d0: Math.hypot(p.x - cx, p.y - cy) || 1, a0: Math.atan2(p.y - cy, p.x - cx) - l.rot,
    };
    this.render();
  }

  private selectMove(e: PointerEvent) {
    const d = this.imgDrag!, l = d.layer, b = d.before;
    const p = this.toCut(e);
    if (d.mode === 'move') { l.x = p.x - d.px; l.y = p.y - d.py; }
    else {
      const cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      if (d.mode === 'scale') {
        const k = Math.max(0.02, Math.hypot(p.x - cx, p.y - cy) / d.d0);
        l.w = b.w * k; l.h = b.h * k; l.x = cx - l.w / 2; l.y = cy - l.h / 2;
      } else {
        let a = Math.atan2(p.y - cy, p.x - cx) - d.a0;
        const snap = Math.PI / 12; // 15도 근처면 맞춘다
        const r = Math.round(a / snap) * snap;
        if (Math.abs(a - r) < 0.05) a = r;
        l.rot = a;
      }
    }
    this.render();
  }

  /** 맞추기 기준(①)과 맞출 것(②), 이미 연결된 기준까지의 선 */
  private paintConHint(g: CanvasRenderingContext2D, c: Cut, l: ImageLayer) {
    const s = this.scale;
    const box = (x: ImageLayer, col: string, tag: string) => {
      g.save();
      g.translate(x.x + x.w / 2, x.y + x.h / 2);
      g.rotate(x.rot);
      g.strokeStyle = col;
      g.lineWidth = 2.5 / s;
      g.setLineDash([10 / s, 5 / s]);
      g.strokeRect(-x.w / 2 - 4 / s, -x.h / 2 - 4 / s, x.w + 8 / s, x.h + 8 / s);
      g.setLineDash([]);
      g.fillStyle = col;
      g.font = `bold ${16 / s}px sans-serif`;
      g.textBaseline = 'bottom';
      g.fillText(tag, -x.w / 2, -x.h / 2 - 6 / s);
      g.restore();
    };
    const line = (a: ImageLayer, b: ImageLayer, col: string) => {
      g.save();
      g.strokeStyle = col;
      g.lineWidth = 2 / s;
      g.setLineDash([4 / s, 4 / s]);
      g.beginPath();
      g.moveTo(a.x + a.w / 2, a.y + a.h / 2);
      g.lineTo(b.x + b.w / 2, b.y + b.h / 2);
      g.stroke();
      g.restore();
    };
    const src = l.con ? c.layers.find((x): x is ImageLayer => x.kind === 'image' && x.id === l.con!.src) : undefined;
    if (src) { line(src, l, '#2e9e5b'); box(src, '#2e9e5b', '🔗 기준'); }
    // 이 오브젝트를 따라가는 것들
    const fol = c.layers.filter((x): x is ImageLayer => x.kind === 'image' && x.con?.src === l.id);
    for (const f of fol) { line(l, f, '#2e9e5b'); box(f, '#2e9e5b', '🔗 따라감'); }
    const p = this.prevImg;
    if (this.conHint && p && p !== l && p !== src && !fol.includes(p) && c.layers.includes(p)) { box(p, '#e9783c', '① 기준'); box(l, '#4b8cf5', '② 맞출 것'); }
  }

  /** 컨스트레인이 걸린 오브젝트를 기준에 맞춰 지금 값을 고친다 (그리기 전에 매번) */
  applyCons() {
    const c = this.cut;
    if (!c) return;
    for (const l of c.layers) {
      if (l.kind !== 'image' || !l.con) continue;
      const p = conPose(c, l);
      l.x = p.x; l.y = p.y; l.w = p.w; l.h = p.h; l.rot = p.rot;
    }
  }
  /** 기준 a에 b를 맞춘다. link = 따라가기(컨스트레인), 아니면 한 번만. 실패하면 이유 */
  conMatch(a: ImageLayer, b: ImageLayer, o: { p: boolean; r: boolean; s: boolean; off: boolean }, link: boolean): string {
    const c = this.cut;
    if (!c || a === b || !c.layers.includes(a) || !c.layers.includes(b)) return '같은 컷의 오브젝트 두 개를 고르세요';
    if (!o.p && !o.r && !o.s) return '위치·회전·크기 중 하나는 켜세요';
    if (link && conChain(c, a).concat(a).some((x) => x.con?.src === b.id || x === b)) return '서로 따라가게 되어 연결할 수 없습니다 (기준이 이미 맞출 것을 따라감)';
    this.applyCons();
    const gb = geo(b);
    if (link) {
      const before = b.con ? { ...b.con } : undefined;
      b.con = makeCon(a.id, conPose(c, a), conPose(c, b), o);
      const p = conPose(c, b);
      Object.assign(b, { x: p.x, y: p.y, w: p.w, h: p.h, rot: p.rot });
      this.push({ t: 'con', layer: b, before, after: { ...b.con }, gb, ga: geo(b) });
    } else {
      const p = applyCon(makeCon(a.id, conPose(c, a), conPose(c, b), { ...o, off: false }), conPose(c, b), conPose(c, a));
      Object.assign(b, { x: p.x, y: p.y, w: p.w, h: p.h, rot: p.rot });
      if (b.keys?.length) this.setKey(b, { ...gb, op: b.opacity });
      else this.push({ t: 'img', layer: b, before: gb, after: geo(b) });
    }
    this.ev.keys?.();
    this.contentChanged();
    this.render();
    return '';
  }
  /** 컨스트레인 풀기: 지금 있는 자리에 그대로 둔다 */
  conUnlink(b: ImageLayer) {
    if (!b.con) return;
    this.applyCons();
    const g = geo(b);
    this.push({ t: 'con', layer: b, before: { ...b.con }, after: undefined, gb: g, ga: g });
    delete b.con;
    this.ev.keys?.();
    this.contentChanged();
    this.render();
  }

  private paintImgSel(g: CanvasRenderingContext2D, l: ImageLayer) {
    const s = this.scale;
    g.save();
    g.translate(l.x + l.w / 2, l.y + l.h / 2);
    g.rotate(l.rot);
    g.strokeStyle = '#4b8cf5';
    g.lineWidth = 2 / s;
    g.setLineDash([6 / s, 4 / s]);
    g.strokeRect(-l.w / 2, -l.h / 2, l.w, l.h);
    g.setLineDash([]);
    g.beginPath();
    g.moveTo(0, -l.h / 2);
    g.lineTo(0, -l.h / 2 - this.rotHandleDist());
    g.stroke();
    g.fillStyle = '#fff';
    const hr = 7 / s;
    for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
      g.beginPath();
      g.rect((sx * l.w) / 2 - hr, (sy * l.h) / 2 - hr, hr * 2, hr * 2);
      g.fill(); g.stroke();
    }
    g.beginPath();
    g.arc(0, -l.h / 2 - this.rotHandleDist(), hr * 1.2, 0, Math.PI * 2);
    g.fillStyle = '#4b8cf5';
    g.fill();
    g.restore();
  }

  /* ---- 글자 ---- */
  private hitText(p: { x: number; y: number }): { item: TextItem; layer: TextLayer } | null {
    const c = this.cut!;
    for (let i = c.layers.length - 1; i >= 0; i--) {
      const l = c.layers[i];
      if (l.kind !== 'text' || !l.visible) continue;
      for (let j = l.items.length - 1; j >= 0; j--) {
        const t = l.items[j];
        const b = textBox(this.ctx, t);
        if (p.x >= b.x - 8 && p.x <= b.x + b.w + 8 && p.y >= b.y - 8 && p.y <= b.y + b.h + 8) return { item: t, layer: l };
      }
    }
    return null;
  }

  private textDown(e: PointerEvent, p: { x: number; y: number }) {
    const hit = this.hitText(p);
    if (this.textEdit && hit?.item === this.textEdit.item) {
      // 편집 중인 글자를 끌어 옮기기
    } else this.commitTextEdit();
    if (hit) {
      this.selText = hit;
      this.cut!.activeLayerId = hit.layer.id;
      this.ev.change('layers');
      this.textDrag = { id: e.pointerId, item: hit.item, layer: hit.layer, dx: p.x - hit.item.x, dy: p.y - hit.item.y, before: cloneItems(hit.layer.items), moved: false, sx: e.clientX, sy: e.clientY };
      this.render();
      return;
    }
    const layer = this.textTarget();
    if (!layer.visible) layer.visible = true;
    const item: TextItem = { id: uid(), x: p.x, y: p.y - this.textSize * 0.6, text: '', size: this.textSize, color: this.color };
    const before = cloneItems(layer.items);
    layer.items.push(item);
    this.openTextPanel(item, layer, true, before);
  }

  private panel = document.getElementById('textPanel') as HTMLDivElement;
  private tIn = document.getElementById('textInput') as HTMLTextAreaElement;
  private tSize = document.getElementById('textSize') as HTMLInputElement;
  private tSizeVal = document.getElementById('textSizeVal') as HTMLSpanElement;

  private setupTextPanel() {
    this.tIn.addEventListener('input', () => {
      if (!this.textEdit) return;
      this.textEdit.item.text = this.tIn.value;
      this.render();
    });
    this.tSize.addEventListener('input', () => {
      const v = +this.tSize.value;
      this.tSizeVal.textContent = String(v);
      this.textSize = v;
      if (this.textEdit) { this.textEdit.item.size = v; this.render(); }
    });
    document.getElementById('textDone')!.addEventListener('click', () => this.commitTextEdit());
    document.getElementById('textDelete')!.addEventListener('click', () => {
      if (!this.textEdit) return;
      this.textEdit.item.text = '';
      this.commitTextEdit();
    });
  }

  private openTextPanel(item: TextItem, layer: TextLayer, isNew: boolean, before?: TextItem[]) {
    const keep = this.textEdit?.item === item ? this.textEdit.before : null;
    this.textEdit = { item, layer, isNew, before: before || keep || cloneItems(layer.items) };
    this.selText = { item, layer };
    this.tIn.value = item.text;
    this.tSize.value = String(item.size);
    this.tSizeVal.textContent = String(item.size);
    this.panel.hidden = false;
    // 글자 근처, 화면 안쪽에 패널을 띄운다
    const r = this.view.getBoundingClientRect();
    const q = this.toScreen(item.x, item.y + item.size * 1.4);
    const sx = r.left + q.x;
    const sy = r.top + q.y + 10;
    const pw = this.panel.offsetWidth || 300, ph = this.panel.offsetHeight || 150;
    this.panel.style.left = Math.max(8, Math.min(window.innerWidth - pw - 8, sx)) + 'px';
    this.panel.style.top = (sy + ph > window.innerHeight - 8 ? Math.max(8, sy - ph - item.size * this.scale * 2) : sy) + 'px';
    setTimeout(() => this.tIn.focus(), 30);
    this.render();
  }

  /** 글자 색을 바꾸면 편집 중이거나 고른 글자에도 적용 */
  applyColorToSelection() {
    const s = this.textEdit || this.selText;
    if (!s) return;
    if (this.textEdit) { this.textEdit.item.color = this.color; this.render(); return; }
    const before = cloneItems(s.layer.items);
    s.item.color = this.color;
    this.push({ t: 'text', layer: s.layer, before, after: cloneItems(s.layer.items) });
    this.contentChanged();
  }

  commitTextEdit() {
    const te = this.textEdit;
    if (!te) return;
    this.textEdit = null;
    this.panel.hidden = true;
    this.tIn.blur();
    if (!te.item.text.trim()) {
      te.layer.items = te.layer.items.filter((t) => t !== te.item);
      this.selText = null;
    }
    const after = cloneItems(te.layer.items);
    if (JSON.stringify(after) !== JSON.stringify(te.before)) {
      this.push({ t: 'text', layer: te.layer, before: te.before, after });
      this.contentChanged();
    } else this.render();
  }

  private closeTextPanel(commit: boolean) {
    if (commit) this.commitTextEdit();
    else { this.textEdit = null; this.panel.hidden = true; }
  }

  isEditingText() { return !!this.textEdit; }

  deleteSelectedText() {
    if (this.selImg && !this.textEdit) { this.removeLayer(this.selImg); return; }
    const s = this.selText;
    if (!s || this.textEdit) return;
    const before = cloneItems(s.layer.items);
    s.layer.items = s.layer.items.filter((t) => t !== s.item);
    this.selText = null;
    this.push({ t: 'text', layer: s.layer, before, after: cloneItems(s.layer.items) });
    this.contentChanged();
  }
}
