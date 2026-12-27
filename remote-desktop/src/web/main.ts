// 界面：工具条、提示、剪贴板面板与组合键菜单。

// 要排在 noVNC 之前：它加载时有异步检查，会耽误到宿主的第一批消息之后。
import { host } from './embedding.ts';

import RFB from '@novnc/novnc';

import { createClipboardSync, decodeRemoteText } from './clipboard-sync.ts';
import { createDesktop, type DesktopState } from './desktop.ts';
import { COMBOS } from './keys.ts';
import { MESSAGES, pickLocale, type MessageKey } from './messages.ts';
import { createSoftKeyboard } from './soft-keyboard.ts';
import { createTouchBar, keepFocus } from './touch-bar.ts';
import { createTouchScreen } from './touch-screen.ts';

const root = document.documentElement;
const $ = (id: string) => document.getElementById(id)!;
const button = (id: string) => $(id) as HTMLButtonElement;
const field = (id: string) => $(id) as HTMLTextAreaElement;
const checkbox = $('sync') as HTMLInputElement;
const RELEASE_KEYS = /mac|iphone|ipad/i.test(navigator.platform) ? '⇧Esc' : 'Shift+Esc';

let messages = MESSAGES[pickLocale(navigator.language)];
let target = '';
let state: DesktopState = { live: false, hasPicture: false, loss: null, viewOnly: false, controlling: false };
/** 剪贴板面板底部的一句结果，存文案键，换语言时跟着变。 */
let clipboardNote: MessageKey | '' = '';

const text = (name: MessageKey, values: Record<string, string> = {}) => messages[name].replace(/\{(\w+)\}/g, (_, key) => values[key]);

// ---------- 画面 ----------

const socketUrl = new URL('./ws', location.href);
socketUrl.protocol = socketUrl.protocol.replace('http', 'ws');

const desktop = createDesktop({
  RFB,
  stage: $('screen'),
  socketUrl: socketUrl.href,
  onChange(next) {
    if (next.controlling && !state.controlling) sync.pictureFocused();
    const wasLive = state.live;
    state = next;
    if (wasLive && !next.live) {
      touchScreen.cancel();
      touchBar.connectionLost();
    } else if (!wasLive && next.live) {
      touchBar.connectionRestored();
    }
    if (wasLive !== next.live) touchScreen.refresh();
    render();
  },
  onClipboard(raw) {
    const copied = decodeRemoteText(raw);
    field('incoming').value = copied;
    sync.remoteCopied(copied);
    render();
  },
  onCanvas(canvas) {
    touchScreen.watch(canvas);
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-describedby', 'screen-help');
    canvas.setAttribute('aria-label', text('screen.label'));
  },
});

const sync = createClipboardSync({
  clipboard: navigator.clipboard,
  send(copied) {
    if (!canOperate()) return false;
    if (!desktop.sendClipboard(copied)) note('clipboard.latinOnly');
    return true;
  },
  onBlocked() {
    checkbox.checked = false;
    note('clipboard.sync.blocked');
  },
});

/** 把键盘还给对话；单独打开时停在工具条上。 */
function releaseKeyboard() {
  desktop.blur();
  if (host.embedded) host.releaseFocus();
  else $('fit').focus();
}
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !event.shiftKey || event.ctrlKey || event.altKey || event.metaKey) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  closePopups();
  releaseKeyboard();
}, { capture: true });

// ---------- 触屏 ----------

const coarse = window.matchMedia('(pointer: coarse)');
const canOperate = () => state.live && !state.viewOnly;

const touchBar = createTouchBar({ bar: $('touch-keys'), input: field('soft-input'), desktop, canOperate });
const touchScreen = createTouchScreen({
  screen: $('screen'),
  desktop,
  canOperate,
  onZoom(zoom) {
    if (coarse.matches) $('fit').setAttribute('aria-pressed', String(zoom === 1));
  },
  onTouched() {
    if (!wasAway || !canOperate()) return;
    wasAway = false;
    // 内嵌框没有焦点时读不了剪贴板。
    window.focus();
    sync.pictureFocused();
  },
});
/** 离开过这个页面：本机剪贴板可能变过。触屏上画面不接焦点，靠这个判断。 */
let wasAway = true;
window.addEventListener('blur', () => { wasAway = true; });

const softKeyboard = createSoftKeyboard({
  input: $('soft-input'),
  embedded: host.embedded,
  onChange(open) {
    $('soft-keyboard').setAttribute('aria-pressed', String(open));
    root.toggleAttribute('data-typing', open);
  },
});
keepFocus($('soft-keyboard'));
$('soft-keyboard').addEventListener('click', softKeyboard.toggle);

for (const [id, direct] of [['trackpad', false], ['direct', true]] as const) {
  keepFocus($(id));
  $(id).addEventListener('click', () => {
    $('trackpad').setAttribute('aria-pressed', String(!direct));
    $('direct').setAttribute('aria-pressed', String(direct));
    touchScreen.setDirect(direct);
  });
}

/** 不再操作远端之前，把按着的键和拖着的东西都松开。 */
function letGo() {
  touchScreen.cancel();
  touchBar.releaseAll();
}

function applyPointerKind() {
  const touch = coarse.matches;
  root.toggleAttribute('data-touch', touch);
  $('touch-tools').hidden = !touch;
  $('touch-keys').hidden = !touch;
  letGo();
  softKeyboard.setEnabled(touch);
  // 触屏上的原始大小由放大实现，noVNC 那边一直是适应窗口。
  desktop.setFit(touch || $('fit').getAttribute('aria-pressed') === 'true');
  touchScreen.setEnabled(touch);
  render();
}
coarse.addEventListener('change', applyPointerKind);

// ---------- 浮层：组合键菜单与剪贴板面板 ----------

const popups = [[$('combos'), $('combos-menu')], [$('clipboard'), $('clipboard-panel')]] as const;
/** 点开浮层之前键盘是不是在画面里；用键盘打开的不算。 */
let cameFromScreen = false;

function closePopups() {
  for (const [opener, popup] of popups) {
    popup.hidden = true;
    opener.setAttribute('aria-expanded', 'false');
  }
}

for (const [opener, popup] of popups) {
  opener.addEventListener('mousedown', () => { cameFromScreen = state.controlling; });
  opener.addEventListener('click', ({ detail }) => {
    const wasOpen = !popup.hidden;
    closePopups();
    if (wasOpen) return;
    if (detail === 0) cameFromScreen = false;
    popup.hidden = false;
    opener.setAttribute('aria-expanded', 'true');
    popup.querySelector<HTMLElement>('[data-first]')!.focus();
  });
}
// 听整个页面：Safari 里点了复选框或按钮，焦点并不在浮层里。画面里的 Esc 归远端，noVNC 不让它冒上来。
document.addEventListener('keydown', ({ key }) => {
  const shown = popups.find(([, popup]) => !popup.hidden);
  if (key !== 'Escape' || !shown) return;
  closePopups();
  shown[0].focus();
});
document.addEventListener('pointerdown', ({ target }) => {
  const at = target as Node;
  if (!popups.some(([opener, popup]) => opener.contains(at) || popup.contains(at))) closePopups();
});

const menu = $('combos-menu');
for (const { label, keys } of COMBOS) {
  const item = document.createElement('button');
  item.type = 'button';
  item.role = 'menuitem';
  item.tabIndex = -1;
  item.textContent = label;
  item.addEventListener('click', () => {
    closePopups();
    desktop.sendCombo(keys);
    if (cameFromScreen) desktop.focus();
    else $('combos').focus();
  });
  menu.append(item);
}
menu.firstElementChild!.setAttribute('data-first', '');
menu.addEventListener('keydown', (event) => {
  const items = [...menu.querySelectorAll('button')];
  const at = items.indexOf(document.activeElement as HTMLButtonElement);
  const moves: Record<string, number> = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 };
  const to = moves[event.key];
  if (event.key === 'Tab') closePopups();
  if (to === undefined) return;
  event.preventDefault();
  items.at(to % items.length)!.focus();
});

// ---------- 剪贴板 ----------

function note(name: MessageKey | '') {
  clipboardNote = name;
  render();
}

$('send').addEventListener('click', () => {
  note(desktop.sendClipboard(field('outgoing').value) ? 'clipboard.sent' : 'clipboard.latinOnly');
});
/** 正在逐字输入：再点一下会让两遍交错在一起。 */
let typing = false;
$('type').addEventListener('click', async () => {
  if (typing) return;
  typing = true;
  note('');
  if (await desktop.typeText(field('outgoing').value)) note('clipboard.typed');
  typing = false;
});
$('copy').addEventListener('click', async () => {
  const incoming = field('incoming');
  try {
    await navigator.clipboard.writeText(incoming.value);
  } catch {
    // http 页面没有剪贴板接口。
    incoming.select();
    if (!document.execCommand('copy')) return;
  }
  note('clipboard.copied');
});
checkbox.addEventListener('change', async () => {
  note('');
  if (!checkbox.checked) sync.disable();
  else if (!(await sync.enable())) {
    checkbox.checked = false;
    note('clipboard.sync.blocked');
  }
});
$('close').addEventListener('click', () => {
  closePopups();
  $('clipboard').focus();
});

// ---------- 其余工具 ----------

function toggle(control: HTMLElement, onChange: (on: boolean) => void) {
  // 鼠标点这几个开关时键盘留在画面里。
  control.addEventListener('mousedown', (event) => event.preventDefault());
  control.addEventListener('click', () => {
    const on = control.getAttribute('aria-pressed') !== 'true';
    control.setAttribute('aria-pressed', String(on));
    onChange(on);
  });
}
toggle($('fit'), (on) => {
  if (!coarse.matches) desktop.setFit(on);
  else if (on) touchScreen.fit();
  else touchScreen.actualSize();
});
toggle($('view-only'), (on) => {
  if (on) {
    letGo();
    softKeyboard.close();
  }
  desktop.setViewOnly(on);
});

const fullscreen = $('fullscreen');
fullscreen.hidden = !document.fullscreenEnabled;
fullscreen.addEventListener('mousedown', (event) => event.preventDefault());
fullscreen.addEventListener('click', () => {
  if (document.fullscreenElement) document.exitFullscreen();
  else root.requestFullscreen();
});
document.addEventListener('fullscreenchange', () => {
  fullscreen.setAttribute('aria-pressed', String(document.fullscreenElement !== null));
});

$('retry').addEventListener('click', desktop.retry);
$('retry-now').addEventListener('click', desktop.retry);

// ---------- 渲染 ----------

function setText(element: Element, value: string) {
  // 内容没变就不碰，免得读屏重复念。
  if (element.textContent !== value) element.textContent = value;
}

function render() {
  root.lang = messages === MESSAGES.en ? 'en' : 'zh-CN';
  document.title = text('title');
  for (const element of document.querySelectorAll<HTMLElement>('[data-text]')) setText(element, text(element.dataset.text as MessageKey));
  for (const element of document.querySelectorAll<HTMLElement>('[data-label]')) {
    const label = text(element.dataset.label as MessageKey);
    element.setAttribute('aria-label', label);
    if (element.closest('#toolbar') && element.matches('button')) element.title = label;
  }
  field('outgoing').placeholder = text('clipboard.outgoing.placeholder');
  field('incoming').placeholder = text('clipboard.incoming.empty');
  for (const canvas of $('screen').querySelectorAll('canvas')) canvas.setAttribute('aria-label', text('screen.label'));

  const { live, hasPicture, loss, viewOnly, controlling } = state;
  const reconnecting = !live && hasPicture && loss?.retry;
  const failure = !live && !reconnecting ? loss : null;
  $('stage').toggleAttribute('data-controlling', controlling);
  $('stage').toggleAttribute('data-lost', !live && hasPicture);
  $('connecting').hidden = live || loss !== null;
  setText($('connecting-text'), text('status.connecting', { target }));
  $('reconnecting').hidden = !reconnecting;
  $('failure').hidden = failure === null;
  if (failure) {
    const title = `error.${failure.error}` as MessageKey;
    const hint = `${title}.hint` as MessageKey;
    setText($('failure-title'), text(title));
    setText($('failure-hint'), hint in messages ? text(hint, { target, methods: failure.methods.join(', ') }) : '');
  }

  setText($('screen-help'), viewOnly ? text('screen.viewOnly') : text(coarse.matches ? 'screen.touchHelp' : 'screen.help', { release: RELEASE_KEYS }));
  setText($('keyboard-owner'), text(viewOnly ? 'keyboard.viewOnly' : controlling ? 'keyboard.remote' : 'keyboard.local'));
  setText($('keyboard-release'), controlling ? text('keyboard.release', { release: RELEASE_KEYS }) : '');
  $('keyboard').toggleAttribute('data-remote', controlling);

  const canSend = canOperate();
  for (const id of ['trackpad', 'direct', 'soft-keyboard']) button(id).disabled = !canSend;
  touchBar.update({ enabled: canSend, locked: text('keys.locked') });
  button('combos').disabled = !canSend;
  button('clipboard').disabled = !live && $('clipboard-panel').hidden;
  const hasOutgoing = field('outgoing').value !== '';
  button('send').disabled = !canSend || !hasOutgoing;
  button('type').disabled = !canSend || !hasOutgoing;
  button('copy').disabled = field('incoming').value === '';
  // http 页面没有剪贴板接口，有的浏览器只给一半。
  const { clipboard }: { clipboard?: Partial<Clipboard> } = navigator;
  const canSync = Boolean(clipboard?.readText && clipboard.writeText);
  checkbox.disabled = !canSync;
  setText($('sync-hint'), text(canSync ? 'clipboard.sync.hint' : 'clipboard.sync.blocked'));
  setText($('clipboard-note'), clipboardNote && text(clipboardNote));
}
$('outgoing').addEventListener('input', () => {
  clipboardNote = '';
  render();
});

// ---------- 宿主 ----------

let panelVisible = true;
function updateVisible() {
  const visible = panelVisible && document.visibilityState === 'visible';
  if (!visible) letGo();
  desktop.setVisible(visible);
}
document.addEventListener('visibilitychange', updateVisible);
host.subscribe({
  onContext({ theme, locale, css }) {
    root.style.cssText = css;
    root.dataset.theme = theme;
    messages = MESSAGES[pickLocale(locale)];
    render();
  },
  onVisible(visible) {
    panelVisible = visible;
    updateVisible();
  },
});

root.toggleAttribute('data-embedded', host.embedded);
applyPointerKind();
updateVisible();
desktop.connect();
fetch('./api/target').then((res) => res.json()).then(({ host: name, port }) => {
  target = name.includes(':') ? `[${name}]:${port}` : `${name}:${port}`;
  render();
}, () => {});
