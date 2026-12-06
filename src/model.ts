// 프로젝트 데이터 구조

export interface TextItem {
  id: string;
  x: number; // 컷 좌표(px), 글자 왼쪽 위
  y: number;
  text: string;
  size: number; // px
  color: string;
}

interface LayerBase {
  id: string;
  name: string;
  visible: boolean;
  opacity: number; // 0..1
}

export interface DrawLayer extends LayerBase {
  kind: 'draw';
  blob: Blob | null; // 저장된 PNG (비어 있으면 null)
  canvas: HTMLCanvasElement | null; // 편집 중일 때만 메모리에 올림
  rev: number; // canvas가 바뀔 때마다 +1
  savedRev: number; // blob에 반영된 rev
}

export interface TextLayer extends LayerBase {
  kind: 'text';
  items: TextItem[];
}

export interface ImageLayer extends LayerBase {
  kind: 'image';
  blob: Blob;
  x: number; // 왼쪽 위 (회전 전)
  y: number;
  w: number;
  h: number;
  rot: number; // 라디안, 가운데 기준
}

export type Layer = DrawLayer | TextLayer | ImageLayer;

export interface Cut {
  id: string;
  no: string; // 예: C001
  w: number;
  h: number;
  base: Blob | null; // 편집할 원본 그림
  baseName: string;
  ref: Blob | null; // 비교용 그림
  refName: string;
  sound: Blob | null; // 이 컷에서 나올 소리 (대사·효과음·음악)
  soundName: string;
  thumb: Blob | null;
  thumbUrl: string;
  baseVisible: boolean;
  layers: Layer[];
  activeLayerId: string;
  memo: string;
  persp: Persp | null; // 이 컷의 투시 소실점 (컷마다 따로 기억)
  dialogue: string;
  duration: number;
  modified: boolean;
}

/** 투시: n점 투시, 소실점 위치(컷 좌표) */
export interface Persp { n: 1 | 2 | 3; vps: { x: number; y: number }[] }

export interface Project {
  name: string; // 파일 이름 앞부분, 예: ABC_EP01_STB
  version: number; // Vxx
  cuts: Cut[];
  currentCutId: string;
  fps: number; // 초당 프레임 (기본 24)
}

export const uid = (): string =>
  Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

export const pad = (n: number, w: number): string => String(n).padStart(w, '0');

export const verTag = (v: number): string => 'V' + pad(v, 2);

export function newDrawLayer(name = '그림 1'): DrawLayer {
  return { id: uid(), kind: 'draw', name, visible: true, opacity: 1, blob: null, canvas: null, rev: 0, savedRev: 0 };
}

export function newImageLayer(blob: Blob, x: number, y: number, w: number, h: number, name = '이미지'): ImageLayer {
  return { id: uid(), kind: 'image', name, visible: true, opacity: 1, blob, x, y, w, h, rot: 0 };
}

export function newTextLayer(name = '글자 1'): TextLayer {
  return { id: uid(), kind: 'text', name, visible: true, opacity: 1, items: [] };
}

export function newCut(no: string, w = 1920, h = 1080): Cut {
  const text = newTextLayer('글자');
  const draw = newDrawLayer('그림');
  return {
    id: uid(), no, w, h,
    base: null, baseName: '', ref: null, refName: '', sound: null, soundName: '', thumb: null, thumbUrl: '',
    baseVisible: true,
    layers: [draw, text], // 배열 뒤쪽이 위
    activeLayerId: draw.id,
    memo: '', dialogue: '', duration: 3, modified: false, persp: null,
  };
}

export function newProject(): Project {
  return { name: 'CONTI_STB', version: 1, cuts: [], currentCutId: '', fps: 24 };
}

/** 빈 장면: 하얀 컷 n개로 시작 */
export function newBlankProject(name: string, w: number, h: number, n = 1): Project {
  const p = newProject();
  p.name = name || 'CONTI_STB';
  for (let i = 1; i <= n; i++) p.cuts.push(newCut('C' + pad(i, 3), w, h));
  p.currentCutId = p.cuts[0]?.id || '';
  return p;
}

/** 컷 번호를 정렬용 숫자로 */
export function cutOrder(no: string): number {
  const m = no.match(/(\d+)/);
  return m ? parseInt(m[1], 10) : 99999;
}

export function nextCutNo(p: Project): string {
  let max = 0;
  for (const c of p.cuts) max = Math.max(max, cutOrder(c.no) === 99999 ? 0 : cutOrder(c.no));
  return 'C' + pad(max + 1, 3);
}
