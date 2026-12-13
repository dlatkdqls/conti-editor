// 색 글자 칸: 글은 그대로 두고, 고른 글자만 색을 입힌다 (색은 구간 목록으로 따로 기억)
import type { ColorSpan } from './model';

/** 글자 색 (밝은 바탕·어두운 바탕 모두 읽히는 색) */
export const PALETTE: { c: string; name: string }[] = [
  { c: '#ff4d4f', name: '빨강' },
  { c: '#ff9f1a', name: '주황' },
  { c: '#f5d000', name: '노랑' },
  { c: '#2fbf71', name: '초록' },
  { c: '#3d9bff', name: '파랑' },
  { c: '#b36bff', name: '보라' },
  { c: '#ff6fb5', name: '분홍' },
];

/** 범위 밖은 자르고, 빈 것은 버리고, 붙어 있는 같은 색은 합친다 */
export function normSpans(sp: ColorSpan[] | undefined, len: number): ColorSpan[] {
  const a = (sp || [])
    .map((x) => ({ s: Math.max(0, Math.min(len, x.s)), e: Math.max(0, Math.min(len, x.e)), c: x.c }))
    .filter((x) => x.e > x.s)
    .sort((p, q) => p.s - q.s);
  const out: ColorSpan[] = [];
  for (const x of a) {
    const l = out[out.length - 1];
    if (l && l.c === x.c && x.s <= l.e) l.e = Math.max(l.e, x.e);
    else if (l && x.s < l.e) { out.push({ ...x, s: l.e }); if (out[out.length - 1].e <= out[out.length - 1].s) out.pop(); }
    else out.push({ ...x });
  }
  return out;
}

/** 글이 바뀌었을 때 색 구간을 따라 옮긴다 (앞·뒤 같은 부분을 기준으로) */
export function shiftSpans(sp: ColorSpan[] | undefined, oldT: string, newT: string): ColorSpan[] {
  if (!sp?.length || oldT === newT) return normSpans(sp, newT.length);
  let p = 0;
  const m = Math.min(oldT.length, newT.length);
  while (p < m && oldT[p] === newT[p]) p++;
  let f = 0;
  while (f < m - p && oldT[oldT.length - 1 - f] === newT[newT.length - 1 - f]) f++;
  const oEnd = oldT.length - f, nEnd = newT.length - f, d = newT.length - oldT.length;
  const map = (x: number, end: boolean) => (x <= p ? x : x >= oEnd ? x + d : end ? nEnd : p);
  return normSpans(sp.map((x) => ({ s: map(x.s, false), e: map(x.e, true), c: x.c })), newT.length);
}

/** s~e 구간에 색을 칠한다 (c = null 이면 색 빼기) */
export function paintSpans(sp: ColorSpan[] | undefined, s: number, e: number, c: string | null, len: number): ColorSpan[] {
  const out: ColorSpan[] = [];
  for (const x of sp || []) {
    if (x.e <= s || x.s >= e) { out.push({ ...x }); continue; }
    if (x.s < s) out.push({ s: x.s, e: s, c: x.c });
    if (x.e > e) out.push({ s: e, e: x.e, c: x.c });
  }
  if (c) out.push({ s, e, c });
  return normSpans(out, len);
}

const live = new Set<RichField>();

/**
 * 글자 칸 하나 (contenteditable). 한글 입력(조합) 중에는 화면을 다시 그리지 않는다.
 * onChange(text, spans) 로 바뀐 글과 색을 알려 준다.
 */
export class RichField {
  readonly el: HTMLDivElement;
  text = '';
  spans: ColorSpan[] = [];
  onChange: ((text: string, spans: ColorSpan[]) => void) | null = null;
  onFocus: (() => void) | null = null;
  onBlur: (() => void) | null = null;
  private composing = false;

  constructor(el: HTMLDivElement, placeholder = '') {
    this.el = el;
    el.classList.add('rich');
    el.contentEditable = 'plaintext-only';
    // 'plaintext-only' 를 모르는 브라우저
    if (el.contentEditable !== 'plaintext-only') el.contentEditable = 'true';
    el.spellcheck = false;
    if (placeholder) el.dataset.ph = placeholder;
    el.addEventListener('compositionstart', () => { this.composing = true; });
    el.addEventListener('compositionend', () => { this.composing = false; this.pull(); });
    el.addEventListener('input', () => this.pull());
    el.addEventListener('focus', () => this.onFocus?.());
    el.addEventListener('blur', () => { this.composing = false; this.pull(); this.onBlur?.(); });
    // 서식 붙여넣기 막기 (글만)
    el.addEventListener('paste', (e) => {
      const t = e.clipboardData?.getData('text/plain');
      if (t == null) return;
      e.preventDefault();
      document.execCommand('insertText', false, t);
    });
    live.add(this);
  }

  get disabled() { return this.el.classList.contains('off'); }
  set disabled(v: boolean) {
    this.el.classList.toggle('off', v);
    this.el.contentEditable = v ? 'false' : 'plaintext-only';
    if (!v && this.el.contentEditable !== 'plaintext-only') this.el.contentEditable = 'true';
  }

  focused() { return document.activeElement === this.el; }

  /** 밖에서 글·색을 넣는다. 고치는 중인데 글이 같으면 커서를 건드리지 않는다 */
  set(text: string, spans?: ColorSpan[]) {
    const sp = normSpans(spans, text.length);
    if (this.focused()) {
      const same = text === this.text && JSON.stringify(sp) === JSON.stringify(this.spans);
      this.text = text; this.spans = sp;
      if (same || this.composing) return;
      const sel = this.getSel();
      this.paint();
      if (sel) this.setSel(sel[0], sel[1]);
      return;
    }
    this.text = text; this.spans = sp;
    this.paint();
  }

  private paint() {
    const el = this.el, t = this.text;
    el.textContent = '';
    let i = 0;
    for (const x of this.spans) {
      if (x.s > i) el.append(t.slice(i, x.s));
      const s = document.createElement('span');
      s.dataset.c = x.c;
      s.style.color = x.c;
      s.textContent = t.slice(x.s, x.e);
      el.append(s);
      i = x.e;
    }
    if (i < t.length) el.append(t.slice(i));
    // 끝 줄바꿈도 한 줄로 보이게 (읽을 때는 건너뛴다)
    if (t.endsWith('\n')) { const br = document.createElement('br'); br.dataset.s = '1'; el.append(br); }
    el.classList.toggle('empty', !t);
  }

  /** 화면 → 글·색 */
  read(): { text: string; spans: ColorSpan[] } {
    let t = '';
    const sp: ColorSpan[] = [];
    const walk = (n: Node, col: string | null) => {
      for (const ch of [...n.childNodes]) {
        if (ch.nodeType === 3) {
          const d = (ch as Text).data, s = t.length;
          t += d;
          if (col && d) sp.push({ s, e: t.length, c: col });
        } else if (ch.nodeType === 1) {
          const e = ch as HTMLElement;
          if (e.tagName === 'BR') { if (!e.dataset.s || e.nextSibling) t += '\n'; continue; }
          const block = e.tagName === 'DIV' || e.tagName === 'P';
          if (block && t && !t.endsWith('\n')) t += '\n';
          walk(e, e.dataset.c || (e.style.color ? cssColor(e.style.color) : null) || col);
        }
      }
    };
    walk(this.el, null);
    return { text: t, spans: normSpans(sp, t.length) };
  }

  private pull() {
    const r = this.read();
    this.el.classList.toggle('empty', !r.text);
    if (r.text === this.text && JSON.stringify(r.spans) === JSON.stringify(this.spans)) return;
    this.text = r.text; this.spans = r.spans;
    this.onChange?.(this.text, this.spans);
  }

  /** 글 안의 위치(글자 수) ↔ 화면 위치 */
  private offsetOf(node: Node, off: number): number {
    let n = 0, found = -1;
    const walk = (p: Node): boolean => {
      if (p === node && p.nodeType !== 3) {
        // 요소 안 off번째 자식 앞
        for (let k = 0; k < off && k < p.childNodes.length; k++) n += lenOf(p.childNodes[k]);
        found = n; return true;
      }
      for (const ch of [...p.childNodes]) {
        if (ch === node && ch.nodeType === 3) { found = n + off; return true; }
        if (ch.nodeType === 3) n += (ch as Text).data.length;
        else if (ch.nodeType === 1) {
          const e = ch as HTMLElement;
          if (e.tagName === 'BR') { if (e === node) { found = n; return true; } if (!e.dataset.s || e.nextSibling) n += 1; continue; }
          if (walk(e)) return true;
        }
      }
      return false;
    };
    walk(this.el);
    return found < 0 ? this.text.length : found;
  }

  getSel(): [number, number] | null {
    const s = getSelection();
    if (!s || !s.rangeCount) return null;
    const r = s.getRangeAt(0);
    if (!this.el.contains(r.startContainer) || !this.el.contains(r.endContainer)) return null;
    const a = this.offsetOf(r.startContainer, r.startOffset), b = this.offsetOf(r.endContainer, r.endOffset);
    return [Math.min(a, b), Math.max(a, b)];
  }

  setSel(a: number, b: number) {
    const pos = (want: number): [Node, number] => {
      let n = 0;
      const tw = document.createTreeWalker(this.el, NodeFilter.SHOW_TEXT);
      let last: Text | null = null;
      for (let t = tw.nextNode() as Text | null; t; t = tw.nextNode() as Text | null) {
        if (n + t.data.length >= want) return [t, want - n];
        n += t.data.length; last = t;
      }
      return last ? [last, last.data.length] : [this.el, 0];
    };
    const [sn, so] = pos(a), [en, eo] = pos(b);
    const r = document.createRange();
    r.setStart(sn, so); r.setEnd(en, eo);
    const s = getSelection();
    s?.removeAllRanges(); s?.addRange(r);
  }

  /** 고른 글자에 색 (null = 색 빼기). 고른 것이 없으면 false */
  color(c: string | null): boolean {
    const sel = this.getSel();
    if (!sel || sel[0] === sel[1]) return false;
    this.pull();
    this.spans = paintSpans(this.spans, sel[0], sel[1], c, this.text.length);
    this.paint();
    this.setSel(sel[0], sel[1]);
    this.onChange?.(this.text, this.spans);
    return true;
  }
}

function lenOf(n: Node): number {
  if (n.nodeType === 3) return (n as Text).data.length;
  if (n.nodeType !== 1) return 0;
  const e = n as HTMLElement;
  if (e.tagName === 'BR') return e.dataset.s && !e.nextSibling ? 0 : 1;
  let k = 0;
  for (const ch of [...e.childNodes]) k += lenOf(ch);
  return k;
}

function cssColor(v: string): string {
  const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(v);
  if (!m) return v;
  return '#' + [m[1], m[2], m[3]].map((x) => (+x).toString(16).padStart(2, '0')).join('');
}

/* ================= 색 고르기 막대: 글자를 고르면 그 위에 뜬다 ================= */
let bar: HTMLDivElement | null = null;
let target: RichField | null = null;
let lastPick = PALETTE[0].c;

function ensureBar(): HTMLDivElement {
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'colorBar';
  bar.hidden = true;
  const mk = (label: string, title: string, fn: () => void, bg?: string) => {
    const b = document.createElement('button');
    b.className = 'cb';
    b.textContent = label;
    b.title = title;
    if (bg) { b.style.background = bg; b.classList.add('sw'); }
    // 누를 때 글자 고른 것이 풀리지 않게
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.addEventListener('click', (e) => { e.preventDefault(); fn(); });
    bar!.append(b);
  };
  for (const p of PALETTE) mk('', `${p.name}으로`, () => { lastPick = p.c; target?.color(p.c); }, p.c);
  mk('⊘', '색 빼기 (기본 색으로)', () => target?.color(null));
  document.body.append(bar);
  return bar;
}

function updateBar() {
  const b = ensureBar();
  const s = getSelection();
  let f: RichField | null = null;
  if (s && s.rangeCount && !s.isCollapsed) {
    const n = s.getRangeAt(0).commonAncestorContainer;
    for (const x of live) if (x.el.isConnected && !x.disabled && x.el.contains(n)) { f = x; break; }
  }
  target = f;
  if (!f) { b.hidden = true; return; }
  const r = s!.getRangeAt(0).getBoundingClientRect();
  b.hidden = false;
  const bw = b.offsetWidth || 260, bh = b.offsetHeight || 36;
  let x = r.left + r.width / 2 - bw / 2, y = r.top - bh - 8;
  if (y < 4) y = r.bottom + 8;
  x = Math.max(4, Math.min(window.innerWidth - bw - 4, x));
  b.style.left = x + 'px';
  b.style.top = y + 'px';
}
document.addEventListener('selectionchange', () => requestAnimationFrame(updateBar));
window.addEventListener('resize', () => { if (bar && !bar.hidden) updateBar(); });
/** 최근에 고른 색 (단축키용) */
export const lastColor = () => lastPick;
/** 지금 글자를 고르고 있는 칸 */
export const activeField = () => target;
