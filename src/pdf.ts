// JPEG 이미지 한 장을 한 쪽에 가득 채우는 아주 작은 PDF 작성기
// (글자는 미리 그림에 그려 넣으므로 한글 글꼴을 PDF에 넣을 필요가 없다)

export interface PdfPage {
  jpeg: Uint8Array;
  pxW: number;
  pxH: number;
  ptW: number; // 쪽 크기(pt)
  ptH: number;
  /** 이 쪽에 들어간 컷 그림 자리 (쪽 크기에 대한 비율, 왼쪽 위 기준). 리테이크 PDF를 다시 불러올 때 쓴다 */
  cuts?: PdfCutRect[];
}

export interface PdfCutRect { id: string; no: string; tag: string; x: number; y: number; w: number; h: number }
/** PDF 안에 숨겨 두는 컷 자리 정보 */
export interface ContiMap { v: 1; kind: string; bg: string; pages: PdfCutRect[][] }
export const MAP_TAG = 'CONTIMAP1:';

function b64(str: string): string {
  const u = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode(...u.subarray(i, i + 0x8000));
  return btoa(bin);
}
export function readMap(keywords: string | undefined | null): ContiMap | null {
  const i = keywords ? keywords.indexOf(MAP_TAG) : -1;
  if (i < 0) return null;
  try {
    const raw = atob(keywords!.slice(i + MAP_TAG.length).trim().split(/\s/)[0]);
    const j = JSON.parse(new TextDecoder().decode(Uint8Array.from(raw, (ch) => ch.charCodeAt(0))));
    return j && j.v === 1 && Array.isArray(j.pages) ? j : null;
  } catch { return null; }
}

export function buildPdf(pages: PdfPage[], kind = '', bg = 'base'): Blob {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let pos = 0;
  const push = (d: Uint8Array | string) => {
    const b = typeof d === 'string' ? enc.encode(d) : d;
    parts.push(b);
    pos += b.length;
  };
  const obj = (n: number) => { offsets[n] = pos; };

  push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
  const n = pages.length;
  // 1: catalog, 2: pages, 그다음 쪽마다 page/contents/image 3개
  const pageObj = (i: number) => 3 + i * 3;
  obj(1); push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');
  obj(2);
  push(`2 0 obj\n<< /Type /Pages /Count ${n} /Kids [${pages.map((_, i) => `${pageObj(i)} 0 R`).join(' ')}] >>\nendobj\n`);
  pages.forEach((p, i) => {
    const po = pageObj(i), co = po + 1, io = po + 2;
    obj(po);
    push(`${po} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${p.ptW} ${p.ptH}] /Resources << /XObject << /Im0 ${io} 0 R >> >> /Contents ${co} 0 R >>\nendobj\n`);
    const content = `q ${p.ptW} 0 0 ${p.ptH} 0 0 cm /Im0 Do Q`;
    obj(co);
    push(`${co} 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`);
    obj(io);
    push(`${io} 0 obj\n<< /Type /XObject /Subtype /Image /Width ${p.pxW} /Height ${p.pxH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${p.jpeg.length} >>\nstream\n`);
    push(p.jpeg);
    push('\nendstream\nendobj\n');
  });
  // 정보: 컷 자리를 Keywords에 숨겨 둔다 (base64라 PDF 글자로 안전)
  const info = 3 + n * 3;
  const map: ContiMap = { v: 1, kind, bg, pages: pages.map((p) => p.cuts || []) };
  obj(info);
  push(`${info} 0 obj
<< /Producer (Conti Editor) /Keywords (${MAP_TAG}${b64(JSON.stringify(map))}) >>
endobj
`);
  const total = info + 1;
  const xref = pos;
  let x = `xref\n0 ${total}\n0000000000 65535 f \n`;
  for (let i = 1; i < total; i++) x += String(offsets[i]).padStart(10, '0') + ' 00000 n \n';
  push(x);
  push(`trailer\n<< /Size ${total} /Root 1 0 R /Info ${info} 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return new Blob(parts as BlobPart[], { type: 'application/pdf' });
}
