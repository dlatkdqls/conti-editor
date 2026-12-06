// 영상(MP4) 내보내기: 컷마다 정한 시간대로 그림을 넣고, 컷 사운드를 섞는다
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import type { Cut } from './model';
import { compositeCut, drawCamFrame, FONT, wrapLines, type Bg } from './render';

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

/** 한 컷 그림을 영상 크기에 맞춘 캔버스로 (k = 컷 안 진행 0~1, 카메라 움직임용) */
function cutFrame(c: Cut, im: HTMLCanvasElement, k: number, o: VideoOpts, cv: HTMLCanvasElement): void {
  const g = cv.getContext('2d')!;
  g.fillStyle = '#000';
  g.fillRect(0, 0, o.w, o.h);
  drawCamFrame(g, im, c, k, o.w, o.h);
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
  const vcodec = await pickVideoCodec(o.w, o.h, o.fps);
  const hasSound = o.sound && (cuts.some((c) => c.sound) || !!o.bgm);
  const acodec = hasSound ? await pickAudioCodec() : null;

  const muxer = new Muxer({
    target: new ArrayBufferTarget(),
    video: { codec: 'avc', width: o.w, height: o.h, frameRate: o.fps },
    ...(acodec ? { audio: { codec: acodec.mux, numberOfChannels: 2, sampleRate: SR } } : {}),
    fastStart: 'in-memory',
    firstTimestampBehavior: 'offset',
  });

  let err: unknown = null;
  const venc = new VideoEncoder({ output: (ch, meta) => muxer.addVideoChunk(ch, meta), error: (e) => { err = e; } });
  venc.configure({ codec: vcodec, width: o.w, height: o.h, bitrate: Math.round(o.w * o.h * o.fps * 0.08), framerate: o.fps });
  const aenc = acodec ? new AudioEncoder({ output: (ch, meta) => muxer.addAudioChunk(ch, meta), error: (e) => { err = e; } }) : null;
  aenc?.configure({ codec: acodec!.enc, sampleRate: SR, numberOfChannels: 2, bitrate: 128000 });

  const cv = document.createElement('canvas');
  cv.width = o.w;
  cv.height = o.h;
  const totalFrames = cuts.reduce((t, c) => t + Math.max(1, Math.round(durOf(c) * o.fps)), 0);
  let fi = 0;
  let aPos = 0; // 소리 위치(샘플)
  const usPerFrame = 1e6 / o.fps;
  const wait = async () => { while (venc.encodeQueueSize > 20 || (aenc && aenc.encodeQueueSize > 20)) await new Promise((r) => setTimeout(r, 5)); };
  // 전체 음악을 영상 길이만큼 미리 풀어 둔다
  let bgmL: Float32Array | null = null, bgmR: Float32Array | null = null;
  if (aenc && o.bgm) {
    progress('음악 준비 중…');
    try {
      const total = Math.max(1, Math.round((totalFrames / o.fps) * SR));
      const off = new OfflineAudioContext(2, total, SR);
      const buf = await off.decodeAudioData(await o.bgm.arrayBuffer());
      const src = off.createBufferSource();
      const gain = off.createGain();
      gain.gain.value = o.bgmVol ?? 0.6;
      src.buffer = buf;
      src.connect(gain).connect(off.destination);
      src.start(0);
      const r = await off.startRendering();
      bgmL = r.getChannelData(0);
      bgmR = r.getChannelData(1);
    } catch (e) { console.error(e); }
  }

  for (let ci = 0; ci < cuts.length; ci++) {
    const c = cuts[ci];
    const n = Math.max(1, Math.round(durOf(c) * o.fps));
    progress(`영상 만드는 중… 컷 ${ci + 1}/${cuts.length} · ${Math.round((fi / totalFrames) * 100)}%`);
    const im = await compositeCut(c, Math.max(o.w, o.h) * (c.cam ? 2.5 : 1.2), o.bg);
    if (c.cam) {
      // 카메라가 움직이는 컷은 프레임마다 새로 그린다
      for (let k = 0; k < n; k++) {
        if (err) throw err;
        await wait();
        cutFrame(c, im, n > 1 ? k / (n - 1) : 0, o, cv);
        const f = new VideoFrame(cv, { timestamp: Math.round((fi + k) * usPerFrame) });
        venc.encode(f, { keyFrame: k === 0 || (fi + k) % (o.fps * 2) === 0 });
        f.close();
      }
    } else {
      cutFrame(c, im, 0, o, cv);
      const base = new VideoFrame(cv, { timestamp: Math.round(fi * usPerFrame) });
      for (let k = 0; k < n; k++) {
        if (err) throw err;
        await wait();
        const f = k === 0 ? base : new VideoFrame(base, { timestamp: Math.round((fi + k) * usPerFrame) });
        venc.encode(f, { keyFrame: k === 0 || (fi + k) % (o.fps * 2) === 0 });
        if (k !== 0) f.close();
      }
      base.close();
    }

    if (aenc) {
      // 이 컷 길이(프레임 기준)만큼 소리를 넣는다. 소리가 없으면 무음
      const end = Math.round(((fi + n) / o.fps) * SR);
      const len = end - aPos;
      const buf = o.sound ? await cutAudio(c, len) : null;
      const L = buf ? buf.getChannelData(0) : null;
      const R = buf ? buf.getChannelData(buf.numberOfChannels > 1 ? 1 : 0) : null;
      const CH = 4096;
      for (let s = 0; s < len; s += CH) {
        if (err) throw err;
        await wait();
        const m = Math.min(CH, len - s);
        const data = new Float32Array(m * 2);
        if (L && R) { data.set(L.subarray(s, s + m), 0); data.set(R.subarray(s, s + m), m); }
        if (bgmL && bgmR) {
          const at = aPos + s;
          for (let q = 0; q < m && at + q < bgmL.length; q++) { data[q] += bgmL[at + q]; data[m + q] += bgmR[at + q]; }
        }
        const ad = new AudioData({ format: 'f32-planar', sampleRate: SR, numberOfFrames: m, numberOfChannels: 2, timestamp: Math.round(((aPos + s) / SR) * 1e6), data });
        aenc.encode(ad);
        ad.close();
      }
      aPos = end;
    }
    fi += n;
  }
  progress('영상 마무리 중…');
  await venc.flush();
  if (aenc) await aenc.flush();
  if (err) throw err;
  venc.close();
  aenc?.close();
  muxer.finalize();
  return new Blob([muxer.target.buffer], { type: 'video/mp4' });
}
