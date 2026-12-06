// 내보내기: 컷 PNG, 콘티 시트 PDF, 메모 글
import { camMoveShort, STATUS_LABEL, transText, verTag, type Cut, type Project } from './model';
import { compositeAnnotated, compositeCut, drawCamOverlay, FONT, wrapLines, type Bg } from './render';
import { canvasToBlob } from './storage';
import { buildPdf, type PdfCutRect, type PdfPage } from './pdf';

export const baseName = (p: Project) => `${p.name}_${verTag(p.version)}`;

export async function exportPngs(p: Project, cuts: Cut[], notes: boolean, progress: (i: number) => void, bg: Bg = 'base'): Promise<File[]> {
  const out: File[] = [];
  for (let i = 0; i < cuts.length; i++) {
    progress(i);
    const c = cuts[i];
    const cv = notes ? await compositeAnnotated(c, baseName(p), bg) : await compositeCut(c, 0, bg);
    out.push(new File([await canvasToBlob(cv)], `${baseName(p)}_${c.tag || c.no}.png`, { type: 'image/png' }));
  }
  return out;
}

async function jpegBytes(c: HTMLCanvasElement): Promise<Uint8Array> {
  return new Uint8Array(await (await canvasToBlob(c, 'image/jpeg', 0.9)).arrayBuffer());
}

// A4 가로, 150dpi 정도
const A4 = { ptW: 842, ptH: 595, pxW: 1754, pxH: 1240 };

export async function exportPdf(p: Project, cuts: Cut[], perPage: 1 | 6, notes: boolean, progress: (i: number) => void, bg: Bg = 'base'): Promise<File> {
  const pages: PdfPage[] = [];
  const total = Math.ceil(cuts.length / perPage);
  for (let pi = 0; pi < total; pi++) {
    progress(pi * perPage);
    const pc = document.createElement('canvas');
    pc.width = A4.pxW;
    pc.height = A4.pxH;
    const g = pc.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, pc.width, pc.height);
    g.textBaseline = 'top';
    const m = 50;
    // 머리글
    g.fillStyle = '#e9783c';
    g.fillRect(m, m + 38, pc.width - m * 2, 3);
    g.fillStyle = '#222';
    g.font = `bold 28px ${FONT}`;
    g.fillText(baseName(p), m, m);
    g.font = `20px ${FONT}`;
    g.fillStyle = '#888';
    const pn = `${pi + 1} / ${total}`;
    g.fillText(pn, pc.width - m - g.measureText(pn).width, m + 6);

    const slice = cuts.slice(pi * perPage, pi * perPage + perPage);
    const rects: PdfCutRect[] = [];
    const cols = perPage === 6 ? 3 : 1, rows = perPage === 6 ? 2 : 1;
    const top = m + 60;
    const gap = 30;
    const cellW = (pc.width - m * 2 - gap * (cols - 1)) / cols;
    const cellH = (pc.height - top - m - gap * (rows - 1)) / rows;
    const textH = notes ? (perPage === 6 ? 150 : 170) : 40;
    for (let k = 0; k < slice.length; k++) {
      const c = slice[k];
      const cx = m + (k % cols) * (cellW + gap);
      const cy = top + Math.floor(k / cols) * (cellH + gap);
      const img = await compositeCut(c, 1400, bg);
      const s = Math.min(cellW / img.width, (cellH - textH) / img.height);
      const iw = img.width * s, ih = img.height * s;
      const ix = cx + (cellW - iw) / 2;
      g.drawImage(img, ix, cy, iw, ih);
      rects.push({ id: c.id, no: c.no, tag: c.tag || c.no, x: ix / pc.width, y: cy / pc.height, w: iw / pc.width, h: ih / pc.height });
      g.save(); g.translate(ix, cy); drawCamOverlay(g, c, iw / c.w); g.restore();
      g.strokeStyle = '#bbb';
      g.lineWidth = 1;
      g.strokeRect(ix, cy, iw, ih);
      let y = cy + ih + 8;
      const fs = perPage === 6 ? 18 : 22;
      g.fillStyle = '#111';
      g.font = `bold ${fs + 2}px ${FONT}`;
      g.fillText(`${c.tag || c.no}`, ix, y);
      g.font = `${fs}px ${FONT}`;
      g.fillStyle = '#666';
      const dur = `${c.duration}초`;
      g.fillText(dur, ix + iw - g.measureText(dur).width, y + 2);
      y += fs * 1.5;
      if (!notes) continue;
      const maxLines = Math.floor((cy + cellH - y) / (fs * 1.3));
      const lines: { t: string; c: string }[] = [];
      g.font = `${fs}px ${FONT}`;
      if (c.dialogue.trim()) wrapLines(g, '대사: ' + c.dialogue.trim(), iw).forEach((t) => lines.push({ t, c: '#1565c0' }));
      if (c.memo.trim()) wrapLines(g, '메모: ' + c.memo.trim(), iw).forEach((t) => lines.push({ t, c: '#d84315' }));
      lines.slice(0, maxLines).forEach((l, i) => {
        g.fillStyle = l.c;
        const t = i === maxLines - 1 && lines.length > maxLines ? l.t.slice(0, -1) + '…' : l.t;
        g.fillText(t, ix, y + i * fs * 1.3);
      });
    }
    pages.push({ jpeg: await jpegBytes(pc), pxW: pc.width, pxH: pc.height, ptW: A4.ptW, ptH: A4.ptH, cuts: rects });
  }
  const name = `${baseName(p)}${perPage === 6 ? '_시트' : ''}.pdf`;
  return new File([buildPdf(pages, perPage === 6 ? 'sheet6' : 'sheet1', bg)], name, { type: 'application/pdf' });
}

// A4 세로
const A4P = { ptW: 595, ptH: 842, pxW: 1240, pxH: 1754 };

/** 표 콘티: 한 쪽에 5줄, [컷 | 그림 | 대사 | 지시·메모 | 시간] */
export async function exportPdfTable(p: Project, cuts: Cut[], progress: (i: number) => void, bg: Bg = 'base'): Promise<File> {
  const ROWS = 5;
  const pages: PdfPage[] = [];
  const total = Math.max(1, Math.ceil(cuts.length / ROWS));
  const m = 46, headH = 64, colH = 40;
  const cols = [{ t: '컷', w: 120 }, { t: '그림', w: 520 }, { t: '대사', w: 230 }, { t: '지시 · 메모', w: 210 }, { t: '시간', w: 68 }];
  const fps = p.fps || 24;
  for (let pi = 0; pi < total; pi++) {
    progress(pi * ROWS);
    const pc = document.createElement('canvas');
    pc.width = A4P.pxW;
    pc.height = A4P.pxH;
    const g = pc.getContext('2d')!;
    g.fillStyle = '#fff';
    g.fillRect(0, 0, pc.width, pc.height);
    g.textBaseline = 'top';
    g.fillStyle = '#222';
    g.font = `bold 26px ${FONT}`;
    g.fillText(baseName(p), m, m);
    g.font = `18px ${FONT}`;
    g.fillStyle = '#888';
    const pn = `${pi + 1} / ${total}`;
    g.fillText(pn, pc.width - m - g.measureText(pn).width, m + 6);
    const tableW = pc.width - m * 2;
    const k = tableW / cols.reduce((t, c) => t + c.w, 0);
    const xs: number[] = [];
    let x = m;
    for (const c of cols) { xs.push(x); x += c.w * k; }
    const top = m + headH;
    const rowH = (pc.height - top - colH - m) / ROWS;
    // 머리줄
    g.fillStyle = '#f4f1ec';
    g.fillRect(m, top, tableW, colH);
    g.fillStyle = '#333';
    g.font = `bold 18px ${FONT}`;
    cols.forEach((c, i) => g.fillText(c.t, xs[i] + 8, top + 11));
    const slice = cuts.slice(pi * ROWS, pi * ROWS + ROWS);
    const rects: PdfCutRect[] = [];
    for (let r = 0; r < slice.length; r++) {
      const c = slice[r];
      const y = top + colH + r * rowH;
      // 컷
      g.fillStyle = '#111';
      g.font = `bold 22px ${FONT}`;
      g.fillText(c.tag || c.no, xs[0] + 8, y + 10);
      if (c.status) { g.font = `15px ${FONT}`; g.fillStyle = c.status === 'ok' ? '#2e7d32' : c.status === 'fix' ? '#d84315' : '#666'; g.fillText(STATUS_LABEL[c.status], xs[0] + 8, y + 42); }
      // 그림
      const cw = cols[1].w * k - 16, ch = rowH - 16;
      const img = await compositeCut(c, 1100, bg);
      const s = Math.min(cw / img.width, ch / img.height);
      const iw = img.width * s, ih = img.height * s;
      const ix = xs[1] + 8 + (cw - iw) / 2, iy = y + 8 + (ch - ih) / 2;
      g.drawImage(img, ix, iy, iw, ih);
      rects.push({ id: c.id, no: c.no, tag: c.tag || c.no, x: ix / pc.width, y: iy / pc.height, w: iw / pc.width, h: ih / pc.height });
      g.save(); g.translate(ix, iy); drawCamOverlay(g, c, iw / c.w); g.restore();
      g.strokeStyle = '#bbb'; g.lineWidth = 1; g.strokeRect(ix, iy, iw, ih);
      // 대사·메모
      const text = (col: number, str: string, color: string) => {
        g.font = `17px ${FONT}`;
        g.fillStyle = color;
        const lines = wrapLines(g, str, cols[col].w * k - 16);
        const max = Math.floor((rowH - 16) / 23);
        lines.slice(0, max).forEach((l, i) => g.fillText(i === max - 1 && lines.length > max ? l.slice(0, -1) + '…' : l, xs[col] + 8, y + 10 + i * 23));
      };
      text(2, c.dialogue.trim(), '#1565c0');
      text(3, [c.cam ? '🎥 ' + (camMoveShort(c.cam.move) || '카메라 이동') + (c.cam.shake ? ' + 흔들림' : '') : '', transText(c), c.memo.trim()].filter(Boolean).join(' / '), '#333');
      // 시간
      g.fillStyle = '#111';
      g.font = `bold 18px ${FONT}`;
      g.fillText(`${Math.round(c.duration * 100) / 100}초`, xs[4] + 6, y + 10);
      g.font = `14px ${FONT}`;
      g.fillStyle = '#777';
      g.fillText(`${Math.round(c.duration * fps)}f`, xs[4] + 6, y + 36);
    }
    // 표 선
    g.strokeStyle = '#999';
    g.lineWidth = 1.5;
    const bottom = top + colH + rowH * ROWS;
    g.strokeRect(m, top, tableW, bottom - top);
    for (let i = 1; i < xs.length; i++) { g.beginPath(); g.moveTo(xs[i], top); g.lineTo(xs[i], bottom); g.stroke(); }
    for (let r = 0; r <= ROWS; r++) { const y = top + colH + r * rowH; g.beginPath(); g.moveTo(m, y); g.lineTo(m + tableW, y); g.stroke(); }
    pages.push({ jpeg: await jpegBytes(pc), pxW: pc.width, pxH: pc.height, ptW: A4P.ptW, ptH: A4P.ptH, cuts: rects });
  }
  return new File([buildPdf(pages, 'table', bg)], `${baseName(p)}_표콘티.pdf`, { type: 'application/pdf' });
}

export function notesText(p: Project, cuts: Cut[]): string {
  const lines = [`[${baseName(p)}] 수정 메모 (${cuts.length}컷)`, ''];
  for (const c of cuts) {
    lines.push(`■ ${c.tag || c.no} (${c.duration}초)` + (c.status ? ` [${STATUS_LABEL[c.status]}]` : '') + (c.cam ? ` 🎥${camMoveShort(c.cam.move) || '카메라 이동'}` : '') + (transText(c) ? ` [${transText(c)}]` : ''));
    if (c.dialogue.trim()) lines.push(`대사: ${c.dialogue.trim()}`);
    if (c.memo.trim()) lines.push(`메모: ${c.memo.trim()}`);
    lines.push('');
  }
  return lines.join('\n');
}
