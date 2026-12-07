// 화면 크기(배율): 화면 전체(글자·버튼·배치)를 같은 비율로 키우고 줄인다. 기기마다 따로 기억.
// 뿌리(html)에 CSS zoom을 걸면 화면은 커지지만, 마우스 좌표·getBoundingClientRect는 화면 픽셀,
// offsetWidth·style.left 같은 값은 배율 전 픽셀이라 서로 어긋난다.
// 그래서 화면 픽셀로 나오는 값들을 배율로 나눠, 코드 안에서는 모두 배율 전 픽셀로 맞춘다.
// (이 파일은 다른 코드보다 먼저 불러야 한다)

export const UI_SCALES = [75, 90, 100, 110, 125, 150];
let z = 1;
export const uiScale = () => z;

function wrapGetter(proto: object, name: string, f: (v: number) => number) {
  const d = Object.getOwnPropertyDescriptor(proto, name);
  if (!d?.get) return;
  const get = d.get;
  Object.defineProperty(proto, name, { ...d, get(this: unknown) { const v = get.call(this) as number; return z === 1 ? v : f(v); } });
}
const div = (v: number) => v / z;

// 마우스·펜·손가락 좌표
for (const n of ['clientX', 'clientY', 'x', 'y', 'pageX', 'pageY']) wrapGetter(MouseEvent.prototype, n, div);
if (typeof Touch !== 'undefined') for (const n of ['clientX', 'clientY', 'pageX', 'pageY']) wrapGetter(Touch.prototype, n, div);

// 요소 위치·크기
const gbcr = Element.prototype.getBoundingClientRect;
Element.prototype.getBoundingClientRect = function (this: Element) {
  const r = gbcr.call(this);
  return z === 1 ? r : new DOMRect(r.x / z, r.y / z, r.width / z, r.height / z);
};
const efp = Document.prototype.elementFromPoint;
Document.prototype.elementFromPoint = function (this: Document, x: number, y: number) { return efp.call(this, x * z, y * z); };

// 창 크기 (배율이 크면 쓸 수 있는 폭이 좁아진다)
for (const n of ['innerWidth', 'innerHeight']) {
  const d = Object.getOwnPropertyDescriptor(window, n);
  if (d?.get) { const get = d.get; Object.defineProperty(window, n, { configurable: true, enumerable: true, get() { const v = get.call(window) as number; return z === 1 ? v : v / z; } }); }
}
// 캔버스가 흐려지지 않게: 실제 화면 픽셀 밀도 = 기기 밀도 × 배율
{
  const d = Object.getOwnPropertyDescriptor(window, 'devicePixelRatio');
  if (d?.get) { const get = d.get; Object.defineProperty(window, 'devicePixelRatio', { configurable: true, enumerable: true, get() { return (get.call(window) as number) * z; } }); }
}

/** 배율 바꾸기 (100 = 그대로). 저장하고, 크기가 바뀐 것처럼 다시 배치하게 알린다 */
export function setUiScale(pct: number, save = true) {
  pct = Math.max(50, Math.min(200, Math.round(pct)));
  z = pct / 100;
  document.documentElement.style.zoom = z === 1 ? '' : String(z);
  if (save) localStorage.setItem('uiScale', String(pct));
  window.dispatchEvent(new Event('resize'));
}
setUiScale(+(localStorage.getItem('uiScale') || 100) || 100, false);
