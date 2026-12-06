// 붓 종류: 굵기 계산과 그리는 방식
export type BrushKind = 'pen' | 'pencil' | 'brush' | 'ink' | 'fountain' | 'marker' | 'water' | 'oil';

export interface BrushDef {
  label: string;
  /** seg: 조각마다 덧그림(불투명), path: 획 전체를 매번 다시 그림(반투명이 겹쳐 진해지지 않게) */
  mode: 'seg' | 'path';
  size: number; // 처음 굵기
}

export const BRUSHES: Record<BrushKind, BrushDef> = {
  pen: { label: '✒️ 펜', mode: 'seg', size: 6 },
  pencil: { label: '✏️ 연필', mode: 'path', size: 4 },
  brush: { label: '🖌 붓', mode: 'seg', size: 16 },
  ink: { label: '🖊 잉크', mode: 'seg', size: 10 },
  fountain: { label: '🖋 만년필', mode: 'seg', size: 10 },
  marker: { label: '🖍 형광펜', mode: 'path', size: 28 },
  water: { label: '💧 수채화', mode: 'path', size: 40 },
  oil: { label: '🎨 유화', mode: 'seg', size: 24 },
};
export const BRUSH_KINDS = Object.keys(BRUSHES) as BrushKind[];

export interface Pt { x: number; y: number; w: number; p: number; d: number } // d = 획 시작부터 거리

/**
 * 한 점의 굵기. pr = 필압(0~1, 필압을 끄거나 펜이 아니면 1),
 * prev = 앞 점(방향·속도 계산용)
 */
export function brushWidth(kind: BrushKind, base: number, pr: number, x: number, y: number, prev: Pt | null): number {
  const dist = prev ? Math.hypot(x - prev.x, y - prev.y) : 0;
  switch (kind) {
    case 'pen': return base * (0.15 + 0.85 * Math.pow(pr, 0.9));
    case 'pencil': return Math.max(1, base * (0.6 + 0.4 * pr));
    case 'brush': return base * (0.05 + 0.95 * Math.pow(pr, 1.6));
    case 'ink': {
      // 빨리 그으면 가늘어진다
      const speed = Math.min(1, dist / Math.max(4, base * 2));
      const w = base * (0.1 + 0.9 * Math.pow(pr, 1.3)) * (1 - 0.55 * speed);
      return prev ? prev.w * 0.6 + w * 0.4 : w;
    }
    case 'fountain': {
      // 45도로 깎은 펜촉: 긋는 방향에 따라 굵기가 바뀐다
      if (!prev || dist < 0.5) return prev ? prev.w : base * 0.5;
      const a = Math.atan2(y - prev.y, x - prev.x);
      const w = base * (0.18 + 0.82 * Math.abs(Math.sin(a - Math.PI / 4))) * (0.6 + 0.4 * pr);
      return prev.w * 0.55 + w * 0.45;
    }
    case 'marker': return base;
    case 'water': return base * (0.5 + 0.5 * pr);
    case 'oil': return base * (0.45 + 0.55 * pr);
  }
}

/** 연필 결: 색을 입힌 작은 잡음 무늬 */
export function pencilPattern(g: CanvasRenderingContext2D, color: string): CanvasPattern | string {
  const c = document.createElement('canvas');
  c.width = c.height = 48;
  const x = c.getContext('2d')!;
  x.fillStyle = color;
  x.fillRect(0, 0, 48, 48);
  const d = x.getImageData(0, 0, 48, 48);
  for (let i = 3; i < d.data.length; i += 4) d.data[i] = Math.random() < 0.18 ? 40 : 150 + Math.random() * 105;
  x.putImageData(d, 0, 0);
  return g.createPattern(c, 'repeat') || color;
}

/** 유화 붓털: 붓털마다 색을 조금씩 밝게·어둡게 */
export function oilBristles(color: string, n = 7): string[] {
  const m = color.match(/^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
  const rgb = m ? [1, 2, 3].map((i) => parseInt(m[i], 16)) : [0, 0, 0];
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const k = (Math.random() - 0.5) * 60;
    const [r, g, b] = rgb.map((v) => Math.max(0, Math.min(255, Math.round(v + k))));
    out.push(`rgb(${r},${g},${b})`);
  }
  return out;
}
