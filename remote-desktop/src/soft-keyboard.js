// 软键盘弹出时页面该占多高，以及它此刻在不在。

/** 收起与弹出的高度差至少有这么多；地址栏收放没有这么大。 */
const KEYBOARD_PX = 100;

/**
 * 单独打开时，iOS 的软键盘盖在页面上而不改变页面高度，要按 visualViewport 定高。内嵌时宿主已经把
 * 面板缩到键盘上方，这里再算就重复了。
 *
 * @param {{ input: HTMLElement, embedded: boolean, onChange: (open: boolean) => void }} opts
 *   onChange 在输入框得到或失去焦点时调用
 */
export function createSoftKeyboard({ input, embedded, onChange }) {
  const viewport = window.visualViewport;
  let enabled = false;
  /** 弹出之前的大小；转屏后作废。 */
  let before = null;

  const size = () => {
    const height = embedded || !viewport ? window.innerHeight : Math.min(window.innerHeight, viewport.height);
    return { width: window.innerWidth, height };
  };
  const isUp = () => before !== null && size().width === before.width && before.height - size().height > KEYBOARD_PX;
  let wasUp = false;

  const fit = () => {
    const { style } = document.body;
    // 双指放大整个网页时 visualViewport 也会变小，那不是键盘。
    const own = enabled && !embedded && viewport && Math.abs(viewport.scale - 1) < 0.01;
    style.height = own ? `${viewport.height}px` : '';
    style.top = own ? `${viewport.offsetTop}px` : '';
  };

  const onResize = () => {
    fit();
    // 用户从键盘上收起它时焦点还留着，跟着放开。
    if (wasUp && !isUp() && size().width === before?.width) input.blur();
    wasUp = isUp();
  };
  window.addEventListener('resize', onResize);
  viewport?.addEventListener('resize', onResize);
  viewport?.addEventListener('scroll', fit);

  input.addEventListener('focus', () => onChange(true));
  input.addEventListener('blur', () => {
    before = null;
    wasUp = false;
    onChange(false);
  });

  return {
    setEnabled(on) {
      enabled = on;
      if (!on) input.blur();
      fit();
    },
    /** 要在点击里直接调用，iOS 才肯弹出键盘。 */
    toggle() {
      if (document.activeElement === input) {
        input.blur();
        return;
      }
      before = size();
      input.focus({ preventScroll: true });
    },
    close: () => input.blur(),
  };
}
