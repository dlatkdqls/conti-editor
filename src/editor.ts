// 편집 화면: 그리기(S펜 필압), 지우개, 글자, 화면 이동·확대, 실행 취소
import { newDrawLayer, newTextLayer, uid, type Cut, type DrawLayer, type Layer, type Project, type TextItem, type TextLayer } from './model';
import { bitmap, drawText, textBox } from './render';
import { flushLayer } from './storage';

export type Tool = 'pen' | 'eraser' | 'text' | 'hand';
export type CompareMode = 'off' | 'side' | 'overlay';

type Action =
  | { t: 'raster'; layer: DrawLayer; x: number; y: number; before: ImageData; after: ImageData }
  | { t: 'text'; layer: TextLayer; before: TextItem[]; after: TextItem[] };

interface History { undo: Action[]; redo: Action[] }

const MAX_HISTORY = 50;
const KEEP_LOADED = 3; // 메모리에 올려 두는 컷 수

const cloneItems = (a: TextItem[]) => a.map((t) => ({ ...t }));

export interface EditorEvents {
  change: (kind: 'content' | 'layers') => void;
  history: () => void;
  zoom: (pct: number) => void;
  pen: () => void;
}

export class Editor {
  project: Project | null = null;
  cut: Cut | null = null;
  tool: Tool = 'pen';
  color = '#e53935';
  sizes: Record<'pen' | 'eraser', number> = { pen: 6, eraser: 30 };
  textSize = 48;
  compare: CompareMode = 'off';
  overlayAlpha = 0.5;
  fingerDraw = false;
  penSeen = localStorage.getItem('penSeen') === '1';

  private ctx: CanvasRenderingContext2D;
  private cmpCtx: CanvasRenderingContext2D;
  private dpr = 1;
  private scale = 1;
  private ox = 0;
  private oy = 0;
  private fitted = false;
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
    id: number; layer: DrawLayer; erase: boolean; pts: { x: number; y: number; w: number }[];
    minX: number; minY: number; maxX: number; maxY: number; pointerType: string;
  } | null = null;
  private scratch = document.createElement('canvas');
  private panDrag: { id: number; x: number; y: number; ox: number; oy: number } | null = null;
  private penDown = false;
  private textDrag: { id: number; item: TextItem; layer: TextLayer; dx: number; dy: number; before: TextItem[]; moved: boolean; sx: number; sy: number } | null = null;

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
    const token = ++this.loadToken;
    this.cut = cut;
    this.baseBmp = null;
    this.refBmp = null;
    if (!cut) { this.render(); this.ev.history(); return; }
    for (const l of cut.layers) if (l.kind === 'draw') await this.ensureCanvas(cut, l);
    const base = cut.base ? await bitmap(cut.base) : null;
    const ref = cut.ref ? await bitmap(cut.ref) : null;
    if (token !== this.loadToken) return;
    this.baseBmp = base;
    this.refBmp = ref;
    const lab = document.getElementById('compareLabel');
    if (lab) lab.textContent = cut.refName ? `비교: ${cut.refName}` : '비교용 이미지';
    this.loaded = [cut, ...this.loaded.filter((c) => c !== cut)];
    while (this.loaded.length > KEEP_LOADED) await this.unload(this.loaded.pop()!);
    if (!this.fitted) this.fit();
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
    } else {
      a.layer.items = cloneItems(isUndo ? a.before : a.after);
      this.selText = null;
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
    if (!this.fitted && this.cut) this.fit();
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
      if (this.baseBmp && c.baseVisible) g.drawImage(this.baseBmp, 0, 0, c.w, c.h);
      if (this.compare === 'overlay' && this.refBmp) {
        g.globalAlpha = this.overlayAlpha;
        this.drawContain(g, this.refBmp, c);
        g.globalAlpha = 1;
      }
      for (const l of c.layers) {
        if (!l.visible) continue;
        g.globalAlpha = l.opacity;
        if (l.kind === 'draw') { if (l.canvas) g.drawImage(l.canvas, 0, 0); }
        else for (const t of l.items) if (t.text) drawText(g, t);
        g.globalAlpha = 1;
      }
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
      g.fillText('이 컷에는 비교용 이미지가 없습니다 (불러오기 → 비교용 참고)', this.cmp.width / 2, this.cmp.height / 2);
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
    // 펜 옆 버튼·뒤쪽 지우개는 지우개로
    const erase = this.tool === 'eraser' || (type === 'pen' && ((e.buttons & 32) !== 0 || (e.buttons & 2) !== 0));
    this.startStroke(e, p, erase);
  }

  private onMove(e: PointerEvent) {
    if (e.pointerType === 'touch' && this.touches.has(e.pointerId)) {
      this.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (this.gesture) { this.moveGesture(); return; }
    }
    if (this.panDrag && this.panDrag.id === e.pointerId) {
      this.ox = this.panDrag.ox + e.clientX - this.panDrag.x;
      this.oy = this.panDrag.oy + e.clientY - this.panDrag.y;
      this.render();
      return;
    }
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
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ce of evs.length ? evs : [e]) this.addPoint(ce);
      this.render();
    }
  }

  private onUp(e: PointerEvent, cancelled = false) {
    if (e.pointerType === 'pen') this.penDown = false;
    if (e.pointerType === 'touch') {
      this.touches.delete(e.pointerId);
      if (this.gesture) {
        if (this.touches.size === 0) this.gesture = null;
        else this.startGesture();
      }
    }
    if (this.panDrag && this.panDrag.id === e.pointerId) { this.panDrag = null; return; }
    if (this.textDrag && this.textDrag.id === e.pointerId) {
      const d = this.textDrag;
      this.textDrag = null;
      if (d.moved) {
        this.push({ t: 'text', layer: d.layer, before: d.before, after: cloneItems(d.layer.items) });
        this.contentChanged();
      } else this.openTextPanel(d.item, d.layer, false);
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
    this.stroke = { id: e.pointerId, layer, erase, pts: [], minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity, pointerType: e.pointerType };
    this.addPoint(e);
    this.render();
  }

  private width(e: PointerEvent): number {
    const s = this.stroke!;
    const base = s.erase ? this.sizes.eraser : this.sizes.pen;
    if (e.pointerType !== 'pen') return base;
    const pr = e.pressure || 0.5;
    return base * (0.15 + 0.85 * Math.pow(pr, 0.9));
  }

  private addPoint(e: PointerEvent) {
    const s = this.stroke!;
    const p = this.toCut(e);
    const w = this.width(e);
    s.pts.push({ x: p.x, y: p.y, w });
    const r = w / 2 + 2;
    s.minX = Math.min(s.minX, p.x - r); s.minY = Math.min(s.minY, p.y - r);
    s.maxX = Math.max(s.maxX, p.x + r); s.maxY = Math.max(s.maxY, p.y + r);
    const g = s.layer.canvas!.getContext('2d')!;
    g.save();
    g.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
    g.strokeStyle = this.color;
    g.fillStyle = this.color;
    g.lineCap = 'round';
    g.lineJoin = 'round';
    const n = s.pts.length;
    if (n === 1) {
      g.beginPath();
      g.arc(p.x, p.y, w / 2, 0, Math.PI * 2);
      g.fill();
    } else if (n === 2) {
      const a = s.pts[0];
      g.lineWidth = (a.w + w) / 2;
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo((a.x + p.x) / 2, (a.y + p.y) / 2);
      g.stroke();
    } else {
      // 중간점을 잇는 곡선으로 부드럽게
      const a = s.pts[n - 3], b = s.pts[n - 2], c = s.pts[n - 1];
      g.lineWidth = (a.w + b.w + c.w) / 3;
      g.beginPath();
      g.moveTo((a.x + b.x) / 2, (a.y + b.y) / 2);
      g.quadraticCurveTo(b.x, b.y, (b.x + c.x) / 2, (b.y + c.y) / 2);
      g.stroke();
    }
    g.restore();
  }

  private bbox() {
    const s = this.stroke!, c = this.cut!;
    const x = Math.max(0, Math.floor(s.minX)), y = Math.max(0, Math.floor(s.minY));
    const x2 = Math.min(c.w, Math.ceil(s.maxX)), y2 = Math.min(c.h, Math.ceil(s.maxY));
    return { x, y, w: x2 - x, h: y2 - y };
  }

  private endStroke() {
    const s = this.stroke!;
    // 마지막 조각을 끝점까지 잇는다
    const n = s.pts.length;
    if (n >= 2) {
      const b = s.pts[n - 2], c = s.pts[n - 1];
      const g = s.layer.canvas!.getContext('2d')!;
      g.save();
      g.globalCompositeOperation = s.erase ? 'destination-out' : 'source-over';
      g.strokeStyle = this.color;
      g.lineCap = 'round';
      g.lineWidth = c.w;
      g.beginPath();
      g.moveTo((b.x + c.x) / 2, (b.y + c.y) / 2);
      g.lineTo(c.x, c.y);
      g.stroke();
      g.restore();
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
    const r = this.bbox();
    if (r.w > 0 && r.h > 0) {
      const g = s.layer.canvas!.getContext('2d')!;
      g.clearRect(r.x, r.y, r.w, r.h);
      g.drawImage(this.scratch, r.x, r.y, r.w, r.h, r.x, r.y, r.w, r.h);
    }
    this.stroke = null;
    this.render();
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
    const s = this.selText;
    if (!s || this.textEdit) return;
    const before = cloneItems(s.layer.items);
    s.layer.items = s.layer.items.filter((t) => t !== s.item);
    this.selText = null;
    this.push({ t: 'text', layer: s.layer, before, after: cloneItems(s.layer.items) });
    this.contentChanged();
  }
}
