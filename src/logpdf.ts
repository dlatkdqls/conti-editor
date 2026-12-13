// 수정 기록 PDF (A4 가로 표) — 제출·인쇄용. 글자는 그림으로 그려 넣는다 (한글 글꼴 걱정 없음)
import { buildPdf, type PdfPage } from './pdf';
import { FONT, wrapLines } from './render';
import type { LogEntry } from './editlog';

const A4 = { ptW: 842, ptH: 595, pxW: 1754, pxH: 1240 };
const kst = (iso: string) => {
  const d = new Date(iso);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
};

export async function logPdf(projectName: string, log: LogEntry[]): Promise<File> {
  const m = 48, fs = 15, lh = 20, pad = 6, maxLines = 10;
  const cols = [
    { t: '#', w: 46 }, { t: '시각', w: 200 }, { t: '기기', w: 52 }, { t: '어디', w: 250 },
    { t: '지운 글', w: 380 }, { t: '넣은 글', w: 380 }, { t: '그 밖', w: 220 }, { t: '해시(앞 12자)', w: 130 },
  ];
  const tw = A4.pxW - m * 2;
  const k = tw / cols.reduce((a, c) => a + c.w, 0);
  const xs: number[] = [];
  cols.reduce((x, c) => { xs.push(x); return x + c.w * k; }, m);
  const meas = document.createElement('canvas').getContext('2d')!;
  meas.font = `${fs}px ${FONT}`;
  const lastHash = log[log.length - 1]?.h || '';
  // 줄마다 칸 글을 미리 줄바꿈
  const rows = log.map((e, i) => {
    const other = [e.color ? '글자 색 바꿈' : '', e.note || '', e.cuts?.length ? `연동 컷: ${e.cuts.join(', ')}` : ''].filter(Boolean).join(' · ');
    const when = e.t0 && e.t0 !== e.t ? `${kst(e.t0)}\n~ ${kst(e.t).slice(11)}` : kst(e.t);
    const cells = [String(i + 1), when, e.dev || '', e.where, e.del || '', e.ins || '', other, (e.h || '').slice(0, 12)];
    const lines = cells.map((s, ci) => {
      let ls = wrapLines(meas, s.replace(/\t/g, ' '), cols[ci].w * k - pad * 2);
      if (ls.length > maxLines) { const more = s.length; ls = ls.slice(0, maxLines - 1).concat([`… (전체 ${more}자, .md 기록에 전부 있음)`]); }
      return ls;
    });
    return { lines, h: Math.max(...lines.map((l) => l.length)) * lh + pad * 2 };
  });
  const headTop = m + 118, colH = 30, bottom = A4.pxH - m - 30;
  // 쪽 나누기
  const pagesRows: (typeof rows)[] = [[]];
  let y = headTop + colH;
  for (const r of rows) {
    if (y + r.h > bottom && pagesRows[pagesRows.length - 1].length) { pagesRows.push([]); y = headTop + colH; }
    pagesRows[pagesRows.length - 1].push(r);
    y += r.h;
  }
  const exported = kst(new Date().toISOString());
  const pages: PdfPage[] = [];
  for (let pi = 0; pi < pagesRows.length; pi++) {
    const c = document.createElement('canvas');
    c.width = A4.pxW; c.height = A4.pxH;
    const g = c.getContext('2d')!;
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.textBaseline = 'top';
    g.fillStyle = '#111'; g.font = `bold 28px ${FONT}`;
    g.fillText(`${projectName} 수정 기록`, m, m);
    g.font = `16px ${FONT}`; g.fillStyle = '#444';
    g.fillText(`내보낸 시각 ${exported} (이 기기 시간) · 기록 ${log.length}건 · 처음 ${log[0] ? kst(log[0].t0 || log[0].t) : '-'} · 마지막 ${log.length ? kst(log[log.length - 1].t) : '-'}`, m, m + 42);
    g.fillText('콘티 편집기(스툴) 안에서 사람이 직접 입력·수정한 내용을 고칠 때마다 자동으로 남긴 기록입니다. 기록은 덧붙이기만 하며, 각 줄 해시는 앞 줄 해시와 이어집니다(SHA-256).', m, m + 66);
    g.fillText(`마지막 해시(전체 기록 확인용): ${lastHash}`, m, m + 90);
    // 머리줄
    g.fillStyle = '#eef1f6'; g.fillRect(m, headTop, tw, colH);
    g.fillStyle = '#222'; g.font = `bold ${fs}px ${FONT}`;
    cols.forEach((col, i) => g.fillText(col.t, xs[i] + pad, headTop + 7));
    g.font = `${fs}px ${FONT}`;
    let yy = headTop + colH;
    pagesRows[pi].forEach((r, ri) => {
      if (ri % 2) { g.fillStyle = '#fafafa'; g.fillRect(m, yy, tw, r.h); }
      g.fillStyle = '#111';
      r.lines.forEach((ls, ci) => {
        g.fillStyle = ci === 4 ? '#b3261e' : ci === 5 ? '#1b5e20' : '#111';
        ls.forEach((t, li) => g.fillText(t, xs[ci] + pad, yy + pad + li * lh));
      });
      g.strokeStyle = '#ddd'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(m, yy + r.h); g.lineTo(m + tw, yy + r.h); g.stroke();
      yy += r.h;
    });
    g.strokeStyle = '#bbb';
    g.strokeRect(m, headTop, tw, yy - headTop);
    for (let i = 1; i < xs.length; i++) { g.beginPath(); g.moveTo(xs[i], headTop); g.lineTo(xs[i], yy); g.stroke(); }
    g.fillStyle = '#888'; g.font = `14px ${FONT}`;
    const pn = `${pi + 1} / ${pagesRows.length}`;
    g.fillText(pn, A4.pxW - m - g.measureText(pn).width, A4.pxH - m - 10);
    const blob: Blob = await new Promise((res) => c.toBlob((b) => res(b!), 'image/jpeg', 0.92));
    pages.push({ jpeg: new Uint8Array(await blob.arrayBuffer()), pxW: c.width, pxH: c.height, ptW: A4.ptW, ptH: A4.ptH });
  }
  const name = `${projectName}_수정기록_${new Date().toISOString().slice(0, 10)}.pdf`;
  return new File([buildPdf(pages, 'editlog')], name, { type: 'application/pdf' });
}
