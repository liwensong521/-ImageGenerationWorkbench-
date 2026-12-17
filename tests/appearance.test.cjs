'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT, presets, normalize, palette } = require('../app/renderer/appearance.js');

function contrast(a, b) {
  const levels = [a, b].map(hex => {
    assert.match(hex, /^#[\da-f]{6}$/i);
    const rgb = hex.slice(1).match(/../g).map(byte => parseInt(byte, 16) / 255)
      .map(c => c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4);
    return .05 + rgb[0] * .2126 + rgb[1] * .7152 + rgb[2] * .0722;
  });
  return Math.max(...levels) / Math.min(...levels);
}

test('accepts only six hex digits; invalid or default preferences leave CSS untouched', () => {
  assert.equal(normalize('  #af01C9  '), '#AF01C9');
  assert.equal(normalize('00ffff'), '#00FFFF');
  assert.deepEqual(palette(DEFAULT.toLowerCase()), {});
  for (const bad of [null, [], 123456, '', 'red', '#xyzxyz', '#fff', '#abcdef00', 'abcdef;display:none', 'var(--ink)', 'url(example)', '#123 456']) {
    assert.equal(normalize(bad), null);
    assert.deepEqual(palette(bad), {});
  }
});

test('preset dots, tinted labels, button text and sidebar controls retain contrast', () => {
  assert.equal(new Set(presets.map(([, hex]) => hex)).size, presets.length);
  const contrastOK = (a, b) => assert.ok(contrast(a, b) >= 4.5, a + ' on ' + b);
  for (const [, hex] of presets) contrastOK(hex, '#ffffff');
  const steps = ['00', '01', '0f', '33', '66', '80', '99', 'cc', 'fe', 'ff'];
  const colors = [...presets.map(([, hex]) => hex), ...steps.flatMap(r => steps.flatMap(g => steps.map(b => '#' + r + g + b)))];
  for (const hex of colors) {
    if (hex === DEFAULT) continue;
    const p = palette(hex);
    for (const bg of ['#ffffff', '#f7f7f4', '#f1f2ed', p['--tint'], p['--accent-wash']]) {
      contrastOK(p['--accent'], bg);
      contrastOK(p['--accent-dark'], bg);
    }
    for (const bg of ['#363d38', '#202523']) contrastOK(p['--rail-accent'], bg);
    contrastOK(p['--rail-ink'], p['--rail-accent']);
    assert.equal(p['--accent-focus'], p['--accent']);
    assert.equal(p['--green'], undefined);
  }
});
