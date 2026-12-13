// 수정 기록 (저작권 증빙용): 사람이 앱에서 직접 고친 내용을 시각·위치·지운 글·넣은 글로 남긴다.
// 기록은 지우거나 고치지 않고 덧붙이기만 하며, 앞 기록과 이어지는 해시(h)로 사슬을 만든다.
export interface LogEntry {
  /** 끝난 시각 (UTC ISO) */
  t: string;
  /** 시작 시각 (고치기 시작) */
  t0?: string;
  /** 어디: 예) 컷 C001 대사 / 대본집 「1화 대본집」 */
  where: string;
  /** 바뀐 곳 (글자 위치) · 지운 글 · 넣은 글 */
  pos?: number; del?: string; ins?: string;
  /** 글자 색을 바꿨는지 */
  color?: boolean;
  /** 그 밖의 일 (불러오기·연동·삭제 등) */
  note?: string;
  /** 연동으로 함께 바뀐 컷 */
  cuts?: string[];
  /** 기기 (PC/탭) */
  dev?: string;
  /** 해시 사슬: sha256(앞 기록 h + 이 기록) */
  h?: string;
}

/** 두 글에서 바뀐 한 구간 (앞·뒤 같은 부분을 뺀 가운데) */
export function diffText(a: string, b: string): { pos: number; del: string; ins: string } {
  let p = 0;
  const m = Math.min(a.length, b.length);
  while (p < m && a[p] === b[p]) p++;
  let f = 0;
  while (f < m - p && a[a.length - 1 - f] === b[b.length - 1 - f]) f++;
  return { pos: p, del: a.slice(p, a.length - f), ins: b.slice(p, b.length - f) };
}

let sink: ((e: LogEntry) => void) | null = null;
export function setLogSink(fn: (e: LogEntry) => void) { sink = fn; }
export const device = () => (matchMedia('(pointer: coarse)').matches ? '탭' : 'PC');
export function logEvent(e: Omit<LogEntry, 't' | 'dev'> & { t?: string }) {
  sink?.({ ...e, t: e.t || new Date().toISOString(), dev: device() });
}

/** 기록에 해시를 잇는다 (앞 기록 h + 이 기록 JSON) */
export async function chain(prev: string, e: LogEntry): Promise<string> {
  const { h: _h, ...rest } = e;
  void _h;
  const data = new TextEncoder().encode(prev + JSON.stringify(rest));
  if (!crypto?.subtle) return '';
  const d = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const kst = (iso: string) => {
  const d = new Date(iso);
  const z = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}:${z(d.getSeconds())}`;
};
const cell = (s: string, max = 300) => {
  const t = s.length > max ? s.slice(0, max) + ` …(+${s.length - max}자)` : s;
  return t.replace(/\|/g, '｜').replace(/\n/g, '↵ ');
};

/** 내보내기용 마크다운 (표 + 원본 JSON) */
export function logMarkdown(projectName: string, log: LogEntry[]): string {
  const out = [
    `# ${projectName} 수정 기록`,
    '',
    `- 내보낸 시각: ${kst(new Date().toISOString())} (이 기기 시간)`,
    `- 기록 ${log.length}건 · 처음 ${log[0] ? kst(log[0].t0 || log[0].t) : '-'} · 마지막 ${log.length ? kst(log[log.length - 1].t) : '-'}`,
    '- 콘티 편집기(스툴) 안에서 사람이 직접 입력·수정한 내용을 고칠 때마다 자동으로 남긴 기록입니다. 기록은 덧붙이기만 하고, 각 줄의 해시는 앞 줄 해시와 이어집니다(SHA-256).',
    '',
    '| # | 시각 | 기기 | 어디 | 지운 글 | 넣은 글 | 그 밖 | 해시 앞 8자 |',
    '|---|---|---|---|---|---|---|---|',
  ];
  log.forEach((e, i) => {
    const other = [e.color ? '글자 색 바꿈' : '', e.note || '', e.cuts?.length ? `연동 컷: ${e.cuts.join(', ')}` : ''].filter(Boolean).join(' · ');
    out.push(`| ${i + 1} | ${e.t0 && e.t0 !== e.t ? `${kst(e.t0)} ~ ${kst(e.t).slice(11)}` : kst(e.t)} | ${e.dev || ''} | ${cell(e.where)} | ${cell(e.del || '')} | ${cell(e.ins || '')} | ${cell(other)} | ${(e.h || '').slice(0, 8)} |`);
  });
  out.push('', '## 원본 기록 (JSON)', '', '```json', JSON.stringify(log, null, 1), '```', '');
  return out.join('\n');
}
