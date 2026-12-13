// 대본집·가사지 ↔ 컷 대사·메모 연동
// 연동 문서는 컷 대사·메모로 늘 다시 만들어지고, 문서에서 고치면 그 컷 대사·메모가 바뀐다.
//   대본집: ■ 컷 머리줄 / 대사 / — 메모 — / 메모
//   가사지: ■ 컷 · n번째 노래 / 메모 안 ♪ 단락 그대로
import type { ColorSpan, Cut, Project } from './model';
import { normSpans } from './richtext';

export const MEMO_MARK = '— 메모 —';
const HEAD = /^■\s+(\S+)/;

const mmss = (t: number) => { const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };
const tagOf = (c: Cut) => c.tag || c.no;

/** 글 구간 [a,b) 의 색만 떼어 a 기준으로 */
function cutSpans(sp: ColorSpan[], a: number, b: number): ColorSpan[] {
  return normSpans(sp.filter((x) => x.e > a && x.s < b).map((x) => ({ s: Math.max(a, x.s) - a, e: Math.min(b, x.e) - a, c: x.c })), b - a);
}
const moveSpans = (sp: ColorSpan[] | undefined, d: number): ColorSpan[] => (sp || []).map((x) => ({ s: x.s + d, e: x.e + d, c: x.c }));

/** 메모를 단락(빈 줄로 나뉜 덩어리)으로: 각 단락의 시작·끝 위치 */
function paragraphs(memo: string): { a: number; b: number }[] {
  const out: { a: number; b: number }[] = [];
  const re = /\n[ \t]*\n/g;
  let a = 0, m: RegExpExecArray | null;
  while ((m = re.exec(memo))) { out.push({ a, b: m.index }); a = m.index + m[0].length; }
  out.push({ a, b: memo.length });
  return out;
}
const songParas = (memo: string) => paragraphs(memo).filter((p) => memo.slice(p.a, p.b).trimStart().startsWith('♪'));

export function linkedText(p: Project, kind: 'script' | 'lyrics', head: string): { text: string; colors: ColorSpan[] } {
  let t = head.replace(/\n*$/, '\n\n');
  const col: ColorSpan[] = [];
  const put = (s: string, sp?: ColorSpan[]) => { col.push(...moveSpans(sp, t.length)); t += s; };
  if (kind === 'script') {
    let time = 0;
    for (const c of p.cuts) {
      time += c.gap || 0;
      put(`■ ${tagOf(c)}  ·  ${mmss(time)}  ·  ${+c.duration.toFixed(2)}초\n`);
      time += c.duration;
      if (c.dialogue) { put(c.dialogue, c.tc?.d); put('\n'); }
      put(MEMO_MARK + '\n');
      if (c.memo) { put(c.memo, c.tc?.m); put('\n'); }
      put('\n');
    }
  } else {
    for (const c of p.cuts) {
      songParas(c.memo).forEach((q, k) => {
        put(`■ ${tagOf(c)}  ·  ${k + 1}번째 노래\n`);
        put(c.memo.slice(q.a, q.b), cutSpans(c.tc?.m || [], q.a, q.b));
        put('\n\n');
      });
    }
  }
  return { text: t.replace(/\n+$/, '\n'), colors: normSpans(col, t.length) };
}

/** 연동 문서의 머리말 (첫 ■ 앞) */
export function headOf(text: string): string {
  const i = text.search(/^■\s/m);
  return (i < 0 ? text : text.slice(0, i)).replace(/\n+$/, '');
}

/** 문서 글·색을 읽어 컷 대사·메모에 넣는다. 바뀐 컷 목록 */
export function applyLinked(p: Project, kind: 'script' | 'lyrics', text: string, colors: ColorSpan[]): Cut[] {
  const byTag = new Map(p.cuts.map((c) => [tagOf(c), c] as const));
  // 줄 위치
  const lines: { a: number; b: number }[] = [];
  for (let a = 0; a <= text.length;) { let b = text.indexOf('\n', a); if (b < 0) b = text.length; lines.push({ a, b }); a = b + 1; }
  const blocks: { tag: string; nth: number; lines: { a: number; b: number }[] }[] = [];
  for (const l of lines) {
    const m = HEAD.exec(text.slice(l.a, l.b));
    if (m) { const nm = /(\d+)번째 노래/.exec(text.slice(l.a, l.b)); blocks.push({ tag: m[1], nth: nm ? +nm[1] : 1, lines: [] }); }
    else blocks[blocks.length - 1]?.lines.push(l);
  }
  const region = (ls: { a: number; b: number }[]) => {
    const k = [...ls];
    while (k.length && text.slice(k[k.length - 1].a, k[k.length - 1].b).trim() === '') k.pop();
    if (!k.length) return { s: '', sp: [] as ColorSpan[] };
    const a = k[0].a, b = k[k.length - 1].b;
    return { s: text.slice(a, b), sp: cutSpans(colors, a, b) };
  };
  const changed = new Set<Cut>();
  for (const bl of blocks) {
    const c = byTag.get(bl.tag);
    if (!c) continue;
    if (kind === 'script') {
      const mi = bl.lines.findIndex((l) => text.slice(l.a, l.b).trim() === MEMO_MARK);
      const d = region(mi < 0 ? bl.lines : bl.lines.slice(0, mi));
      if (d.s !== c.dialogue || JSON.stringify(d.sp) !== JSON.stringify(normSpans(c.tc?.d, c.dialogue.length))) {
        c.dialogue = d.s; c.tc = { ...(c.tc || {}), d: d.sp }; changed.add(c);
      }
      if (mi >= 0) {
        const m = region(bl.lines.slice(mi + 1));
        if (m.s !== c.memo || JSON.stringify(m.sp) !== JSON.stringify(normSpans(c.tc?.m, c.memo.length))) {
          c.memo = m.s; c.tc = { ...(c.tc || {}), m: m.sp }; changed.add(c);
        }
      }
    } else {
      const q = songParas(c.memo)[bl.nth - 1];
      if (!q) continue;
      const r = region(bl.lines);
      const old = c.memo.slice(q.a, q.b);
      const oldSp = cutSpans(c.tc?.m || [], q.a, q.b);
      if (r.s === old && JSON.stringify(r.sp) === JSON.stringify(oldSp)) continue;
      const d = r.s.length - (q.b - q.a);
      const keep = (c.tc?.m || []).filter((x) => x.e <= q.a || x.s >= q.b).map((x) => (x.s >= q.b ? { ...x, s: x.s + d, e: x.e + d } : x));
      c.memo = c.memo.slice(0, q.a) + r.s + c.memo.slice(q.b);
      c.tc = { ...(c.tc || {}), m: normSpans([...keep, ...moveSpans(r.sp, q.a)], c.memo.length) };
      changed.add(c);
    }
  }
  for (const c of changed) c.modified = true;
  return [...changed];
}
