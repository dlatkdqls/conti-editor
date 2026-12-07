// DaVinci Resolve(무료 포함)로 넘기기: FCPXML 1.8 + 컷 그림·영상·소리 파일
// Resolve: 파일 → 가져오기 → 타임라인 (Ctrl+Shift+I) 로 .fcpxml 을 열면 순서·길이·소리 자리가 그대로 깔린다.
import type { Cut, Project } from './model';
import { compositeCut, type Bg } from './render';
import { camCrop, baseName } from './exporter';
import { canvasToBlob } from './storage';
import { durOf, layoutCuts } from './frames';

export interface ResolveOpts {
  fps: number;
  bg: Bg;
  /** Resolve에서 열 PC 폴더 (예: D:\작업\EP01\EDIT). 비우면 파일 이름만 적는다 (Resolve에서 다시 연결) */
  dir: string;
  /** 소리·영상 길이 (초) */
  dur: (b: Blob, kind: 'a' | 'v') => Promise<number>;
  progress: (s: string) => void;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/\n/g, '&#10;');
const safe = (s: string) => s.replace(/[\\/:*?"<>|\s]+/g, '_');
const extOf = (b: Blob, name: string) => (/\.(\w{2,4})$/.exec(name)?.[1] || (b.type.split('/')[1] || 'bin').replace('mpeg', 'mp3').replace('quicktime', 'mov').replace('x-wav', 'wav').replace('wave', 'wav')).toLowerCase();

/** 내용 확인용 키: 크기 + 앞 1MB 해시 */
async function contentKey(b: Blob): Promise<string> {
  const head = await b.slice(0, 1 << 20).arrayBuffer();
  const h = new Uint8Array(await crypto.subtle.digest('SHA-256', head));
  return b.size + ':' + Array.from(h.slice(0, 12), (x) => x.toString(16).padStart(2, '0')).join('');
}

function fileUrl(dir: string, name: string): string {
  const d = dir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!d) return encodeURIComponent(name);
  const parts = d.split('/').map((p, i) => (i === 0 && /^[A-Za-z]:$/.test(p) ? p : encodeURIComponent(p)));
  return 'file:///' + [...parts, encodeURIComponent(name)].join('/').replace(/^\/+/, '');
}

export async function exportResolve(p: Project, o: ResolveOpts): Promise<File[]> {
  const fps = o.fps;
  const T = (sec: number) => { const f = Math.round(sec * fps); return f ? `${f}/${fps}s` : '0s'; };
  const F = (sec: number) => Math.round(sec * fps);
  const name = baseName(p);
  const cuts = p.cuts;
  const { starts, total } = layoutCuts(cuts);
  const W = cuts[0]?.w || 1920, H = cuts[0]?.h || 1080;
  const files: File[] = [];
  const used = new Set<string>();
  const uniq = (n: string) => { let s = n, i = 2; while (used.has(s.toLowerCase())) s = n.replace(/(\.\w+)$/, `_${i++}$1`); used.add(s.toLowerCase()); return s; };

  // 자원 (그림·영상·소리 파일)
  const res: string[] = [`    <format id="r0" frameDuration="1/${fps}s" width="${W}" height="${H}"/>`];
  let rid = 1;
  // 같은 내용 파일은 한 번만 (잘라 쓴 클립·영상에서 뗀 소리), 자원은 파일·종류마다 하나
  const fileOf = new Map<string, string>();
  const assetOf = new Map<string, { id: string; dur: number }>();
  const addAsset = async (b: Blob, fname: string, kind: 'a' | 'v' | 'vm' | 'still'): Promise<{ id: string; dur: number }> => {
    const key = await contentKey(b);
    let fn = fileOf.get(key);
    if (!fn) { fn = uniq(fname); fileOf.set(key, fn); files.push(new File([b], fn, { type: b.type })); }
    const had = assetOf.get(fn + '|' + kind);
    if (had) return had;
    const id = 'r' + rid++;
    const dur = kind === 'still' ? 0 : await o.dur(b, kind === 'vm' ? 'v' : kind);
    const src = esc(fileUrl(o.dir, fn));
    const aud = 'hasAudio="1" audioSources="1" audioChannels="2" audioRate="48000"';
    res.push(kind === 'still'
      ? `    <asset id="${id}" name="${esc(fn)}" src="${src}" start="0s" duration="0s" hasVideo="1" format="r0"/>`
      : kind === 'v' || kind === 'vm'
        ? `    <asset id="${id}" name="${esc(fn)}" src="${src}" start="0s" duration="${T(dur)}" hasVideo="1" format="r0"${kind === 'v' ? ' ' + aud : ''}/>`
        : `    <asset id="${id}" name="${esc(fn)}" src="${src}" start="0s" duration="${T(dur)}" ${aud}/>`);
    const r = { id, dur };
    assetOf.set(fn + '|' + kind, r);
    return r;
  };

  // 줄기(spine): 컷 그림. 붙는 클립은 그 시간에 있는 컷에 매단다
  interface Item { at: number; len: number; head: string; kids: string[]; tag?: string }
  const items: Item[] = [];
  for (let i = 0; i < cuts.length; i++) {
    const c = cuts[i];
    const tag = c.tag || c.no;
    o.progress(`Resolve용 컷 그림… ${i + 1}/${cuts.length}`);
    const cv = c.cam ? await camCrop(c, 0, o.bg) : await compositeCut(c, 0, o.bg);
    const a = await addAsset(await canvasToBlob(cv), `${name}_${safe(tag)}.png`, 'still');
    // 자유 배치 빈칸은 줄기에 빈 자리(gap)로
    if (c.gap && c.gap > 0) {
      const g0 = i ? F(starts[i - 1]) + F(durOf(cuts[i - 1])) : 0;
      const gl = F(starts[i]) - g0;
      if (gl > 0) items.push({ at: g0 / fps, len: gl / fps, kids: [], tag: 'gap', head: `<gap name="Gap" offset="${g0 ? `${g0}/${fps}s` : '0s'}" duration="${gl}/${fps}s" start="0s">` });
    }
    const note = [c.dialogue.trim() && `대사: ${c.dialogue.trim()}`, c.memo.trim() && `메모: ${c.memo.trim()}`].filter(Boolean).join(' / ');
    items.push({
      at: starts[i], len: durOf(c), kids: [],
      head: `<video ref="${a.id}" offset="${T(starts[i])}" name="${esc(tag)}" duration="${T(durOf(c))}" start="0s">\n          <marker start="0s" duration="1/${fps}s" value="${esc(tag)}"${note ? ` note="${esc(note)}"` : ''}/>`,
    });
  }
  // 줄(lane)마다 클립을 모아, 줄 하나를 묶음(secondary storyline) 하나로 넘긴다.
  // Resolve는 붙는 클립의 lane 번호를 무시하고 빈 줄부터 채우므로, 묶음으로 넘겨야 줄 순서가 지켜진다.
  const lanes = new Map<number, { at: number; len: number; body: string }[]>();
  const add = (lane: number, at: number, len: number, body: string) => {
    if (!lanes.has(lane)) lanes.set(lane, []);
    lanes.get(lane)!.push({ at: F(at), len: F(len), body });
  };
  const vol = (v: number, mute = false) => (mute ? '<adjust-volume amount="-96dB"/>' : Math.abs(v - 1) > 0.01 ? `<adjust-volume amount="${(20 * Math.log10(Math.max(0.001, v))).toFixed(1)}dB"/>` : '');

  // 영상 클립 (생성 영상 판 포함): 영상 트랙 번호 + 1 줄
  const vcs = (p.vclips || []).filter((k) => !p.mute?.vtr?.[k.track]);
  for (let i = 0; i < vcs.length; i++) {
    const k = vcs[i];
    o.progress(`Resolve용 영상… ${i + 1}/${vcs.length}`);
    const a = await addAsset(k.blob, safe(k.name.replace(/\.\w+$/, '')) + '.' + extOf(k.blob, k.name), k.audio ? 'v' : 'vm');
    const sc = Math.abs(k.w - 1) > 0.01 ? `<adjust-transform scale="${k.w.toFixed(3)} ${k.w.toFixed(3)}"/>` : '';
    add(k.track + 1, k.start, k.len, `<asset-clip ref="${a.id}" offset="__OFF__" name="${esc(k.name)}" duration="${T(k.len)}" start="${T(k.offset)}">${sc}${k.audio ? vol(k.vol) : ''}</asset-clip>`);
  }
  // 컷 사운드: -1 줄 (컷 길이에서 자른다)
  if (!p.mute?.snd) for (let i = 0; i < cuts.length; i++) {
    const c = cuts[i];
    if (!c.sound) continue;
    const a = await addAsset(c.sound, `${name}_${safe(c.tag || c.no)}_${safe((c.soundName || 'sound').replace(/\.\w+$/, ''))}.${extOf(c.sound, c.soundName || '')}`, 'a');
    const len = Math.min(a.dur || durOf(c), durOf(c));
    if (F(len) < 1) continue;
    add(-1, starts[i], len, `<asset-clip ref="${a.id}" offset="__OFF__" name="${esc(c.soundName || 'sound')}" duration="${T(len)}" start="0s"/>`);
  }
  // 사운드 클립: -(트랙+2) 줄
  const acs = (p.clips || []).filter((k) => !p.mute?.tr?.[k.track]);
  for (const k of acs) {
    const a = await addAsset(k.blob, safe(k.name.replace(/\.\w+$/, '')) + '.' + extOf(k.blob, k.name), 'a');
    if (F(k.len) < 1) continue;
    add(-(k.track + 2), k.start, k.len, `<asset-clip ref="${a.id}" offset="__OFF__" name="${esc(k.name)}" duration="${T(k.len)}" start="${T(k.offset)}">${vol(k.vol)}</asset-clip>`);
  }
  // 전체 음악: 맨 아래 줄
  if (p.bgm && !p.mute?.bgm) {
    const a = await addAsset(p.bgm, `${name}_음악.${extOf(p.bgm, p.bgmName || '')}`, 'a');
    const len = Math.min(a.dur || total, total);
    if (F(len) >= 1) add(-((p.atracks || 2) + 2), 0, len, `<asset-clip ref="${a.id}" offset="__OFF__" name="${esc(p.bgmName || '음악')}" duration="${T(len)}" start="0s">${vol(p.bgmVol)}</asset-clip>`);
  }

  // 줄 번호를 빈틈없이 다시 매기고(영상 1,2… / 소리 -1,-2…), 한 줄 안에서 겹치면 다음 줄로 넘긴다
  const fr = (n: number) => (n ? `${n}/${fps}s` : '0s');
  const stories: string[] = [];
  let end = items.reduce((m, x) => Math.max(m, F(x.at + x.len)), 0);
  for (const sign of [1, -1]) {
    let next = sign;
    for (const lane of [...lanes.keys()].filter((l) => Math.sign(l) === sign).sort((a, b) => Math.abs(a) - Math.abs(b))) {
      let rest = lanes.get(lane)!.sort((a, b) => a.at - b.at);
      while (rest.length) {
        const keep: typeof rest = [], over: typeof rest = [];
        let t = 0;
        for (const c of rest) { if (c.at >= t) { keep.push(c); t = c.at + c.len; } else over.push(c); }
        const parts: string[] = [];
        t = 0;
        for (const c of keep) {
          if (c.at > t) parts.push(`<gap name="Gap" offset="${fr(t)}" duration="${fr(c.at - t)}" start="0s"/>`);
          parts.push(c.body.replace('__OFF__', fr(c.at)));
          t = c.at + c.len;
        }
        end = Math.max(end, t);
        stories.push(`<spine lane="${next}" offset="0s">\n            ${parts.join('\n            ')}\n          </spine>`);
        next += sign;
        rest = over;
      }
    }
  }
  // 묶음은 모두 첫 컷(0초)에 매단다
  if (items.length && stories.length) items[0].kids.push(...stories);
  const spine = items.map((x) => `        ${x.head}${x.kids.map((k) => `\n          ${k}`).join('')}\n        </${x.tag || 'video'}>`).join('\n');
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE fcpxml>
<fcpxml version="1.8">
  <resources>
${res.join('\n')}
  </resources>
  <library>
    <event name="${esc(name)}">
      <project name="${esc(name)}">
        <sequence format="r0" duration="${fr(end)}" tcStart="0s" tcFormat="NDF" audioLayout="stereo" audioRate="48k">
          <spine>
${spine}
          </spine>
        </sequence>
      </project>
    </event>
  </library>
</fcpxml>
`;
  const readme = [
    `[${name}] DaVinci Resolve 넘기기 (${cuts.length}컷, ${fps}fps, ${W}×${H})`,
    '',
    '1. 이 파일들을 모두 한 폴더에 둡니다' + (o.dir.trim() ? `: ${o.dir.trim()}` : '.'),
    '2. Resolve에서 새 프로젝트를 열고, 프로젝트 설정의 타임라인 프레임 레이트를 ' + fps + '로 맞춥니다.',
    '3. 파일 → 가져오기 → 타임라인 (Ctrl+Shift+I) → ' + name + '_Resolve.fcpxml',
    '   "소스 클립을 미디어 풀에 자동으로 가져오기"를 켜 둡니다.',
    '4. 파일을 못 찾으면(빨간 클립) 미디어 풀에서 클립을 모두 고르고 오른쪽 클릭 → 선택한 클립 다시 연결 → 이 폴더를 고릅니다.',
    '',
    '줄 구성: V1 = 콘티 그림(카메라 시작 화면), V2~ = 영상 트랙(🎬 생성 영상 판 포함)',
    '         A1 = 컷 사운드(대사), A2~ = 사운드 트랙, 맨 아래 = 전체 음악',
    '컷마다 마커에 컷 번호·대사·메모가 들어 있습니다.',
    '카메라 움직임·전환·글자 레이어 움직임은 넘어가지 않습니다 (그림은 카메라 시작 화면).',
  ].join('\r\n');
  files.unshift(new File([readme], `${name}_Resolve_읽어보기.txt`, { type: 'text/plain' }));
  files.unshift(new File([xml], `${name}_Resolve.fcpxml`, { type: 'application/xml' }));
  return files;
}
