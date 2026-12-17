'use strict';

// Local UI preference only. No credentials, project data, IPC or provider calls.
(() => {
  const DEFAULT = '#C34421';
  const KEY = 'imagineWorkbench.appearance.accent.v1';
  const presets = [
    ['朱砂', DEFAULT], ['琥珀', '#965E17'], ['松石', '#13736B'], ['海蓝', '#2C64AB'],
    ['鸢尾', '#674CB8'], ['蔷薇', '#AE3E70'], ['墨灰', '#485361'],
  ];
  const normalize = value => typeof value === 'string' && /^#?[0-9a-f]{6}$/i.test(value.trim())
    ? '#' + value.trim().slice(-6).toUpperCase() : null;
  const channels = hex => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16));
  const mix = (a, b, t) => {
    const target = channels(b);
    return '#' + channels(a).map((n, i) =>
      Math.round(n + (target[i] - n) * t).toString(16).padStart(2, '0')).join('');
  };
  function luminance(hex) {
    const [r, g, b] = channels(hex).map(n => n / 255)
      .map(n => n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  function readable(hex, background, target) {
    const bg = luminance(background) + 0.05;
    for (let i = 0; i < 100; i++) {
      const color = mix(hex, target, i / 100);
      const fg = luminance(color) + 0.05;
      if (Math.max(fg, bg) / Math.min(fg, bg) >= 4.5) return color;
    }
    return target;
  }
  function palette(value) {
    const hex = normalize(value);
    // Leave the original design entirely to the stylesheets when reset.
    if (!hex || hex === DEFAULT) return {};
    // The darkest supported pale tint is #ededed; the active rail is lighter than its base.
    const accent = readable(hex, '#ededed', '#000000');
    const dark = mix(accent, luminance(accent) < 0.01 ? '#444444' : '#000000', 0.2);
    const tint = mix(accent, '#ffffff', 0.93);
    return {
      '--accent': accent, '--accent-dark': dark, '--tint': tint,
      '--accent-edge': mix(accent, '#ffffff', 0.55), '--accent-wash': mix(accent, '#ffffff', 0.97),
      '--accent-halo': accent + '21', '--accent-focus': accent,
      '--guide-active': dark, '--guide-tint': tint,
      '--rail-accent': readable(hex, '#363d38', '#ffffff'), '--rail-ink': '#202523',
    };
  }
  if (typeof module !== 'undefined') {
    module.exports = { DEFAULT, KEY, presets, normalize, palette };
    return;
  }

  const root = document.documentElement;
  const settings = document.getElementById('settings-view');
  const get = name => document.getElementById('accent-' + name);
  const picker = get('picker'), hex = get('hex'), status = get('status');
  const save = get('save'), cancel = get('cancel');
  const radios = presets.map(([name, color]) => {
    const label = document.createElement('label');
    const radio = document.createElement('input');
    const dot = document.createElement('span');
    label.title = name + ' ' + color + (color === DEFAULT ? '（默认）' : '');
    radio.type = 'radio';
    radio.name = 'accent-preset';
    radio.className = 'sr-only';
    radio.value = color;
    dot.style.backgroundColor = color;
    dot.setAttribute('aria-hidden', 'true');
    label.append(radio, dot, name);
    get('presets').append(label);
    radio.addEventListener('change', () => preview(color));
    return radio;
  });

  let saved = DEFAULT;
  let active = {};
  let readError = false;
  try { saved = normalize(localStorage.getItem(KEY)) || DEFAULT; }
  catch { readError = true; }

  function report(message, error = false) {
    status.textContent = message;
    status.classList.toggle('invalid', error);
  }
  function preview(value, typing = false) {
    const color = normalize(value);
    const dirty = color !== saved;
    hex.setAttribute('aria-invalid', String(!color));
    save.disabled = !color || !dirty;
    cancel.disabled = !dirty;
    for (const radio of radios) radio.checked = radio.value === color;
    if (!color) {
      report('请输入 6 位十六进制色值，例如 #2C64AB。', true);
      return;
    }
    if (!typing) hex.value = color;
    picker.value = color;
    for (const key of Object.keys(active)) root.style.removeProperty(key);
    active = palette(color);
    for (const [key, token] of Object.entries(active)) root.style.setProperty(key, token);
    root.toggleAttribute('data-custom-accent', color !== DEFAULT);
    if (dirty) report('正在预览 · 离开设置前请保存颜色');
    else if (readError) report('无法读取本机偏好，当前使用默认色。', true);
    else report(color === DEFAULT ? '当前使用默认色 · 朱砂' : '已保存在本机 · ' + color);
  }
  function persist() {
    const color = normalize(hex.value);
    if (!color || color === saved) return;
    try {
      if (color === DEFAULT) localStorage.removeItem(KEY);
      else localStorage.setItem(KEY, color);
    } catch {
      report('无法保存到本机，当前仅为预览。请重试或取消。', true);
      return;
    }
    readError = false;
    saved = color;
    preview(saved);
    if (color === DEFAULT) report('已恢复默认色 · 朱砂');
  }
  picker.addEventListener('input', () => preview(picker.value));
  hex.addEventListener('input', () => preview(hex.value, true));
  hex.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) persist();
  });
  get('reset').addEventListener('click', () => preview(DEFAULT));
  cancel.addEventListener('click', () => preview(saved));
  save.addEventListener('click', persist);
  document.querySelector('.appearance').addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && !cancel.disabled) preview(saved);
  });
  new MutationObserver(() => {
    if (settings.hidden) preview(saved);
  }).observe(settings, { attributes: true, attributeFilter: ['hidden'] });
  preview(saved);
})();
