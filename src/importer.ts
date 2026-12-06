// 파일 이름에서 컷 번호와 버전을 읽어, 컷마다 가장 높은 버전 하나만 고른다
import { pad } from './model';

export interface ImportItem {
  file: File;
  no: string | null; // C001, 못 읽으면 null
  ver: number;
}

const IMG = /\.(png|jpe?g|webp)$/i;

export function parseName(name: string): { no: string | null; ver: number } | null {
  if (!IMG.test(name)) return null;
  if (/COMPARE/i.test(name)) return null; // 비교표는 건너뜀
  let m = name.match(/_V(\d+)_C(\d+)\.\w+$/i); // ABC_EP01_LAY_V02_C001.png
  if (m) return { no: 'C' + pad(+m[2], 3), ver: +m[1] };
  m = name.match(/^v(\d+)_(\d+)\.\w+$/i); // v7_001.jpg
  if (m) return { no: 'C' + pad(+m[2], 3), ver: +m[1] };
  m = name.match(/(?:^|[^A-Za-z])C(\d{2,4})(?!\d)/i); // ..._C012...
  if (m) {
    const v = name.match(/_V(\d+)/i);
    return { no: 'C' + pad(+m[1], 3), ver: v ? +v[1] : 0 };
  }
  return { no: null, ver: 0 };
}

export function pickLatest(files: File[]): { items: ImportItem[]; skipped: string[] } {
  const best = new Map<string, ImportItem>();
  const loose: ImportItem[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    const p = parseName(f.name);
    if (!p) { skipped.push(f.name); continue; }
    if (!p.no) { loose.push({ file: f, no: null, ver: 0 }); continue; }
    const cur = best.get(p.no);
    if (!cur || p.ver > cur.ver || (p.ver === cur.ver && f.name > cur.file.name)) {
      if (cur) skipped.push(cur.file.name);
      best.set(p.no, { file: f, no: p.no, ver: p.ver });
    } else skipped.push(f.name);
  }
  const items = [...best.values()].sort((a, b) => a.no!.localeCompare(b.no!));
  loose.sort((a, b) => a.file.name.localeCompare(b.file.name, 'ko', { numeric: true }));
  return { items: [...items, ...loose], skipped };
}

/** 파일 이름에서 프로젝트 이름(예: ABC_EP01_STB)을 추정 */
export function guessProjectName(files: File[]): string | null {
  for (const f of files) {
    const m = f.name.match(/^([A-Z0-9]+_EP\d+)_/i);
    if (m) return m[1].toUpperCase() + '_STB';
  }
  return null;
}

export function loadImage(blob: Blob): Promise<ImageBitmap> {
  return createImageBitmap(blob);
}
