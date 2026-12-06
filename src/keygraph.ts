// 키 그래프 창: 오브젝트·카메라 키의 시간·값, 이즈(세기)와 탄젠트 기울기를 곡선으로 보고 고친다
import { camTimes, easeDef, easeSeg, type Cam, type Cut, type ImageLayer } from './model';
import type { Editor } from './editor';

export type GraphCh = 'ease' | 'x' | 'y' | 'w' | 'rot' | 'op';
export type GraphTarget = 'obj' | 'cam';
const CH_LABEL: Record<GraphCh, string> = { ease: '움직임(이즈)', x: '가로 위치', y: '세로 위치', w: '크기', rot: '회전', op: '투명도' };
const CH_COLOR: Record<GraphCh, string> = { ease: '#ffca28', x: '#ff6b6b', y: '#7be08b', w: '#8fc3ff', rot: '#d59bff', op: '#ffffff' };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** 그래프가 다루는 키 (오브젝트 키 또는 카메라 시작·끝을 같은 모양으로) */
interface GKey { t: number; x: number; y: number; w: number; h?: number; rot?: number; op?: number; ei?: number; eo?: number; yi?: number; yo?: number }
interface Src {
  kind: GraphTarget;
  name: string;
  keys: GKey[];
  def: number;
  chs: GraphCh[];
  /** 고친 키를 원래 자리에 돌려 넣고 화면을 다시 그린다 */
  apply(ks: GKey[]): void;
  snap(): unknown;
  commit(before: unknown): void;
}

export class KeyGraph {
  ch: GraphCh = 'ease';
  target: GraphTarget = 'obj';
  sel = -1; // 고른 키 번호
  private cv = $<HTMLCanvasElement>('kgCanvas');
  private drag: { kind: 'key' | 'in' | 'out' | 'time'; i: number; before: unknown; base: GKey[]; sx: number; sy: number; t0: number; v0: number; alt: boolean } | null = null;

  constructor(
    private editor: Editor,
    private layer: () => ImageLayer | null,
    private cut: () => Cut | null,
    private fps: () => number,
    private changed: () => void,
    /** 카메라를 고친 뒤 (고치기 전 카메라) — 되돌리기 기록 */
    private camDone: (before: Cam) => void,
  ) {
    const sel = $<HTMLSelectElement>('kgCh');
    sel.addEventListener('change', () => { this.ch = sel.value as GraphCh; this.draw(); });
    const tg = $<HTMLSelectElement>('kgTarget');
    tg.addEventListener('change', () => { this.target = tg.value as GraphTarget; this.sel = -1; this.draw(); });
    $('kgClose').addEventListener('click', () => this.show(false));
    this.cv.addEventListener('pointerdown', (e) => this.down(e));
    this.cv.addEventListener('pointermove', (e) => this.move(e));
    this.cv.addEventListener('pointerup', () => this.up());
    this.cv.addEventListener('pointercancel', () => this.up());
    new ResizeObserver(() => this.draw()).observe(this.cv);
    const ein = $<HTMLInputElement>('kgEi'), eout = $<HTMLInputElement>('kgEo');
    let before: unknown = null;
    const live = (which: 'ei' | 'eo', v: number) => {
      const s = this.src();
      const k = s?.keys[this.sel];
      if (!s || !k) return;
      if (before == null) before = s.snap();
      k[which] = v / 100;
      if (this.linked()) this.mirror(s.keys, this.sel, which === 'ei' ? 'in' : 'out');
      s.apply(s.keys);
      this.draw();
    };
    const commit = () => { const s = this.src(); if (s && before != null) s.commit(before); before = null; };
    ein.addEventListener('input', () => live('ei', +ein.value));
    eout.addEventListener('input', () => live('eo', +eout.value));
    ein.addEventListener('change', commit);
    eout.addEventListener('change', commit);
    for (const b of document.querySelectorAll<HTMLButtonElement>('#keyGraph [data-ease]')) {
      b.addEventListener('click', () => {
        const s = this.src();
        if (!s?.keys.length) return;
        const all = $<HTMLInputElement>('kgAll').checked;
        if (!all && this.sel < 0) return;
        const [ei, eo] = b.dataset.ease!.split(',').map(Number);
        const bf = s.snap();
        s.keys.forEach((k, i) => {
          if (!all && i !== this.sel) return;
          k.ei = ei; k.eo = eo; k.yi = 0; k.yo = 0;
        });
        s.apply(s.keys);
        s.commit(bf);
        this.draw();
      });
    }
    $('kgFlat').addEventListener('click', () => {
      const s = this.src();
      const k = s?.keys[this.sel];
      if (!s || !k) return;
      const bf = s.snap();
      k.yi = 0; k.yo = 0;
      s.apply(s.keys);
      s.commit(bf);
      this.draw();
    });
    // 창 머리를 끌어 옮기기
    const win = $('keyGraph'), head = $('kgHead');
    head.addEventListener('pointerdown', (e) => {
      if ((e.target as HTMLElement).closest('select,button,input,label')) return;
      const r = win.getBoundingClientRect(), pr = win.offsetParent!.getBoundingClientRect();
      const ox = e.clientX - r.left, oy = e.clientY - r.top;
      try { head.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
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
  show(on: boolean, target?: GraphTarget) {
    if (target) { this.target = target; this.sel = -1; }
    $('keyGraph').hidden = !on;
    $('keyGraphBtn').classList.toggle('on', on && this.target === 'obj');
    $('camGraphBtn').classList.toggle('on', on && this.target === 'cam');
    if (on) this.draw();
  }
  private linked() { return $<HTMLInputElement>('kgLink').checked !== !!this.drag?.alt; }
  private dur() { const c = this.cut(); return c ? Math.max(0.04, c.duration || 0) : 1; }

  /** 지금 보는 대상의 키 */
  private src(): Src | null {
    if (this.target === 'cam') {
      const c = this.cut();
      const cam = c?.cam;
      if (!c || !cam) return null;
      const [ta, tb] = camTimes(c);
      const keys: GKey[] = [
        { t: ta, x: cam.a.x, y: cam.a.y, w: cam.a.w, eo: cam.eo, yo: cam.yo },
        { t: tb, x: cam.b.x, y: cam.b.y, w: cam.b.w, ei: cam.ei, yi: cam.yi },
      ];
      return {
        kind: 'cam', name: '🎥 카메라 (시작 → 끝)', keys, def: cam.ease === 'linear' ? 0 : 1 / 3, chs: ['ease', 'x', 'y', 'w'],
        apply: (ks) => {
          const m = c.cam;
          if (!m) return;
          m.ta = Math.round(ks[0].t * 1000) / 1000;
          m.tb = Math.round(ks[1].t * 1000) / 1000;
          Object.assign(m.a, { x: ks[0].x, y: ks[0].y, w: ks[0].w });
          Object.assign(m.b, { x: ks[1].x, y: ks[1].y, w: ks[1].w });
          m.eo = ks[0].eo; m.yo = ks[0].yo; m.ei = ks[1].ei; m.yi = ks[1].yi;
          this.editor.render();
        },
        snap: () => JSON.parse(JSON.stringify(cam)),
        commit: (b) => { if (JSON.stringify(b) !== JSON.stringify(c.cam)) this.camDone(b as Cam); },
      };
    }
    const l = this.layer();
    if (!l) return null;
    if (!l.keys) l.keys = [];
    return {
      kind: 'obj', name: `${l.name}`, keys: l.keys as GKey[], def: easeDef(l), chs: ['ease', 'x', 'y', 'w', 'rot', 'op'],
      apply: () => this.editor.setKeyTime(this.editor.keyT),
      snap: () => l.keys!.map((k) => ({ ...k })),
      commit: (b) => this.editor.editKeys(l, b as typeof l.keys & object),
    };
  }

  /* ---- 좌표 ---- */
  private box() {
    const W = this.cv.width, H = this.cv.height;
    const d = devicePixelRatio || 1;
    return { W, H, d, L: 44 * d, R: W - 12 * d, T: 12 * d, B: H - 20 * d };
  }
  private span(ks: GKey[]) { return Math.max(this.dur(), ks.length ? ks[ks.length - 1].t : 0, 0.1); }
  private val(k: GKey, i: number): number {
    if (this.ch === 'ease') return i % 2;
    if (this.ch === 'rot') return ((k.rot || 0) * 180) / Math.PI;
    if (this.ch === 'op') return (k.op ?? 1) * 100;
    return k[this.ch];
  }
  private range(ks: GKey[]): [number, number] {
    if (this.ch === 'ease') return [-0.25, 1.25];
    if (this.ch === 'op') return [-10, 110];
    let lo = Infinity, hi = -Infinity;
    ks.forEach((k, i) => { const v = this.val(k, i); lo = Math.min(lo, v); hi = Math.max(hi, v); });
    if (!isFinite(lo)) return [0, 1];
    const pad = Math.max((hi - lo) * 0.25, this.ch === 'rot' ? 10 : 20);
    return [lo - pad, hi + pad];
  }
  private sp = 1;
  private X(t: number) { const b = this.box(); return b.L + (t / this.sp) * (b.R - b.L); }
  private T(x: number) { const b = this.box(); return ((x - b.L) / (b.R - b.L)) * this.sp; }
  private Y(v: number, r: [number, number]) { const b = this.box(); return b.B - ((v - r[0]) / (r[1] - r[0])) * (b.B - b.T); }
  private V(y: number, r: [number, number]) { const b = this.box(); return r[0] + ((b.B - y) / (b.B - b.T)) * (r[1] - r[0]); }

  /** 키마다 탄젠트 손잡이 위치 (가로 = 이즈 세기, 세로 = 기울기) */
  private handles(s: Src, r: [number, number]) {
    const ks = s.keys;
    const out: { kind: 'in' | 'out'; i: number; x: number; y: number; kx: number; ky: number }[] = [];
    ks.forEach((k, i) => {
      const v = this.val(k, i), ky = this.Y(v, r), kx = this.X(k.t);
      if (i > 0) {
        const p = ks[i - 1], pv = this.val(p, i - 1);
        out.push({ kind: 'in', i, x: this.X(k.t - (k.ei ?? s.def) * (k.t - p.t)), y: this.Y(v - (k.yi ?? 0) * (v - pv), r), kx, ky });
      }
      if (i < ks.length - 1) {
        const n = ks[i + 1], nv = this.val(n, i + 1);
        out.push({ kind: 'out', i, x: this.X(k.t + (k.eo ?? s.def) * (n.t - k.t)), y: this.Y(v + (k.yo ?? 0) * (nv - v), r), kx, ky });
      }
    });
    return out;
  }
  /** 양쪽 같이: 한쪽 손잡이를 반대쪽에 같은 세기·기울기로 */
  private mirror(ks: GKey[], i: number, from: 'in' | 'out') {
    const k = ks[i];
    if (!k || i === 0 || i === ks.length - 1) return;
    if (from === 'out') { k.ei = k.eo; k.yi = k.yo; } else { k.eo = k.ei; k.yo = k.yi; }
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
    $<HTMLSelectElement>('kgTarget').value = this.target;
    const s = this.src();
    // 볼 값 목록
    const chs = s?.chs || ['ease'];
    if (!chs.includes(this.ch)) this.ch = 'ease';
    const cs = $<HTMLSelectElement>('kgCh');
    const want = chs.join(',');
    if (cs.dataset.chs !== want) {
      cs.dataset.chs = want;
      cs.innerHTML = chs.map((k) => `<option value="${k}">${k === 'w' && this.target === 'cam' ? '크기(줌)' : CH_LABEL[k]}</option>`).join('');
    }
    cs.value = this.ch;
    const ks = s?.keys || [];
    if (this.sel >= ks.length) this.sel = -1;
    $('kgName').textContent = s ? `${s.name} · 키 ${ks.length}개` : this.target === 'cam' ? '이 컷에 카메라 움직임이 없습니다 (🎥 ＋ 넣기)' : '오브젝트를 고르세요 (우클릭 · 선택 도구)';
    this.sp = this.span(ks);
    // 프레임 눈금
    const fps = this.fps();
    g.font = `${10 * dpr}px sans-serif`;
    g.textAlign = 'center';
    const step = [1 / fps, 2 / fps, 0.25, 0.5, 1, 2, 5].find((st) => (st / this.sp) * (b.R - b.L) >= 40 * dpr) || 5;
    for (let t = 0; t <= this.sp + 1e-6; t += step) {
      const x = this.X(t);
      g.fillStyle = '#ffffff14';
      g.fillRect(x, b.T, 1, b.B - b.T);
      g.fillStyle = '#9a9aa0';
      g.fillText(`${Math.round(t * fps)}f`, x, H - 6 * dpr);
    }
    g.fillStyle = '#ffffff30';
    g.fillRect(this.X(this.dur()), b.T, 1.5 * dpr, b.B - b.T);
    const r = this.range(ks);
    g.textAlign = 'right';
    g.fillStyle = '#9a9aa0';
    if (this.ch === 'ease') {
      g.fillText('끝', b.L - 6 * dpr, this.Y(1, r) + 4 * dpr);
      g.fillText('시작', b.L - 6 * dpr, this.Y(0, r) + 4 * dpr);
    } else {
      for (const v of [r[0], (r[0] + r[1]) / 2, r[1]]) g.fillText(String(Math.round(v)), b.L - 6 * dpr, this.Y(v, r) + 4 * dpr);
    }
    if (s && ks.length) {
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
        for (let st = 1; st <= 48; st++) {
          const u = st / 48;
          const k = easeSeg(u, s.def, a.eo, a.yo, c.ei, c.yi);
          g.lineTo(this.X(a.t + (c.t - a.t) * u), this.Y(va + (vc - va) * k, r));
        }
      }
      g.stroke();
      // 탄젠트 손잡이
      for (const h of this.handles(s, r)) {
        g.strokeStyle = h.i === this.sel ? '#ff7043aa' : '#ffffff60';
        g.lineWidth = 1 * dpr;
        g.beginPath(); g.moveTo(h.kx, h.ky); g.lineTo(h.x, h.y); g.stroke();
        g.fillStyle = h.i === this.sel ? '#ff7043' : '#cfcfd4';
        g.beginPath(); g.arc(h.x, h.y, 4.5 * dpr, 0, Math.PI * 2); g.fill();
      }
      // 키
      ks.forEach((k, i) => {
        const x = this.X(k.t), y = this.Y(this.val(k, i), r), sz = 6 * dpr;
        g.save();
        g.translate(x, y);
        g.rotate(Math.PI / 4);
        g.fillStyle = i === this.sel ? '#ff7043' : s.kind === 'cam' ? '#4fc3f7' : '#ffca28';
        g.fillRect(-sz / 2 - 1, -sz / 2 - 1, sz + 2, sz + 2);
        g.restore();
      });
    }
    // 지금 시간
    g.fillStyle = '#ff3b30';
    g.fillRect(this.X(this.editor.keyT) - dpr, 0, 2 * dpr, H);
    this.renderSel(s);
  }

  private renderSel(s: Src | null) {
    const k = s?.keys[this.sel];
    const d = s ? s.def : 1 / 3;
    const last = s ? this.sel === s.keys.length - 1 : true;
    ($('kgEi') as HTMLInputElement).disabled = !k || this.sel === 0;
    ($('kgEo') as HTMLInputElement).disabled = !k || last;
    ($('kgFlat') as HTMLButtonElement).disabled = !k;
    $<HTMLInputElement>('kgEi').value = String(Math.round((k?.ei ?? d) * 100));
    $<HTMLInputElement>('kgEo').value = String(Math.round((k?.eo ?? d) * 100));
    const sl = (v?: number) => (v ? `${v > 0 ? '+' : ''}${Math.round(v * 100)}` : '0');
    $('kgSel').textContent = k
      ? `${s!.kind === 'cam' ? (this.sel === 0 ? '🎥 시작 키' : '🎥 끝 키') : `키 ${this.sel + 1}`} · ${Math.round(k.t * this.fps())}f · 기울기 인 ${sl(k.yi)} / 아웃 ${sl(k.yo)}`
      : '키를 누르면 이즈·기울기를 고칠 수 있어요';
  }

  /* ---- 끌기 ---- */
  private pt(e: PointerEvent) {
    const r = this.cv.getBoundingClientRect(), d = devicePixelRatio || 1;
    return { x: (e.clientX - r.left) * d, y: (e.clientY - r.top) * d };
  }
  private down(e: PointerEvent) {
    const s = this.src();
    const p = this.pt(e);
    const ks = s?.keys || [];
    const r = this.range(ks);
    const hr = (e.pointerType === 'mouse' ? 8 : 16) * (devicePixelRatio || 1);
    try { this.cv.setPointerCapture(e.pointerId); } catch { /* 무시 */ }
    if (s) {
      const before = s.snap();
      const base = ks.map((k) => ({ ...k }));
      // 고른 키의 손잡이를 먼저
      const hs = this.handles(s, r).sort((a, b) => (a.i === this.sel ? -1 : 0) - (b.i === this.sel ? -1 : 0));
      const h = hs.find((h) => Math.hypot(h.x - p.x, h.y - p.y) < hr);
      if (h) { this.sel = h.i; this.drag = { kind: h.kind, i: h.i, before, base, sx: p.x, sy: p.y, t0: 0, v0: 0, alt: e.altKey }; this.draw(); return; }
      const i = ks.findIndex((k, j) => Math.hypot(this.X(k.t) - p.x, this.Y(this.val(k, j), r) - p.y) < hr);
      if (i >= 0) {
        this.sel = i;
        this.drag = { kind: 'key', i, before, base, sx: p.x, sy: p.y, t0: ks[i].t, v0: this.val(ks[i], i), alt: e.altKey };
        this.editor.setKeyTime(ks[i].t);
        this.changed();
        return;
      }
    }
    // 빈 곳: 시간 옮기기
    this.sel = -1;
    this.drag = { kind: 'time', i: -1, before: null, base: [], sx: p.x, sy: p.y, t0: 0, v0: 0, alt: false };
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
    const s = this.src();
    if (!s) return;
    const ks = s.keys;
    const k = ks[d.i];
    if (!k) return;
    d.alt = e.altKey;
    const r = this.range(d.base);
    if (d.kind === 'in' || d.kind === 'out') {
      const o = d.kind === 'in' ? ks[d.i - 1] : ks[d.i + 1];
      const v = this.val(k, d.i), ov = this.val(o, d.kind === 'in' ? d.i - 1 : d.i + 1);
      const inf = Math.round(Math.max(0.01, Math.min(1, Math.abs(this.T(p.x) - k.t) / Math.max(1e-6, Math.abs(o.t - k.t)))) * 100) / 100;
      // 세로: 기울기 (다음/앞 키까지 값 차이에 대한 비율)
      const dv = d.kind === 'out' ? ov - v : v - ov;
      let slope: number | undefined;
      if (Math.abs(dv) > 1e-6) {
        const pv = this.V(p.y, r);
        slope = Math.round(Math.max(-3, Math.min(3, d.kind === 'out' ? (pv - v) / dv : (v - pv) / dv)) * 100) / 100;
        if (Math.abs(slope) < 0.03) slope = 0;
      }
      if (d.kind === 'out') { k.eo = inf; if (slope !== undefined) k.yo = slope; }
      else { k.ei = inf; if (slope !== undefined) k.yi = slope; }
      if (this.linked()) this.mirror(ks, d.i, d.kind);
    } else {
      const fps = this.fps();
      if (Math.abs(p.x - d.sx) > 3) {
        // 시간: 이웃 키를 넘지 않게, 프레임에 맞춰
        const lo = d.i > 0 ? ks[d.i - 1].t + 1 / fps : 0;
        const hi = d.i < ks.length - 1 ? ks[d.i + 1].t - 1 / fps : s.kind === 'cam' ? this.dur() : Infinity;
        k.t = Math.round(Math.max(lo, Math.min(hi, d.t0 + this.T(p.x) - this.T(d.sx))) * fps) / fps;
      }
      if (this.ch !== 'ease' && Math.abs(p.y - d.sy) > 3) {
        const v = d.v0 + this.V(p.y, r) - this.V(d.sy, r);
        if (this.ch === 'rot') k.rot = (v * Math.PI) / 180;
        else if (this.ch === 'op') k.op = Math.max(0, Math.min(1, v / 100));
        else if (this.ch === 'w') {
          const nw = Math.max(4, v);
          if (s.kind === 'obj' && k.h != null) { const sc = nw / k.w; const cx = k.x + k.w / 2, cy = k.y + k.h / 2; k.w = nw; k.h *= sc; k.x = cx - k.w / 2; k.y = cy - k.h / 2; }
          else k.w = nw;
        } else k[this.ch] = v;
      }
      this.editor.keyT = k.t;
    }
    s.apply(ks);
    if (s.kind === 'cam') this.editor.setKeyTime(this.editor.keyT);
    this.changed();
  }
  private up() {
    const d = this.drag;
    this.drag = null;
    if (!d || d.kind === 'time') return;
    const s = this.src();
    if (s) s.commit(d.before);
  }
}
