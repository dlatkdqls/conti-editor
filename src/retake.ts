// 리테이크 PDF 불러오기: 내보낸 콘티 PDF에 감독·클라이언트가 표시해서 돌려주면,
// 컷마다 그 자리를 잘라 "수정 표시만" 레이어로 얹고 상태를 '수정 필요'로 바꾼다.
// (이 레이어는 편집 화면에서만 보이고 내보내기·영상에는 빠진다)
import * as pdfjs from 'pdfjs-dist';
import workerSrc from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { newImageLayer, type Cut, type ImageLayer, type Project } from './model';
import { compositeCut, drawCamOverlay, type Bg } from './render';
import { canvasToBlob } from './storage';
import { readMap, type PdfCutRect } from './pdf';

pdfjs.GlobalWorkerOptions.workerSrc = workerSrc;

export interface RetakeResult {
  pages: number;
  matched: number; // 컷을 찾아 얹은 수
  marked: number; // 표시가 있어 '수정 필요'로 바꾼 수
  notes: number; // 메모로 옮긴 PDF 댓글 수
  noMap: boolean; // 컷 자리 정보가 없어 차례대로 붙였는지
  missing: string[]; // PDF에는 있는데 작업에 없는 컷
  touched: Cut[];
}

// 내보낼 때와 같은 배율 (150dpi)
const DPI_SCALE = 150 / 72;
// 내보낼 때 컷 그림을 만든 크기
const SRC_W: Record<string, number> = { sheet6: 1400, sheet1: 1400, table: 1100, report: 1100 };

/** 다음 리테이크 회차 = 지금까지 받은 가장 큰 회차 + 1 */
export const nextRound = (p: Project): number => 1 + Math.max(0, ...p.cuts.flatMap((c) => (c.retakes || []).map((r) => r.r)));

export async function importRetakePdf(file: File, p: Project, startIdx: number, round: number, progress: (s: string) => void): Promise<RetakeResult> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  const meta = await doc.getMetadata().catch(() => null);
  const map = readMap((meta?.info as { Keywords?: string } | undefined)?.Keywords);
  const res: RetakeResult = { pages: doc.numPages, matched: 0, marked: 0, notes: 0, noMap: !map, missing: [], touched: [] };
  const label = file.name.replace(/\.pdf$/i, '');
  const done = new Set<Cut>();
  const R = `R${round}`;
  const date = new Date().toLocaleDateString('sv-SE'); // 내 시간대 기준 YYYY-MM-DD
  const rec = (c: Cut, marked: boolean, note?: string) => {
    c.retakes = c.retakes || [];
    let r = c.retakes.find((x) => x.r === round);
    if (!r) { r = { r: round, date, file: file.name, marked: false, notes: [] }; c.retakes.push(r); }
    r.marked ||= marked;
    if (note && !r.notes.includes(note)) r.notes.push(note);
  };

  for (let pi = 0; pi < doc.numPages; pi++) {
    progress(`PDF 읽는 중… ${pi + 1}/${doc.numPages}쪽`);
    const page = await doc.getPage(pi + 1);
    const vp = page.getViewport({ scale: DPI_SCALE });
    const W = Math.round(vp.width), H = Math.round(vp.height);
    const pc = document.createElement('canvas');
    pc.width = W;
    pc.height = H;
    const pg = pc.getContext('2d', { willReadFrequently: true })!;
    pg.fillStyle = '#fff';
    pg.fillRect(0, 0, W, H);
    // 주석(펜·도형·댓글 아이콘)도 함께 그린다
    await page.render({ canvasContext: pg, viewport: vp }).promise;

    // PDF 댓글(스티커 메모·글상자 등) 글을 모은다
    const comments: { x: number; y: number; text: string }[] = [];
    for (const a of (await page.getAnnotations()) as { subtype: string; rect: number[]; contentsObj?: { str?: string }; contents?: string; richText?: { str?: string } }[]) {
      if (a.subtype === 'Link' || a.subtype === 'Popup') continue;
      const text = (a.contentsObj?.str || a.contents || a.richText?.str || '').trim();
      if (!text) continue;
      const [x1, y1, x2, y2] = vp.convertToViewportRectangle(a.rect);
      comments.push({ x: (x1 + x2) / 2 / W, y: (y1 + y2) / 2 / H, text });
    }

    if (!map) {
      // 자리 정보가 없으면(다른 프로그램에서 만든 PDF, 스캔 등) 쪽 전체를 지금 컷부터 차례로 붙인다
      const c = p.cuts[startIdx + pi];
      if (!c) { res.missing.push(`${pi + 1}쪽`); continue; }
      const blob = await canvasToBlob(pc, 'image/jpeg', 0.9);
      const s = Math.min(c.w / W, c.h / H);
      hideOldNotes(c);
      addNote(c, blob, (c.w - W * s) / 2, (c.h - H * s) / 2, W * s, H * s, `📄 ${R} ${pi + 1}쪽 (${label})`, 0.6, true, 'page', round);
      rec(c, true);
      for (const m of comments) { rec(c, true, m.text); if (addMemo(c, m.text, R)) res.notes++; }
      res.matched++;
      res.touched.push(c);
      continue;
    }

    const rects = map.pages[pi] || [];
    // 내보낼 때와 똑같이 원래 그림을 그려 두고, 다른 곳만 표시로 본다
    const rc = document.createElement('canvas');
    rc.width = W;
    rc.height = H;
    const rg = rc.getContext('2d', { willReadFrequently: true })!;
    rg.fillStyle = '#fff';
    rg.fillRect(0, 0, W, H);
    const found: { r: PdfCutRect; c: Cut | null }[] = rects.map((r) => ({ r, c: findCut(p, r) }));
    for (const { r, c } of found) {
      if (!c) continue;
      const img = await compositeCut(c, SRC_W[map.kind] || 1400, map.bg as Bg);
      const ix = r.x * W, iy = r.y * H, iw = r.w * W, ih = r.h * H;
      rg.drawImage(img, ix, iy, iw, ih);
      rg.save(); rg.translate(ix, iy); drawCamOverlay(rg, c, iw / c.w); rg.restore();
      rg.strokeStyle = '#bbb'; rg.lineWidth = 1; rg.strokeRect(ix, iy, iw, ih);
    }

    for (const { r, c } of found) {
      if (!c) { res.missing.push(r.tag || r.no); continue; }
      const x0 = Math.round(r.x * W), y0 = Math.round(r.y * H);
      const cw = Math.max(1, Math.round(r.w * W)), ch = Math.max(1, Math.round(r.h * H));
      const a = pg.getImageData(x0, y0, cw, ch);
      const b = rg.getImageData(x0, y0, cw, ch);
      const { canvas: marks, ratio } = diffMarks(a, b);
      // 이 칸 안(가장 가까운 칸)의 댓글
      const mine = comments.filter((m) => found.filter((f) => f.c).reduce((best, f) => (dist(m, f.r) < dist(m, best.r) ? f : best), found.find((f) => f.c)!).r === r);
      const drawn = ratio > 0.0004;
      // 표시도 댓글도 없는 컷은 그대로 둔다 (앞 회차 표시도 건드리지 않음)
      if (drawn || mine.length) {
        hideOldNotes(c);
        // 칸 전체(받은 그대로)는 숨겨서 넣어 둔다 — ⇆ 전·후 비교에 쓴다
        const crop = document.createElement('canvas');
        crop.width = cw; crop.height = ch;
        crop.getContext('2d')!.putImageData(a, 0, 0);
        addNote(c, await canvasToBlob(crop, 'image/jpeg', 0.9), 0, 0, c.w, c.h, `📄 ${R} 받은 칸 (${label})`, 1, false, 'page', round);
        if (ratio > 0.35) {
          // 거의 다 달라졌다 = 자리가 어긋났거나 그림을 많이 고친 뒤. 칸 전체를 반투명으로 보여 준다
          const L = c.layers[c.layers.length - 1] as ImageLayer;
          L.visible = true;
          L.opacity = 0.5;
        } else if (drawn) {
          addNote(c, await canvasToBlob(marks), 0, 0, c.w, c.h, `📄 ${R} 표시 (${label})`, 1, true, 'mark', round);
        }
        for (const m of mine) { rec(c, drawn, m.text); if (addMemo(c, m.text, R)) res.notes++; }
        rec(c, drawn);
        c.status = 'fix';
        res.marked++;
      }
      if (!done.has(c)) { done.add(c); res.touched.push(c); res.matched++; }
    }
  }
  await doc.destroy();
  return res;
}

function findCut(p: Project, r: PdfCutRect): Cut | null {
  return p.cuts.find((c) => c.id === r.id) || p.cuts.find((c) => (c.tag || c.no) === r.tag) || p.cuts.find((c) => c.no === r.no) || null;
}

function dist(m: { x: number; y: number }, r: PdfCutRect): number {
  const dx = Math.max(r.x - m.x, 0, m.x - (r.x + r.w));
  const dy = Math.max(r.y - m.y, 0, m.y - (r.y + r.h));
  return Math.hypot(dx, dy * 0.7);
}

function hideOldNotes(c: Cut) {
  for (const l of c.layers) if (l.kind === 'image' && l.note) l.visible = false;
}

function addNote(c: Cut, blob: Blob, x: number, y: number, w: number, h: number, name: string, opacity: number, visible: boolean, kind: 'mark' | 'page', round: number) {
  const l = newImageLayer(blob, x, y, w, h, name);
  l.note = true;
  l.noteKind = kind;
  l.noteR = round;
  l.opacity = opacity;
  l.visible = visible;
  c.layers.push(l);
}

function addMemo(c: Cut, text: string, R: string): boolean {
  const line = `[${R}] ${text}`;
  if (c.memo.includes(line)) return false;
  c.memo = c.memo.trim() ? `${c.memo.trim()}\n${line}` : line;
  return true;
}

/** 원래 그림(b)과 받은 그림(a)이 다른 곳만 남긴 투명 PNG용 캔버스. JPEG 얼룩은 이웃 수로 거른다 */
function diffMarks(a: ImageData, b: ImageData): { canvas: HTMLCanvasElement; ratio: number } {
  const { width: w, height: h } = a;
  const on = new Uint8Array(w * h);
  const A = a.data, B = b.data;
  const edge = 3; // 테두리 선은 보지 않는다
  for (let y = edge; y < h - edge; y++) for (let x = edge; x < w - edge; x++) {
    const i = (y * w + x) * 4;
    const d = Math.max(Math.abs(A[i] - B[i]), Math.abs(A[i + 1] - B[i + 1]), Math.abs(A[i + 2] - B[i + 2]));
    if (d > 64) on[y * w + x] = 1;
  }
  const cv = document.createElement('canvas');
  cv.width = w; cv.height = h;
  const out = new ImageData(w, h);
  let n = 0;
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const k = y * w + x;
    if (!on[k]) continue;
    const nb = on[k - 1] + on[k + 1] + on[k - w] + on[k + w] + on[k - w - 1] + on[k - w + 1] + on[k + w - 1] + on[k + w + 1];
    if (nb < 2) continue;
    const i = k * 4;
    out.data[i] = A[i]; out.data[i + 1] = A[i + 1]; out.data[i + 2] = A[i + 2]; out.data[i + 3] = 255;
    n++;
  }
  cv.getContext('2d')!.putImageData(out, 0, 0);
  return { canvas: cv, ratio: n / (w * h) };
}

/** 이 앱에서 내보낸 PDF인지 (컷 자리 정보가 있는지) */
export async function pdfHasMap(file: File): Promise<boolean> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  const meta = await doc.getMetadata().catch(() => null);
  const ok = !!readMap((meta?.info as { Keywords?: string } | undefined)?.Keywords);
  await doc.destroy();
  return ok;
}

/** 일반 PDF: 쪽마다 그림 한 장 (긴 변 maxSide px, 흰 바탕) */
export async function pdfToImages(file: File, maxSide: number, progress: (s: string) => void): Promise<File[]> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  const out: File[] = [];
  const wd = String(doc.numPages).length < 3 ? 3 : String(doc.numPages).length;
  for (let i = 1; i <= doc.numPages; i++) {
    progress(`PDF 쪽 그리는 중… ${i}/${doc.numPages}쪽`);
    const page = await doc.getPage(i);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: maxSide / Math.max(v1.width, v1.height) });
    const cv = document.createElement('canvas');
    cv.width = Math.round(vp.width);
    cv.height = Math.round(vp.height);
    const g = cv.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    // 이름에 컷 번호처럼 보이는 글자가 없게 (쪽 순서대로 지금 컷 뒤에 새 컷으로 들어간다)
    out.push(new File([await canvasToBlob(cv, 'image/jpeg', 0.92)], `쪽${String(i).padStart(wd, '0')} (${file.name.replace(/\.pdf$/i, '').replace(/c(?=\d)/gi, 'c-')}).jpg`, { type: 'image/jpeg' }));
    page.cleanup();
  }
  await doc.destroy();
  return out;
}

/** 쪽 나누기용: 쪽마다 큰 그림(JPEG) + 칸 찾기용 작은 그림 + 글자 위치 */
export interface SheetPage { blob: Blob; W: number; H: number; small: HTMLCanvasElement; texts: { x: number; y: number; w: number; h: number; s: string }[] }
export async function pdfLoadPages(file: File, maxSide: number, progress: (s: string) => void): Promise<SheetPage[]> {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()), isEvalSupported: false }).promise;
  const out: SheetPage[] = [];
  for (let i = 1; i <= doc.numPages; i++) {
    progress(`PDF 쪽 그리는 중… ${i}/${doc.numPages}쪽`);
    const page = await doc.getPage(i);
    const v1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: maxSide / Math.max(v1.width, v1.height) });
    const cv = document.createElement('canvas');
    cv.width = Math.round(vp.width);
    cv.height = Math.round(vp.height);
    const g = cv.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, cv.width, cv.height);
    await page.render({ canvasContext: g, viewport: vp }).promise;
    const k = 1000 / Math.max(cv.width, cv.height);
    const small = document.createElement('canvas');
    small.width = Math.round(cv.width * k);
    small.height = Math.round(cv.height * k);
    small.getContext('2d')!.drawImage(cv, 0, 0, small.width, small.height);
    const texts: SheetPage['texts'] = [];
    try {
      const tc = await page.getTextContent();
      for (const it of tc.items as { str?: string; transform?: number[]; width?: number; height?: number }[]) {
        const s = (it.str || '').trim();
        if (!s || !it.transform) continue;
        const [px, py] = v1.convertToViewportPoint(it.transform[4], it.transform[5]);
        const h = it.height || Math.abs(it.transform[3]) || 10;
        texts.push({ x: px / v1.width, y: (py - h) / v1.height, w: (it.width || 0) / v1.width, h: h / v1.height, s });
      }
    } catch { /* 글자 없음 */ }
    out.push({ blob: await canvasToBlob(cv, 'image/jpeg', 0.92), W: cv.width, H: cv.height, small, texts });
    cv.width = cv.height = 1;
    page.cleanup();
  }
  await doc.destroy();
  return out;
}
