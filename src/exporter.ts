// 내보내기: 컷 PNG, 콘티 시트 PDF, 메모 글
import { camAt, camMoveShort, CAM_MOVES, STATUS_LABEL, transText, verTag, type CamMove, type Cut, type ImageLayer, type Project } from './model';
import { bitmap, compositeAnnotated, compositeCut, drawCamOverlay, FONT, wrapLines, type Bg } from './render';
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

/** 이 컷이 받은 가장 최근 리테이크 칸 (받은 그대로) */
export function lastRetakePage(c: Cut): ImageLayer | null {
  const ls = c.layers.filter((l): l is ImageLayer => l.kind === 'image' && !!l.note && (l.noteKind === 'page' || /칸/.test(l.name)));
  ls.sort((a, b) => (a.noteR || 0) - (b.noteR || 0));
  return ls[ls.length - 1] || null;
}

/** 수정 완료 보고 PDF: 리테이크를 받은 컷만, [컷 | 받은 표시 | 고친 그림 | 지적·메모]. 다음 회차도 이 PDF로 받을 수 있다 */
export async function exportRetakeReport(p: Project, cuts: Cut[], progress: (i: number) => void, bg: Bg = 'base'): Promise<File> {
  const list = cuts.filter((c) => c.retakes?.length);
  if (!list.length) throw new Error('리테이크를 받은 컷이 없습니다. 먼저 📂 불러오기 → 📄 리테이크 PDF를 넣어 주세요.');
  const round = Math.max(...list.map((c) => Math.max(...c.retakes!.map((r) => r.r))));
  const ROWS = 3;
  const pages: PdfPage[] = [];
  const total = Math.ceil(list.length / ROWS);
  const m = 46, headH = 64, colH = 40;
  const cols = [{ t: '컷', w: 110 }, { t: '받은 표시', w: 440 }, { t: '고친 그림', w: 440 }, { t: '지적 · 메모', w: 230 }];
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
    g.fillText(`${baseName(p)} · 수정 완료 보고 (R${round}까지)`, m, m);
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
    g.fillStyle = '#f4f1ec';
    g.fillRect(m, top, tableW, colH);
    g.fillStyle = '#333';
    g.font = `bold 18px ${FONT}`;
    cols.forEach((c, i) => g.fillText(c.t, xs[i] + 8, top + 11));
    const slice = list.slice(pi * ROWS, pi * ROWS + ROWS);
    const rects: PdfCutRect[] = [];
    for (let r = 0; r < slice.length; r++) {
      const c = slice[r];
      const y = top + colH + r * rowH;
      const last = c.retakes![c.retakes!.length - 1];
      g.fillStyle = '#111';
      g.font = `bold 22px ${FONT}`;
      g.fillText(c.tag || c.no, xs[0] + 8, y + 10);
      g.font = `15px ${FONT}`;
      g.fillStyle = c.status === 'ok' ? '#2e7d32' : c.status === 'fix' ? '#d84315' : '#666';
      if (c.status) g.fillText(STATUS_LABEL[c.status], xs[0] + 8, y + 42);
      g.fillStyle = '#777';
      g.fillText(c.retakes!.map((x) => 'R' + x.r).join(' · '), xs[0] + 8, y + 64);
      const cw = cols[1].w * k - 16, ch = rowH - 40;
      const fit = (w: number, h: number, col: number) => {
        const s = Math.min(cw / w, ch / h);
        return { iw: w * s, ih: h * s, ix: xs[col] + 8 + (cw - w * s) / 2, iy: y + 30 + (ch - h * s) / 2 };
      };
      // 받은 표시
      g.font = `14px ${FONT}`;
      g.fillStyle = '#d84315';
      g.fillText(`R${last.r} · ${last.date}`, xs[1] + 8, y + 8);
      const pl = lastRetakePage(c);
      if (pl) {
        const b = await bitmap(pl.blob);
        const f = fit(c.w, c.h, 1);
        g.drawImage(b, f.ix, f.iy, f.iw, f.ih);
        g.strokeStyle = '#bbb'; g.lineWidth = 1; g.strokeRect(f.ix, f.iy, f.iw, f.ih);
      }
      // 고친 그림 (다음 회차 표시는 여기에 받는다)
      g.fillStyle = '#2e7d32';
      g.fillText('지금', xs[2] + 8, y + 8);
      const img = await compositeCut(c, 1100, bg);
      const f = fit(img.width, img.height, 2);
      g.drawImage(img, f.ix, f.iy, f.iw, f.ih);
      rects.push({ id: c.id, no: c.no, tag: c.tag || c.no, x: f.ix / pc.width, y: f.iy / pc.height, w: f.iw / pc.width, h: f.ih / pc.height });
      g.save(); g.translate(f.ix, f.iy); drawCamOverlay(g, c, f.iw / c.w); g.restore();
      g.strokeStyle = '#bbb'; g.lineWidth = 1; g.strokeRect(f.ix, f.iy, f.iw, f.ih);
      // 지적·메모
      g.font = `16px ${FONT}`;
      const lines: { t: string; c: string }[] = [];
      for (const n of last.notes) wrapLines(g, '• ' + n, cols[3].w * k - 16).forEach((t) => lines.push({ t, c: '#d84315' }));
      const own = c.memo.split('\n').filter((l) => l.trim() && !/^\[R\d+\]/.test(l)).join(' ');
      if (own) wrapLines(g, own, cols[3].w * k - 16).forEach((t) => lines.push({ t, c: '#333' }));
      const max = Math.floor((rowH - 16) / 21);
      lines.slice(0, max).forEach((l, i) => { g.fillStyle = l.c; g.fillText(i === max - 1 && lines.length > max ? l.t.slice(0, -1) + '…' : l.t, xs[3] + 8, y + 10 + i * 21); });
    }
    g.strokeStyle = '#999';
    g.lineWidth = 1.5;
    const bottom = top + colH + rowH * ROWS;
    g.strokeRect(m, top, tableW, bottom - top);
    for (let i = 1; i < xs.length; i++) { g.beginPath(); g.moveTo(xs[i], top); g.lineTo(xs[i], bottom); g.stroke(); }
    for (let r = 0; r <= ROWS; r++) { const y = top + colH + r * rowH; g.beginPath(); g.moveTo(m, y); g.lineTo(m + tableW, y); g.stroke(); }
    pages.push({ jpeg: await jpegBytes(pc), pxW: pc.width, pxH: pc.height, ptW: A4P.ptW, ptH: A4P.ptH, cuts: rects });
  }
  return new File([buildPdf(pages, 'report', bg)], `${baseName(p)}_수정보고_R${round}.pdf`, { type: 'application/pdf' });
}

/** 카메라 움직임을 AI 영상 프롬프트용 영어로 */
const CAM_EN: Record<CamMove, string> = {
  custom: 'camera moves from the start frame to the end frame', fix: 'static camera, no camera movement',
  zoomIn: 'slow zoom in', zoomOut: 'slow zoom out', truckIn: 'dolly in', truckOut: 'dolly out',
  panL: 'pan left', panR: 'pan right', tiltUp: 'tilt up', tiltDown: 'tilt down',
  trackL: 'tracking shot moving left', trackR: 'tracking shot moving right', boomUp: 'crane up', boomDown: 'crane down',
};
export function camEnglish(c: Cut): string {
  if (!c.cam) return 'static camera, no camera movement';
  return (CAM_EN[c.cam.move || 'custom'] || CAM_EN.custom) + (c.cam.shake ? ', subtle handheld shake' : '');
}

/** 카메라가 보는 부분만 잘라 컷 크기로 */
export async function camCrop(c: Cut, k: number, bg: Bg): Promise<HTMLCanvasElement> {
  const full = await compositeCut(c, 0, bg);
  const r = camAt(c, k);
  const out = document.createElement('canvas');
  out.width = c.w;
  out.height = c.h;
  const g = out.getContext('2d')!;
  g.fillStyle = '#fff';
  g.fillRect(0, 0, c.w, c.h);
  g.drawImage(full, r.x, r.y, r.w, r.h, 0, 0, c.w, c.h);
  return out;
}

const csvCell = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;

/** AI 영상용 컷 묶음: 컷마다 시작(·끝) 그림 PNG + 프롬프트 초안 txt·csv */
export async function exportAiPack(p: Project, cuts: Cut[], fps: number, progress: (i: number) => void, bg: Bg = 'base'): Promise<File[]> {
  const name = baseName(p);
  const out: File[] = [];
  const txt: string[] = [`[${name}] AI 영상용 컷 묶음 (${cuts.length}컷, ${fps}fps)`, '프롬프트는 초안입니다. 동작·메모(한국어)는 영어로 다듬어 붙이세요.', ''];
  const rows = [['순번', '샷', '시작 그림', '끝 그림', '길이(초)', '프레임 수', '카메라(EN)', '카메라', '프롬프트 초안(EN)', '대사', '동작·메모', '캐릭터 기준 그림'].map(csvCell).join(',')];
  // 캐릭터 기준 그림: 한 번씩만 담고, 대사·메모에 이름이 나오는 컷에 적는다
  const chars = (p.chars || []).map((x) => ({ ...x, file: `${name}_캐릭터_${x.name.replace(/[\\/:*?"<>|]/g, '_')}.${(x.blob.type.split('/')[1] || 'png').replace('jpeg', 'jpg')}` }));
  for (const x of chars) out.push(new File([x.blob], x.file, { type: x.blob.type || 'image/png' }));
  if (chars.length) txt.splice(2, 0, `캐릭터 기준 그림: ${chars.map((x) => `${x.name} = ${x.file}`).join(', ')}`, '');
  for (let i = 0; i < cuts.length; i++) {
    progress(i);
    const c = cuts[i];
    const tag = c.tag || c.no;
    const moving = !!c.cam && c.cam.move !== 'fix';
    const a = moving ? await camCrop(c, 0, bg) : c.cam ? await camCrop(c, 0, bg) : await compositeCut(c, 0, bg);
    const fa = `${name}_${tag}${moving ? '_시작' : ''}.png`;
    out.push(new File([await canvasToBlob(a)], fa, { type: 'image/png' }));
    let fb = '';
    if (moving) {
      fb = `${name}_${tag}_끝.png`;
      out.push(new File([await canvasToBlob(await camCrop(c, 1, bg))], fb, { type: 'image/png' }));
    }
    const dur = Math.round(c.duration * 100) / 100;
    const cam = camEnglish(c);
    const memo = c.memo.split('\n').filter((l) => l.trim() && !/^\[R\d+\]/.test(l)).join(' / ');
    const hay = `${c.dialogue}
${c.memo}`.toLowerCase();
    const who = chars.filter((x) => x.name.trim() && hay.includes(x.name.trim().toLowerCase()));
    const prompt = `2D hand-drawn picture-book animation for young children. Keep the characters, colors and composition of the input image. ${cam[0].toUpperCase() + cam.slice(1)}.${moving ? ' End on the end frame.' : ''} About ${dur} seconds.${who.length ? ` Keep the character design consistent with the reference image${who.length > 1 ? 's' : ''} (${who.map((x) => x.file).join(', ')}).` : ''}`;
    txt.push(`■ ${tag}  (${dur}초 · ${Math.round(c.duration * fps)}f)`);
    txt.push(`시작 그림: ${fa}`);
    if (fb) txt.push(`끝 그림: ${fb}`);
    txt.push(`카메라: ${c.cam ? camMoveShort(c.cam.move) || '직접' : '고정'} / ${cam}`);
    if (transText(c)) txt.push(`전환: ${transText(c)}`);
    txt.push(`prompt: ${prompt}`);
    if (who.length) txt.push(`캐릭터 기준 그림: ${who.map((x) => x.file).join(', ')}`);
    if (memo) txt.push(`동작·메모: ${memo}`);
    if (c.dialogue.trim()) txt.push(`대사: ${c.dialogue.trim().replace(/\n/g, ' / ')}`);
    txt.push('');
    rows.push([i + 1, tag, fa, fb, dur.toFixed(2), Math.round(c.duration * fps), cam, c.cam ? CAM_MOVES[c.cam.move || 'custom'] : '고정', prompt, c.dialogue.trim(), memo, who.map((x) => x.file).join(' ')].map(csvCell).join(','));
  }
  out.push(new File([txt.join('\r\n')], `${name}_AI프롬프트.txt`, { type: 'text/plain' }));
  out.push(new File(['﻿' + rows.join('\r\n') + '\r\n'], `${name}_AI프롬프트.csv`, { type: 'text/csv' }));
  return out;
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
