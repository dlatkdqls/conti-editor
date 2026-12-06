// 손으로 그은 획을 보고 직선·원·타원·세모·네모·다각형으로 알아본다
export interface P2 { x: number; y: number }
export interface Shape { kind: 'line' | 'circle' | 'ellipse' | 'triangle' | 'rect' | 'polygon'; pts: P2[]; name: string }

const dist = (a: P2, b: P2) => Math.hypot(a.x - b.x, a.y - b.y);

function segDist(p: P2, a: P2, b: P2): number {
  const dx = b.x - a.x, dy = b.y - a.y;
  const l2 = dx * dx + dy * dy;
  if (!l2) return dist(p, a);
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / l2));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function rdp(pts: P2[], eps: number): P2[] {
  if (pts.length < 3) return pts.slice();
  let idx = 0, md = 0;
  const a = pts[0], b = pts[pts.length - 1];
  for (let i = 1; i < pts.length - 1; i++) {
    const d = segDist(pts[i], a, b);
    if (d > md) { md = d; idx = i; }
  }
  if (md <= eps) return [a, b];
  return [...rdp(pts.slice(0, idx + 1), eps).slice(0, -1), ...rdp(pts.slice(idx), eps)];
}

/** 각도 스냅: 수평·수직·45도 근처면 맞춘다 */
function snapLine(a: P2, b: P2): P2 {
  const ang = Math.atan2(b.y - a.y, b.x - a.x);
  const step = Math.PI / 4;
  const r = Math.round(ang / step) * step;
  if (Math.abs(ang - r) > (5 * Math.PI) / 180) return b;
  const L = dist(a, b);
  return { x: a.x + Math.cos(r) * L, y: a.y + Math.sin(r) * L };
}

export function recognize(raw: P2[]): Shape | null {
  // 너무 촘촘한 점은 솎아 낸다
  const pts: P2[] = [];
  for (const p of raw) if (!pts.length || dist(p, pts[pts.length - 1]) > 1.5) pts.push(p);
  if (pts.length < 5) return null;
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, L = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); maxX = Math.max(maxX, p.x); maxY = Math.max(maxY, p.y);
    if (i) L += dist(p, pts[i - 1]);
  }
  const diag = Math.hypot(maxX - minX, maxY - minY);
  if (diag < 12) return null;
  const first = pts[0], last = pts[pts.length - 1];
  const D = dist(first, last);

  // 직선
  let dev = 0;
  for (const p of pts) dev = Math.max(dev, segDist(p, first, last));
  if (D > 0.85 * L && dev < Math.max(6, D * 0.04)) {
    return { kind: 'line', pts: [first, snapLine(first, last)], name: '직선' };
  }

  // 닫힌 모양만 다룬다
  if (D > Math.max(0.25 * diag, 24)) return null;
  const closed = [...pts, first];

  // 꼭짓점 찾기: 시작점에서 가장 먼 점으로 나눠 RDP
  let far = 0, fd = 0;
  for (let i = 0; i < pts.length; i++) { const d = dist(pts[i], first); if (d > fd) { fd = d; far = i; } }
  const eps = diag * 0.06;
  let poly = [...rdp(closed.slice(0, far + 1), eps).slice(0, -1), ...rdp(closed.slice(far), eps).slice(0, -1)];
  // 가까운 꼭짓점·거의 일직선인 꼭짓점 합치기
  let changed = true;
  while (changed && poly.length > 3) {
    changed = false;
    for (let i = 0; i < poly.length && poly.length > 3; i++) {
      const a = poly[(i - 1 + poly.length) % poly.length], b = poly[i], c = poly[(i + 1) % poly.length];
      const v1x = a.x - b.x, v1y = a.y - b.y, v2x = c.x - b.x, v2y = c.y - b.y;
      const cos = (v1x * v2x + v1y * v2y) / ((Math.hypot(v1x, v1y) * Math.hypot(v2x, v2y)) || 1);
      if (dist(a, b) < diag * 0.12 || cos < -0.94) { poly.splice(i, 1); changed = true; break; }
    }
  }
  const polyErr = () => {
    let t = 0;
    for (const p of pts) {
      let m = Infinity;
      for (let i = 0; i < poly.length; i++) m = Math.min(m, segDist(p, poly[i], poly[(i + 1) % poly.length]));
      t += m;
    }
    return t / pts.length;
  };

  if (poly.length >= 3 && poly.length <= 5 && polyErr() < diag * 0.045) {
    if (poly.length === 3) return { kind: 'triangle', pts: poly, name: '세모' };
    if (poly.length === 4) {
      // 변이 거의 수평·수직이면 반듯한 네모로
      const axis = poly.every((p, i) => {
        const q = poly[(i + 1) % 4];
        const ang = Math.abs(Math.atan2(q.y - p.y, q.x - p.x)) % (Math.PI / 2);
        return Math.min(ang, Math.PI / 2 - ang) < (10 * Math.PI) / 180;
      });
      if (axis) {
        const xs = poly.map((p) => p.x).sort((a, b) => a - b), ys = poly.map((p) => p.y).sort((a, b) => a - b);
        const x1 = (xs[0] + xs[1]) / 2, x2 = (xs[2] + xs[3]) / 2, y1 = (ys[0] + ys[1]) / 2, y2 = (ys[2] + ys[3]) / 2;
        return { kind: 'rect', pts: [{ x: x1, y: y1 }, { x: x2, y: y1 }, { x: x2, y: y2 }, { x: x1, y: y2 }], name: '네모' };
      }
      return { kind: 'rect', pts: poly, name: '네모' };
    }
    return { kind: 'polygon', pts: poly, name: '오각형' };
  }

  // 원·타원
  const cx = (minX + maxX) / 2, cy = (minY + maxY) / 2;
  const rx = (maxX - minX) / 2, ry = (maxY - minY) / 2;
  if (rx > 2 && ry > 2) {
    let e = 0;
    for (const p of pts) e += Math.abs(Math.hypot((p.x - cx) / rx, (p.y - cy) / ry) - 1);
    e /= pts.length;
    if (e < 0.12) {
      const circle = Math.max(rx, ry) / Math.min(rx, ry) < 1.18;
      const ax = circle ? (rx + ry) / 2 : rx, ay = circle ? (rx + ry) / 2 : ry;
      const out: P2[] = [];
      const n = 96;
      // 그리기 시작한 쪽에서부터 돈다
      const a0 = Math.atan2((first.y - cy) / ay, (first.x - cx) / ax);
      for (let i = 0; i < n; i++) { const a = a0 + (i / n) * Math.PI * 2; out.push({ x: cx + Math.cos(a) * ax, y: cy + Math.sin(a) * ay }); }
      return { kind: circle ? 'circle' : 'ellipse', pts: out, name: circle ? '원' : '타원' };
    }
  }
  return null;
}

/** 모양을 그릴 점 목록 (닫힌 모양은 첫 점으로 돌아온다, 점 간격 step) */
export function outline(s: Shape, step: number): P2[] {
  const v = s.kind === 'line' ? s.pts : [...s.pts, s.pts[0]];
  if (s.kind === 'circle' || s.kind === 'ellipse') return v;
  const out: P2[] = [v[0]];
  for (let i = 1; i < v.length; i++) {
    const a = v[i - 1], b = v[i];
    const n = Math.max(1, Math.ceil(dist(a, b) / step));
    for (let k = 1; k <= n; k++) out.push({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n });
  }
  return out;
}
