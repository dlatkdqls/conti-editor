// 📜 대본집 · 가사지: 프로젝트(.ddsb) 안에 함께 넣어 두고 고치는 글 문서
import { uid, type Project, type TextDoc } from './model';
import { RichField, shiftSpans, colorStrip } from './richtext';
import { applyLinked, headOf, linkedText } from './doclink';
import type { Cut } from './model';
import { logEvent, logMarkdown } from './editlog';
import { logPdf } from './logpdf';
import { canFolder, pickFolder, folderName, saveToFolder, baseFileName } from './savefolder';

const KIND_LABEL: Record<TextDoc['kind'], string> = { script: '📜 대본집', lyrics: '🎵 가사지', note: '📝 메모' };

export interface DocsHost {
  project: () => Project;
  changed: () => void;
  gotoCut: (no: string) => boolean;
  toast: (m: string, ms?: number) => void;
  /** 연동 문서에서 컷 대사·메모를 고쳤을 때 */
  cutsEdited: (cuts: Cut[]) => void;
}

export class DocsWindow {
  readonly win: HTMLDivElement;
  private tabs: HTMLDivElement;
  private field: RichField;
  private cur: TextDoc | null = null;
  private title: HTMLInputElement;
  private jump: HTMLButtonElement;
  private info: HTMLSpanElement;
  private touched = new Set<string>();

  constructor(private host: DocsHost) {
    const w = document.createElement('div');
    w.id = 'docsWin';
    w.hidden = true;
    w.innerHTML = `
      <div class="dw-head" title="끌어서 옮기기">
        <b>📜 대본 · 가사</b><span class="grow"></span>
        <button class="mini" data-a="log" title="수정 기록(언제·어디를·무엇으로 고쳤는지)을 PDF(제출·인쇄용)와 .md(원본)로 내보내기 — 저작권 증빙용">🧾 수정 기록</button>
        <button class="mini" data-a="fs" title="글자 작게">가−</button>
        <button class="mini" data-a="fl" title="글자 크게">가+</button>
        <button class="mini" data-a="close" title="닫기">✕</button>
      </div>
      <div class="dw-tabs"></div>
      <div class="row wrap dw-tools">
        <input class="dw-title" placeholder="문서 이름" />
        <button class="mini primary" data-a="save" title="저장: 정해 둔 폴더에 최신 파일을 두고, 전에 있던 것은 _버전 폴더로 (Ctrl+S)">💾 저장</button>
        <button class="mini" data-a="folder" title="💾 저장할 폴더 고르기 (PC)">📁</button>
        <button class="mini" data-a="import" title=".md · .txt 파일을 새 문서로">📥 불러오기</button>
        <button class="mini" data-a="export" title="이 문서를 .md 파일로">📤 내보내기</button>
        <button class="mini" data-a="copy" title="글 전체 복사 (채팅에 붙여 넣기)">📋 복사</button>
        <button class="mini" data-a="link" title="켜면 이 문서와 컷 대사·메모가 서로 같이 바뀝니다">🔗 컷과 연동</button>
        <button class="mini dw-del" data-a="del" title="이 문서 완전히 삭제 (되돌릴 수 없음) · 탭만 치우려면 탭의 ×">🗑 삭제</button>
        <span class="grow"></span>
        <button class="mini primary" data-a="jump" hidden></button>
      </div>
      <div class="row dw-colors"></div>
      <div class="dw-banner" hidden><span>이 문서는 컷과 <b>연동되어 있지 않아요</b>. 연동하면 문서와 컷 대사·메모가 서로 같이 바뀝니다.</span><button class="mini primary" data-a="link">🔗 지금 연동하기</button></div>
      <div class="dw-body"></div>
      <div class="dw-foot small dim"><span class="dw-info"></span><span class="grow"></span>위 색을 먼저 고르면 그 색으로 써져요 · 글자를 고르고 색을 누르면 그 글자만 · 컷 번호(C012) 줄을 누르면 ▶ 보기</div>
      <div class="dw-grip" title="끌어서 창 크기 바꾸기"></div>`;
    document.body.append(w);
    this.win = w;
    this.tabs = w.querySelector('.dw-tabs')!;
    this.title = w.querySelector('.dw-title')!;
    this.jump = w.querySelector('[data-a="jump"]')!;
    this.info = w.querySelector('.dw-info')!;
    const body = document.createElement('div');
    w.querySelector('.dw-body')!.append(body);
    this.field = new RichField(body, '여기에 대본·가사를 적으세요');
    w.querySelector('.dw-colors')!.append(colorStrip(this.field));
    this.field.onChange = (t, sp) => {
      const d = this.cur;
      if (!d) return;
      d.text = t; d.colors = sp;
      if (d.link && d.kind !== 'note') {
        const ch = applyLinked(this.host.project(), d.kind, t, sp);
        if (ch.length) { this.host.cutsEdited(ch); for (const c of ch) this.touched.add(c.tag || c.no); }
      }
      this.host.changed();
      this.updInfo();
    };
    this.field.onBlur = () => this.syncFromCuts();
    const label = () => (this.cur ? `${KIND_LABEL[this.cur.kind].split(' ')[1]} 「${this.cur.title}」${this.cur.link ? ' (🔗 연동)' : ''}` : null);
    this.field.logKey = label;
    this.field.logExtra = () => { const c = [...this.touched]; this.touched.clear(); return c.length ? { cuts: c } : {}; };
    this.title.addEventListener('input', () => { if (this.cur) { this.cur.title = this.title.value; this.renderTabs(); this.host.changed(); } });
    w.addEventListener('click', (e) => {
      const a = (e.target as HTMLElement).closest<HTMLElement>('[data-a]')?.dataset.a;
      if (a) this.act(a);
    });
    document.addEventListener('selectionchange', () => { if (!w.hidden) this.updJump(); });
    for (const ev of ['pointerdown', 'wheel', 'keydown'] as const) w.addEventListener(ev, (e) => e.stopPropagation(), { passive: true });
    this.dragAndSize();
    const fs = +(localStorage.getItem('docs.fs') || 16);
    body.style.fontSize = fs + 'px';
  }

  private docs(): TextDoc[] {
    const p = this.host.project();
    if (!p.docs) p.docs = [];
    return p.docs;
  }

  open(kind?: TextDoc['kind']) {
    this.win.hidden = false;
    const ds = this.docs();
    let d = (kind ? ds.find((x) => x.kind === kind && !x.closed) || ds.find((x) => x.kind === kind) : null) || (this.cur && ds.includes(this.cur) && !this.cur.closed ? this.cur : ds.find((x) => !x.closed)) || null;
    if (!d && kind) d = this.add(kind, false);
    this.select(d);
  }
  close() { this.win.hidden = true; }
  toggle() { if (this.win.hidden) this.open(); else this.close(); }

  /** 프로젝트를 바꿨을 때 */
  reload() {
    if (this.win.hidden) { this.cur = null; return; }
    const ds = this.docs();
    this.select(this.cur && ds.includes(this.cur) && !this.cur.closed ? this.cur : ds.find((x) => !x.closed) || null);
  }

  /** 연동 문서를 지금 컷 대사·메모로 다시 그린다 (고치는 중이면 건너뜀) */
  syncFromCuts() {
    const d = this.cur;
    if (!d?.link || d.kind === 'note' || this.win.hidden || this.field.focused()) return;
    const g = linkedText(this.host.project(), d.kind, headOf(d.text));
    if (g.text === d.text && JSON.stringify(g.colors) === JSON.stringify(d.colors || [])) return;
    d.text = g.text; d.colors = g.colors;
    const el = this.field.el.parentElement!, top = el.scrollTop;
    this.field.set(d.text, d.colors);
    el.scrollTop = top;
    this.updInfo();
  }

  private select(d: TextDoc | null) {
    if (d?.closed) d.closed = false;
    this.cur = d;
    if (d?.link && d.kind !== 'note') { const g = linkedText(this.host.project(), d.kind, headOf(d.text)); d.text = g.text; d.colors = g.colors; }
    this.field.disabled = !d;
    this.title.disabled = !d;
    this.title.value = d?.title || '';
    this.field.set(d?.text || '', d?.colors);
    this.renderTabs();
    this.updInfo();
    this.updJump();
    this.updLinkBtn();
  }
  private updLinkBtn() {
    const b = this.win.querySelector<HTMLButtonElement>('.dw-tools [data-a="link"]')!;
    const on = !!this.cur?.link;
    this.win.querySelector<HTMLElement>('.dw-banner')!.hidden = on || !this.cur || this.cur.kind === 'note';
    b.classList.toggle('on', on);
    b.textContent = on ? '🔗 연동 중' : '🔗 컷과 연동';
    b.title = on ? '눌러서 연동 끄기 (문서만 따로 고치기)' : '켜면 이 문서와 컷 대사·메모가 서로 같이 바뀝니다';
    b.hidden = this.cur?.kind === 'note';
  }

  private renderTabs() {
    const ds = this.docs();
    this.tabs.textContent = '';
    for (const d of ds) {
      if (d.closed) continue;
      const b = document.createElement('button');
      b.className = 'mini dw-tab' + (d === this.cur ? ' on' : '');
      b.textContent = `${KIND_LABEL[d.kind].split(' ')[0]} ${d.title || '(이름 없음)'}${d.link ? ' 🔗' : ''}`;
      b.addEventListener('click', () => this.select(d));
      const x = document.createElement('span');
      x.className = 'dw-x';
      x.textContent = '×';
      x.title = '탭 닫기 (문서는 그대로 남아요 · 📂 닫은 문서에서 다시 열기)';
      x.addEventListener('click', (e) => {
        e.stopPropagation();
        d.closed = true;
        this.host.changed();
        if (this.cur === d) this.select(ds.find((y) => !y.closed) || null);
        else this.renderTabs();
      });
      b.append(x);
      this.tabs.append(b);
    }
    const shut = ds.filter((d) => d.closed);
    if (shut.length) {
      const b = document.createElement('button');
      b.className = 'mini dw-shut';
      b.textContent = `📂 닫은 문서 ${shut.length}`;
      b.title = '닫아 둔 문서 다시 열기';
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        document.querySelector('.dw-shutmenu')?.remove();
        const m = document.createElement('div');
        m.className = 'dw-shutmenu';
        for (const d of shut) {
          const it = document.createElement('button');
          it.className = 'mini';
          it.textContent = `${KIND_LABEL[d.kind].split(' ')[0]} ${d.title || '(이름 없음)'}${d.link ? ' 🔗' : ''}  · ${d.text.length.toLocaleString()}자`;
          it.addEventListener('click', () => { m.remove(); d.closed = false; this.host.changed(); this.select(d); });
          m.append(it);
        }
        const r = b.getBoundingClientRect(), wr = this.win.getBoundingClientRect();
        m.style.left = r.left - wr.left + 'px'; m.style.top = r.bottom - wr.top + 4 + 'px';
        this.win.append(m);
        setTimeout(() => document.addEventListener('click', () => m.remove(), { once: true }));
      });
      this.tabs.append(b);
    }
    for (const k of ['script', 'lyrics', 'note'] as const) {
      const b = document.createElement('button');
      b.className = 'mini dw-add';
      b.textContent = '＋ ' + KIND_LABEL[k].split(' ')[1];
      b.title = `새 ${KIND_LABEL[k].split(' ')[1]} 만들기`;
      b.addEventListener('click', () => this.select(this.add(k, true)));
      this.tabs.append(b);
    }
    if (!ds.length) {
      const p = document.createElement('span');
      p.className = 'dim small';
      p.textContent = '  문서가 없습니다. 위에서 만들거나 📥 불러오기로 .md 파일을 넣으세요.';
      this.tabs.append(p);
    }
  }

  private add(kind: TextDoc['kind'], ask: boolean): TextDoc {
    const p = this.host.project();
    const base = KIND_LABEL[kind].split(' ')[1];
    const d: TextDoc = { id: uid(), kind, title: `${p.name.replace(/_STB$/, '')} ${base}`, text: '', colors: [] };
    const same = this.docs().find((x) => x.kind === kind && x.link);
    if (same && kind !== 'note' && ask && !confirm(`컷과 연동된 ${base} 「${same.title}」이(가) 이미 있어요.\n(확인 = 하나 더 만들기 · 취소 = 있는 것 열기)`)) return same;
    if (kind !== 'note' && (!ask || confirm(`컷 대사·메모와 연동되는 ${base}을(를) 만들까요?\n(확인 = 연동: 서로 같이 바뀜 · 취소 = 따로 쓰는 빈 문서)`))) {
      d.link = true;
      const g = linkedText(p, kind, `# ${d.title}  (🔗 컷과 연동 · ■ 줄은 컷 표시라 고쳐도 되돌아갑니다)`);
      d.text = g.text; d.colors = g.colors;
    }
    this.docs().push(d);
    logEvent({ where: `${base} 「${d.title}」`, note: d.link ? '새 문서 만듦 (컷과 연동)' : '새 문서 만듦' });
    this.host.changed();
    return d;
  }

  private updInfo() {
    const t = this.cur?.text || '';
    const n = t.replace(/\s/g, '').length;
    this.info.textContent = (this.cur ? `${t ? t.split('\n').length : 0}줄 · ${n.toLocaleString()}자 (공백 빼고) · ` : '') + `🧾 기록 ${(this.host.project().log || []).length}건`;
  }

  /** 커서가 있는 줄의 컷 번호 */
  private lineCut(): string | null {
    const s = this.field.getSel();
    if (!s || !this.cur) return null;
    const t = this.field.text;
    const a = t.lastIndexOf('\n', s[0] - 1) + 1;
    let b = t.indexOf('\n', s[0]);
    if (b < 0) b = t.length;
    const line = t.slice(a, b);
    const m = /\bC\s?(\d{1,4})\b/i.exec(line) || /컷\s*(\d{1,4})/.exec(line);
    return m ? 'C' + m[1].padStart(3, '0') : null;
  }
  private updJump() {
    const no = this.field.focused() ? this.lineCut() : null;
    this.jump.hidden = !no;
    if (no) { this.jump.textContent = `▶ ${no} 보기`; this.jump.dataset.no = no; }
  }

  private async act(a: string) {
    const d = this.cur;
    if (a === 'close') this.close();
    else if (a === 'fs' || a === 'fl') {
      const body = this.field.el;
      const fs = Math.max(10, Math.min(36, (parseFloat(body.style.fontSize) || 16) + (a === 'fl' ? 2 : -2)));
      body.style.fontSize = fs + 'px';
      localStorage.setItem('docs.fs', String(fs));
    } else if (a === 'jump') {
      const no = this.jump.dataset.no || '';
      if (!this.host.gotoCut(no)) this.host.toast(`${no} 컷이 없습니다`);
    } else if (a === 'import') this.importFile();
    else if (a === 'log') {
      this.field.flushLog();
      const p = this.host.project();
      const log = p.log || [];
      if (!log.length) { this.host.toast('아직 수정 기록이 없습니다'); return; }
      const md = new File([logMarkdown(p.name, log)], `${p.name}_수정기록_${new Date().toISOString().slice(0, 10)}.md`, { type: 'text/markdown' });
      this.host.toast('🧾 수정 기록 PDF 만드는 중…', 1500);
      const pdf = await logPdf(p.name, log);
      const files = [pdf, md];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nav = navigator as any;
      if (nav.canShare?.({ files }) && matchMedia('(pointer: coarse)').matches) {
        try { await nav.share({ files, title: pdf.name }); return; } catch { /* 취소 → 저장 */ }
      }
      for (const f of files) {
        const u = URL.createObjectURL(f);
        const l = document.createElement('a');
        l.href = u; l.download = f.name; l.click();
        setTimeout(() => URL.revokeObjectURL(u), 3000);
        await new Promise((r) => setTimeout(r, 400));
      }
      this.host.toast(`🧾 수정 기록 ${log.length}건을 PDF·md로 내보냈습니다`, 2000);
    }
    else if (!d) return;
    else if (a === 'folder') {
      if (!canFolder()) { this.host.toast('이 기기(탭)에서는 폴더를 고를 수 없어요. 💾 저장은 파일로 내보내요.', 3500); return; }
      const n = await pickFolder();
      if (n) this.host.toast(`📁 저장 폴더: ${n}`, 2500);
    } else if (a === 'save') {
      await this.saveDoc(d);
    } else if (a === 'export') {
      const blob = new Blob([d.text], { type: 'text/markdown' });
      const name = (d.title || '문서').replace(/[\\/:*?"<>|]/g, '_') + '.md';
      const file = new File([blob], name, { type: 'text/markdown' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nav = navigator as any;
      if (nav.canShare?.({ files: [file] }) && matchMedia('(pointer: coarse)').matches) {
        try { await nav.share({ files: [file], title: name }); return; } catch { /* 취소 → 저장 */ }
      }
      const u = URL.createObjectURL(blob);
      const l = document.createElement('a');
      l.href = u; l.download = name; l.click();
      setTimeout(() => URL.revokeObjectURL(u), 3000);
    } else if (a === 'copy') {
      await navigator.clipboard.writeText(d.text).then(() => this.host.toast('📋 복사했습니다', 1200), () => this.host.toast('복사하지 못했습니다'));
    } else if (a === 'link') {
      if (d.kind === 'note') { this.host.toast('메모 문서는 컷과 연동할 수 없습니다 (대본집·가사지만)'); return; }
      if (d.link) {
        d.link = false;
        this.host.toast('연동을 껐습니다. 이제 이 문서는 따로 고쳐집니다', 2200);
        logEvent({ where: `「${d.title}」`, note: '컷 연동 끔' });
      } else {
        if (d.text.trim() && !confirm(`이 문서를 컷 대사·메모와 연동할까요?\n지금 글은 컷 대사·메모로 다시 만들어집니다 (색·추가 글은 사라짐).\n이후로는 문서와 컷이 서로 같이 바뀝니다.`)) return;
        d.link = true;
        const g = linkedText(this.host.project(), d.kind, `# ${d.title}  (🔗 컷과 연동 · ■ 줄은 컷 표시라 고쳐도 되돌아갑니다)`);
        d.text = g.text; d.colors = g.colors;
        this.field.set(d.text, d.colors);
        this.host.toast('🔗 연동했습니다. 문서에서 고치면 컷 대사·메모도 바뀝니다', 2500);
        logEvent({ where: `「${d.title}」`, note: '컷 연동 켬 (문서를 컷 대사·메모로 다시 만듦)' });
      }
      this.renderTabs();
      this.updLinkBtn();
      this.host.changed();
    } else if (a === 'del') {
      if (!confirm(`"${d.title}" 문서를 완전히 삭제할까요?\n삭제하면 되돌릴 수 없어요.\n(탭만 치우려면 취소하고 탭의 × 를 누르세요)`)) return;
      const ds = this.docs();
      ds.splice(ds.indexOf(d), 1);
      logEvent({ where: `「${d.title}」`, note: `문서 지움 (${d.text.length}자)` });
      this.host.changed();
      this.select(ds.find((y) => !y.closed) || null);
    }
  }

  /** 💾 저장: PC는 고른 폴더에 (이전 것은 _버전), 탭은 파일로 내보내기 */
  async saveDoc(d: TextDoc) {
    if (!canFolder()) {
      const name = baseFileName(d.title) + '.md';
      const file = new File([d.text], name, { type: 'text/markdown' });
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const nav = navigator as any;
      if (nav.canShare?.({ files: [file] })) { try { await nav.share({ files: [file], title: name }); } catch { return; } }
      else { const u = URL.createObjectURL(file); const l = document.createElement('a'); l.href = u; l.download = name; l.click(); setTimeout(() => URL.revokeObjectURL(u), 3000); }
      this.host.toast(`💾 ${name} 보냄 · PC의 07_스툴_주고받기\\02_탭에서_받은것 에 넣으면 가사지 폴더로 정리돼요`, 4000);
      logEvent({ where: `「${d.title}」`, note: `💾 저장(파일로 보냄): ${name}` });
      return;
    }
    if (!(await folderName())) {
      if (!confirm('💾 저장할 폴더를 아직 안 정했어요. 지금 고를까요?\n(가사지 폴더를 고르면 다음부터는 바로 저장돼요)')) return;
      if (!(await pickFolder())) return;
    }
    const r = await saveToFolder(d.title, d.text);
    if (r.ok) {
      this.host.toast(`💾 ${r.folder}\\${r.file} 저장${r.moved ? ` · 이전 것 → _버전\\${r.moved}` : ''}`, 3500);
      logEvent({ where: `「${d.title}」`, note: `💾 저장: ${r.folder}/${r.file}${r.moved ? ` (이전 것 _버전/${r.moved})` : ''}` });
    } else if (r.why === 'denied') this.host.toast('폴더에 쓸 권한이 없어요. 📁로 폴더를 다시 골라 주세요.', 3500);
    else if (r.why === 'nofolder') this.host.toast('📁로 저장 폴더를 먼저 골라 주세요.', 3000);
    else this.host.toast('저장 실패: ' + (r.msg || ''), 4000);
  }

  private importFile() {
    const inp = document.createElement('input');
    inp.type = 'file';
    inp.accept = '.md,.txt,.markdown,text/plain,text/markdown';
    inp.addEventListener('change', async () => {
      const f = inp.files?.[0];
      if (!f) return;
      const text = (await f.text()).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
      const title = f.name.replace(/\.[^.]+$/, '');
      const parts = splitLyrics(text);
      const ds = this.docs();
      if (parts && confirm(`"${parts.head}" 부분을 가사지로 따로 나눌까요?\n(확인 = 대본집 + 가사지 두 개, 취소 = 한 문서로)`)) {
        const a: TextDoc = { id: uid(), kind: 'script', title: title + ' 대본', text: parts.script, colors: [] };
        const b: TextDoc = { id: uid(), kind: 'lyrics', title: title + ' 가사', text: parts.lyrics, colors: [] };
        ds.push(a, b);
        this.host.changed();
        this.select(a);
      } else {
        const d: TextDoc = { id: uid(), kind: /가사|lyric/i.test(title) ? 'lyrics' : /대본|script/i.test(title) ? 'script' : 'note', title, text, colors: [] };
        ds.push(d);
        this.host.changed();
        this.select(d);
      }
      this.host.toast(`📥 ${f.name} 불러옴`, 1500);
      logEvent({ where: `「${title}」`, note: `파일 불러옴: ${f.name} (${text.length}자, 사람이 쓴 글이 아닐 수 있음)` });
    });
    inp.click();
  }

  /** 머리줄을 끌어 옮기고, 오른쪽 아래 모서리로 크기 */
  private dragAndSize() {
    const w = this.win;
    const saved = (() => { try { return JSON.parse(localStorage.getItem('docs.geo') || 'null'); } catch { return null; } })();
    const put = (g: { x: number; y: number; w: number; h: number }) => {
      const W = window.innerWidth, H = window.innerHeight;
      g.w = Math.max(280, Math.min(W - 8, g.w)); g.h = Math.max(220, Math.min(H - 8, g.h));
      g.x = Math.max(0, Math.min(W - 60, g.x)); g.y = Math.max(0, Math.min(H - 40, g.y));
      Object.assign(w.style, { left: g.x + 'px', top: g.y + 'px', width: g.w + 'px', height: g.h + 'px' });
      return g;
    };
    let geo = put(saved || { x: Math.round(window.innerWidth * 0.3), y: 70, w: Math.round(Math.min(720, window.innerWidth * 0.6)), h: Math.round(window.innerHeight * 0.75) });
    const drag = (el: HTMLElement, fn: (dx: number, dy: number, g0: typeof geo) => typeof geo) => {
      el.addEventListener('pointerdown', (e) => {
        if ((e.target as HTMLElement).closest('button')) return;
        e.preventDefault();
        try { el.setPointerCapture(e.pointerId); } catch { /* 합성 */ }
        const g0 = { ...geo }, x0 = e.clientX, y0 = e.clientY;
        const mv = (ev: PointerEvent) => { geo = put(fn(ev.clientX - x0, ev.clientY - y0, g0)); };
        const up = () => { localStorage.setItem('docs.geo', JSON.stringify(geo)); el.removeEventListener('pointermove', mv); el.removeEventListener('pointerup', up); el.removeEventListener('pointercancel', up); };
        el.addEventListener('pointermove', mv);
        el.addEventListener('pointerup', up);
        el.addEventListener('pointercancel', up);
      });
    };
    drag(w.querySelector('.dw-head')!, (dx, dy, g) => ({ ...g, x: g.x + dx, y: g.y + dy }));
    drag(w.querySelector('.dw-grip')!, (dx, dy, g) => ({ ...g, w: g.w + dx, h: g.h + dy }));
    window.addEventListener('resize', () => { geo = put(geo); });
  }
}

/* ================= 컷 → 글 ================= */
const mmss = (t: number) => { const m = Math.floor(t / 60), s = t - m * 60; return `${m}:${s.toFixed(1).padStart(4, '0')}`; };

export function scriptFromCuts(p: Project): string {
  const out = [`# ${p.name.replace(/_STB$/, '')} 대본집`, ''];
  let t = 0;
  for (const c of p.cuts) {
    t += c.gap || 0;
    const head = `■ ${c.tag || c.no}  ·  ${mmss(t)}  ·  ${+c.duration.toFixed(2)}초`;
    t += c.duration;
    const d = c.dialogue.trim(), m = c.memo.trim();
    if (!d && !m) { out.push(head, ''); continue; }
    out.push(head);
    if (d) out.push(d);
    if (m) out.push('', '메모: ' + m.replace(/\n/g, '\n      '));
    out.push('');
  }
  return out.join('\n');
}

export function lyricsFromCuts(p: Project): string {
  const out = [`# ${p.name.replace(/_STB$/, '')} 가사지`, ''];
  let found = false;
  // 메모 안의 노래 단락 (♪ 로 시작) → 곡 전체 가사
  for (const c of p.cuts) {
    for (const para of c.memo.split(/\n\s*\n/)) {
      if (!para.trim().startsWith('♪')) continue;
      out.push(`## ${para.trim().split('\n')[0].replace(/^♪\s*/, '')}  (${c.tag || c.no})`);
      out.push(...para.trim().split('\n').slice(1).flatMap((l) => l.split(/\s+\/\s+/)), '');
      found = true;
    }
  }
  if (found) return out.join('\n');
  // 없으면 대사 안의 ♪ 줄을 컷 순서대로
  for (const c of p.cuts) {
    const ls = c.dialogue.split('\n').filter((l) => l.trim().startsWith('♪'));
    if (ls.length) { out.push(`${c.tag || c.no}`, ...ls.map((l) => l.trim().replace(/^♪\s*/, '')), ''); found = true; }
  }
  return found ? out.join('\n') : '';
}

/** 마크다운에서 '가사' 제목 단락을 떼어 낸다 */
function splitLyrics(text: string): { head: string; script: string; lyrics: string } | null {
  const ls = text.split('\n');
  const i = ls.findIndex((l) => /^#{1,3}\s.*가사/.test(l) && !/대본/.test(l));
  if (i < 0) return null;
  const lv = /^#+/.exec(ls[i])![0].length;
  let j = ls.findIndex((l, k) => k > i && new RegExp(`^#{1,${lv}}\\s`).test(l));
  if (j < 0) j = ls.length;
  // 문서 전체가 가사지면(맨 위 제목이 '가사') 나누지 않음: 대본 쪽이 빈 문서가 되던 문제
  const rest = [...ls.slice(0, i), ...ls.slice(j)].filter((l) => l.trim() && !/^(#|-{3,}|\s*[-*]\s)/.test(l));
  if (rest.length < 3) return null;
  return { head: ls[i].replace(/^#+\s*/, ''), lyrics: ls.slice(i, j).join('\n').trim() + '\n', script: [...ls.slice(0, i), ...ls.slice(j)].join('\n').trim() + '\n' };
}

export { shiftSpans };
