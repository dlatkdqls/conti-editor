// 영상(MP4) 내보내기: 컷마다 정한 시간대로 그림을 넣고, 컷 사운드를 섞는다
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import { camMoveShort, STATUS_LABEL, transText, type AudioClip, type Cut, type VideoClip } from './model';
import { FONT, wrapLines, type Bg } from './render';
import { ImgCache, isStatic, layoutCuts, paintAt, VideoPool } from './frames';

export interface VideoOpts {
  w: number;
  h: number;
  fps: number;
  bg: Bg;
  subs: boolean; // 대사 자막
  label: boolean; // 왼쪽 위 컷 번호
  sound: boolean;
  bgm?: Blob | null; // 전체 음악
  bgmVol?: number;
  clips?: AudioClip[]; // 자유 배치 사운드 클립 (끈 트랙은 빼고 넘긴다)
  vclips?: VideoClip[]; // 겹치는 동영상 (끈 트랙은 빼고 넘긴다)
  /** 검토용: 그림 아래 검은 띠에 샷 번호·프레임 코드·자막 (그림 위에는 아무것도 안 쓴다) */
  band?: boolean;
  /** 영상 전체 길이(초, 타임라인 '전체 길이'). 그림보다 길면 뒤는 검정 화면 + 영상·사운드 클립, 짧으면 거기서 끊는다 */
  endSec?: number;
  /** 영상 시작(초, 타임라인 '인'). 이 앞은 버린다 */
  startSec?: number;
}

/** 검토용 띠 높이 (짝수) */
export const bandH = (h: number): number => Math.max(40, Math.round((h * 0.1) / 2) * 2);

/** 프레임 → 타임코드 HH:MM:SS:FF */
export function tcOf(f: number, fps: number): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const ff = f % fps, s = Math.floor(f / fps);
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(ff)}`;
}

/** 컷마다 프레임 수·시작 프레임·샷 시작/길이 (영상 내보내기와 같은 반올림) */
function frameTable(cuts: Cut[], fps: number) {
  const n = cuts.map((c) => Math.max(1, Math.round(durOf(c) * fps)));
  const start: number[] = [];
  const shotStart: number[] = [], shotLen: number[] = [], shotPanels: number[] = [];
  let f = 0;
  cuts.forEach((c, i) => {
    if (c.gap && c.gap > 0) f += Math.round(c.gap * fps); // 자유 배치 빈칸
    start.push(f);
    if (i > 0 && cuts[i - 1].no === c.no) { shotStart.push(shotStart[i - 1]); }
    else shotStart.push(f);
    f += n[i];
  });
  // 샷 길이·패널 수
  for (let i = 0; i < cuts.length;) {
    let j = i;
    while (j + 1 < cuts.length && cuts[j + 1].no === cuts[i].no) j++;
    const len = start[j] + n[j] - start[i];
    for (let k = i; k <= j; k++) { shotLen[k] = len; shotPanels[k] = j - i + 1; }
    i = j + 1;
  }
  return { n, start, shotStart, shotLen, shotPanels, total: f };
}

/** 검토용 띠: 샷 번호 · 샷 안 프레임 · (패널 안 프레임) · 타임코드 · 대사 */
function drawBand(g: CanvasRenderingContext2D, o: VideoOpts, bh: number, c: Cut, gf: number, shotF: number, shotN: number, cutF: number, cutN: number, panels: number): void {
  const y0 = o.h;
  g.fillStyle = '#000';
  g.fillRect(0, y0, o.w, bh);
  const dia = o.subs ? c.dialogue.trim().replace(/\s+/g, ' ') : '';
  const fs = Math.round(bh * (dia ? 0.3 : 0.42));
  const pad = Math.round(bh * 0.25);
  const ly = y0 + (dia ? bh * 0.08 : (bh - fs) / 2);
  g.textBaseline = 'top';
  // 왼쪽: 샷 번호 + 샷 안 프레임
  let x = pad;
  if (o.label) {
    g.font = `bold ${fs}px ${FONT}`;
    g.fillStyle = '#ffd54f';
    const t = c.tag || c.no;
    g.fillText(t, x, ly);
    x += g.measureText(t).width + fs * 0.8;
  }
  g.font = `${fs}px ${FONT}`;
  g.fillStyle = '#fff';
  const sf = `샷 ${String(shotF + 1).padStart(String(shotN).length, '0')}/${shotN}f`;
  g.fillText(sf, x, ly);
  x += g.measureText(sf).width + fs * 0.8;
  if (panels > 1) { g.fillStyle = '#9ad'; g.fillText(`패널 ${cutF + 1}/${cutN}f`, x, ly); }
  // 오른쪽: 타임코드 · 전체 프레임
  g.font = `bold ${fs}px Consolas, "Courier New", monospace`;
  g.fillStyle = '#fff';
  const tc = `${tcOf(gf, o.fps)}  #${String(gf).padStart(5, '0')}`;
  g.fillText(tc, o.w - pad - g.measureText(tc).width, ly);
  // 아래 줄: 대사
  if (dia) {
    const f2 = Math.round(bh * 0.3);
    g.font = `${f2}px ${FONT}`;
    g.fillStyle = '#ddd';
    let t = dia;
    const maxW = o.w - pad * 2;
    if (g.measureText(t).width > maxW) { while (t.length > 1 && g.measureText(t + '…').width > maxW) t = t.slice(0, -1); t += '…'; }
    g.fillText(t, pad, y0 + bh * 0.55);
  }
}

/** AI용과 함께 내보내는 파일: 샷 목록(CSV)·샷 번호 자막·대사 자막(SRT) */
export function shotListFiles(cuts: Cut[], fps: number, name: string): File[] {
  const ft = frameTable(cuts, fps);
  const q = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
  const head = ['순번', '샷', '패널', '시작 프레임', '끝 프레임', '프레임 수', '시작 TC', '끝 TC', '길이(초)', '카메라', '전환', '상태', '대사', '메모'];
  const rows = cuts.map((c, i) => {
    const a = ft.start[i], n = ft.n[i];
    const cam = c.cam ? camMoveShort(c.cam.move) || '카메라 움직임' : '';
    return [i + 1, c.no, c.tag || c.no, a, a + n - 1, n, tcOf(a, fps), tcOf(a + n - 1, fps), (n / fps).toFixed(3), cam, transText(c), c.status ? STATUS_LABEL[c.status] : '', c.dialogue.trim(), c.memo.trim()].map(q).join(',');
  });
  const csv = '\ufeff' + [head.map(q).join(','), ...rows].join('\r\n') + '\r\n';
  const st = (f: number) => {
    const ms = Math.round((f / fps) * 1000);
    const p = (v: number, w = 2) => String(v).padStart(w, '0');
    return `${p(Math.floor(ms / 3600000))}:${p(Math.floor(ms / 60000) % 60)}:${p(Math.floor(ms / 1000) % 60)},${p(ms % 1000, 3)}`;
  };
  const srt = (pick: (c: Cut) => string) => {
    let k = 0;
    const out: string[] = [];
    cuts.forEach((c, i) => {
      const t = pick(c);
      if (!t) return;
      out.push(String(++k), `${st(ft.start[i])} --> ${st(ft.start[i] + ft.n[i])}`, t, '');
    });
    return out.join('\r\n');
  };
  const files = [
    new File([csv], `${name}_샷목록.csv`, { type: 'text/csv' }),
    new File([srt((c) => `${c.tag || c.no}`)], `${name}_샷번호.srt`, { type: 'application/x-subrip' }),
  ];
  if (cuts.some((c) => c.dialogue.trim())) files.push(new File([srt((c) => c.dialogue.trim())], `${name}_대사.srt`, { type: 'application/x-subrip' }));
  return files;
}

const durOf = (c: Cut): number => (c.duration > 0 ? c.duration : 1);
const SR = 48000;

export const canEncodeVideo = (): boolean => 'VideoEncoder' in window && 'VideoFrame' in window;

async function pickVideoCodec(w: number, h: number, fps: number): Promise<string> {
  for (const codec of ['avc1.640033', 'avc1.640028', 'avc1.4d0028', 'avc1.42e01f']) {
    try {
      const r = await VideoEncoder.isConfigSupported({ codec, width: w, height: h, bitrate: 4_000_000, framerate: fps });
      if (r.supported) return codec;
    } catch { /* 다음 */ }
  }
  throw new Error('이 기기는 MP4(H.264) 영상을 만들 수 없습니다');
}

async function pickAudioCodec(): Promise<{ enc: string; mux: 'aac' | 'opus' } | null> {
  if (!('AudioEncoder' in window)) return null;
  for (const [enc, mux] of [['mp4a.40.2', 'aac'], ['opus', 'opus']] as const) {
    try {
      const r = await AudioEncoder.isConfigSupported({ codec: enc, sampleRate: SR, numberOfChannels: 2, bitrate: 128000 });
      if (r.supported) return { enc, mux };
    } catch { /* 다음 */ }
  }
  return null;
}

/** 그림 위에 컷 번호·자막 */
function overlay(c: Cut, o: VideoOpts, g: CanvasRenderingContext2D): void {
  const fs = Math.max(14, Math.round(Math.min(o.w, o.h) / 26));
  if (o.label) {
    g.font = `bold ${Math.round(fs * 0.8)}px ${FONT}`;
    g.textBaseline = 'top';
    const t = c.tag || c.no;
    const tw = g.measureText(t).width;
    g.fillStyle = 'rgba(0,0,0,0.55)';
    g.fillRect(fs * 0.5, fs * 0.5, tw + fs * 0.8, fs * 1.3);
    g.fillStyle = '#fff';
    g.fillText(t, fs * 0.9, fs * 0.7);
  }
  if (o.subs && c.dialogue.trim()) {
    g.font = `bold ${fs}px ${FONT}`;
    let lines = wrapLines(g, c.dialogue.trim(), o.w * 0.9);
    if (lines.length > 4) lines = [...lines.slice(0, 4)];
    const lh = fs * 1.3;
    let y = o.h - fs * 0.8 - lines.length * lh;
    g.textBaseline = 'top';
    g.lineJoin = 'round';
    for (const l of lines) {
      const x = (o.w - g.measureText(l).width) / 2;
      g.strokeStyle = 'rgba(0,0,0,0.85)';
      g.lineWidth = fs * 0.22;
      g.strokeText(l, x, y);
      g.fillStyle = '#fff';
      g.fillText(l, x, y);
      y += lh;
    }
  }
}

/** 한 컷 길이만큼의 소리 (컷 길이를 넘는 부분은 자른다) */
async function cutAudio(c: Cut, frames: number): Promise<AudioBuffer | null> {
  if (!c.sound) return null;
  try {
    const off = new OfflineAudioContext(2, Math.max(1, frames), SR);
    const buf = await off.decodeAudioData(await c.sound.arrayBuffer());
    const src = off.createBufferSource();
    src.buffer = buf;
    src.connect(off.destination);
    src.start(0);
    return await off.startRendering();
  } catch {
    return null;
  }
}

export async function exportVideo(cuts: Cut[], o: VideoOpts, progress: (msg: string) => void): Promise<Blob> {
  if (!canEncodeVideo()) throw new Error('이 브라우저는 영상 만들기를 지원하지 않습니다 (크롬 최신판을 써 주세요)');
  const bh = o.band ? bandH(o.h) : 0;
  const H2 = o.h + bh; // 검토용은 그림 아래에 띠를 붙인다
  const vcodec = await pickVideoCodec(o.w, H2, o.fps);
  const hasSound = (o.sound && cuts.some((c) => c.sound)) || !!o.bgm || !!o.clips?.length;
  const acodec = hasSound ? await pickAudioCodec() : null;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: o.w, height: H2, frameRate: o.fps },
    ...(acodec ? { audio: { codec: acodec.mux, numberOfChannels: 2, sampleRate: SR } } : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let err: unknown = null;
  const venc = new VideoEncoder({ output: (ch, meta) => muxer.addVideoChunk(ch, meta), error: (e) => { err = e; } });
  venc.configure({ codec: vcodec, width: o.w, height: H2, bitrate: Math.round(o.w * H2 * o.fps * 0.08), framerate: o.fps });
  const aenc = acodec ? new AudioEncoder({ output: (ch, meta) => muxer.addAudioChunk(ch, meta), error: (e) => { err = e; } }) : null;
  aenc?.configure({ codec: acodec!.enc, sampleRate: SR, numberOfChannels: 2, bitrate: 128000 });

  const cv = document.createElement('canvas');
  cv.width = o.w;
  cv.height = H2;
  const g = cv.getContext('2d')!;
  const ft = frameTable(cuts, o.fps);
  // 검토용: 멈춘 구간은 그림만 기억해 두고 띠(프레임 코드)만 새로 그린다
  const pic = bh ? document.createElement('canvas') : null;
  if (pic) { pic.width = o.w; pic.height = o.h; }
  let picCut = -1;
  const { starts } = layoutCuts(cuts);
  const cache = new ImgCache(o.bg, Math.round(Math.max(o.w, o.h) * 1.2), 4);
  let hold: VideoFrame | null = null, holdCut = -1;
  const pool = new VideoPool();
  const gapF = (c: Cut) => (c.gap && c.gap > 0 ? Math.round(c.gap * o.fps) : 0);
  const picFrames = cuts.reduce((t, c) => t + gapF(c) + Math.max(1, Math.round(durOf(c) * o.fps)), 0);
  // 전체 길이를 정했으면 딱 그만큼 (그림보다 짧으면 그림도 거기서 끊고, 길면 뒤를 채운다)
  const totalFrames = o.endSec && o.endSec > 0 ? Math.max(1, Math.round(o.endSec * o.fps)) : picFrames;
  let fi = 0;
  let aPos = 0; // 소리 위치(샘플, 처음부터)
  const usPerFrame = 1e6 / o.fps;
  // 인(시작) 앞은 그리지도 넣지도 않는다. 시간표는 인을 0으로
  const inF = Math.max(0, Math.min(totalFrames - 1, Math.round((o.startSec || 0) * o.fps)));
  const inS = Math.round((inF / o.fps) * SR);
  const outFrames = totalFrames - inF;
  let firstKey = true;
  const keyAt = (gidx: number) => { const k = firstKey || (gidx - inF) % (o.fps * 2) === 0; firstKey = false; return k; };
  const wait = async () => { while (venc.encodeQueueSize > 20 || (aenc && aenc.encodeQueueSize > 20)) await new Promise((r) => setTimeout(r, 5)); };
  // 전체 음악을 영상 길이만큼 미리 풀어 둔다
  let bgmL: Float32Array | null = null, bgmR: Float32Array | null = null;
  if (aenc && (o.bgm || o.clips?.length)) {
    progress('음악·사운드 클립 섞는 중…');
    try {
      const total = Math.max(1, Math.round((totalFrames / o.fps) * SR));
      const off = new OfflineAudioContext(2, total, SR);
      const place = async (b: Blob, vol: number, at: number, from: number, len?: number) => {
        try {
          const buf = await off.decodeAudioData(await b.arrayBuffer());
          const src = off.createBufferSource();
          const gain = off.createGain();
          gain.gain.value = vol;
          src.buffer = buf;
          src.connect(gain).connect(off.destination);
          src.start(at, from, len);
        } catch (e) { console.error(e); }
      };
      if (o.bgm) await place(o.bgm, o.bgmVol ?? 0.6, 0, 0);
      for (const k of o.clips || []) await place(k.blob, k.vol ?? 1, Math.max(0, k.start), k.offset, k.len);
      const r = await off.startRendering();
      bgmL = r.getChannelData(0);
      bgmR = r.getChannelData(1);
    } catch (e) { console.error(e); }
  }

  /** 검정 화면(+영상 클립) cnt 프레임과 그만큼의 음악·사운드 클립 소리. 컷 사이 빈칸·그림 뒤 꼬리 */
  const blank = async (cnt: number, t0: number, label: string) => {
    for (let k = Math.max(0, inF - fi); k < cnt; k++) {
      if (err) throw err;
      await wait();
      if (k % o.fps === 0) progress(`영상 만드는 중… ${label} ${Math.round((Math.max(0, fi + k - inF) / outFrames) * 100)}%`);
      const t = t0 + (k + 0.5) / o.fps;
      g.fillStyle = '#000';
      g.fillRect(0, 0, cv.width, cv.height);
      if (o.vclips?.length) await paintAt(g, o.w, o.h, cuts, starts, t, cache, { vclips: o.vclips, pool, mode: 'exact', sound: false });
      const f = new VideoFrame(cv, { timestamp: Math.round((fi + k - inF) * usPerFrame) });
      venc.encode(f, { keyFrame: keyAt(fi + k) });
      f.close();
    }
    if (aenc) {
      const end = Math.round(((fi + cnt) / o.fps) * SR);
      const CH = 4096;
      for (let s = Math.max(aPos, inS); s < end; s += CH) {
        if (err) throw err;
        await wait();
        const m = Math.min(CH, end - s);
        const data = new Float32Array(m * 2);
        if (bgmL && bgmR) for (let q = 0; q < m && s + q < bgmL.length; q++) { data[q] = bgmL[s + q]; data[m + q] = bgmR[s + q]; }
        const ad = new AudioData({ format: 'f32-planar', sampleRate: SR, numberOfFrames: m, numberOfChannels: 2, timestamp: Math.round(((s - inS) / SR) * 1e6), data });
        aenc.encode(ad);
        ad.close();
      }
      aPos = Math.max(aPos, end);
    }
    fi += cnt;
  };

  for (let ci = 0; ci < cuts.length; ci++) {
    const c = cuts[ci];
    // 앞 빈칸 (자유 배치)
    const gn = Math.min(gapF(c), totalFrames - fi);
    if (gn > 0) {
      if (fi + gn <= inF) { fi += gn; aPos = Math.round((fi / o.fps) * SR); }
      else await blank(gn, starts[ci] - gn / o.fps, '빈칸');
    }
    const nFull = Math.max(1, Math.round(durOf(c) * o.fps));
    const n = Math.min(nFull, totalFrames - fi);
    if (n <= 0) break;
    // 인 앞에서 끝나는 컷은 통째로 건너뛴다
    if (fi + n <= inF) { fi += n; aPos = Math.round((fi / o.fps) * SR); continue; }
    progress(`영상 만드는 중… 컷 ${ci + 1}/${cuts.length} · ${Math.round((Math.max(0, fi - inF) / outFrames) * 100)}%`);
    for (let k = Math.max(0, inF - fi); k < n; k++) {
      if (err) throw err;
      await wait();
      const tt = (k / nFull) * durOf(c);
      const ts = Math.round((fi + k - inF) * usPerFrame);
      const key = keyAt(fi + k);
      // 카메라·전환·키가 없는 구간은 앞 프레임을 그대로 다시 쓴다
      const still = isStatic(cuts, ci, tt, starts[ci] + tt, o.vclips);
      if (bh) {
        if (still && picCut === ci) g.drawImage(pic!, 0, 0);
        else {
          await paintAt(g, o.w, o.h, cuts, starts, starts[ci] + tt, cache, o.vclips?.length ? { vclips: o.vclips, pool, mode: 'exact', sound: false } : undefined);
          if (still) { const pg = pic!.getContext('2d')!; pg.clearRect(0, 0, o.w, o.h); pg.drawImage(cv, 0, 0, o.w, o.h, 0, 0, o.w, o.h); picCut = ci; }
        }
        const gf = ft.start[ci] + k;
        drawBand(g, o, bh, c, gf, gf - ft.shotStart[ci], ft.shotLen[ci], k, nFull, ft.shotPanels[ci]);
        const f = new VideoFrame(cv, { timestamp: ts });
        venc.encode(f, { keyFrame: key });
        f.close();
        continue;
      }
      if (still && hold && holdCut === ci) {
        const f = new VideoFrame(hold, { timestamp: ts });
        venc.encode(f, { keyFrame: key });
        f.close();
        continue;
      }
      await paintAt(g, o.w, o.h, cuts, starts, starts[ci] + tt, cache, o.vclips?.length ? { vclips: o.vclips, pool, mode: 'exact', sound: false } : undefined);
      overlay(c, o, g);
      const f = new VideoFrame(cv, { timestamp: ts });
      venc.encode(f, { keyFrame: key });
      if (still) { hold?.close(); hold = f; holdCut = ci; }
      else f.close();
    }

    if (aenc) {
      // 이 컷 길이(프레임 기준)만큼 소리를 넣는다. 소리가 없으면 무음
      const end = Math.round(((fi + n) / o.fps) * SR);
      const len = end - aPos;
      const buf = o.sound ? await cutAudio(c, len) : null;
      const L = buf ? buf.getChannelData(0) : null;
      const R = buf ? buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0) : null;
      const CH = 4096;
      for (let s = Math.max(0, inS - aPos); s < len; s += CH) {
        if (err) throw err;
        await wait();
        const m = Math.min(CH, len - s);
        const data = new Float32Array(m * 2);
        if (L && R) { data.set(L.subarray(s, s + m), 0); data.set(R.subarray(s, s + m), m); }
        if (bgmL && bgmR) {
          const at = aPos + s;
          for (let q = 0; q < m && at + q < bgmL.length; q++) { data[q] += bgmL[at + q]; data[m + q] += bgmR[at + q]; }
        }
        const ad = new AudioData({ format: 'f32-planar', sampleRate: SR, numberOfFrames: m, numberOfChannels: 2, timestamp: Math.round(((aPos + s - inS) / SR) * 1e6), data });
        aenc.encode(ad);
        ad.close();
      }
      aPos = end;
    }
    fi += n;
  }
  // 그림 뒤 꼬리: 전체 길이까지 검정 화면 + 영상 클립, 소리는 음악·사운드 클립만
  if (totalFrames > fi) {
    const picEnd = starts.length ? starts[starts.length - 1] + durOf(cuts[cuts.length - 1]) : 0;
    await blank(totalFrames - fi, picEnd, '그림 뒤');
  }
  hold?.close();
  pool.dispose();
  progress('영상 마무리 중…');
  await venc.flush();
  if (aenc) await aenc.flush();
  if (err) throw err;
  venc.close();
  aenc?.close();
  muxer.finalize();
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}
