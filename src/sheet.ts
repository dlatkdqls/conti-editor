// 콘티 시트 한 쪽에서 컷 칸(네모)을 찾는다. 좌표는 모두 쪽 비율(0~1), 왼쪽 위 기준
export interface Box { x: number; y: number; w: number; h: number }

/**
 * 칸 찾기
 * 1) 테두리 선(어두운 선으로 이어진 덩어리)이 네 변을 모두 두른 것을 칸으로 본다.
 *    표처럼 선을 함께 쓰는 칸은 덩어리 안을 가로지르는 선으로 다시 나눈다.
 * 2) 테두리가 없으면 흰 여백으로 나눈다 (XY 자르기).
 */
export function detectBoxes(cv: HTMLCanvasElement): Box[] {
  const W = cv.width, H = cv.height;
  const d = cv.getContext('2d', { willReadFrequently: true })!.getImageData(0, 0, W, H).data;
  const lum = new Uint8Array(W * H);
  for (let i = 0, j = 0; i < lum.length; i++, j += 4) lum[i] = (d[j] * 299 + d[j + 1] * 587 + d[j + 2] * 114) / 1000;
  let boxes = frameBoxes(lum, W, H);
  if (!boxes.length) boxes = gutterBoxes(lum, W, H);
  return readingOrder(boxes.map((b) => ({ x: b.x / W, y: b.y / H, w: b.w / W, h: b.h / H })));
}

interface PxBox { x: number; y: number; w: number; h: number; solid?: boolean }

function frameBoxes(lum: Uint8Array, W: number, H: number): PxBox[] {
  const dark = (i: number) => lum[i] < 200;
  const lab = new Int32Array(W * H);
  const comps: { id: number; x0: number; y0: number; x1: number; y1: number }[] = [];
  const stack = new Int32Array(W * H);
  let id = 0;
  for (let s = 0; s < W * H; s++) {
    if (lab[s] || !dark(s)) continue;
    id++;
    let sp = 0, x0 = W, y0 = H, x1 = 0, y1 = 0;
    stack[sp++] = s;
    lab[s] = id;
    while (sp) {
      const p = stack[--sp];
      const x = p % W, y = (p - x) / W;
      if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && !lab[p - 1] && dark(p - 1)) { lab[p - 1] = id; stack[sp++] = p - 1; }
      if (x < W - 1 && !lab[p + 1] && dark(p + 1)) { lab[p + 1] = id; stack[sp++] = p + 1; }
      if (y > 0 && !lab[p - W] && dark(p - W)) { lab[p - W] = id; stack[sp++] = p - W; }
      if (y < H - 1 && !lab[p + W] && dark(p + W)) { lab[p + W] = id; stack[sp++] = p + W; }
    }
    if (x1 - x0 >= W * 0.08 && y1 - y0 >= H * 0.06) comps.push({ id, x0, y0, x1, y1 });
  }
  const on = (cid: number, x: number, y: number) => x >= 0 && y >= 0 && x < W && y < H && lab[y * W + x] === cid;
  // 가로줄 y에서 [a,b] 사이를 덩어리 cid가 얼마나 덮는지 (위아래 2px 안)
  const rowCover = (cid: number, y: number, a: number, b: number) => {
    let n = 0;
    for (let x = a; x <= b; x++) if (on(cid, x, y) || on(cid, x, y - 1) || on(cid, x, y + 1) || on(cid, x, y - 2) || on(cid, x, y + 2)) n++;
    return n / (b - a + 1);
  };
  const colCover = (cid: number, x: number, a: number, b: number) => {
    let n = 0;
    for (let y = a; y <= b; y++) if (on(cid, x, y) || on(cid, x - 1, y) || on(cid, x + 1, y) || on(cid, x - 2, y) || on(cid, x + 2, y)) n++;
    return n / (b - a + 1);
  };
  const out: PxBox[] = [];
  for (const c of comps) {
    const { id: cid, x0, y0, x1, y1 } = c;
    // 네 변이 모두 선이어야 칸
    if (rowCover(cid, y0 + 1, x0, x1) < 0.7 || rowCover(cid, y1 - 1, x0, x1) < 0.7 || colCover(cid, x0 + 1, y0, y1) < 0.7 || colCover(cid, x1 - 1, y0, y1) < 0.7) continue;
    // 속이 꽉 찬 덩어리(칠한 도형·그림)는 테두리 칸이 아니다 — 다른 칸 안에 있으면 버린다
    let fill = 0, area = 0;
    for (let y = y0 + 6; y <= y1 - 6; y += 2) for (let x = x0 + 6; x <= x1 - 6; x += 2) { area++; if (lab[y * W + x] === cid) fill++; }
    if (area && fill / area > 0.5) { out.push({ x: x0, y: y0, w: x1 - x0, h: y1 - y0, solid: true }); continue; }
    // 안을 끝까지 가로지르는 선으로 나눈다 (표)
    const lines = (n0: number, n1: number, cover: (v: number) => number) => {
      const ls: number[] = [n0];
      let run: number[] = [];
      for (let v = n0 + 4; v <= n1 - 4; v++) {
        if (cover(v) >= 0.85) run.push(v);
        else if (run.length) { ls.push(Math.round((run[0] + run[run.length - 1]) / 2)); run = []; }
      }
      if (run.length) ls.push(Math.round((run[0] + run[run.length - 1]) / 2));
      ls.push(n1);
      return ls;
    };
    const ys = lines(y0, y1, (y) => rowCover(cid, y, x0, x1));
    const xs = lines(x0, x1, (x) => colCover(cid, x, y0, y1));
    for (let i = 0; i + 1 < ys.length; i++) for (let j = 0; j + 1 < xs.length; j++) {
      const b = { x: xs[j], y: ys[i], w: xs[j + 1] - xs[j], h: ys[i + 1] - ys[i] };
      if (b.w >= W * 0.06 && b.h >= H * 0.05) out.push(b);
    }
  }
  // 다른 칸을 품은 큰 칸(쪽 테두리 등)은 뺀다
  const inside = (a: PxBox, b: PxBox) => a !== b && a.x >= b.x - 2 && a.y >= b.y - 2 && a.x + a.w <= b.x + b.w + 2 && a.y + a.h <= b.y + b.h + 2;
  const hollow = out.filter((b) => !b.solid);
  // 꽉 찬 덩어리: 다른 칸 안에 있으면 그 칸의 그림일 뿐
  const kept = out.filter((b) => !b.solid || !hollow.some((a) => inside(b, a)));
  return kept.filter((b) => !kept.some((a) => !a.solid && inside(a, b) && a.w * a.h < b.w * b.h * 0.8));
}

/** 흰 여백으로 나누기: 가로·세로로 번갈아 빈 띠를 찾아 자른다 */
function gutterBoxes(lum: Uint8Array, W: number, H: number): PxBox[] {
  const ink = (x: number, y: number) => lum[y * W + x] < 235;
  const out: PxBox[] = [];
  const cut = (b: PxBox, depth: number) => {
    // 잉크가 있는 범위로 줄인다
    let x0 = b.x + b.w, x1 = b.x - 1, y0 = b.y + b.h, y1 = b.y - 1;
    for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) if (ink(x, y)) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
    if (x1 < x0) return;
    const t = { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
    if (depth > 6) { out.push(t); return; }
    const split = (horiz: boolean): boolean => {
      const n = horiz ? t.h : t.w, m = horiz ? t.w : t.h, gapMin = Math.max(3, Math.round((horiz ? H : W) * 0.012));
      const empty = new Uint8Array(n);
      for (let i = 0; i < n; i++) {
        let e = 1;
        for (let k = 0; k < m && e; k++) if (horiz ? ink(t.x + k, t.y + i) : ink(t.x + i, t.y + k)) e = 0;
        empty[i] = e;
      }
      const cuts: number[] = [0];
      for (let i = 0; i < n;) {
        if (!empty[i]) { i++; continue; }
        let j = i;
        while (j < n && empty[j]) j++;
        if (j - i >= gapMin) cuts.push(i, j);
        i = j;
      }
      cuts.push(n);
      if (cuts.length <= 2) return false;
      for (let k = 0; k + 1 < cuts.length; k += 2) {
        const a = cuts[k], z = cuts[k + 1];
        if (z - a < 2) continue;
        cut(horiz ? { x: t.x, y: t.y + a, w: t.w, h: z - a } : { x: t.x + a, y: t.y, w: z - a, h: t.h }, depth + 1);
      }
      return true;
    };
    if (!split(true) && !split(false)) out.push(t);
  };
  cut({ x: 0, y: 0, w: W, h: H }, 0);
  return out.filter((b) => b.w >= W * 0.1 && b.h >= H * 0.07);
}

/** 읽는 차례: 위에서 아래 줄, 줄 안에서는 왼쪽부터 */
export function readingOrder(bs: Box[]): Box[] {
  const s = bs.slice().sort((a, b) => a.y + a.h / 2 - (b.y + b.h / 2));
  const rows: Box[][] = [];
  for (const b of s) {
    const r = rows[rows.length - 1];
    const cy = b.y + b.h / 2;
    if (r && Math.abs(cy - (r[0].y + r[0].h / 2)) < Math.min(b.h, r[0].h) * 0.5) r.push(b);
    else rows.push([b]);
  }
  return rows.flatMap((r) => r.sort((a, b) => a.x - b.x));
}

/** 격자로 나누기: rows×cols, 바깥 여백 m(쪽 비율), 칸 사이 m/2 */
export function gridBoxes(rows: number, cols: number, m: number): Box[] {
  const g = m / 2;
  const w = (1 - 2 * m - g * (cols - 1)) / cols, h = (1 - 2 * m - g * (rows - 1)) / rows;
  const out: Box[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) out.push({ x: m + c * (w + g), y: m + r * (h + g), w, h });
  return out;
}

/** 기본으로 넣을 칸: 넓이가 가장 큰 칸의 60% 이상 (그림 칸만, 글 칸은 뺀다) */
export function defaultOn(bs: Box[], pageAspect: number): boolean[] {
  if (!bs.length) return [];
  const area = bs.map((b) => b.w * b.h * pageAspect);
  const max = Math.max(...area);
  return area.map((a) => a >= max * 0.6);
}
