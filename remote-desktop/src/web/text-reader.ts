// 从软键盘读文字。手机键盘多半不给有用的 keydown，只能看输入框里多了什么、少了什么。
//
// 输入框里总垫着几个换行：删掉一个就知道按了退格；用换行而不用空格，键盘不会把它当成上文去
// 联想或自动加句号。

const PADDING = '\n'.repeat(8);

interface TextReaderOptions {
  onText: (text: string) => void;
  onBackspace: () => void;
  defer?: (fn: () => void) => void;
}

export function createTextReader(
  field: Pick<HTMLTextAreaElement, 'value' | 'setSelectionRange'>,
  { onText, onBackspace, defer = (fn) => { setTimeout(fn); } }: TextReaderOptions,
) {
  let composing = false;

  const reset = () => {
    field.value = PADDING;
    field.setSelectionRange(PADDING.length, PADDING.length);
  };

  const take = () => {
    const { value } = field;
    if (value === PADDING) return;
    reset();
    if (value.length < PADDING.length) onBackspace();
    else onText(value.startsWith(PADDING) ? value.slice(PADDING.length) : value.replace(/^\n+/, ''));
  };

  reset();
  return {
    reset() {
      composing = false;
      reset();
    },

    onInput({ isComposing }: { isComposing?: boolean }) {
      if (!composing && !isComposing) take();
    },

    onCompositionStart() {
      composing = true;
    },

    /** 有的浏览器这时还没把选定的字写进输入框，晚一拍再读。 */
    onCompositionEnd() {
      composing = false;
      defer(() => {
        if (!composing) take();
      });
    },

    /** 要发别的键了：没选定的文字先按现在的样子交出去。 */
    flush() {
      composing = false;
      take();
    },
  };
}
