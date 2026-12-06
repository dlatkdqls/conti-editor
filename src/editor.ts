// 편집 화면: 그리기(S펜 필압), 지우개, 글자, 화면 이동·확대, 실행 취소
import { newDrawLayer, newImageLayer, newTextLayer, uid, type Persp, type Cut, type DrawLayer, type ImageLayer, type Layer, type Project, type TextItem, type TextLayer } from './model';
import { bitmap, drawImageLayer, drawText, textBox } from './render';
import { flushLayer } from './storage';
import { outline, recognize } from './shapes';
import { BRUSHES, BRUSH_KINDS, brushWidth, oilBristles, pencilPattern, type BrushKind, type Pt } from './brushes';

export type Tool = 'select' | 'pen' | 'eraser' | 'text' | 'hand' | 'picker';
/** 보기: 콘티만, 3D만, 나란히(왼쪽 3D·오른쪽 콘티), 겹쳐(콘티 위에 3D 반투명) */
export type ViewMode = 'base' | '3d' | 'side' | 'overlay';
export type CompareMode = ViewMode;
const VIEWS: ViewMode[] = ['base', '3d', 'side', 'overlay'];
const savedView = localStorage.getItem('viewMode') as ViewMode | null;

type Action =
  | { t: 'raster'; layer: DrawLayer; x: number; y: number; before: ImageData; after: ImageData }
  | { t: 'text'; layer: TextLayer; before: TextItem[]; after: TextItem[] }
  | { t: 'img'; layer: ImageLayer; before: Geo; after: Geo }
  | { t: 'layers'; before: Layer[]; after: Layer[] };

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
}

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
  brush: BrushKind = BRUSH_KINDS.includes(localStorage.getItem('brush') as BrushKind) ? localStorage.getItem('brush') as BrushKind : 'pen';
  pressureOn = localStorage.getItem('pressure') !== '0';
  /** 시작·끝을 가늘게 하는 길이(0~100), 손떨림 보정(0~10) */
  taperIn = +(localStorage.getItem('taperIn') || 0);
  taperOut = +(localStorage.getItem('taperOut') || 0);
  smoothing = +(localStorage.getItem('smoothing') || 0);
  /** 펜을 떼지 않고 멈추면 직선·원·세모·네모로 바꾼다 */
  autoShape = localStorage.getItem('autoShape') !== '0';
  /** 펜 끝 모양 */
  tip: 'round' | 'square' = localStorage.getItem('tip') === 'square' ? 'square' : 'round';
  /** 투시 가이드 */
  perspOn = localStorage.getItem('perspOn') === '1';
  perspN: 1 | 2 | 3 = (+(localStorage.getItem('perspN') || 2) as 1 | 2 | 3) || 2;
  perspRays = +(localStorage.getItem('perspRays') || 36);
  private vpDrag: { id: number; i: number } | null = null;
  penSeen = localStorage.getItem('penSeen') === '1';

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
  private gesture: { cx: number; cy: number; dist: number; scale: number; ox: number; oy: number } | null = null;
  private stroke: {
    id: number; layer: DrawLayer; erase: boolean; pts: Pt[]; kind: BrushKind;
    pattern: CanvasPattern | string | null; bristles: string[];
    sx: number; sy: number; rawX: number; rawY: number;
    shaped: boolean; holdX: number; holdY: number; holdTimer: number;
    minX: number; minY: number; maxX: number; maxY: number; pointerType: string;
  } | null = null;
  private scratch = document.createElement('canvas');
  /** 반투명 붓은 여기에 진하게 그려 두고, 화면·레이어에는 투명도를 줘서 얹는다 (획이 길어져도 느려지지 않게) */
  private strokeBuf = document.createElement('canvas');
  private panDrag: { id: number; x: number; y: number; ox: number; oy: number } | null = null;
  private penDown = false;
  private textDrag: { id: number; item: TextItem; layer: TextLayer; dx: number; dy: number; before: TextItem[]; moved: boolean; sx: number; sy: number } | null = null;

  // 이미지 선택·변형
  selImg: ImageLayer | null = null;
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
    this.commitTextEdit();
    this.selText = null;
    this.selImg = null;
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
    h.undo.push(a);
    if (h.undo.length > MAX_HISTORY) h.undo.shift();
    h.redo = [];
    this.ev.history();
  }
  canUndo() { return !!this.cut && (this.hist.get(this.cut.id)?.undo.length || 0) > 0; }
  canRedo() { return !!this.cut && (this.hist.get(this.cut.id)?.redo.length || 0) > 0; }
  undo() { this.step(true); }
  redo() { this.step(false); }
  private step(isUndo: boolean) {
    if (!this.cut) return;
    this.commitTextEdit();
    const h = this.h();
    const a = (isUndo ? h.undo : h.redo).pop();
    if (!a) return;
    (isUndo ? h.redo : h.undo).push(a);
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
    } else {
      const c = this.cut!;
      c.layers = (isUndo ? a.before : a.after).slice();
      if (!c.layers.some((l) => l.id === c.activeLayerId)) c.activeLayerId = c.layers[c.layers.length - 1]?.id || '';
      if (this.selImg && !c.layers.includes(this.selImg)) this.selImg = null;
      this.ev.change('layers');
    }
    this.ev.history();
    this.contentChanged();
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
    if (this.cut && (!this.fitted || this.autoFit)) { this.fit(); return; }
    // 확대해 둔 상태면 배율은 두고 가운데만 유지한다
    if (had) { this.ox += dw / 2; this.oy += dh / 2; }
    this.render();
  }

  fit() {
    const r = this.view.getBoundingClientRect();
    if (!this.cut || !r.width) return;
    const m = 24;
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
      g.setTransform(this.dpr * this.scale, 0, 0, this.dpr * this.scale, this.dpr * this.ox, this.dpr * this.oy);
      g.shadowColor = 'rgba(0,0,0,0.5)';
      g.shadowBlur = 12;
      g.fillStyle = '#fff';
      g.fillRect(0, 0, c.w, c.h);
      g.shadowBlur = 0;
      g.imageSmoothingQuality = 'high';
      if (this.compare === '3d' && this.refBmp) this.drawContain(g, this.refBmp, c);
      else if (this.baseBmp && c.baseVisible) g.drawImage(this.baseBmp, 0, 0, c.w, c.h);
      if (this.compare === 'overlay' && this.refBmp) {
        g.globalAlpha = this.overlayAlpha;
        this.drawContain(g, this.refBmp, c);
        g.globalAlpha = 1;
      }
      for (const l of c.layers) {
        if (!l.visible) continue;
        g.globalAlpha = l.opacity;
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
      if (this.perspOn) this.paintPersp(g, c);
      if (this.selImg && c.layers.includes(this.selImg)) this.paintImgSel(g, this.selImg);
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
  }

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
    g.setTransform(this.dpr * this.scale, 0, 0, this.dpr * this.scale, this.dpr * this.ox, this.dpr * this.oy);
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
    return { x: (e.clientX - r.left - this.ox) / this.scale, y: (e.clientY - r.top - this.oy) / this.scale };
  }

  private onDown(e: PointerEvent) {
    if (!this.cut) return;
    const type = e.pointerType;
    // 스포이드 (PC에서는 펜을 든 채 Alt+클릭도 된다)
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
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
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
      this.panDrag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox: this.ox, oy: this.oy };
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
    if (this.tool === 'text') { this.textDown(e, p); return; }
    if (this.tool === 'select') { this.selectDown(e, p); return; }
    // 펜 옆 버튼·뒤쪽 지우개는 지우개로
    const erase = this.tool === 'eraser' || (type === 'pen' && ((e.buttons & 32) !== 0 || (e.buttons & 2) !== 0));
    this.startStroke(e, p, erase);
  }

  private onMove(e: PointerEvent) {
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
    }
    if (this.panDrag && this.panDrag.id === e.pointerId) { this.panDrag = null; return; }
    if (this.imgDrag && this.imgDrag.id === e.pointerId) {
      const d = this.imgDrag;
      this.imgDrag = null;
      const after = geo(d.layer);
      if (JSON.stringify(after) !== JSON.stringify(d.before)) {
        this.push({ t: 'img', layer: d.layer, before: d.before, after });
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
    this.gesture = { cx, cy, dist, scale: this.scale, ox: this.ox, oy: this.oy };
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
    const k = ns / g.scale;
    this.scale = ns;
    this.autoFit = false;
    this.ox = cx - (g.cx - g.ox) * k;
    this.oy = cy - (g.cy - g.oy) * k;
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
      sx: NaN, sy: NaN, rawX: 0, rawY: 0, shaped: false, holdX: e.clientX, holdY: e.clientY, holdTimer: 0,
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
      g.beginPath();
      if (this.capOf(s) === 'square') g.rect(p.x - w / 2, p.y - w / 2, w, w);
      else g.arc(p.x, p.y, w / 2, 0, Math.PI * 2);
      g.fill();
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
    g.beginPath();
    if (n === 1) { if (this.capOf(s) === 'square') g.rect(P[0].x - P[0].w / 2, P[0].y - P[0].w / 2, P[0].w, P[0].w); else g.arc(P[0].x, P[0].y, P[0].w / 2, 0, Math.PI * 2); g.fill(); g.restore(); return; }
    if (n === 2) { const m = mid(P[0], P[1]); g.moveTo(P[0].x, P[0].y); g.lineTo(m.x, m.y); g.lineWidth = (P[0].w + P[1].w) / 2; }
    else {
      const m1 = mid(P[n - 3], P[n - 2]), m2 = mid(P[n - 2], P[n - 1]);
      g.moveTo(m1.x, m1.y);
      g.quadraticCurveTo(P[n - 2].x, P[n - 2].y, m2.x, m2.y);
      g.lineWidth = (P[n - 3].w + P[n - 2].w + P[n - 1].w) / 3;
    }
    g.stroke();
    g.restore();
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
      bg.beginPath();
      bg.moveTo((P[n - 2].x + P[n - 1].x) / 2, (P[n - 2].y + P[n - 1].y) / 2);
      bg.lineTo(P[n - 1].x, P[n - 1].y);
      bg.stroke();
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
    const s = this.stroke!, c = this.cut!;
    const x = Math.max(0, Math.floor(s.minX)), y = Math.max(0, Math.floor(s.minY));
    const x2 = Math.min(c.w, Math.ceil(s.maxX)), y2 = Math.min(c.h, Math.ceil(s.maxY));
    return { x, y, w: x2 - x, h: y2 - y };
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
      const sx = r.left + this.ox + v.x * this.scale, sy = r.top + this.oy + v.y * this.scale;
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
    s.shaped = true;
    this.render();
    this.ev.shape?.(sh.name);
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
    const sx = r.left + this.ox + item.x * this.scale;
    const sy = r.top + this.oy + (item.y + item.size * 1.4) * this.scale + 10;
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
