// 界面：工具条、提示、剪贴板面板与组合键菜单。

// 要排在 noVNC 之前：它加载时有异步检查，会耽误到宿主的第一批消息之后。
import { host } from './embedding.js';

import RFB from '@novnc/novnc';

import { createClipboardSync, decodeRemoteText } from './clipboard-sync.js';
import { createDesktop } from './desktop.js';
import { COMBOS } from './keys.js';
import { MESSAGES, pickLocale } from './messages.js';

const root = document.documentElement;
const $ = (id) => document.getElementById(id);
const RELEASE_KEYS = /mac|iphone|ipad/i.test(navigator.platform) ? '⇧Esc' : 'Shift+Esc';

let messages = MESSAGES[pickLocale(navigator.language)];
let target = '';
let state = { live: false, hasPicture: false, loss: null, viewOnly: false, controlling: false };
/** 剪贴板面板底部的一句结果，存文案键，换语言时跟着变。 */
let clipboardNote = '';

const text = (name, values = {}) => messages[name].replace(/\{(\w+)\}/g, (_, key) => values[key]);

// ---------- 画面 ----------

const socketUrl = new URL('./ws', location.href);
socketUrl.protocol = socketUrl.protocol.replace('http', 'ws');

const desktop = createDesktop({
  RFB,
  stage: $('screen'),
  socketUrl: socketUrl.href,
  onChange(next) {
    if (next.controlling && !state.controlling) sync.pictureFocused();
    state = next;
    render();
  },
  onClipboard(raw) {
    const copied = decodeRemoteText(raw);
    $('incoming').value = copied;
    sync.remoteCopied(copied);
    render();
  },
  onCanvas(canvas) {
    canvas.setAttribute('role', 'application');
    canvas.setAttribute('aria-describedby', 'screen-help');
    canvas.setAttribute('aria-label', text('screen.label'));
  },
});

const sync = createClipboardSync({
  clipboard: navigator.clipboard,
  send(copied) {
    if (!desktop.sendClipboard(copied)) note('clipboard.latinOnly');
  },
  onBlocked() {
    $('sync').checked = false;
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

// ---------- 浮层：组合键菜单与剪贴板面板 ----------

const popups = [[$('combos'), $('combos-menu')], [$('clipboard'), $('clipboard-panel')]];
/** 点开浮层之前键盘是不是在画面里；用键盘打开的不算。 */
let cameFromScreen = false;

function closePopups() {
  for (const [button, popup] of popups) {
    popup.hidden = true;
    button.setAttribute('aria-expanded', 'false');
  }
}

for (const [button, popup] of popups) {
  button.addEventListener('mousedown', () => { cameFromScreen = state.controlling; });
  button.addEventListener('click', ({ detail }) => {
    const wasOpen = !popup.hidden;
    closePopups();
    if (wasOpen) return;
    if (detail === 0) cameFromScreen = false;
    popup.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    popup.querySelector('[data-first]').focus();
  });
  popup.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    closePopups();
    button.focus();
  });
}
document.addEventListener('pointerdown', ({ target: at }) => {
  if (!popups.some(([button, popup]) => button.contains(at) || popup.contains(at))) closePopups();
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
menu.firstElementChild.dataset.first = '';
menu.addEventListener('keydown', (event) => {
  const items = [...menu.children];
  const at = items.indexOf(document.activeElement);
  const to = { ArrowDown: at + 1, ArrowUp: at - 1, Home: 0, End: -1 }[event.key];
  if (event.key === 'Tab') closePopups();
  if (to === undefined) return;
  event.preventDefault();
  items.at(to % items.length).focus();
});

// ---------- 剪贴板 ----------

function note(name) {
  clipboardNote = name;
  render();
}

$('send').addEventListener('click', () => {
  note(desktop.sendClipboard($('outgoing').value) ? 'clipboard.sent' : 'clipboard.latinOnly');
});
$('type').addEventListener('click', async () => {
  note('');
  if (await desktop.typeText($('outgoing').value)) note('clipboard.typed');
});
$('copy').addEventListener('click', async () => {
  const incoming = $('incoming');
  try {
    await navigator.clipboard.writeText(incoming.value);
  } catch {
    // http 页面没有剪贴板接口。
    incoming.select();
    if (!document.execCommand('copy')) return;
  }
  note('clipboard.copied');
});
$('sync').addEventListener('change', async ({ target: box }) => {
  note('');
  if (!box.checked) sync.disable();
  else if (!(await sync.enable())) {
    box.checked = false;
    note('clipboard.sync.blocked');
  }
});
$('close').addEventListener('click', () => {
  closePopups();
  $('clipboard').focus();
});

// ---------- 其余工具 ----------

function toggle(button, onChange) {
  // 鼠标点这几个开关时键盘留在画面里。
  button.addEventListener('mousedown', (event) => event.preventDefault());
  button.addEventListener('click', () => {
    const on = button.getAttribute('aria-pressed') !== 'true';
    button.setAttribute('aria-pressed', String(on));
    onChange(on);
  });
}
toggle($('fit'), desktop.setFit);
toggle($('view-only'), desktop.setViewOnly);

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

function setText(element, value) {
  // 内容没变就不碰，免得读屏重复念。
  if (element.textContent !== value) element.textContent = value;
}

function render() {
  root.lang = messages === MESSAGES.en ? 'en' : 'zh-CN';
  document.title = text('title');
  for (const element of document.querySelectorAll('[data-text]')) setText(element, text(element.dataset.text));
  for (const element of document.querySelectorAll('[data-label]')) {
    const label = text(element.dataset.label);
    element.setAttribute('aria-label', label);
    if (element.closest('#toolbar') && element.matches('button')) element.title = label;
  }
  $('outgoing').placeholder = text('clipboard.outgoing.placeholder');
  $('incoming').placeholder = text('clipboard.incoming.empty');
  for (const canvas of $('screen').querySelectorAll('canvas')) canvas.setAttribute('aria-label', text('screen.label'));

  const { live, hasPicture, loss, viewOnly, controlling } = state;
  const reconnecting = !live && hasPicture && loss?.retry;
  const failed = !live && loss !== null && !reconnecting;
  $('stage').toggleAttribute('data-controlling', controlling);
  $('stage').toggleAttribute('data-lost', !live && hasPicture);
  $('connecting').hidden = live || loss !== null;
  setText($('connecting-text'), text('status.connecting', { target }));
  $('reconnecting').hidden = !reconnecting;
  $('failure').hidden = !failed;
  if (failed) {
    const hint = `error.${loss.error}.hint`;
    setText($('failure-title'), text(`error.${loss.error}`));
    setText($('failure-hint'), hint in messages ? text(hint, { target, methods: loss.methods.join(', ') }) : '');
  }

  setText($('screen-help'), viewOnly ? text('screen.viewOnly') : text('screen.help', { release: RELEASE_KEYS }));
  setText($('keyboard-owner'), text(viewOnly ? 'keyboard.viewOnly' : controlling ? 'keyboard.remote' : 'keyboard.local'));
  setText($('keyboard-release'), controlling ? text('keyboard.release', { release: RELEASE_KEYS }) : '');
  $('keyboard').toggleAttribute('data-remote', controlling);

  const canSend = live && !viewOnly;
  $('combos').disabled = !canSend;
  $('clipboard').disabled = !live && $('clipboard-panel').hidden;
  const hasOutgoing = $('outgoing').value !== '';
  $('send').disabled = !canSend || !hasOutgoing;
  $('type').disabled = !canSend || !hasOutgoing;
  $('copy').disabled = $('incoming').value === '';
  const canSync = Boolean(navigator.clipboard?.readText && navigator.clipboard.writeText);
  $('sync').disabled = !canSync;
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
  desktop.setVisible(panelVisible && document.visibilityState === 'visible');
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

render();
updateVisible();
desktop.connect();
fetch('./api/target').then((res) => res.json()).then(({ host: name, port }) => {
  target = name.includes(':') ? `[${name}]:${port}` : `${name}:${port}`;
  render();
}, () => {});
