// 재생: 컷마다 정한 시간만큼 차례로 보여 준다 (애니메틱 미리보기)
import type { Cut } from './model';
import { shotOf, type Cut as C2, type Project } from './model';
import { compositeCut, drawCamFrame, type Bg } from './render';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export const durOf = (c: Cut): number => (c.duration > 0 ? c.duration : 1);

export function fmtTime(sec: number, fps: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  const f = Math.floor((s - Math.floor(s)) * fps);
  return `${m}:${String(r).padStart(2, '0')}+${String(f).padStart(2, '0')}`;
}

export class Player {
  private cuts: Cut[] = [];
  private starts: number[] = [];
  private total = 0;
  private t = 0;
  private playing = false;
  private raf = 0;
  private last = 0;
  private shown = -1;
  private cache = new Map<Cut, Promise<HTMLCanvasElement>>();
  private bg: Bg = 'base';
  private fps = 24;
  private cv = $<HTMLCanvasElement>('plCanvas');
  private onClose: (cut: Cut | null) => void = () => {};
  private audio: HTMLAudioElement | null = null;
  private audioCut: Cut | null = null;
  private bgm: HTMLAudioElement | null = null;
  private project: Project | null = null;

  constructor() {
    $('plPlay').addEventListener('click', () => this.toggle());
    $('plPrev').addEventListener('click', () => this.jump(-1));
    $('plNext').addEventListener('click', () => this.jump(1));
    $('plClose').addEventListener('click', () => this.close());
    this.cv.addEventListener('click', () => this.toggle());
    const seek = $<HTMLInputElement>('plSeek');
    seek.addEventListener('input', () => { this.t = (+seek.value / 1000) * this.total; this.update(true); this.syncAudio(true); this.syncBgm(true); });
    $<HTMLInputElement>('plSubOn').addEventListener('change', () => this.update(true));
    $<HTMLInputElement>('plSound').addEventListener('change', () => { this.syncAudio(true); this.syncBgm(true); });
    window.addEventListener('keydown', (e) => {
      if ($('player').hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); this.close(); }
      else if (e.key === ' ') { e.preventDefault(); this.toggle(); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); this.jump(1); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); this.jump(-1); }
      else return;
      e.stopImmediatePropagation();
    }, true);
    new ResizeObserver(() => { if (!$('player').hidden) this.update(true); }).observe(this.cv);
  }

  open(project: Project, cuts: Cut[], startCut: Cut | null, bg: Bg, fps: number, onClose: (cut: Cut | null) => void) {
    if (!cuts.length) return;
    this.project = project;
    this.stopBgm();
    if (project.bgm) { this.bgm = new Audio(URL.createObjectURL(project.bgm)); this.bgm.volume = project.bgmVol; this.bgm.loop = false; }
    this.cuts = cuts;
    this.bg = bg;
    this.fps = fps;
    this.onClose = onClose;
    this.cache.clear();
    this.starts = [];
    let acc = 0;
    for (const c of cuts) { this.starts.push(acc); acc += durOf(c); }
    this.total = acc;
    const i = startCut ? Math.max(0, cuts.indexOf(startCut)) : 0;
    this.t = this.starts[i];
    this.shown = -1;
    $('player').hidden = false;
    this.update(true);
    this.play();
  }

  private idxAt(t: number): number {
    let i = 0;
    while (i + 1 < this.starts.length && this.starts[i + 1] <= t) i++;
    return i;
  }

  private img(c: Cut): Promise<HTMLCanvasElement> {
    let p = this.cache.get(c);
    if (!p) { p = compositeCut(c, c.cam ? 3200 : 1920, this.bg); this.cache.set(c, p); }
    return p;
  }

  private async update(force = false) {
    const i = this.idxAt(this.t);
    const c = this.cuts[i];
    $<HTMLInputElement>('plSeek').value = String(this.total ? Math.round((this.t / this.total) * 1000) : 0);
    const inCut = this.t - this.starts[i];
    let shot = '';
    if (this.project) {
      const s = shotOf(this.project, c as C2);
      if (s.length > 1) {
        const s0 = this.cuts.indexOf(s[0]);
        const sd = s.reduce((t, x) => t + durOf(x), 0);
        shot = `   샷 ${c.no} ${fmtTime(s0 >= 0 ? this.t - this.starts[s0] : 0, this.fps)} / ${fmtTime(sd, this.fps)}`;
      }
    }
    $('plInfo').textContent = `${c.tag || c.no}  (${i + 1}/${this.cuts.length})   컷 ${fmtTime(inCut, this.fps)} / ${fmtTime(durOf(c), this.fps)}${shot}   전체 ${fmtTime(this.t, this.fps)} / ${fmtTime(this.total, this.fps)}`;
    if (i === this.shown && !force && !c.cam) return;
    const fresh = i !== this.shown || force;
    this.shown = i;
    // 다음 두 컷을 미리 만들어 둔다
    for (const k of [i + 1, i + 2]) if (this.cuts[k]) this.img(this.cuts[k]);
    if (this.cache.size > 12) for (const [cut] of this.cache) { if (Math.abs(this.cuts.indexOf(cut) - i) > 3) this.cache.delete(cut); }
    const im = await this.img(c);
    if (this.shown !== i) return;
    const r = this.cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
    if (this.cv.width !== W || this.cv.height !== H) { this.cv.width = W; this.cv.height = H; }
    const g = this.cv.getContext('2d')!;
    g.fillStyle = '#000';
    g.fillRect(0, 0, this.cv.width, this.cv.height);
    // 카메라 움직임이 있으면 컷 안에서 프레임을 옮기며 보여 준다
    drawCamFrame(g, im, c, (this.t - this.starts[i]) / durOf(c), this.cv.width, this.cv.height);
    if (!fresh) return;
    const sub = $('plSub');
    const on = $<HTMLInputElement>('plSubOn').checked;
    sub.textContent = on ? c.dialogue.trim() : '';
    sub.hidden = !on || !c.dialogue.trim();
  }

  private loop = (now: number) => {
    if (!this.playing) return;
    const dt = (now - this.last) / 1000;
    this.last = now;
    this.t += dt;
    if (this.t >= this.total) {
      if ($<HTMLInputElement>('plLoop').checked) { this.t = 0; this.syncBgm(true); }
      else { this.t = this.total - 0.001; this.pause(); this.update(); return; }
    }
    this.update();
    this.syncAudio(false);
    this.syncBgm(false);
    this.raf = requestAnimationFrame(this.loop);
  };

  /** 지금 컷의 소리를 맞춘다. 컷이 바뀌면 앞 컷 소리는 멈춘다 */
  private syncAudio(force: boolean) {
    const i = this.idxAt(this.t);
    const c = this.cuts[i];
    const on = $<HTMLInputElement>('plSound').checked;
    if (!this.playing || !on || !c?.sound) { if (this.audioCut !== c || !this.playing || !on) this.stopAudio(); return; }
    if (this.audioCut === c && !force) return;
    this.stopAudio();
    const a = new Audio(URL.createObjectURL(c.sound));
    const off = this.t - this.starts[i];
    a.currentTime = off;
    a.play().catch(() => {});
    this.audio = a;
    this.audioCut = c;
  }

  /** 전체 음악: 재생 위치를 지금 시간에 맞춘다 */
  private syncBgm(force: boolean) {
    const a = this.bgm;
    if (!a) return;
    const on = $<HTMLInputElement>('plSound').checked;
    if (!this.playing || !on) { a.pause(); return; }
    const want = this.t;
    if (isFinite(a.duration) && want >= a.duration) { a.pause(); return; }
    if (force || a.paused || Math.abs(a.currentTime - want) > 0.25) {
      a.currentTime = want;
      a.play().catch(() => {});
    }
  }
  private stopBgm() {
    if (this.bgm) { this.bgm.pause(); URL.revokeObjectURL(this.bgm.src); }
    this.bgm = null;
  }

  private stopAudio() {
    if (this.audio) { this.audio.pause(); URL.revokeObjectURL(this.audio.src); }
    this.audio = null;
    this.audioCut = null;
  }

  play() {
    if (this.t >= this.total - 0.01) this.t = 0;
    this.playing = true;
    this.last = performance.now();
    $('plPlay').textContent = '⏸';
    cancelAnimationFrame(this.raf);
    this.syncAudio(true);
    this.syncBgm(true);
    this.raf = requestAnimationFrame(this.loop);
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.stopAudio();
    this.bgm?.pause();
    $('plPlay').textContent = '▶';
  }

  toggle() { if (this.playing) this.pause(); else this.play(); }

  private jump(d: number) {
    const i = this.idxAt(this.t);
    const n = Math.max(0, Math.min(this.cuts.length - 1, i + d));
    this.t = this.starts[n];
    this.update(true);
    this.syncAudio(true);
    this.syncBgm(true);
  }

  close() {
    this.pause();
    this.stopBgm();
    $('player').hidden = true;
    const c = this.cuts[this.idxAt(this.t)] || null;
    this.cache.clear();
    this.onClose(c);
  }
}
