// 키 그래프 창: 오브젝트 키의 시간·값과 이즈 인/아웃을 곡선으로 보고 고친다
import { easeDef, segEase, type ImageLayer, type ObjKey } from './model';
import type { Editor } from './editor';

export type GraphCh = 'ease' | 'x' | 'y' | 'w' | 'rot' | 'op';
const CH_LABEL: Record<GraphCh, string> = { ease: '움직임(이즈)', x: '가로 위치', y: '세로 위치', w: '크기', rot: '회전', op: '투명도' };
const CH_COLOR: Record<GraphCh, string> = { ease: '#ffca28', x: '#ff6b6b', y: '#7be08b', w: '#8fc3ff', rot: '#d59bff', op: '#ffffff' };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export class KeyGraph {
  ch: GraphCh = 'ease';
  sel = -1; // 고른 키 번호
  private cv = $<HTMLCanvasElement>('kgCanvas');
  private drag: { kind: 'key' | 'in' | 'out' | 'time'; i: number; before: ObjKey[]; sx: number; sy: number; t0: number; v0: number } | null = null;

  constructor(
    private editor: Editor,
    private layer: () => ImageLayer | null,
    private dur: () => number,
    private fps: () => number,
    private changed: () => void,
  ) {
    const sel = $<HTMLSelectElement>('kgCh');
    sel.innerHTML = (Object.keys(CH_LABEL) as GraphCh[]).map((k) => `<option value="${k}">${CH_LABEL[k]}</option>`).join('');
    sel.addEventListener('change', () => { this.ch = sel.value as GraphCh; this.draw(); });
    $('kgClose').addEventListener('click', () => this.show(false));
    this.cv.addEventListener('pointerdown', (e) => this.down(e));
    this.cv.addEventListener('pointermove', (e) => this.move(e));
    this.cv.addEventListener('pointerup', () => this.up());
    this.cv.addEventListener('pointercancel', () => this.up());
    new ResizeObserver(() => this.draw()).observe(this.cv);
    const ein = $<HTMLInputElement>('kgEi'), eout = $<HTMLInputElement>('kgEo');
    let before: ObjKey[] | null = null;
    const live = (which: 'ei' | 'eo', v: number) => {
      const l = this.layer();
      const k = l?.keys?.[this.sel];
      if (!l || !k) return;
      if (!before) before = l.keys!.map((x) => ({ ...x }));
      k[which] = v / 100;
      this.editor.setKeyTime(this.editor.keyT);
      this.draw();
    };
    const commit = () => { const l = this.layer(); if (l && before) this.editor.editKeys(l, before); before = null; };
    ein.addEventListener('input', () => live('ei', +ein.value));
    eout.addEventListener('input', () => live('eo', +eout.value));
    ein.addEventListener('change', commit);
    eout.addEventListener('change', commit);
    for (const b of document.querySelectorAll<HTMLButtonElement>('#keyGraph [data-ease]')) {
      b.addEventListener('click', () => {
        const l = this.layer();
        if (!l?.keys?.length) return;
        const [ei, eo] = b.dataset.ease!.split(',').map(Number);
        const all = $<HTMLInputElement>('kgAll').checked;
        const bf = l.keys.map((x) => ({ ...x }));
        l.keys.forEach((k, i) => {
          if (!all && i !== this.sel) return;
          k.ei = ei;
          k.eo = eo;
        });
        if (!all && this.sel < 0) return;
        this.editor.editKeys(l, bf);
        this.draw();
      });
    }
    // 창 머리를 끌어 옮기기
    const win = $('keyGraph'), head = $('kgHead');
    head.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('select,button,input')) return;
      const r = win.getBoundingClientRect(), pr = win.offsetParent!.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      head.setPointerCapture(e.pointerId);
      const mv = (ev: PointerEvent) => {
        win.style.left = Math.max(0, Math.min(pr.width - 60, ev.clientX - pr.left - ox)) + 'px';
        win.style.top = Math.max(0, Math.min(pr.height - 30, ev.clientY - pr.top - oy)) + 'px';
        win.style.right = 'auto';
        win.style.bottom = 'auto';
      };
      const upH = () => { head.removeEventListener('pointermove', mv); head.removeEventListener('pointerup', upH); };
      head.addEventListener('pointermove', mv);
      head.addEventListener('pointerup', upH);
    });
  }

  get open() { return !$('keyGraph').hidden; }
  show(on: boolean) {
    $('keyGraph').hidden = !on;
    $('keyGraphBtn').classList.toggle('on', on);
    if (on) this.draw();
  }

  /* ---- 좌표 ---- */
  private box() {
    const W = this.cv.width, H = this.cv.height, d = devicePixelRatio || 1;
    return { W, H, d, L: 44 * d, R: W - 12 * d, T: 12 * d, B: H - 20 * d };
  }
  private span() {
    const ks = this.layer()?.keys || [];
    return Math.max(this.dur(), ks.length ? ks[ks.length - 1].t : 0, 0.1);
  }
  private val(k: ObjKey, i: number): number {
    if (this.ch === 'ease') return i % 2;
    if (this.ch === 'rot') return (k.rot * 180) / Math.PI;
    if (this.ch === 'op') return k.op * 100;
    return k[this.ch];
  }
  private range(ks: ObjKey[]): [number, number] {
    if (this.ch === 'ease') return [-0.08, 1.08];
    if (this.ch === 'op') return [-5, 105];
    let lo = Infinity, hi = -Infinity;
    ks.forEach((k, i) => { const v = this.val(k, i); lo = Math.min(lo, v); hi = Math.max(hi, v); });
    if (!isFinite(lo)) return [0, 1];
    const pad = Math.max((hi - lo) * 0.15, this.ch === 'rot' ? 10 : 20);
    return [lo - pad, hi + pad];
  }
  private X(t: number) { const b = this.box(); return b.L + (t / this.span()) * (b.R - b.L); }
  private T(x: number) { const b = this.box(); return ((x - b.L) / (b.R - b.L)) * this.span(); }
  private Y(v: number, r: [number, number]) { const b = this.box(); return b.B - ((v - r[0]) / (r[1] - r[0])) * (b.B - b.T); }
  private V(y: number, r: [number, number]) { const b = this.box(); return r[0] + ((b.B - y) / (b.B - b.T)) * (r[1] - r[0]); }

  /** 키마다 이즈 손잡이 위치 */
  private handles(l: ImageLayer, ks: ObjKey[], r: [number, number]) {
    const out: { kind: 'in' | 'out'; i: number; x: number; y: number; kx: number }[] = [];
    const d = easeDef(l);
    ks.forEach((k, i) => {
      const y = this.Y(this.val(k, i), r), kx = this.X(k.t);
      if (i > 0) out.push({ kind: 'in', i, x: this.X(k.t - (k.ei ?? d) * (k.t - ks[i - 1].t)), y, kx });
      if (i < ks.length - 1) out.push({ kind: 'out', i, x: this.X(k.t + (k.eo ?? d) * (ks[i + 1].t - k.t)), y, kx });
    });
    return out;
  }

  draw() {
    if (!this.open) return;
    const r0 = this.cv.getBoundingClientRect();
    const dpr = devicePixelRatio || 1;
    const W = Math.max(2, Math.round(r0.width * dpr)), H = Math.max(2, Math.round(r0.height * dpr));
    if (this.cv.width !== W || this.cv.height !== H) { this.cv.width = W; this.cv.height = H; }
    const g = this.cv.getContext('2d')!;
    const b = this.box();
    g.clearRect(0, 0, W, H);
    g.fillStyle = '#1d1d20';
    g.fillRect(0, 0, W, H);
    const l = this.layer();
    const ks = l?.keys || [];
    if (this.sel >= ks.length) this.sel = -1;
    $('kgName').textContent = l ? `${l.name} · 키 ${ks.length}개` : '오브젝트를 고르세요';
    // 프레임·초 눈금
    const span = this.span(), fps = this.fps();
    g.font = `${10 * dpr}px sans-serif`;
    g.textAlign = 'center';
    const step = [1 / fps, 2 / fps, 0.25, 0.5, 1, 2, 5].find((s) => (s / span) * (b.R - b.L) >= 40 * dpr) || 5;
    for (let t = 0; t <= span + 1e-6; t += step) {
      const x = this.X(t);
      g.fillStyle = '#ffffff14';
      g.fillRect(x, b.T, 1, b.B - b.T);
      g.fillStyle = '#9a9aa0';
      g.fillText(`${Math.round(t * fps)}f`, x, H - 6 * dpr);
    }
    g.fillStyle = '#ffffff30';
    g.fillRect(this.X(this.dur()), b.T, 1.5 * dpr, b.B - b.T);
    const r = this.range(ks);
    // 값 눈금
    g.textAlign = 'right';
    g.fillStyle = '#9a9aa0';
    if (this.ch === 'ease') {
      g.fillText('끝', b.L - 6 * dpr, this.Y(1, r) + 4 * dpr);
      g.fillText('시작', b.L - 6 * dpr, this.Y(0, r) + 4 * dpr);
    } else {
      for (const v of [r[0], (r[0] + r[1]) / 2, r[1]]) g.fillText(String(Math.round(v)), b.L - 6 * dpr, this.Y(v, r) + 4 * dpr);
    }
    if (l && ks.length) {
      // 곡선
      g.strokeStyle = CH_COLOR[this.ch];
      g.lineWidth = 2 * dpr;
      g.beginPath();
      g.moveTo(b.L, this.Y(this.val(ks[0], 0), r));
      for (let i = 0; i < ks.length; i++) {
        const a = ks[i], c = ks[i + 1];
        const va = this.val(a, i);
        g.lineTo(this.X(a.t), this.Y(va, r));
        if (!c) { g.lineTo(b.R, this.Y(va, r)); break; }
        const vc = this.val(c, i + 1);
        for (let s = 1; s <= 40; s++) {
          const u = s / 40;
          const k = segEase(l, a, c, u);
          g.lineTo(this.X(a.t + (c.t - a.t) * u), this.Y(va + (vc - va) * k, r));
        }
      }
      g.stroke();
      // 이즈 손잡이
      for (const h of this.handles(l, ks, r)) {
        g.strokeStyle = '#ffffff70';
        g.lineWidth = 1 * dpr;
        g.beginPath(); g.moveTo(h.kx, h.y); g.lineTo(h.x, h.y); g.stroke();
        g.fillStyle = h.i === this.sel ? '#ff7043' : '#cfcfd4';
        g.beginPath(); g.arc(h.x, h.y, 4.5 * dpr, 0, Math.PI * 2); g.fill();
      }
      // 키
      ks.forEach((k, i) => {
        const x = this.X(k.t), y = this.Y(this.val(k, i), r), s = 6 * dpr;
        g.save();
        g.translate(x, y);
        g.rotate(Math.PI / 4);
        g.fillStyle = i === this.sel ? '#ff7043' : '#ffca28';
        g.fillRect(-s / 2 - 1, -s / 2 - 1, s + 2, s + 2);
        g.restore();
      });
    }
    // 지금 시간
    g.fillStyle = '#ff3b30';
    g.fillRect(this.X(this.editor.keyT) - dpr, 0, 2 * dpr, H);
    this.renderSel();
  }

  private renderSel() {
    const l = this.layer();
    const k = l?.keys?.[this.sel];
    const d = l ? easeDef(l) : 1 / 3;
    for (const id of ['kgEi', 'kgEo']) ($(id) as HTMLInputElement).disabled = !k;
    $<HTMLInputElement>('kgEi').value = String(Math.round((k?.ei ?? d) * 100));
    $<HTMLInputElement>('kgEo').value = String(Math.round((k?.eo ?? d) * 100));
    $('kgSel').textContent = k ? `키 ${this.sel + 1} · ${Math.round(k.t * this.fps())}f` : '키를 누르면 이즈를 고칠 수 있어요';
  }

  /* ---- 끌기 ---- */
  private pt(e: PointerEvent) {
    const r = this.cv.getBoundingClientRect(), d = devicePixelRatio || 1;
    return { x: (e.clientX - r.left) * d, y: (e.clientY - r.top) * d };
  }
  private down(e: PointerEvent) {
    const l = this.layer();
    const p = this.pt(e);
    const ks = l?.keys || [];
    const r = this.range(ks);
    const hr = (e.pointerType === 'mouse' ? 8 : 16) * (devicePixelRatio || 1);
    const before = ks.map((k) => ({ ...k }));
    try { this.cv.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    if (l) {
      const h = this.handles(l, ks, r).find((h) => Math.hypot(h.x - p.x, h.y - p.y) < hr);
      if (h) { this.sel = h.i; this.drag = { kind: h.kind, i: h.i, before, sx: p.x, sy: p.y, t0: 0, v0: 0 }; this.draw(); return; }
      const i = ks.findIndex((k, j) => Math.hypot(this.X(k.t) - p.x, this.Y(this.val(k, j), r) - p.y) < hr);
      if (i >= 0) {
        this.sel = i;
        this.drag = { kind: 'key', i, before, sx: p.x, sy: p.y, t0: ks[i].t, v0: this.val(ks[i], i) };
        this.editor.setKeyTime(ks[i].t);
        this.changed();
        return;
      }
    }
    // 빈 곳: 시간 옮기기
    this.sel = -1;
    this.drag = { kind: 'time', i: -1, before, sx: p.x, sy: p.y, t0: 0, v0: 0 };
    this.seek(p.x);
  }
  private seek(x: number) {
    const fps = this.fps();
    this.editor.setKeyTime(Math.max(0, Math.round(Math.min(this.dur(), this.T(x)) * fps) / fps));
    this.changed();
  }
  private move(e: PointerEvent) {
    const d = this.drag;
    if (!d) return;
    const p = this.pt(e);
    if (d.kind === 'time') { this.seek(p.x); return; }
    const l = this.layer();
    const ks = l?.keys;
    if (!l || !ks) return;
    const k = ks[d.i];
    if (d.kind === 'in' || d.kind === 'out') {
      const o = d.kind === 'in' ? ks[d.i - 1] : ks[d.i + 1];
      const v = Math.abs(this.T(p.x) - k.t) / Math.max(1e-6, Math.abs(o.t - k.t));
      k[d.kind === 'in' ? 'ei' : 'eo'] = Math.round(Math.max(0, Math.min(1, v)) * 100) / 100;
    } else {
      const fps = this.fps();
      if (Math.abs(p.x - d.sx) > 3) {
        // 시간: 이웃 키를 넘지 않게, 프레임에 맞춰
        const lo = d.i > 0 ? ks[d.i - 1].t + 1 / fps : 0;
        const hi = d.i < ks.length - 1 ? ks[d.i + 1].t - 1 / fps : Infinity;
        k.t = Math.round(Math.max(lo, Math.min(hi, d.t0 + this.T(p.x) - this.T(d.sx))) * fps) / fps;
      }
      if (this.ch !== 'ease' && Math.abs(p.y - d.sy) > 3) {
        const r = this.range(d.before);
        const v = d.v0 + this.V(p.y, r) - this.V(d.sy, r);
        if (this.ch === 'rot') k.rot = (v * Math.PI) / 180;
        else if (this.ch === 'op') k.op = Math.max(0, Math.min(1, v / 100));
        else if (this.ch === 'w') { const s = Math.max(4, v) / k.w; const cx = k.x + k.w / 2, cy = k.y + k.h / 2; k.w *= s; k.h *= s; k.x = cx - k.w / 2; k.y = cy - k.h / 2; }
        else k[this.ch] = v;
      }
      this.editor.keyT = k.t;
    }
    this.editor.setKeyTime(this.editor.keyT);
    this.changed();
  }
  private up() {
    const d = this.drag;
    this.drag = null;
    if (!d || d.kind === 'time') return;
    const l = this.layer();
    if (l) this.editor.editKeys(l, d.before);
  }
}
