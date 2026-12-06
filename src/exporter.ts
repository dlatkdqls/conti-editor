// 내보내기: 컷 PNG, 콘티 시트 PDF, 메모 글
import { verTag, type Cut, type Project } from './model';
import { compositeAnnotated, compositeCut, FONT, wrapLines, type Bg } from './render';
import { canvasToBlob } from './storage';
import { buildPdf, type PdfPage } from './pdf';

export const baseName = (p: Project) => `${p.name}_${verTag(p.version)}`;

export async function exportPngs(p: Project, cuts: Cut[], notes: boolean, progress: (i: number) => void, bg: Bg = 'base'): Promise<File[]> {
  const out: File[] = [];
  for (let i = 0; i < cuts.length; i++) {
    progress(i);
    const c = cuts[i];
    const cv = notes ? await compositeAnnotated(c, baseName(p), bg) : await compositeCut(c, 0, bg);
    out.push(new File([await canvasToBlob(cv)], `${baseName(p)}_${c.no}.png`, { type: 'image/png' }));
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
      g.strokeStyle = '#bbb';
      g.lineWidth = 1;
      g.strokeRect(ix, cy, iw, ih);
      let y = cy + ih + 8;
      const fs = perPage === 6 ? 18 : 22;
      g.fillStyle = '#111';
      g.font = `bold ${fs + 2}px ${FONT}`;
      g.fillText(`${c.no}`, ix, y);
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
    pages.push({ jpeg: await jpegBytes(pc), pxW: pc.width, pxH: pc.height, ptW: A4.ptW, ptH: A4.ptH });
  }
  const name = `${baseName(p)}${perPage === 6 ? '_시트' : ''}.pdf`;
  return new File([buildPdf(pages)], name, { type: 'application/pdf' });
}

export function notesText(p: Project, cuts: Cut[]): string {
  const lines = [`[${baseName(p)}] 수정 메모 (${cuts.length}컷)`, ''];
  for (const c of cuts) {
    lines.push(`■ ${c.no} (${c.duration}초)`);
    if (c.dialogue.trim()) lines.push(`대사: ${c.dialogue.trim()}`);
    if (c.memo.trim()) lines.push(`메모: ${c.memo.trim()}`);
    lines.push('');
  }
  return lines.join('\n');
}
