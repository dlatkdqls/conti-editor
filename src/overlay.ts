// 그림 위 글자: 샷 번호(왼쪽 위) · 메모(오른쪽 위) · 대사(아래 가운데). 켜고 끄기, 눌러서 바로 고치기
import type { ColorSpan, Cut } from './model';
import type { Editor } from './editor';
import { RichField } from './richtext';

export interface OvlOpts {
  on: boolean; shot: boolean; dia: boolean; memo: boolean;
  /** 글자 크기 (%) */
  diaSize: number; memoSize: number; shotSize: number;
  /** 다 안 보일 때 보여 줄 줄 수 (0 = 다) */
  diaLines: number; memoLines: number;
  /** 메모 칸 폭 (그림 폭의 %) */
  memoW: number;
  /** 칸을 끌어 정한 높이 (그림 높이의 %, 0 = 글에 맞춰 자동) · 대사 칸 폭 */
  memoH: number; diaH: number; diaW: number;
  /** 글 바탕 진하기 (%) */
  bg: number;
}
const DEF: OvlOpts = { on: true, shot: true, dia: true, memo: true, diaSize: 100, memoSize: 100, shotSize: 100, diaLines: 0, memoLines: 0, memoW: 38, memoH: 0, diaH: 0, diaW: 90, bg: 55 };

export class TextOverlay {
  opts: OvlOpts;
  readonly box: HTMLDivElement;
  readonly shot: HTMLDivElement;
  readonly dia: RichField;
  readonly memo: RichField;
  private cut: Cut | null = null;
  /** 글을 고쳤을 때 (kind: d = 대사, m = 메모) */
  onEdit: ((kind: 'd' | 'm', text: string, spans: ColorSpan[]) => void) | null = null;
  /** 고치기 시작·끝 (되돌리기 묶음용) */
  onEditStart: (() => void) | null = null;
  onEditEnd: (() => void) | null = null;
  private interactive = false;
  private gm: HTMLDivElement;
  private gd: HTMLDivElement;

  constructor(private wrap: HTMLElement, private view: HTMLCanvasElement, private editor: Editor) {
    let saved: Partial<OvlOpts> = {};
    try { saved = JSON.parse(localStorage.getItem('ovl') || '{}'); } catch { /* 처음 */ }
    this.opts = { ...DEF, ...saved };
    const layer = document.createElement('div');
    layer.id = 'ovl';
    this.box = document.createElement('div');
    this.box.id = 'ovlBox';
    this.shot = document.createElement('div');
    this.shot.className = 'ov ov-shot';
    const md = document.createElement('div');
    md.className = 'ov ov-memo';
    const dd = document.createElement('div');
    dd.className = 'ov ov-dia';
    this.gm = document.createElement('div');
    this.gm.className = 'ovgrip gm';
    this.gd = document.createElement('div');
    this.gd.className = 'ovgrip gd';
    this.gm.title = this.gd.title = '끌어서 칸 크기 바꾸기 (글씨가 칸에 맞게 줄어듭니다) · 두 번 누르면 자동 크기';
    this.box.append(this.shot, md, dd, this.gm, this.gd);
    layer.append(this.box);
    wrap.append(layer);
    this.memo = new RichField(md, '메모');
    this.dia = new RichField(dd, '대사');
    for (const [f, k] of [[this.dia, 'd'], [this.memo, 'm']] as const) {
      f.onChange = (t, sp) => { this.onEdit?.(k, t, sp); this.clampMark(); };
      f.onFocus = () => { this.box.classList.add('editing'); f.el.classList.add('focus'); f.el.classList.remove('more'); this.onEditStart?.(); };
      f.onBlur = () => { this.box.classList.remove('editing'); f.el.classList.remove('focus'); this.onEditEnd?.(); this.refresh(); };
      // 글 칸 안에서 누르고 끄는 것이 그림으로 가지 않게
      for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'wheel'] as const) f.el.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    }
    this.tapToEdit();
    this.grip(this.gm, 'm');
    this.grip(this.gd, 'd');
    new ResizeObserver(() => this.place()).observe(wrap);
    this.apply();
  }

  save() { localStorage.setItem('ovl', JSON.stringify(this.opts)); this.apply(); }

  /** 선택·글자·이동 도구일 때는 마우스·펜으로 바로 눌러 고친다 */
  setInteractive(v: boolean) { this.interactive = v; this.box.classList.toggle('touchable', v); this.placeGrips(); }

  editing() { return this.dia.focused() || this.memo.focused(); }

  show(c: Cut | null) {
    this.cut = c;
    this.refresh();
  }

  /** 컷 글이 밖(오른쪽 칸 등)에서 바뀌었을 때 */
  refresh() {
    const c = this.cut;
    this.box.hidden = !c || !this.opts.on;
    if (!c) return;
    this.shot.textContent = c.tag || c.no;
    this.dia.set(c.dialogue, c.tc?.d);
    this.memo.set(c.memo, c.tc?.m);
    this.apply();
    this.place();
  }

  private apply() {
    const o = this.opts, c = this.cut, b = this.box;
    b.hidden = !c || !o.on;
    if (!c) return;
    const u = Math.min(c.w, c.h * 16 / 9) / 100; // 그림 크기 기준 단위
    b.style.setProperty('--u', u + 'px');
    b.style.setProperty('--ds', String(o.diaSize / 100));
    b.style.setProperty('--ms', String(o.memoSize / 100));
    b.style.setProperty('--ss', String(o.shotSize / 100));
    b.style.setProperty('--dl', String(o.diaLines || 999));
    b.style.setProperty('--ml', String(o.memoLines || 999));
    b.style.setProperty('--mw', o.memoW + '%');
    b.style.setProperty('--mh', o.memoH + '%');
    b.style.setProperty('--dw', o.diaW + '%');
    b.style.setProperty('--dh', o.diaH + '%');
    this.memo.el.classList.toggle('fixed', o.memoH > 0);
    this.dia.el.classList.toggle('fixed', o.diaH > 0);
    b.style.setProperty('--bg', String(o.bg / 100));
    this.shot.hidden = !o.shot;
    this.dia.el.hidden = !o.dia || (!c.dialogue && !this.dia.focused());
    this.memo.el.hidden = !o.memo || (!c.memo && !this.memo.focused());
    requestAnimationFrame(() => this.clampMark());
  }

  /** 글이 많으면: 칸(직접 정한 크기, 아니면 메모 = 그림 높이 58%, 대사 = 34%) 안에 다 들도록 글씨를 줄이고, 그래도 넘치면 줄 끝을 … 로 */
  private clampMark() {
    const H = this.box.offsetHeight || this.cut?.h || 0;
    for (const [f, lines, room] of [[this.dia, this.opts.diaLines, 0.34], [this.memo, this.opts.memoLines, 0.58]] as const) {
      const e = f.el;
      e.style.setProperty('--fit', '1');
      e.style.webkitLineClamp = '';
      e.classList.remove('more');
      if (e.hidden || f.focused() || !H) continue;
      if (lines) e.style.webkitLineClamp = String(lines);
      const fixed = e.classList.contains('fixed');
      const maxH = H * room;
      const over = () => (fixed ? e.scrollHeight > e.clientHeight + 1 : e.offsetHeight > maxH);
      if (over()) {
        let lo = 0.25, hi = 1;
        for (let i = 0; i < 9; i++) {
          const mid = (lo + hi) / 2;
          e.style.setProperty('--fit', String(mid));
          if (over()) hi = mid; else lo = mid;
        }
        e.style.setProperty('--fit', String(lo));
      }
      if (over()) {
        const cs = getComputedStyle(e);
        const lh = parseFloat(cs.lineHeight) || 20, pad = parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
        const n = Math.max(1, Math.floor(((fixed ? e.clientHeight : maxH) - pad) / lh));
        e.style.webkitLineClamp = String(lines ? Math.min(lines, n) : n);
      }
      e.classList.toggle('more', e.scrollHeight > e.clientHeight + 2);
    }
    this.placeGrips();
  }

  /** 칸 모서리 손잡이 자리 (메모 = 왼쪽 아래, 대사 = 오른쪽 위) */
  private placeGrips() {
    const m = this.memo.el, d = this.dia.el;
    this.gm.hidden = m.hidden || !this.interactive || this.memo.focused();
    this.gd.hidden = d.hidden || !this.interactive || this.dia.focused();
    this.gm.style.left = m.offsetLeft + 'px';
    this.gm.style.top = m.offsetTop + m.offsetHeight + 'px';
    this.gd.style.left = d.offsetLeft + d.offsetWidth / 2 + 'px';
    this.gd.style.top = d.offsetTop + 'px';
  }

  private grip(g: HTMLDivElement, k: 'm' | 'd') {
    g.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const c = this.cut;
      if (!c) return;
      try { g.setPointerCapture(e.pointerId); } catch { /* 합성 */ }
      const el = k === 'm' ? this.memo.el : this.dia.el;
      const w0 = el.offsetWidth, h0 = el.offsetHeight, x0 = e.clientX, y0 = e.clientY, s = this.editor.viewMatrix().scale || 1;
      const mv = (ev: PointerEvent) => {
        const dx = (ev.clientX - x0) / s, dy = (ev.clientY - y0) / s;
        const cl = (v: number, a: number, b: number) => Math.round(Math.max(a, Math.min(b, v)) * 10) / 10;
        if (k === 'm') { this.opts.memoW = cl(((w0 - dx) / c.w) * 100, 10, 95); this.opts.memoH = cl(((h0 + dy) / c.h) * 100, 5, 90); }
        else { this.opts.diaW = cl(((w0 + 2 * dx) / c.w) * 100, 10, 98); this.opts.diaH = cl(((h0 - dy) / c.h) * 100, 5, 90); }
        this.save();
        this.clampMark();
      };
      const up = () => { g.removeEventListener('pointermove', mv); g.removeEventListener('pointerup', up); g.removeEventListener('pointercancel', up); this.syncSet?.(); };
      g.addEventListener('pointermove', mv);
      g.addEventListener('pointerup', up);
      g.addEventListener('pointercancel', up);
    });
    g.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      if (k === 'm') { this.opts.memoH = 0; this.opts.memoW = DEF.memoW; } else { this.opts.diaH = 0; this.opts.diaW = DEF.diaW; }
      this.save();
      this.refresh();
      this.syncSet?.();
    });
  }
  private syncSet: (() => void) | null = null;

  /** 그림이 움직이면 (확대·이동·회전) 글 칸도 같이 */
  place() {
    const c = this.cut;
    if (!c || this.box.hidden) return;
    const m = this.editor.viewMatrix();
    const vr = this.view.getBoundingClientRect(), wr = this.wrap.getBoundingClientRect();
    const co = Math.cos(m.rot) * m.scale, si = Math.sin(m.rot) * m.scale;
    this.box.style.setProperty('--g', 26 / Math.max(0.01, m.scale) + 'px');
    this.box.style.width = c.w + 'px';
    this.box.style.height = c.h + 'px';
    this.box.style.transform = `matrix(${co},${si},${-si},${co},${m.ox + vr.left - wr.left},${m.oy + vr.top - wr.top})`;
    // 너무 작게 줄였을 때는 글씨가 안 읽히니 화면 기준 최소 크기
    const k = Math.max(1, 3 / Math.max(0.001, (Math.min(c.w, c.h * 16 / 9) / 100) * m.scale));
    if (String(k) !== this.box.style.getPropertyValue('--min')) { this.box.style.setProperty('--min', String(k)); requestAnimationFrame(() => this.clampMark()); }
  }

  /** 대사(또는 메모) 칸으로 바로 들어가 고치기 */
  focus(kind: 'd' | 'm') {
    if (!this.cut) return;
    if (!this.opts.on) { this.opts.on = true; this.save(); }
    if (kind === 'd') this.opts.dia = true; else this.opts.memo = true;
    const f = kind === 'd' ? this.dia : this.memo;
    f.el.hidden = false;
    f.el.focus();
    const n = f.text.length;
    f.setSel(n, n);
  }

  /** 펜으로 그리는 중에도 손가락으로 톡 누르면 글을 고친다 (S펜을 쓰면 손가락은 그리지 않으므로) */
  private tapToEdit() {
    let down: { id: number; x: number; y: number; t: number; n: number } | null = null;
    let fingers = 0;
    this.view.addEventListener('pointerdown', (e) => {
      if (e.pointerType !== 'touch') return;
      fingers++;
      down = fingers === 1 ? { id: e.pointerId, x: e.clientX, y: e.clientY, t: performance.now(), n: 1 } : null;
    }, { capture: true, passive: true });
    const end = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      fingers = Math.max(0, fingers - 1);
      const d = down;
      down = null;
      if (!d || d.id !== e.pointerId || e.type !== 'pointerup') return;
      if (performance.now() - d.t > 400 || Math.hypot(e.clientX - d.x, e.clientY - d.y) > 12) return;
      for (const f of [this.dia, this.memo]) {
        if (f.el.hidden || this.box.hidden) continue;
        const r = f.el.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
          setTimeout(() => this.focusAt(f, e.clientX, e.clientY), 0);
          return;
        }
      }
    };
    window.addEventListener('pointerup', end, true);
    window.addEventListener('pointercancel', end, true);
  }

  private focusAt(f: RichField, x: number, y: number) {
    f.el.focus();
    this.box.classList.add('touchable');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const d = document as any;
    const r: Range | null = d.caretRangeFromPoint ? d.caretRangeFromPoint(x, y) : null;
    this.box.classList.toggle('touchable', this.interactive);
    if (r && f.el.contains(r.startContainer)) { const s = getSelection(); s?.removeAllRanges(); s?.addRange(r); }
  }

  /** 그림 오른쪽 위 작은 단추: 💬 켜기/끄기 · ⚙ 설정 */
  buildBar(toast: (m: string, ms?: number) => void) {
    const bar = document.createElement('div');
    bar.id = 'ovlBar';
    const tog = document.createElement('button');
    tog.className = 'mini';
    const gear = document.createElement('button');
    gear.className = 'mini';
    gear.textContent = '⚙';
    gear.title = '그림 위 글 설정 (어떤 글을, 얼마나 크게, 몇 줄까지)';
    const sync = () => { tog.textContent = this.opts.on ? '💬 글 켬' : '💬 글 끔'; tog.classList.toggle('on', this.opts.on); };
    tog.title = '그림 위에 샷 번호·대사·메모 보이기/숨기기 (D)';
    tog.addEventListener('click', () => { this.toggle(); toast(this.opts.on ? '💬 그림 위 글 보이기' : '그림 위 글 숨김', 1200); });
    this.syncBar = sync;
    const pop = document.createElement('div');
    pop.id = 'ovlSet';
    pop.hidden = true;
    const o = this.opts;
    const chk = (k: 'shot' | 'dia' | 'memo', label: string) => `<label><input type="checkbox" data-k="${k}" ${o[k] ? 'checked' : ''}/> ${label}</label>`;
    const rng = (k: keyof OvlOpts, label: string, min: number, max: number, step: number, unit: string, hint = '') =>
      `<label class="ovr" title="${hint}"><span>${label}</span><input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${o[k]}"/><b data-v="${k}"></b>${unit}</label>`;
    pop.innerHTML = `<div class="row wrap">${chk('shot', '샷 번호 (왼쪽 위)')}${chk('memo', '메모 (오른쪽 위)')}${chk('dia', '대사 (아래 가운데)')}</div>`
      + rng('diaSize', '대사 크기', 40, 250, 5, '%')
      + rng('diaLines', '대사 줄 수', 0, 12, 1, '줄', '이보다 길면 … 로 줄입니다 (다 = 칸에 맞게 글씨를 줄여 최대한 보이기). 누르면 전부 보며 고칩니다')
      + rng('memoSize', '메모 크기', 40, 250, 5, '%')
      + rng('memoLines', '메모 줄 수', 0, 20, 1, '줄', '이보다 길면 … 로 줄입니다 (다 = 칸에 맞게 글씨를 줄여 최대한 보이기)')
      + rng('memoW', '메모 폭', 10, 95, 1, '%', '그림 폭에 대한 비율')
      + rng('memoH', '메모 높이', 0, 90, 1, '%', '0 = 글에 맞춰 자동. 정하면 그 칸 안에 글씨를 줄여 담습니다')
      + rng('diaW', '대사 폭', 10, 98, 1, '%', '그림 폭에 대한 비율')
      + rng('diaH', '대사 높이', 0, 90, 1, '%', '0 = 글에 맞춰 자동. 정하면 그 칸 안에 글씨를 줄여 담습니다')
      + rng('shotSize', '샷 번호 크기', 40, 250, 5, '%')
      + rng('bg', '글 바탕', 0, 95, 5, '%', '글 뒤 어두운 바탕 진하기 (0 = 없음)')
      + `<div class="row"><button class="mini" data-act="reset">처음대로</button><span class="grow"></span><button class="mini" data-act="close">닫기</button></div>`
      + `<p class="dim small">선택·글자·이동 도구에서는 글을 눌러 바로 고치고, 칸 모서리 동그라미를 끌어 칸 크기를 바꿉니다. 펜을 쓸 때는 손가락으로 톡 누르세요. 글자를 끌어 고르면 색 막대가 뜹니다.</p>`;
    const showVals = () => pop.querySelectorAll<HTMLElement>('[data-v]').forEach((b) => {
      const k = b.dataset.v as keyof OvlOpts;
      b.textContent = (k === 'diaLines' || k === 'memoLines') && !o[k] ? '다' : (k === 'memoH' || k === 'diaH') && !o[k] ? '자동' : String(o[k]);
    });
    showVals();
    this.syncSet = () => {
      pop.querySelectorAll<HTMLInputElement>('input[data-k]').forEach((i) => { const v = o[i.dataset.k as keyof OvlOpts]; if (i.type !== 'checkbox') i.value = String(v); });
      showVals();
    };
    pop.addEventListener('input', (e) => {
      const t = e.target as HTMLInputElement;
      const k = t.dataset.k as keyof OvlOpts;
      if (!k) return;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (o as any)[k] = t.type === 'checkbox' ? t.checked : +t.value;
      showVals();
      this.save();
      this.refresh();
    });
    pop.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).dataset.act;
      if (a === 'close') pop.hidden = true;
      if (a === 'reset') {
        Object.assign(o, DEF);
        pop.querySelectorAll<HTMLInputElement>('input[data-k]').forEach((i) => {
          const v = o[i.dataset.k as keyof OvlOpts];
          if (i.type === 'checkbox') i.checked = !!v; else i.value = String(v);
        });
        showVals(); this.save(); this.refresh();
      }
    });
    for (const ev of ['pointerdown', 'pointermove', 'pointerup', 'wheel'] as const) {
      pop.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
      bar.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    }
    gear.addEventListener('click', () => { pop.hidden = !pop.hidden; });
    bar.append(tog, gear);
    this.wrap.append(bar, pop);
    sync();
  }
  private syncBar: (() => void) | null = null;
  toggle(v = !this.opts.on) { this.opts.on = v; this.save(); this.refresh(); this.syncBar?.(); }
}
