// 손으로 그은 획을 보고 직선·원·타원·세모·네모·다각형으로 알아본다
export interface P2 { x: number; y: number }
export interface Shape { kind: 'line' | 'arc' | 'circle' | 'ellipse' | 'triangle' | 'rect' | 'polygon'; pts: P2[]; name: string }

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

  // 열린 획: 호(아크)인지 본다
  if (D > Math.max(0.25 * diag, 24)) return fitArc(pts, L);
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

/** 열린 획을 원의 일부(호)로 맞춘다. 양 끝은 그린 자리 그대로 원 위로 옮긴다 */
function fitArc(pts: P2[], L: number): Shape | null {
  // 최소제곱 원 맞추기 (Kasa): x²+y²+Dx+Ey+F=0
  let mx = 0, my = 0;
  for (const p of pts) { mx += p.x; my += p.y; }
  mx /= pts.length; my /= pts.length;
  let sxx = 0, syy = 0, sxy = 0, sxz = 0, syz = 0, sz = 0;
  const n = pts.length;
  for (const p of pts) {
    const x = p.x - mx, y = p.y - my, z = x * x + y * y;
    sxx += x * x; syy += y * y; sxy += x * y; sxz += x * z; syz += y * z; sz += z;
  }
  // 가운데를 0으로 옮겼으니 sx=sy=0 → 2x2로 풀린다
  const det = sxx * syy - sxy * sxy;
  if (Math.abs(det) < 1e-9) return null;
  const Dd = -(sxz * syy - syz * sxy) / det, Ee = -(sxx * syz - sxy * sxz) / det;
  const cx = mx - Dd / 2, cy = my - Ee / 2;
  const F = -sz / n;
  const r0 = Math.sqrt(Math.max(0, Dd * Dd / 4 + Ee * Ee / 4 - F));
  if (!isFinite(r0) || r0 < 8) return null;
  // 반지름은 실제 거리 평균으로
  let r = 0;
  for (const p of pts) r += Math.hypot(p.x - cx, p.y - cy);
  r /= pts.length;
  // 어긋남: 평균·최대
  let me = 0, xe = 0;
  for (const p of pts) { const e = Math.abs(Math.hypot(p.x - cx, p.y - cy) - r); me += e; xe = Math.max(xe, e); }
  me /= pts.length;
  if (me > Math.max(2.5, r * 0.05) || xe > Math.max(6, r * 0.14)) return null;
  // 한쪽으로만 도는지 (S자 곡선은 아니다)
  const ang: number[] = [];
  for (const p of pts) {
    let a = Math.atan2(p.y - cy, p.x - cx);
    if (ang.length) { const q = ang[ang.length - 1]; while (a - q > Math.PI) a -= 2 * Math.PI; while (a - q < -Math.PI) a += 2 * Math.PI; }
    ang.push(a);
  }
  const sweep = ang[ang.length - 1] - ang[0], dir = Math.sign(sweep);
  if (Math.abs(sweep) < (25 * Math.PI) / 180 || Math.abs(sweep) > (340 * Math.PI) / 180) return null;
  let peak = ang[0];
  for (const a of ang) { if ((a - peak) * dir > 0) peak = a; else if ((peak - a) * dir > 0.12) return null; }
  // 그린 길이와 호 길이가 비슷해야 한다
  if (Math.abs(r * Math.abs(sweep) - L) > L * 0.2) return null;
  const k = Math.max(24, Math.ceil((r * Math.abs(sweep)) / 2));
  const out: P2[] = [];
  for (let i = 0; i <= k; i++) { const a = ang[0] + (sweep * i) / k; out.push({ x: cx + Math.cos(a) * r, y: cy + Math.sin(a) * r }); }
  return { kind: 'arc', pts: out, name: '호' };
}

/** 모양을 그릴 점 목록 (닫힌 모양은 첫 점으로 돌아온다, 점 간격 step) */
export function outline(s: Shape, step: number): P2[] {
  if (s.kind === 'arc') return s.pts;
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

/**
 * 곡선 정리: 손떨림을 걷어 내고 매끈한 곡선으로 (웨이브·물결 모양은 살린다)
 * 1) 허용 오차 eps 안의 떨림을 버리며 점을 줄이고(RDP) — 물결 꼭대기·골은 남는다
 * 2) 남은 점을 지나는 매끈한 곡선(centripetal Catmull-Rom)으로 다시 잇는다
 * 양 끝은 그대로. step 간격으로 촘촘히 돌려준다
 */
export function cleanCurve(pts: P2[], eps: number, step: number, fair = 0): P2[] {
  const out = splineThrough(rdp(pts, eps), step);
  if (fair <= 0) return out;
  // 굵은 간격(eps 정도)에서 곡률을 고르게 한 뒤 다시 매끈하게 잇는다
  return fairCurve(out, step, fair);
}

/** 길이를 따라 고른 간격으로 다시 찍는다 */
function resample(pts: P2[], h: number): P2[] {
  const out: P2[] = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], L = dist(a, b);
    let t = h - carry;
    while (t <= L) { out.push({ x: a.x + ((b.x - a.x) * t) / L, y: a.y + ((b.y - a.y) * t) / L }); t += h; }
    carry = L - (t - h);
  }
  const last = pts[pts.length - 1];
  if (dist(out[out.length - 1], last) > h * 0.3) out.push(last); else out[out.length - 1] = last;
  return out;
}

/**
 * 곡률 고르게 다듬기: 길이 sigma 가우스로 부드럽게 하되, 남은 차이를 되먹여(3번) 큰 물결은
 * 거의 그대로 두고 잔굴곡만 지운다 (전달 1-(1-g)^3 — 1을 넘지 않아 부풀지 않는다). 양 끝 고정
 */
function fairCurve(pts: P2[], step: number, sigma: number): P2[] {
  const h = Math.max(step, sigma / 12);
  const P = resample(pts, h), n = P.length;
  if (n < 5) return P;
  const s = sigma / h, R = Math.ceil(s * 3);
  const ker = Array.from({ length: R + 1 }, (_, k) => Math.exp((-k * k) / (2 * s * s)));
  // 양 끝 바깥은 끝점을 중심으로 뒤집어 이어 붙인다 (끝 방향 유지)
  const at = (A: P2[], i: number): P2 => {
    if (i < 0) { const q = A[Math.min(n - 1, -i)]; return { x: 2 * A[0].x - q.x, y: 2 * A[0].y - q.y }; }
    if (i >= n) { const q = A[Math.max(0, 2 * (n - 1) - i)]; return { x: 2 * A[n - 1].x - q.x, y: 2 * A[n - 1].y - q.y }; }
    return A[i];
  };
  const blur = (A: P2[]): P2[] => A.map((_, i) => {
    let x = 0, y = 0, w = 0;
    for (let k = -R; k <= R; k++) { const q = at(A, i + k), c = ker[Math.abs(k)]; x += q.x * c; y += q.y * c; w += c; }
    return { x: x / w, y: y / w };
  });
  let X = blur(P);
  for (let t = 0; t < 2; t++) {
    const D = P.map((p, i) => ({ x: p.x - X[i].x, y: p.y - X[i].y }));
    const B = blur(D);
    X = X.map((p, i) => ({ x: p.x + B[i].x, y: p.y + B[i].y }));
  }
  X[0] = P[0];
  X[n - 1] = P[n - 1];
  return X;
}

/** 점들을 지나는 매끈한 곡선 (centripetal Catmull-Rom) */
function splineThrough(key: P2[], step: number): P2[] {
  if (key.length < 2) return key.slice();
  if (key.length === 2) {
    const [a, b] = key, n = Math.max(1, Math.ceil(dist(a, b) / step));
    return Array.from({ length: n + 1 }, (_, k) => ({ x: a.x + ((b.x - a.x) * k) / n, y: a.y + ((b.y - a.y) * k) / n }));
  }
  const P = [
    { x: 2 * key[0].x - key[1].x, y: 2 * key[0].y - key[1].y },
    ...key,
    { x: 2 * key[key.length - 1].x - key[key.length - 2].x, y: 2 * key[key.length - 1].y - key[key.length - 2].y },
  ];
  const out: P2[] = [key[0]];
  for (let i = 1; i + 2 < P.length; i++) {
    const p0 = P[i - 1], p1 = P[i], p2 = P[i + 1], p3 = P[i + 2];
    const t01 = Math.sqrt(dist(p0, p1)) || 1e-4, t12 = Math.sqrt(dist(p1, p2)) || 1e-4, t23 = Math.sqrt(dist(p2, p3)) || 1e-4;
    // 접선 (centripetal: 꼬임·튀어나옴이 적다)
    const m1x = (p1.x - p0.x) / t01 - (p2.x - p0.x) / (t01 + t12) + (p2.x - p1.x) / t12;
    const m1y = (p1.y - p0.y) / t01 - (p2.y - p0.y) / (t01 + t12) + (p2.y - p1.y) / t12;
    const m2x = (p2.x - p1.x) / t12 - (p3.x - p1.x) / (t12 + t23) + (p3.x - p2.x) / t23;
    const m2y = (p2.y - p1.y) / t12 - (p3.y - p1.y) / (t12 + t23) + (p3.y - p2.y) / t23;
    const ax = m1x * t12, ay = m1y * t12, bx = m2x * t12, by = m2y * t12;
    const n = Math.max(2, Math.ceil(dist(p1, p2) / step));
    for (let k = 1; k <= n; k++) {
      const t = k / n, t2 = t * t, t3 = t2 * t;
      const h00 = 2 * t3 - 3 * t2 + 1, h10 = t3 - 2 * t2 + t, h01 = -2 * t3 + 3 * t2, h11 = t3 - t2;
      out.push({ x: h00 * p1.x + h10 * ax + h01 * p2.x + h11 * bx, y: h00 * p1.y + h10 * ay + h01 * p2.y + h11 * by });
    }
  }
  return out;
}
