// 영상(MP4) 내보내기: 컷마다 정한 시간대로 그림을 넣고, 컷 사운드를 섞는다
import { ArrayBufferTarget, Muxer } from 'mp4-muxer';
import type { AudioClip, Cut, VideoClip } from './model';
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
  const vcodec = await pickVideoCodec(o.w, o.h, o.fps);
  const hasSound = (o.sound && cuts.some((c) => c.sound)) || !!o.bgm || !!o.clips?.length;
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
  const g = cv.getContext('2d')!;
  const { starts } = layoutCuts(cuts);
  const cache = new ImgCache(o.bg, Math.round(Math.max(o.w, o.h) * 1.2), 4);
  let hold: VideoFrame | null = null, holdCut = -1;
  const pool = new VideoPool();
  const totalFrames = cuts.reduce((t, c) => t + Math.max(1, Math.round(durOf(c) * o.fps)), 0);
  let fi = 0;
  let aPos = 0; // 소리 위치(샘플)
  const usPerFrame = 1e6 / o.fps;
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

  for (let ci = 0; ci < cuts.length; ci++) {
    const c = cuts[ci];
    const n = Math.max(1, Math.round(durOf(c) * o.fps));
    progress(`영상 만드는 중… 컷 ${ci + 1}/${cuts.length} · ${Math.round((fi / totalFrames) * 100)}%`);
    for (let k = 0; k < n; k++) {
      if (err) throw err;
      await wait();
      const tt = (k / n) * durOf(c);
      const ts = Math.round((fi + k) * usPerFrame);
      const key = k === 0 || (fi + k) % (o.fps * 2) === 0;
      // 카메라·전환·키가 없는 구간은 앞 프레임을 그대로 다시 쓴다
      const still = isStatic(cuts, ci, tt, starts[ci] + tt, o.vclips);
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
