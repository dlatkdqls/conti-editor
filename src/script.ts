// 대본(대사집)과 음성 파일 이름에서 컷 번호를 읽는다
import { pad } from './model';

export interface ScriptLine {
  no: string; // C007
  sub: number; // 007-2 → 2 (없으면 0)
  speaker: string; // 토끼
  direction: string; // 궁금해서 작게…
  text: string;
}

/**
 * 대사집 형식:
 *   컷 007-1  |  00:21.00  |  토끼 · 궁금해서 작게
 *   안녕? 무슨 소리지?
 * 한 줄짜리도 읽는다: "C007 토끼: 안녕?" / "컷 007-2 토끼: 안녕?"
 */
export function parseScript(text: string): ScriptLine[] {
  const out: ScriptLine[] = [];
  const lines = text.replace(/^﻿/, '').split(/\r?\n/);
  const head = /^\s*(?:컷|cut|C)\s*(\d{1,4})(?:\s*[-_]\s*(\d{1,3}))?\s*(.*)$/i;
  let cur: ScriptLine | null = null;
  const flush = () => { if (cur && cur.text.trim()) out.push({ ...cur, text: cur.text.trim() }); cur = null; };
  for (const raw of lines) {
    const line = raw.trim();
    const m = head.exec(line);
    if (m) {
      flush();
      const rest = m[3].trim();
      // "| 00:21.00 | 토끼 · 지시" 같은 머리줄
      const parts = rest.split('|').map((x) => x.trim()).filter((x) => x && !/^\d{1,2}:\d{2}(?:[.:]\d+)?$/.test(x));
      let info = parts.join(' ');
      let text = '';
      // 한 줄짜리: "토끼: 대사"
      const one = /^([^:：·|]{1,20})\s*[:：]\s*(.+)$/.exec(info);
      if (one && !rest.includes('|')) { info = one[1]; text = one[2]; }
      const [speaker, ...dir] = info.split(/\s*·\s*/);
      cur = { no: 'C' + pad(+m[1], 3), sub: m[2] ? +m[2] : 0, speaker: (speaker || '').trim(), direction: dir.join(' · ').trim(), text };
      continue;
    }
    if (!cur) continue;
    if (!line) { if (cur.text) flush(); continue; }
    cur.text += (cur.text ? '\n' : '') + line;
  }
  flush();
  return out;
}

/** 음성 파일 이름에서 컷 번호: C007, 컷007, 007-1, EP01_007_2 … */
export function voiceNo(name: string): { no: string; sub: number } | null {
  const base = name.replace(/\.[^.]+$/, '');
  let m = /(?:^|[^A-Za-z])C(\d{2,4})(?:[-_](\d{1,2}))?(?!\d)/i.exec(base) || /컷\s*(\d{1,4})(?:[-_](\d{1,2}))?/.exec(base);
  if (!m) {
    // 숫자 세 자리 (EP01처럼 글자 바로 뒤 숫자는 건너뛴다)
    m = /(?:^|[^\dA-Za-z])(\d{3})(?:[-_](\d{1,2}))?(?!\d)/.exec(base);
  }
  return m ? { no: 'C' + pad(+m[1], 3), sub: m[2] ? +m[2] : 0 } : null;
}
