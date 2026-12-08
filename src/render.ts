// 컷 합성(원본 + 레이어 + 글자)과 글자 그리기
import { camAt, camMoveShort, conPose, transText, type Cut, type ImageLayer, type TextItem } from './model';

export const FONT = '"Malgun Gothic", "Noto Sans KR", "Noto Sans CJK KR", sans-serif';

/* ---- 그림 해독 캐시 (최근 것만 유지해서 탭 메모리를 아낀다) ---- */
const cache = new Map<Blob, Promise<ImageBitmap>>();
const LIMIT = 16;
export function bitmap(b: Blob): Promise<ImageBitmap> {
  let p = cache.get(b);
  if (p) { cache.delete(b); cache.set(b, p); return p; }
  p = createImageBitmap(b);
  cache.set(b, p);
  while (cache.size > LIMIT) cache.delete(cache.keys().next().value as Blob);
  return p;
}

export function drawImageLayer(ctx: CanvasRenderingContext2D, l: ImageLayer, b: CanvasImageSource): void {
  ctx.save();
  ctx.translate(l.x + l.w / 2, l.y + l.h / 2);
  ctx.rotate(l.rot);
  ctx.drawImage(b, -l.w / 2, -l.h / 2, l.w, l.h);
  ctx.restore();
}

/* ---- 글자 ---- */
export function textFont(size: number): string {
  return `bold ${size}px ${FONT}`;
}

export function textBox(ctx: CanvasRenderingContext2D, t: TextItem): { x: number; y: number; w: number; h: number } {
  ctx.font = textFont(t.size);
  const lines = (t.text || ' ').split('\n');
  let w = 0;
  for (const l of lines) w = Math.max(w, ctx.measureText(l || ' ').width);
  return { x: t.x, y: t.y, w, h: lines.length * t.size * 1.25 };
}

export function drawText(ctx: CanvasRenderingContext2D, t: TextItem): void {
  ctx.font = textFont(t.size);
  ctx.textBaseline = 'top';
  ctx.lineJoin = 'round';
  const lines = t.text.split('\n');
  const lh = t.size * 1.25;
  // 그림 위에서도 잘 보이도록 흰 테두리
  ctx.strokeStyle = 'rgba(255,255,255,0.9)';
  ctx.lineWidth = Math.max(2, t.size * 0.14);
  lines.forEach((l, i) => ctx.strokeText(l, t.x, t.y + i * lh + t.size * 0.1));
  ctx.fillStyle = t.color;
  lines.forEach((l, i) => ctx.fillText(l, t.x, t.y + i * lh + t.size * 0.1));
}

/** 글자를 maxW 폭에 맞춰 줄바꿈 (한글은 글자 단위) */
export function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxW: number): string[] {
  const out: string[] = [];
  for (const para of text.split('\n')) {
    let line = '';
    for (const ch of [...para]) {
      if (ctx.measureText(line + ch).width > maxW && line) {
        // 가능하면 띄어쓰기에서 끊는다
        const sp = line.lastIndexOf(' ');
        if (sp > line.length * 0.5) { out.push(line.slice(0, sp)); line = line.slice(sp + 1) + ch; }
        else { out.push(line); line = ch; }
      } else line += ch;
    }
    out.push(line);
  }
  return out;
}

/* ---- 컷 합성 ---- */
/** 배경: base = 콘티 그림, ref = 3D 이미지(없으면 콘티) */
export type Bg = 'base' | 'ref';

/** time(컷 안 초)을 주면 오브젝트 키대로 움직인 모습 */
export async function drawCut(ctx: CanvasRenderingContext2D, cut: Cut, bg: Bg = 'base', time?: number): Promise<void> {
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, cut.w, cut.h);
  if (bg === 'ref' && cut.ref) {
    const b = await bitmap(cut.ref);
    const s = Math.min(cut.w / b.width, cut.h / b.height);
    const w = b.width * s, h = b.height * s;
    ctx.drawImage(b, (cut.w - w) / 2, (cut.h - h) / 2, w, h);
  } else if (cut.base && cut.baseVisible) ctx.drawImage(await bitmap(cut.base), 0, 0, cut.w, cut.h);
  for (const l of cut.layers) {
    if (!l.visible || (l.kind === 'image' && l.note)) continue;
    ctx.save();
    ctx.globalAlpha = l.opacity;
    if (l.kind === 'draw') {
      if (l.canvas) ctx.drawImage(l.canvas, 0, 0);
      else if (l.blob) ctx.drawImage(await bitmap(l.blob), 0, 0);
    } else if (l.kind === 'image') {
      if (l.con || (time !== undefined && l.keys?.length)) {
        const p = conPose(cut, l, time);
        ctx.globalAlpha = Math.max(0, Math.min(1, p.op));
        drawImageLayer(ctx, { ...l, ...p }, await bitmap(l.blob));
      } else drawImageLayer(ctx, l, await bitmap(l.blob));
    } else {
      for (const t of l.items) drawText(ctx, t);
    }
    ctx.restore();
  }
}

export async function compositeCut(cut: Cut, maxW = 0, bg: Bg = 'base', time?: number): Promise<HTMLCanvasElement> {
  const s = maxW && cut.w > maxW ? maxW / cut.w : 1;
  const c = document.createElement('canvas');
  c.width = Math.round(cut.w * s);
  c.height = Math.round(cut.h * s);
  const ctx = c.getContext('2d')!;
  ctx.scale(s, s);
  await drawCut(ctx, cut, bg, time);
  return c;
}

/** 시트용: 카메라 시작(초록)·끝(빨강) 프레임과 화살표를 컷 그림 위에 (s = 컷 좌표 → 그림 배율) */
export function drawCamOverlay(ctx: CanvasRenderingContext2D, cut: Cut, s: number): void {
  if (!cut.cam) return;
  const A = camAt(cut, 0), B = camAt(cut, 1);
  const lw = Math.max(2, cut.w * s * 0.004);
  ctx.save();
  ctx.scale(s, s);
  ctx.lineWidth = lw / s;
  for (const [r, col] of [[A, '#2e9d4a'], [B, '#e53935']] as const) { ctx.strokeStyle = col; ctx.strokeRect(r.x, r.y, r.w, r.h); }
  const ax = A.x + A.w / 2, ay = A.y + A.h / 2, bx = B.x + B.w / 2, by = B.y + B.h / 2;
  const L = Math.hypot(bx - ax, by - ay);
  if (L > 2) {
    const ang = Math.atan2(by - ay, bx - ax), hs = Math.min(L * 0.4, (lw / s) * 6);
    ctx.strokeStyle = ctx.fillStyle = '#1e88e5';
    ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx - Math.cos(ang) * hs * 0.7, by - Math.sin(ang) * hs * 0.7); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(bx, by);
    ctx.lineTo(bx - Math.cos(ang - 0.45) * hs, by - Math.sin(ang - 0.45) * hs);
    ctx.lineTo(bx - Math.cos(ang + 0.45) * hs, by - Math.sin(ang + 0.45) * hs);
    ctx.closePath(); ctx.fill();
  }
  ctx.restore();
}

/** 지금 프레임 그림(카메라 움직임 반영)을 대상 캔버스에 꽉 맞춰 그린다. im = 컷 전체 합성 그림 */
export function drawCamFrame(g: CanvasRenderingContext2D, im: HTMLCanvasElement, cut: Cut, k: number, W: number, H: number): void {
  const r = camAt(cut, k);
  const s = im.width / cut.w;
  const box = Math.min(W / r.w, H / r.h);
  const dw = r.w * box, dh = r.h * box;
  g.imageSmoothingQuality = 'high';
  g.drawImage(im, r.x * s, r.y * s, r.w * s, r.h * s, (W - dw) / 2, (H - dh) / 2, dw, dh);
}

/** 그림 아래에 컷 번호·시간·대사·메모를 붙인 한 장 (AI에 보내기용) */
export async function compositeAnnotated(cut: Cut, projectLabel: string, bg: Bg = 'base'): Promise<HTMLCanvasElement> {
  const img = await compositeCut(cut, 0, bg);
  const W = img.width;
  const fs = Math.max(18, Math.round(W / 55));
  const padX = fs;
  const meas = document.createElement('canvas').getContext('2d')!;
  meas.font = `${fs}px ${FONT}`;
  const blocks: { label: string; lines: string[] }[] = [];
  const maxW = W - padX * 2 - fs * 4;
  if (cut.dialogue.trim()) blocks.push({ label: '대사', lines: wrapLines(meas, cut.dialogue.trim(), maxW) });
  if (cut.memo.trim()) blocks.push({ label: '메모', lines: wrapLines(meas, cut.memo.trim(), maxW) });
  const lh = fs * 1.45;
  const head = fs * 2.2;
  const bodyLines = blocks.reduce((n, b) => n + b.lines.length, 0);
  const footH = Math.round(head + bodyLines * lh + fs * 0.8);
  const c = document.createElement('canvas');
  c.width = W;
  c.height = img.height + footH;
  const ctx = c.getContext('2d')!;
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0);
  drawCamOverlay(ctx, cut, img.width / cut.w);
  ctx.fillStyle = '#f4f1ec';
  ctx.fillRect(0, img.height, W, footH);
  ctx.fillStyle = '#e9783c';
  ctx.fillRect(0, img.height, W, Math.max(3, fs * 0.15));
  ctx.textBaseline = 'top';
  let y = img.height + fs * 0.6;
  ctx.fillStyle = '#111';
  ctx.font = `bold ${Math.round(fs * 1.1)}px ${FONT}`;
  const extra = [cut.cam ? '🎥 ' + (camMoveShort(cut.cam.move) || '카메라 이동') : '', transText(cut)].filter(Boolean).join('  ·  ');
  ctx.fillText(`${cut.tag || cut.no}  ·  ${cut.duration}초` + (extra ? '  ·  ' + extra : ''), padX, y);
  ctx.font = `${Math.round(fs * 0.8)}px ${FONT}`;
  ctx.fillStyle = '#777';
  const lab = projectLabel;
  ctx.fillText(lab, W - padX - ctx.measureText(lab).width, y + fs * 0.2);
  y = img.height + head;
  ctx.font = `${fs}px ${FONT}`;
  for (const b of blocks) {
    b.lines.forEach((l, i) => {
      if (i === 0) {
        ctx.fillStyle = b.label === '메모' ? '#d84315' : '#1565c0';
        ctx.font = `bold ${fs}px ${FONT}`;
        ctx.fillText(b.label, padX, y);
        ctx.font = `${fs}px ${FONT}`;
      }
      ctx.fillStyle = '#111';
      ctx.fillText(l, padX + fs * 3.2, y);
      y += lh;
    });
  }
  return c;
}
