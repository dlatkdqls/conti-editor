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
  /** 리테이크 표시: 편집 화면에서만 보이고 내보내기·영상·재생에는 빠진다 */
  note?: boolean;
  /** mark = 달라진 곳만, page = 받은 칸 전체 */
  noteKind?: 'mark' | 'page';
  /** 리테이크 회차 (R1, R2 …) */
  noteR?: number;
  keys?: ObjKey[]; // 움직임 키 (컷 안 시간, 초)
  kease?: 'ease' | 'linear';
  /** 컨스트레인: 다른 오브젝트(src)의 위치·회전·크기를 따라간다 */
  con?: ObjCon;
}

/**
 * 컨스트레인 (Maya처럼 먼저 고른 것 = 기준 src).
 * p·r·s = 위치·회전·크기를 따라갈지. off = 만들 때의 간격을 유지할지.
 * lx·ly = 기준 가운데에서 이 오브젝트 가운데까지 (회전을 따라가면 기준의 회전 전 좌표, 크기를 따라가면 기준 폭에 대한 비율)
 * dr = 회전 차이, ks = 폭 비율 (이 오브젝트 폭 / 기준 폭)
 */
export interface ObjCon { src: string; p: boolean; r: boolean; s: boolean; off: boolean; lx: number; ly: number; dr: number; ks: number }

/** 오브젝트 키: 그 시점의 위치·크기·회전·투명도 */
/** ei·eo: 이즈 인/아웃 세기 0~1 (없으면 오브젝트의 기본 움직임을 따른다) */
export interface ObjKey { t: number; x: number; y: number; w: number; h: number; rot: number; op: number; ei?: number; eo?: number; yi?: number; yo?: number }
export const KEY_CH = ['x', 'y', 'w', 'h', 'rot', 'op'] as const;
/** 기본 이즈 세기: 부드럽게 = 1/3 (스무스스텝과 같다), 일정하게 = 0 */
export const easeDef = (l: { kease?: 'ease' | 'linear' }) => (l.kease === 'linear' ? 0 : 1 / 3);
/** 베지어 (0,0)-(x1,y1)-(x2,y2)-(1,1) 위에서 x → y (y1·y2 = 탄젠트 기울기) */
export function easeK(x: number, x1: number, x2: number, y1 = 0, y2 = 1): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bx = (s: number) => 3 * s * (1 - s) * (1 - s) * x1 + 3 * s * s * (1 - s) * x2 + s * s * s;
  let lo = 0, hi = 1, s = x;
  for (let i = 0; i < 30; i++) { s = (lo + hi) / 2; if (bx(s) < x) lo = s; else hi = s; }
  return 3 * s * (1 - s) * (1 - s) * y1 + 3 * s * s * (1 - s) * y2 + s * s * s;
}
/** 이즈 값 묶음으로 진행률 바꾸기: eo·yo = 앞 키 나가는 쪽, ei·yi = 뒤 키 들어오는 쪽 */
export function easeSeg(k: number, def: number, eo?: number, yo?: number, ei?: number, yi?: number): number {
  const o = Math.max(0.001, Math.min(1, eo ?? def)), i = Math.max(0.001, Math.min(1, ei ?? def));
  if ((eo ?? def) === 0 && (ei ?? def) === 0 && !yo && !yi) return k;
  return easeK(k, o, 1 - i, yo ?? 0, 1 - (yi ?? 0));
}
/** 키 a→b 사이 진행률 k(0~1)를 이즈를 넣어 바꾼다 */
export function segEase(l: ImageLayer, a: ObjKey, b: ObjKey, k: number): number {
  return easeSeg(k, easeDef(l), a.eo, a.yo, b.ei, b.yi);
}
export type ObjPose = Omit<ObjKey, 't'>;

/** 키 사이를 이어서 t초의 모습 */
export function poseAt(l: ImageLayer, t: number): ObjPose {
  const ks = l.keys || [];
  const cur: ObjPose = { x: l.x, y: l.y, w: l.w, h: l.h, rot: l.rot, op: l.opacity };
  if (!ks.length) return cur;
  const pick = (k: ObjKey): ObjPose => ({ x: k.x, y: k.y, w: k.w, h: k.h, rot: k.rot, op: k.op });
  if (t <= ks[0].t) return pick(ks[0]);
  const last = ks[ks.length - 1];
  if (t >= last.t) return pick(last);
  let i = 0;
  while (i + 1 < ks.length && ks[i + 1].t <= t) i++;
  const a = ks[i], b = ks[i + 1];
  let k = (t - a.t) / Math.max(1e-6, b.t - a.t);
  k = segEase(l, a, b, k);
  const m = (p: number, q: number) => p + (q - p) * k;
  return { x: m(a.x, b.x), y: m(a.y, b.y), w: m(a.w, b.w), h: m(a.h, b.h), rot: m(a.rot, b.rot), op: m(a.op, b.op) };
}
/** 기준(a)과 맞출 것(b)의 지금 모습으로 컨스트레인을 만든다 */
export function makeCon(src: string, a: ObjPose, b: ObjPose, o: { p: boolean; r: boolean; s: boolean; off: boolean }): ObjCon {
  const con: ObjCon = { src, p: o.p, r: o.r, s: o.s, off: o.off, lx: 0, ly: 0, dr: 0, ks: 1 };
  if (!o.off) return con;
  if (o.s) con.ks = b.w / Math.max(1e-6, a.w);
  if (o.r) con.dr = b.rot - a.rot;
  let dx = b.x + b.w / 2 - (a.x + a.w / 2), dy = b.y + b.h / 2 - (a.y + a.h / 2);
  if (o.r) { const c = Math.cos(-a.rot), s = Math.sin(-a.rot); [dx, dy] = [dx * c - dy * s, dx * s + dy * c]; }
  if (o.s) { dx /= Math.max(1e-6, a.w); dy /= Math.max(1e-6, a.w); }
  con.lx = dx; con.ly = dy;
  return con;
}
/** 컨스트레인을 적용한 모습: base = 이 오브젝트 자체 모습, a = 기준 모습. 크기는 폭을 맞추고 세로는 자기 비율 */
export function applyCon(con: ObjCon, base: ObjPose, a: ObjPose): ObjPose {
  const o: ObjPose = { ...base };
  if (con.s) { o.w = a.w * con.ks; o.h = o.w * (base.h / Math.max(1e-6, base.w)); }
  if (con.r) o.rot = a.rot + con.dr;
  let cx = base.x + base.w / 2, cy = base.y + base.h / 2;
  if (con.p) {
    let dx = con.lx, dy = con.ly;
    if (con.s) { dx *= a.w; dy *= a.w; }
    if (con.r) { const c = Math.cos(a.rot), s = Math.sin(a.rot); [dx, dy] = [dx * c - dy * s, dx * s + dy * c]; }
    cx = a.x + a.w / 2 + dx; cy = a.y + a.h / 2 + dy;
  }
  o.x = cx - o.w / 2; o.y = cy - o.h / 2;
  return o;
}
/** 이 오브젝트가 (컨스트레인을 따라) 기준으로 삼는 오브젝트들 — 돌고 도는 연결을 막는 데 쓴다 */
export function conChain(c: Cut, l: ImageLayer): ImageLayer[] {
  const out: ImageLayer[] = [];
  let cur: ImageLayer | undefined = l;
  while (cur?.con && out.length < 20) {
    const id: string = cur.con.src;
    cur = c.layers.find((x): x is ImageLayer => x.kind === 'image' && x.id === id);
    if (!cur || out.includes(cur)) break;
    out.push(cur);
  }
  return out;
}
/** 컨스트레인까지 적용한 t초의 모습 (t 없음 = 지금 값) */
export function conPose(c: Cut, l: ImageLayer, t?: number, depth = 0): ObjPose {
  const base: ObjPose = t !== undefined && l.keys?.length ? poseAt(l, t) : { x: l.x, y: l.y, w: l.w, h: l.h, rot: l.rot, op: l.opacity };
  if (!l.con || depth > 8) return base;
  const src = c.layers.find((x): x is ImageLayer => x.kind === 'image' && x.id === l.con!.src);
  if (!src || src === l) return base;
  return applyCon(l.con, base, conPose(c, src, t, depth + 1));
}
/** 키 2개 이상인 오브젝트가 있으면 컷 안에서 움직인다 */
export const isAnimated = (c: Cut): boolean => c.layers.some((l) => l.kind === 'image' && ((l.keys?.length || 0) > 1 || (!!l.con && conChain(c, l).some((x) => (x.keys?.length || 0) > 1))));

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
  /** 앞 컷 끝(첫 컷은 0초)과 이 컷 사이 빈칸(초). 그림 자유 배치를 켰을 때만. 빈칸은 검은 화면 */
  gap?: number;
  /** 자유 배치를 끈 동안 보관해 둔 빈칸 (다시 켜면 되살린다) */
  gapOff?: number;
  modified: boolean;
  cam: Cam | null; // 카메라 움직임 (시작 프레임 → 끝 프레임)
  tin: Trans | null; // 들어올 때 전환 (페이드 인·디졸브 등)
  tout: Trans | null; // 나갈 때 전환 (페이드 아웃 등)
  status: CutStatus; // 진행 상태
  /** 화면 표시용 이름 (같은 샷의 패널이면 C001-2). 저장하지 않고 그때그때 계산 */
  tag: string;
  /** 받은 리테이크 기록 (회차마다 하나) */
  retakes?: RetakeRec[];
  /** AI로 생성한 영상 판(테이크)들. 샷의 첫 패널에만 둔다 */
  takes?: Take[];
  /** 화면에 깔아 둔 판 id */
  take?: string;
  /** 이 판으로 확정했는지 */
  takeOk?: boolean;
  /** 이 샷은 영상을 다시 뽑아야 함 (리테이크 목록) */
  reroll?: boolean;
  /** 대사(d)·메모(m)에서 색을 바꾼 글자 구간 */
  tc?: { d?: ColorSpan[]; m?: ColorSpan[] };
}

/** 글자 색 구간: 글의 s번째 글자부터 e번째 앞까지 c색 */
export interface ColorSpan { s: number; e: number; c: string }
/** 프로젝트에 함께 넣는 글 문서 (대본집·가사지·메모) */
export interface TextDoc { id: string; kind: 'script' | 'lyrics' | 'note'; title: string; text: string; colors?: ColorSpan[]; /** 컷 대사·메모와 연동 (대본집·가사지) */ link?: boolean; /** 탭에서 닫음 (지운 것 아님, 📂에서 다시 열기) */ closed?: boolean }

/** 생성 영상 한 판: up = 업스케일한 파일로 바꿔 끼움 */
export interface Take { id: string; no: number; blob: Blob; name: string; date: string; dur: number; w: number; h: number; up?: boolean; src?: string; /** 별점 0~3 */ star?: number; /** 판 메모 (예: 손 깨짐) */ note?: string }
/** 캐릭터 기준 그림 (AI 영상 묶음에 함께 넣는다) */
export interface CharRef { id: string; name: string; blob: Blob }

/** 리테이크 한 회차: r = 회차, marked = 그림에 표시가 있었는지, notes = 옮긴 댓글 */
export interface RetakeRec { r: number; date: string; file: string; marked: boolean; notes: string[] }


/** 카메라 프레임: 가운데(x,y)와 폭(w), 높이는 컷 비율대로 (컷 좌표) */
export interface CamRect { x: number; y: number; w: number }
/** ta·tb: 시작·끝 키 시간(컷 안 초, 없으면 0·컷 길이). eo·yo: 시작 키에서 나가는 이즈(세기·기울기), ei·yi: 끝 키로 들어오는 이즈 */
export interface Cam { a: CamRect; b: CamRect; ease: 'linear' | 'ease'; move?: CamMove; shake?: number; ta?: number; tb?: number; eo?: number; yo?: number; ei?: number; yi?: number }
/** 카메라 시작·끝 키 시간 (초) */
export function camTimes(c: Cut): [number, number] {
  const d = Math.max(0.001, c.duration || 0);
  const cam = c.cam;
  let ta = Math.max(0, Math.min(d, cam?.ta ?? 0)), tb = Math.max(0, Math.min(d, cam?.tb ?? d));
  if (tb <= ta) tb = Math.min(d, ta + 0.001);
  if (tb <= ta) ta = Math.max(0, tb - 0.001);
  return [ta, tb];
}

/** 카메라 용어 (2D 콘티에서는 줌과 트럭, 팬과 트랙이 화면상 비슷하게 보이지만 이름으로 연출 의도를 남긴다) */
export type CamMove = 'custom' | 'fix' | 'zoomIn' | 'zoomOut' | 'truckIn' | 'truckOut' | 'panL' | 'panR' | 'tiltUp' | 'tiltDown' | 'trackL' | 'trackR' | 'boomUp' | 'boomDown';
export const CAM_MOVES: Record<CamMove, string> = {
  custom: '직접 (손으로 맞춤)', fix: '고정 (FIX)', zoomIn: '줌 인 (Zoom In)', zoomOut: '줌 아웃 (Zoom Out)',
  truckIn: '트럭 인 (Truck/Dolly In)', truckOut: '트럭 아웃 (Truck/Dolly Out)',
  panL: '팬 왼쪽 (Pan Left)', panR: '팬 오른쪽 (Pan Right)', tiltUp: '틸트 업 (Tilt Up)', tiltDown: '틸트 다운 (Tilt Down)',
  trackL: '트랙 왼쪽 (Track Left)', trackR: '트랙 오른쪽 (Track Right)', boomUp: '붐 업 (Boom/Pedestal Up)', boomDown: '붐 다운 (Boom/Pedestal Down)',
};
export const camMoveShort = (m?: CamMove): string => (m && m !== 'custom' ? CAM_MOVES[m].replace(/ \(.*\)$/, '') : '');

/** 카메라 용어로 시작·끝 프레임을 만든다. amt = 세기 (0.15 약 ~ 0.45 강) */
export function camPreset(c: Cut, move: CamMove, amt: number, ease: 'linear' | 'ease' = 'ease'): Cam {
  const W = c.w, H = c.h, cx = W / 2, cy = H / 2;
  const full = { x: cx, y: cy, w: W };
  const tight = { x: cx, y: cy, w: W * (1 - amt) };
  // 옆·위아래로 움직일 때는 프레임을 줄여서 움직일 여유를 만든다
  const fw = W * (1 - amt), fh = (fw * H) / W;
  const dx = (W - fw) / 2, dy = (H - fh) / 2;
  const at = (ox: number, oy: number) => ({ x: cx + ox, y: cy + oy, w: fw });
  const map: Record<CamMove, [CamRect, CamRect]> = {
    custom: [full, tight], fix: [full, full],
    zoomIn: [full, tight], zoomOut: [tight, full], truckIn: [full, tight], truckOut: [tight, full],
    panL: [at(dx, 0), at(-dx, 0)], panR: [at(-dx, 0), at(dx, 0)], trackL: [at(dx, 0), at(-dx, 0)], trackR: [at(-dx, 0), at(dx, 0)],
    tiltUp: [at(0, dy), at(0, -dy)], tiltDown: [at(0, -dy), at(0, dy)], boomUp: [at(0, dy), at(0, -dy)], boomDown: [at(0, -dy), at(0, dy)],
  };
  const [a, b] = map[move];
  // 트럭(달리)은 천천히 붙었다 멈추는 느낌, 줌은 렌즈라 일정하게
  const e: 'linear' | 'ease' = move === 'zoomIn' || move === 'zoomOut' ? 'linear' : ease;
  return { a: { ...a }, b: { ...b }, ease: e, move };
}

/** 전환: 페이드(검정), 화이트(흰색), 디졸브(앞 컷과 겹침, 들어올 때만) */
export type TransKind = 'fade' | 'white' | 'dissolve';
export interface Trans { k: TransKind; d: number }
export const TRANS_LABEL = { fade: '페이드', white: '화이트', dissolve: '디졸브' };
export function transText(c: Cut): string {
  const t: string[] = [];
  if (c.tin) t.push(c.tin.k === 'dissolve' ? `디졸브 인 ${c.tin.d}초` : c.tin.k === 'white' ? `화이트 인 ${c.tin.d}초` : `페이드 인 ${c.tin.d}초`);
  if (c.tout) t.push(c.tout.k === 'white' ? `화이트 아웃 ${c.tout.d}초` : `페이드 아웃 ${c.tout.d}초`);
  return t.join(' · ');
}
export type CutStatus = '' | 'draft' | 'fix' | 'ok';
export const STATUS_LABEL: Record<CutStatus, string> = { '': '미지정', draft: '초안', fix: '수정 필요', ok: '확정' };

export function defaultCam(c: Cut): Cam {
  return { a: { x: c.w / 2, y: c.h / 2, w: c.w }, b: { x: c.w / 2, y: c.h / 2, w: c.w * 0.7 }, ease: 'ease' };
}

/** k(0~1) 시점의 카메라 프레임 (컷 좌표, 왼쪽 위·폭·높이) */
export function camAt(c: Cut, k: number): { x: number; y: number; w: number; h: number } {
  if (!c.cam) return { x: 0, y: 0, w: c.w, h: c.h };
  const t = Math.max(0, Math.min(1, k));
  const [ta, tb] = camTimes(c);
  const sec = t * Math.max(0.001, c.duration || 0);
  const u = Math.max(0, Math.min(1, (sec - ta) / (tb - ta)));
  const cm = c.cam;
  const e = easeSeg(u, cm.ease === 'ease' ? 1 / 3 : 0, cm.eo, cm.yo, cm.ei, cm.yi);
  const { a, b } = c.cam;
  // 크기는 곱으로 보간해야 줌이 일정한 속도로 보인다
  const w = a.w * Math.pow(b.w / a.w, e);
  let x = a.x + (b.x - a.x) * e, y = a.y + (b.y - a.y) * e;
  const h = (w * c.h) / c.w;
  if (c.cam.shake) {
    // 핸드헬드 흔들림: 시간에 따라 조금씩 (같은 시점은 늘 같은 모양)
    const s = t * Math.max(0.1, c.duration), A = c.cam.shake * w * 0.015;
    x += A * (Math.sin(s * 13.1) + 0.5 * Math.sin(s * 29.7 + 2));
    y += A * (Math.sin(s * 11.3 + 1) + 0.5 * Math.sin(s * 23.9));
  }
  return { x: x - w / 2, y: y - h / 2, w, h };
}

/** 이어진 같은 번호 컷 = 한 샷의 패널들. 표시용 이름(tag)을 다시 매긴다 */
export function relabel(p: Project): void {
  let i = 0;
  while (i < p.cuts.length) {
    let j = i + 1;
    while (j < p.cuts.length && p.cuts[j].no === p.cuts[i].no) j++;
    for (let k = i; k < j; k++) p.cuts[k].tag = j - i > 1 ? `${p.cuts[k].no}-${k - i + 1}` : p.cuts[k].no;
    i = j;
  }
}

/** c가 들어 있는 샷의 패널들 */
export function shotOf(p: Project, c: Cut): Cut[] {
  const i = p.cuts.indexOf(c);
  if (i < 0) return [c];
  let a = i, b = i;
  while (a > 0 && p.cuts[a - 1].no === c.no) a--;
  while (b + 1 < p.cuts.length && p.cuts[b + 1].no === c.no) b++;
  return p.cuts.slice(a, b + 1);
}

/** 투시: n점 투시, 소실점 위치(컷 좌표) */
export interface Persp { n: 1 | 2 | 3; vps: { x: number; y: number }[] }

export interface Project {
  name: string; // 파일 이름 앞부분, 예: ABC_EP01_STB
  version: number; // Vxx
  cuts: Cut[];
  currentCutId: string;
  fps: number; // 초당 프레임 (기본 24)
  bgm: Blob | null; // 전체에 까는 음악
  bgmName: string;
  bgmVol: number; // 0~1
  mute: { snd: boolean; bgm: boolean; tr?: boolean[]; vtr?: boolean[] };
  tnames: Record<string, string>; // 트랙 이름 (pic, snd, bgm, a0.., v0..) // 트랙 끄기 (tr = 사운드 클립 트랙마다)
  clips: AudioClip[]; // 컷에 묶이지 않고 아무 시간에나 놓는 소리 (효과음·대사·음악 조각)
  atracks: number; // 사운드 클립 트랙 수
  vclips: VideoClip[]; // 컷 그림 위에 겹치는 동영상
  vtracks: number; // 영상 트랙 수 (번호가 클수록 위에 겹친다)
  chars?: CharRef[]; // 캐릭터 기준 그림
  /** 타임라인 전체 길이(초). 0·없음 = 자동(그림·영상·사운드 중 가장 늦게 끝나는 곳). 그림보다 짧게는 안 된다 */
  duration?: number;
  /** 인(시작점, 초). 재생·영상 내보내기는 인~아웃(duration) 구간만. 0·없음 = 처음부터 */
  inPoint?: number;
  /** 그림 자유 배치: 컷 사이에 빈칸을 둘 수 있다 (끄면 이어 붙고, 빈칸은 gapOff에 보관) */
  freePic?: boolean;
  /** 대본집·가사지 같은 글 문서 */
  docs?: TextDoc[];
  /** 수정 기록 (저작권 증빙용, 덧붙이기만) */
  log?: import('./editlog').LogEntry[];
}

/** 영상 클립: 화면 안 위치는 가운데(x,y)와 폭(w) 비율(0~1), 높이는 영상 비율대로 */
export interface VideoClip {
  id: string; blob: Blob; name: string; start: number; track: number; offset: number; len: number;
  x: number; y: number; w: number; opacity: number; audio: boolean; vol: number;
  /** 생성 영상 판을 깐 클립이면 그 샷 첫 패널 id */
  cut?: string;
}

/** 사운드 클립: start초에 시작, 파일의 offset초부터 len초만큼 */
export interface AudioClip { id: string; blob: Blob; name: string; start: number; track: number; offset: number; len: number; vol: number; /** 컷 사운드에서 떼어 낸 것 (초록으로 보인다) */ fromCut?: boolean }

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
    memo: '', dialogue: '', duration: 3, modified: false, persp: null, cam: null, tin: null, tout: null, status: '', tag: no,
  };
}

export function newProject(): Project {
  return { name: 'CONTI_STB', version: 1, cuts: [], currentCutId: '', fps: 24, bgm: null, bgmName: '', bgmVol: 0.6, mute: { snd: false, bgm: false }, clips: [], atracks: 2, vclips: [], vtracks: 1, tnames: {} };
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
