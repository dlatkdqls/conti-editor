// 재생: 컷마다 정한 시간만큼 차례로 보여 준다 (애니메틱 미리보기)
import { shotOf, type Cut, type Project } from './model';
import type { Bg } from './render';
import { AudioSync, ImgCache, VideoPool, durOf, idxAt, layoutCuts, paintAt } from './frames';

export { durOf };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export function fmtTime(sec: number, fps: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = Math.floor(s % 60);
  const f = Math.floor((s - Math.floor(s)) * fps + 1e-6);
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
  private cache = new ImgCache('base', 1920);
  private fps = 24;
  private cv = $<HTMLCanvasElement>('plCanvas');
  private onClose: (cut: Cut | null) => void = () => {};
  private audio = new AudioSync();
  private project: Project | null = null;
  private drawing = false;
  private pool = new VideoPool();

  constructor() {
    $('plPlay').addEventListener('click', () => this.toggle());
    $('plPrev').addEventListener('click', () => this.jump(-1));
    $('plNext').addEventListener('click', () => this.jump(1));
    $('plClose').addEventListener('click', () => this.close());
    this.cv.addEventListener('click', () => this.toggle());
    const seek = $<HTMLInputElement>('plSeek');
    seek.addEventListener('input', () => { this.t = (+seek.value / 1000) * this.total; this.update(true); this.syncAudio(true); });
    $<HTMLInputElement>('plSubOn').addEventListener('change', () => this.update(true));
    $<HTMLInputElement>('plSound').addEventListener('change', () => this.syncAudio(true));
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

  open(project: Project, cuts: Cut[], startCut: Cut | null, bg: Bg, fps: number, onClose: (cut: Cut | null) => void, startT?: number) {
    if (!cuts.length) return;
    this.project = project;
    this.cuts = cuts;
    this.cache = new ImgCache(bg, 1920);
    this.fps = fps;
    this.onClose = onClose;
    ({ starts: this.starts, total: this.total } = layoutCuts(cuts));
    const i = startCut ? Math.max(0, cuts.indexOf(startCut)) : 0;
    this.t = startT ?? this.starts[i];
    this.shown = -1;
    $('player').hidden = false;
    this.update(true);
    this.play();
  }

  private async update(force = false) {
    const i = idxAt(this.starts, this.t);
    const c = this.cuts[i];
    $<HTMLInputElement>('plSeek').value = String(this.total ? Math.round((this.t / this.total) * 1000) : 0);
    const inCut = this.t - this.starts[i];
    let shot = '';
    if (this.project) {
      const s = shotOf(this.project, c);
      if (s.length > 1) {
        const s0 = this.cuts.indexOf(s[0]);
        const sd = s.reduce((t, x) => t + durOf(x), 0);
        shot = `   샷 ${c.no} ${fmtTime(s0 >= 0 ? this.t - this.starts[s0] : 0, this.fps)} / ${fmtTime(sd, this.fps)}`;
      }
    }
    $('plInfo').textContent = `${c.tag || c.no}  (${i + 1}/${this.cuts.length})   컷 ${fmtTime(inCut, this.fps)} / ${fmtTime(durOf(c), this.fps)}${shot}   전체 ${fmtTime(this.t, this.fps)} / ${fmtTime(this.total, this.fps)}`;
    // 다음 두 컷을 미리 만들어 둔다
    for (const k of [i + 1, i + 2]) if (this.cuts[k]) this.cache.get(this.cuts[k]);
    if (this.drawing && !force) return; // 앞 그림이 아직이면 이번 프레임은 건너뛴다
    this.drawing = true;
    try {
      const r = this.cv.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const W = Math.round(r.width * dpr), H = Math.round(r.height * dpr);
      if (this.cv.width !== W || this.cv.height !== H) { this.cv.width = W; this.cv.height = H; }
      const p = this.project;
      const vclips = p ? (p.vclips || []).filter((k) => !p.mute?.vtr?.[k.track]) : [];
      await paintAt(this.cv.getContext('2d')!, W, H, this.cuts, this.starts, this.t, this.cache,
        vclips.length ? { vclips, pool: this.pool, mode: this.playing ? 'play' : 'exact', sound: $<HTMLInputElement>('plSound').checked } : undefined);
    } finally { this.drawing = false; }
    if (i === this.shown && !force) return;
    this.shown = i;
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
      if ($<HTMLInputElement>('plLoop').checked) { this.t = 0; this.syncAudio(true); }
      else { this.t = this.total - 0.001; this.pause(); this.update(); return; }
    }
    this.update();
    this.syncAudio(false);
    this.raf = requestAnimationFrame(this.loop);
  };

  private syncAudio(force: boolean) {
    if (!this.project) return;
    this.audio.sync(this.project, this.cuts, this.starts, this.t, this.playing, force, $<HTMLInputElement>('plSound').checked);
  }

  play() {
    if (this.t >= this.total - 0.01) this.t = 0;
    this.playing = true;
    this.last = performance.now();
    $('plPlay').textContent = '⏸';
    cancelAnimationFrame(this.raf);
    this.syncAudio(true);
    this.raf = requestAnimationFrame(this.loop);
  }

  pause() {
    this.playing = false;
    cancelAnimationFrame(this.raf);
    this.audio.stop();
    this.pool.stop();
    $('plPlay').textContent = '▶';
  }

  toggle() { if (this.playing) this.pause(); else this.play(); }

  private jump(d: number) {
    const i = idxAt(this.starts, this.t);
    const n = Math.max(0, Math.min(this.cuts.length - 1, i + d));
    this.t = this.starts[n];
    this.update(true);
    this.syncAudio(true);
  }

  close() {
    this.pause();
    this.audio.dispose();
    this.pool.dispose();
    $('player').hidden = true;
    const c = this.cuts[idxAt(this.starts, this.t)] || null;
    this.cache.clear();
    this.onClose(c);
  }
}
