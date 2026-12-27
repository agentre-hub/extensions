// 本地放大与平移，只改这边怎么看，不影响远端。
// 放大是把 noVNC 所在的那一层撑大：它按层的大小缩放画布，坐标换算仍由它负责。

const MIN_MAX_ZOOM = 4;
const MAX_PIXEL_SIZE = 2;
/** 指针离边不到这么远时，画面跟着挪。 */
const REVEAL_MARGIN_PX = 40;

interface Size { width: number; height: number }
/** 能看见的区域，与远端桌面的像素大小。 */
export interface Frame { stage: Size; picture: Size }
/** zoom 1 是适应窗口；left / top 是画面左上角。 */
export interface View { zoom: number; left: number; top: number }

const fitScale = ({ stage, picture }: Frame) => Math.min(stage.width / picture.width, stage.height / picture.height);

/** 画面比窗口小就居中，比窗口大就不露出外面。 */
function clampAxis(offset: number, size: number, room: number) {
  return size <= room ? (room - size) / 2 : Math.min(0, Math.max(room - size, offset));
}

export function clampView(frame: Frame, { zoom, left, top }: View): View {
  if (!(frame.picture.width > 0 && frame.stage.width > 0 && frame.stage.height > 0)) return { zoom: 1, left: 0, top: 0 };
  const fit = fitScale(frame);
  const kept = Math.min(Math.max(zoom, 1), Math.max(MIN_MAX_ZOOM, MAX_PIXEL_SIZE / fit));
  return {
    zoom: kept,
    left: clampAxis(left, frame.picture.width * fit * kept, frame.stage.width),
    top: clampAxis(top, frame.picture.height * fit * kept, frame.stage.height),
  };
}

interface Zoom { factor: number; x: number; y: number; dx: number; dy: number }

/** 以 (x, y) 为中心缩放，同时平移 (dx, dy)；(x, y) 是平移之后的位置。 */
export function zoomView(frame: Frame, view: View, { factor, x, y, dx, dy }: Zoom): View {
  const { zoom } = clampView(frame, { ...view, zoom: view.zoom * factor });
  const grow = zoom / view.zoom;
  return clampView(frame, {
    zoom,
    left: x - (x - dx - view.left) * grow,
    top: y - (y - dy - view.top) * grow,
  });
}

interface ViewOptions {
  screen: HTMLElement;
  getCanvas: () => HTMLCanvasElement | undefined;
  /** 让 noVNC 立即按层的新大小重算；等它自己发现会晚一帧，画面会抖。 */
  rescale: () => void;
  onChange: (zoom: number) => void;
}

export function createView({ screen, getCanvas, rescale, onChange }: ViewOptions) {
  let view: View = { zoom: 1, left: 0, top: 0 };

  const frame = (): Frame => {
    const canvas = getCanvas();
    return {
      stage: { width: screen.clientWidth, height: screen.clientHeight },
      picture: { width: canvas?.width ?? 0, height: canvas?.height ?? 0 },
    };
  };

  const show = (next: View) => {
    view = next;
    const { stage, picture } = frame();
    const width = stage.width * view.zoom;
    const height = stage.height * view.zoom;
    const shown = picture.width > 0 ? fitScale({ stage, picture }) * view.zoom : 0;
    for (const layer of screen.children as HTMLCollectionOf<HTMLElement>) {
      layer.style.cssText = view.zoom === 1 ? '' : [
        'inset:auto',
        `width:${width}px`, `height:${height}px`,
        // 画布在层里居中。
        `left:${view.left - (width - picture.width * shown) / 2}px`,
        `top:${view.top - (height - picture.height * shown) / 2}px`,
      ].join(';');
    }
    rescale();
    onChange(view.zoom);
  };

  return {
    /** 窗口大小、桌面大小或画布换了之后调用。 */
    refresh: () => show(clampView(frame(), view)),

    reset: () => show(clampView(frame(), { zoom: 1, left: 0, top: 0 })),

    /** 一个远端像素对应一个像素。 */
    actualSize() {
      const now = frame();
      if (now.picture.width === 0) return;
      const { width, height } = now.stage;
      const start = clampView(now, view);
      show(zoomView(now, start, { factor: 1 / fitScale(now) / start.zoom, x: width / 2, y: height / 2, dx: 0, dy: 0 }));
    },

    /** (x, y) 是页面坐标。 */
    pinch(factor: number, x: number, y: number, dx: number, dy: number) {
      const { left, top } = screen.getBoundingClientRect();
      show(zoomView(frame(), view, { factor, x: x - left, y: y - top, dx, dy }));
    },

    pan(dx: number, dy: number) {
      if (view.zoom > 1) show(clampView(frame(), { ...view, left: view.left + dx, top: view.top + dy }));
    },

    /** 放大后把这个页面坐标挪进看得见的范围。 */
    reveal(x: number, y: number) {
      if (view.zoom === 1) return;
      const box = screen.getBoundingClientRect();
      const inward = (at: number, from: number, to: number) => {
        const margin = Math.min(REVEAL_MARGIN_PX, (to - from) / 4);
        return Math.min(Math.max(at, from + margin), to - margin) - at;
      };
      const dx = inward(x, box.left, box.right);
      const dy = inward(y, box.top, box.bottom);
      if (dx !== 0 || dy !== 0) this.pan(dx, dy);
    },
  };
}
