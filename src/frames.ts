// 시간 t의 화면 한 장 그리기 (재생·타임라인 미리보기·영상이 같이 쓴다)
// 카메라 움직임, 페이드 인·아웃, 화이트 인·아웃, 디졸브를 반영한다
import { isAnimated, type Cut, type Project, type VideoClip } from './model';
import { compositeCut, drawCamFrame, type Bg } from './render';

export const durOf = (c: Cut): number => (c.duration > 0 ? c.duration : 1);

export function layoutCuts(cuts: Cut[]): { starts: number[]; total: number } {
  const starts: number[] = [];
  let acc = 0;
  // 빈칸(gap)은 그림 자유 배치를 켰을 때만 들어 있다
  for (const c of cuts) { if (c.gap && c.gap > 0) acc += c.gap; starts.push(acc); acc += durOf(c); }
  return { starts, total: acc };
}

export function idxAt(starts: number[], t: number): number {
  let lo = 0, hi = starts.length - 1;
  while (lo < hi) { const m = (lo + hi + 1) >> 1; if (starts[m] <= t) lo = m; else hi = m - 1; }
  return Math.max(0, lo);
}

/** 컷 합성 그림 캐시 (카메라가 있으면 크게) */
export class ImgCache {
  private m = new Map<Cut, { key: unknown; p: Promise<HTMLCanvasElement> }>();
  constructor(public bg: Bg = 'base', public size = 1920, private limit = 10) {}
  /** tt(컷 안 초)를 주면, 움직이는 오브젝트가 있는 컷은 그 시점 모습으로 새로 만든다 */
  get(c: Cut, tt?: number): Promise<HTMLCanvasElement> {
    if (tt !== undefined && isAnimated(c)) return compositeCut(c, c.cam ? Math.round(this.size * 1.7) : this.size, this.bg, tt);
    const key = c.thumb; // 그림이 바뀌면 썸네일도 바뀐다
    const hit = this.m.get(c);
    if (hit && hit.key === key) { this.m.delete(c); this.m.set(c, hit); return hit.p; }
    const p = compositeCut(c, c.cam ? Math.round(this.size * 1.7) : this.size, this.bg);
    this.m.set(c, { key, p });
    while (this.m.size > this.limit) this.m.delete(this.m.keys().next().value as Cut);
    return p;
  }
  clear() { this.m.clear(); }
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));

/** 이 시점에 컷 그림 말고 필요한 것 (앞 컷 디졸브, 색 덮기) */
export function transState(cuts: Cut[], i: number, tt: number): { prev: Cut | null; prevA: number; over: string; overA: number } {
  const c = cuts[i];
  const d = durOf(c);
  let prev: Cut | null = null, prevA = 0, over = '', overA = 0;
  if (c.tin && c.tin.d > 0 && tt < c.tin.d) {
    const k = clamp01(tt / c.tin.d);
    if (c.tin.k === 'dissolve') { if (i > 0 && !(c.gap && c.gap > 0)) { prev = cuts[i - 1]; prevA = 1 - k; } else { over = '#000'; overA = 1 - k; } }
    else { over = c.tin.k === 'white' ? '#fff' : '#000'; overA = 1 - k; }
  }
  if (c.tout && c.tout.d > 0 && tt > d - c.tout.d) {
    const k = clamp01((tt - (d - c.tout.d)) / c.tout.d);
    if (k > overA) { over = c.tout.k === 'white' ? '#fff' : '#000'; overA = k; }
  }
  return { prev, prevA, over, overA };
}

/** 지금 프레임이 바로 앞 프레임과 같은 그림인지 (영상에서 같은 장면은 다시 그리지 않으려고) */
export function isStatic(cuts: Cut[], i: number, tt: number, t?: number, vclips?: VideoClip[]): boolean {
  const c = cuts[i];
  if (c.cam || isAnimated(c)) return false;
  if (t !== undefined && vclips?.some((k) => t >= k.start && t < k.start + k.len)) return false;
  const s = transState(cuts, i, tt);
  return !s.prev && !s.overA;
}

/** 겹치는 동영상: 지금 시간에 맞춘 video 요소를 빌려준다 */
export class VideoPool {
  private m = new Map<string, { el: HTMLVideoElement; blob: Blob; ready: Promise<void> }>();
  private get(k: VideoClip) {
    let e = this.m.get(k.id);
    if (e && e.blob !== k.blob) { this.drop(k.id); e = undefined; }
    if (!e) {
      const el = document.createElement('video');
      el.muted = true;
      el.playsInline = true;
      el.preload = 'auto';
      el.src = URL.createObjectURL(k.blob);
      const ready = new Promise<void>((res) => {
        if (el.readyState >= 2) res();
        el.addEventListener('loadeddata', () => res(), { once: true });
        el.addEventListener('error', () => res(), { once: true });
      });
      e = { el, blob: k.blob, ready };
      this.m.set(k.id, e);
    }
    return e;
  }
  /** mode: play = 재생 중(소리 포함, 어긋날 때만 맞춤), exact = 정확히 그 프레임 (영상 만들기·끌어 보기) */
  async frame(k: VideoClip, lt: number, mode: 'play' | 'exact', sound: boolean): Promise<HTMLVideoElement | null> {
    const e = this.get(k);
    await e.ready;
    const el = e.el;
    if (el.readyState < 2) return null;
    if (mode === 'play') {
      el.muted = !(sound && k.audio);
      el.volume = Math.max(0, Math.min(1, k.vol ?? 1));
      if (el.paused) { el.currentTime = lt; el.play().catch(() => {}); }
      else if (Math.abs(el.currentTime - lt) > 0.3) el.currentTime = lt;
    } else {
      if (!el.paused) el.pause();
      if (Math.abs(el.currentTime - lt) > 0.01) {
        await new Promise<void>((res) => {
          const done = () => { clearTimeout(to); res(); };
          const to = setTimeout(done, 2000);
          el.addEventListener('seeked', done, { once: true });
          el.currentTime = lt;
        });
      }
    }
    return el;
  }
  pauseExcept(ids: Set<string>) { for (const [id, e] of this.m) if (!ids.has(id) && !e.el.paused) e.el.pause(); }
  stop() { for (const e of this.m.values()) e.el.pause(); }
  private drop(id: string) { const e = this.m.get(id); if (e) { e.el.pause(); URL.revokeObjectURL(e.el.src); this.m.delete(id); } }
  dispose() { for (const id of [...this.m.keys()]) this.drop(id); }
}

export interface Overlay { vclips: VideoClip[]; pool: VideoPool; mode: 'play' | 'exact'; sound: boolean }

/** t초 화면을 그린다 */
export async function paintAt(g: CanvasRenderingContext2D, W: number, H: number, cuts: Cut[], starts: number[], t: number, cache: ImgCache, ov?: Overlay): Promise<number> {
  const i = idxAt(starts, t);
  const c = cuts[i];
  const tt = t - starts[i];
  const d = durOf(c);
  // 그림이 끝난 뒤·컷 사이 빈칸(사운드·영상만 남은 곳)은 검정 바탕
  if (tt > d + 1e-6 || tt < -1e-6) {
    g.globalAlpha = 1;
    g.fillStyle = '#000';
    g.fillRect(0, 0, W, H);
    if (ov) {
      const act = ov.vclips.filter((k) => t >= k.start && t < k.start + k.len).sort((a, b) => a.track - b.track);
      ov.pool.pauseExcept(new Set(act.map((k) => k.id)));
      const ar = c.w / c.h;
      const rw = Math.min(W, H * ar), rh = rw / ar, rx = (W - rw) / 2, ry = (H - rh) / 2;
      for (const k of act) {
        const el = await ov.pool.frame(k, k.offset + (t - k.start), ov.mode, ov.sound);
        if (!el || !el.videoWidth) continue;
        const w = k.w * rw, h = (w * el.videoHeight) / el.videoWidth;
        g.globalAlpha = Math.max(0, Math.min(1, k.opacity ?? 1));
        g.drawImage(el, rx + k.x * rw - w / 2, ry + k.y * rh - h / 2, w, h);
        g.globalAlpha = 1;
      }
    }
    return i;
  }
  const s = transState(cuts, i, tt);
  const im = await cache.get(c, tt);
  const pim = s.prev ? await cache.get(s.prev, durOf(s.prev)) : null;
  g.globalAlpha = 1;
  g.fillStyle = '#000';
  g.fillRect(0, 0, W, H);
  if (pim && s.prev) {
    drawCamFrame(g, pim, s.prev, 1, W, H);
    g.globalAlpha = 1 - s.prevA;
  }
  drawCamFrame(g, im, c, tt / d, W, H);
  g.globalAlpha = 1;
  // 겹치는 동영상 (트랙 번호가 클수록 위)
  if (ov) {
    const act = ov.vclips.filter((k) => t >= k.start && t < k.start + k.len).sort((a, b) => a.track - b.track);
    ov.pool.pauseExcept(new Set(act.map((k) => k.id)));
    // 그림이 놓인 영역(컷 비율) 안에서 위치를 잡는다
    const ar = c.w / c.h;
    const rw = Math.min(W, H * ar), rh = rw / ar, rx = (W - rw) / 2, ry = (H - rh) / 2;
    g.save();
    g.beginPath();
    g.rect(rx, ry, rw, rh);
    g.clip();
    for (const k of act) {
      const el = await ov.pool.frame(k, k.offset + (t - k.start), ov.mode, ov.sound);
      if (!el || !el.videoWidth) continue;
      const w = k.w * rw, h = (w * el.videoHeight) / el.videoWidth;
      g.globalAlpha = Math.max(0, Math.min(1, k.opacity ?? 1));
      g.drawImage(el, rx + k.x * rw - w / 2, ry + k.y * rh - h / 2, w, h);
      g.globalAlpha = 1;
    }
    g.restore();
  }
  if (s.overA > 0) {
    g.globalAlpha = s.overA;
    g.fillStyle = s.over;
    g.fillRect(0, 0, W, H);
    g.globalAlpha = 1;
  }
  return i;
}

/** 재생 중 소리 맞추기: 컷 사운드 + 전체 음악 */
export class AudioSync {
  private a: HTMLAudioElement | null = null;
  private aCut: Cut | null = null;
  private bgm: HTMLAudioElement | null = null;
  private bgmBlob: Blob | null = null;
  private clipEls = new Map<string, { el: HTMLAudioElement; blob: Blob }>();

  setProject(p: Project) {
    if (this.bgmBlob !== p.bgm) {
      this.stopBgm();
      if (p.bgm) { this.bgm = new Audio(URL.createObjectURL(p.bgm)); this.bgmBlob = p.bgm; }
    }
    if (this.bgm) this.bgm.volume = Math.max(0, Math.min(1, p.bgmVol ?? 0.6));
  }

  /** playing이 아니면 모두 멈춘다. force면 위치를 다시 맞춘다 */
  sync(p: Project, cuts: Cut[], starts: number[], t: number, playing: boolean, force: boolean, on = true) {
    this.setProject(p);
    const i = idxAt(starts, t);
    const c = cuts[i];
    // 컷 사운드
    // 컷 소리는 컷 길이 안에서만 (뒤 빈칸·그림 뒤에서는 끈다)
    if (!playing || !on || p.mute?.snd || !c?.sound || t < starts[i] || t >= starts[i] + durOf(c)) { this.stopCut(); }
    else if (this.aCut !== c || force) {
      this.stopCut();
      const a = new Audio(URL.createObjectURL(c.sound));
      a.currentTime = Math.max(0, t - starts[i]);
      a.play().catch(() => {});
      this.a = a;
      this.aCut = c;
    }
    // 전체 음악
    const b = this.bgm;
    if (b) {
      if (!playing || !on || p.mute?.bgm || (isFinite(b.duration) && t >= b.duration)) b.pause();
      else if (force || b.paused || Math.abs(b.currentTime - t) > 0.25) { b.currentTime = t; b.play().catch(() => {}); }
    }
    // 사운드 클립 (여러 개가 겹쳐도 각자 재생)
    const live = new Set<string>();
    for (const k of p.clips || []) {
      live.add(k.id);
      const inside = t >= k.start && t < k.start + k.len;
      const muted = !!p.mute?.tr?.[k.track];
      let e = this.clipEls.get(k.id);
      if (!playing || !on || muted || !inside) { if (e && !e.el.paused) e.el.pause(); continue; }
      if (!e || e.blob !== k.blob) {
        if (e) { e.el.pause(); URL.revokeObjectURL(e.el.src); }
        e = { el: new Audio(URL.createObjectURL(k.blob)), blob: k.blob };
        this.clipEls.set(k.id, e);
      }
      e.el.volume = Math.max(0, Math.min(1, k.vol ?? 1));
      const want = k.offset + (t - k.start);
      if (force || e.el.paused || Math.abs(e.el.currentTime - want) > 0.25) { e.el.currentTime = want; e.el.play().catch(() => {}); }
    }
    for (const [id, e] of this.clipEls) if (!live.has(id)) { e.el.pause(); URL.revokeObjectURL(e.el.src); this.clipEls.delete(id); }
  }
  private stopCut() {
    if (this.a) { this.a.pause(); URL.revokeObjectURL(this.a.src); }
    this.a = null;
    this.aCut = null;
  }
  private stopBgm() {
    if (this.bgm) { this.bgm.pause(); URL.revokeObjectURL(this.bgm.src); }
    this.bgm = null;
    this.bgmBlob = null;
  }
  stop() { this.stopCut(); this.bgm?.pause(); for (const e of this.clipEls.values()) e.el.pause(); }

  /** 재생 막대를 끌 때 그 자리 소리를 잠깐 들려준다 */
  private lastScrub = 0;
  scrub(p: Project, cuts: Cut[], starts: number[], t: number, len = 0.09) {
    const now = performance.now();
    if (now - this.lastScrub < 45) return;
    this.lastScrub = now;
    const items: [Blob, number, number][] = [];
    const i = idxAt(starts, t);
    const c = cuts[i];
    if (c?.sound && !p.mute?.snd && t >= starts[i] && t < starts[i] + durOf(c)) items.push([c.sound, t - starts[i], 1]);
    if (p.bgm && !p.mute?.bgm) items.push([p.bgm, t, p.bgmVol ?? 0.6]);
    for (const k of p.clips || []) if (t >= k.start && t < k.start + k.len && !p.mute?.tr?.[k.track]) items.push([k.blob, k.offset + t - k.start, k.vol ?? 1]);
    for (const k of p.vclips || []) if (k.audio && t >= k.start && t < k.start + k.len && !p.mute?.vtr?.[k.track]) items.push([k.blob, k.offset + t - k.start, k.vol ?? 1]);
    if (!items.length) return;
    const ctx = (actx = actx || new AudioContext());
    ctx.resume().catch(() => {});
    for (const [b, off, vol] of items) {
      bufferOf(b).then((buf) => {
        if (!buf || off < 0 || off >= buf.duration) return;
        const s = ctx.createBufferSource();
        s.buffer = buf;
        const g = ctx.createGain();
        const at = ctx.currentTime, v = Math.max(0, Math.min(1, vol));
        g.gain.setValueAtTime(0, at);
        g.gain.linearRampToValueAtTime(v, at + 0.008);
        g.gain.setValueAtTime(v, at + len - 0.015);
        g.gain.linearRampToValueAtTime(0, at + len);
        s.connect(g).connect(ctx.destination);
        s.start(at, off, len);
      }).catch(() => {});
    }
  }
  dispose() {
    this.stopCut();
    this.stopBgm();
    for (const e of this.clipEls.values()) { e.el.pause(); URL.revokeObjectURL(e.el.src); }
    this.clipEls.clear();
  }
}

/* ---- 소리 파형 (타임라인에 그리기) ---- */
const peaksCache = new WeakMap<Blob, Promise<{ peaks: Float32Array; dur: number }>>();
const PPS = 100; // 1초당 칸 수
let actx: AudioContext | null = null;
const bufCache = new WeakMap<Blob, Promise<AudioBuffer | null>>();
/** 소리를 한 번만 풀어 둔다 (못 푸는 파일은 null) */
export function bufferOf(b: Blob): Promise<AudioBuffer | null> {
  let p = bufCache.get(b);
  if (!p) {
    p = (async () => {
      actx = actx || new AudioContext();
      try { return await actx.decodeAudioData(await b.arrayBuffer()); } catch { return null; }
    })();
    bufCache.set(b, p);
  }
  return p;
}
export function peaksOf(b: Blob): Promise<{ peaks: Float32Array; dur: number }> {
  let p = peaksCache.get(b);
  if (!p) {
    p = (async () => {
      const buf = await bufferOf(b);
      if (!buf) throw new Error('소리를 풀 수 없음');
      const n = Math.max(1, Math.ceil(buf.duration * PPS));
      const peaks = new Float32Array(n);
      const step = buf.sampleRate / PPS;
      for (let ch = 0; ch < buf.numberOfChannels; ch++) {
        const d = buf.getChannelData(ch);
        for (let i = 0; i < n; i++) {
          let m = 0;
          const a = Math.floor(i * step), e = Math.min(d.length, Math.floor((i + 1) * step));
          for (let k = a; k < e; k += 4) { const v = Math.abs(d[k]); if (v > m) m = v; }
          if (m > peaks[i]) peaks[i] = m;
        }
      }
      return { peaks, dur: buf.duration };
    })();
    peaksCache.set(b, p);
  }
  return p;
}

/** 파형을 캔버스에 (pxPerSec 배율, 최대 secMax초까지) */
export async function drawWave(cv: HTMLCanvasElement, b: Blob, pxPerSec: number, color: string, secMax = Infinity): Promise<number> {
  const { peaks, dur } = await peaksOf(b);
  const sec = Math.min(dur, secMax);
  const W = Math.max(2, Math.min(16000, Math.round(sec * pxPerSec)));
  // 높이는 화면 픽셀 밀도만큼 촘촘히 (트랙을 키우면 파형도 또렷하게)
  // 아직 화면에 붙기 전이면 높이가 0이다: 한 프레임 기다린다
  let ch = cv.clientHeight;
  if (!ch) { await new Promise((r) => requestAnimationFrame(() => r(0))); ch = cv.clientHeight; }
  const H = Math.round((ch || 26) * Math.min(3, window.devicePixelRatio || 1));
  cv.width = W;
  cv.height = H;
  cv.style.width = sec * pxPerSec + 'px';
  const g = cv.getContext('2d')!;
  g.clearRect(0, 0, W, H);
  const mid = H / 2;
  // 가운데 기준선
  g.globalAlpha = 0.35;
  g.fillStyle = color;
  g.fillRect(0, Math.floor(mid), W, Math.max(1, Math.round(H / 120)));
  g.globalAlpha = 1;
  const per = (sec * PPS) / W;
  // 작은 소리도 보이게 살짝 끌어올린다 (0.7제곱)
  const top = mid - Math.max(1, H * 0.04);
  for (let x = 0; x < W; x++) {
    let m = 0;
    const a = Math.floor(x * per), e = Math.max(a + 1, Math.floor((x + 1) * per));
    for (let i = a; i < e && i < peaks.length; i++) if (peaks[i] > m) m = peaks[i];
    const h = Math.max(1, Math.min(1, Math.pow(m, 0.7) * 1.15) * top);
    g.fillRect(x, mid - h, 1, h * 2);
  }
  return dur;
}
