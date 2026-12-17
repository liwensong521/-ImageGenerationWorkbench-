'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/renderer/project-guide-content.js'), 'utf8');
const sandbox = { window: {} };
// Run with no browser bridge, DOM, clipboard or network APIs.
vm.runInNewContext(source, sandbox, { filename: 'project-guide-content.js' });
const { workflow, faq } = sandbox.window.projectGuideContent;

test('guide keeps the two same-composer intents inside the workflow', () => {
  assert.deepEqual(Array.from(workflow, row => row.id), [
    'scope', 'followup', 'revise', 'instructions', 'questions', 'batch', 'resume', 'export',
  ]);
  const prompts = workflow.find(row => row.id === 'scope').prompts;
  assert.equal(prompts.length, 2);
  assert.match(prompts[0].title, /截图盘点/);
  assert.match(prompts[1].title, /借鉴风格/);
  assert.notEqual(prompts[0].text, prompts[1].text);
  for (const prompt of prompts) {
    assert.match(prompt.text, /素材.*清单/);
    assert.doesNotMatch(prompt.text, /[？?]|先不生成|不要生成|就按这个生成/);
  }
});

const step = id => workflow.find(row => row.id === id);
const allText = row => [row.title, ...row.body, ...(row.prompts || []).map(p => p.text), ...(row.after || []), row.caution, row.check].join('\n');

test('first save, scoped correction and document answers are separate steps', () => {
  const first = allText(step('scope'));
  const followup = allText(step('followup'));
  const revise = allText(step('revise'));
  const questions = allText(step('questions'));
  assert.match(first, /新建创作项目/);
  assert.match(first, /支持图片理解/);
  assert.ok(step('followup').prompts.some(p => p.text === '请整理素材清单'));
  assert.match(followup, /当前素材/);
  assert.match(revise, /变更已保存/);
  assert.match(revise, /暂缓/);
  assert.match(revise, /不.{0,15}删除/);
  assert.match(questions, /题号|编号/);
  assert.match(questions, /更新当前指令/);
  assert.match(questions, /就按这个生成/);
});

test('handoff, billed continuation, reauthorization and adopted export have distinct checks', () => {
  const batch = allText(step('batch'));
  const resume = allText(step('resume'));
  const repair = allText(step('export'));
  for (const text of ['送入批量生成', '全部取消', '未生成', '明确生成']) assert.ok(batch.includes(text), text);
  for (const text of ['继续下一批', '重新选择此批次目录', '明确生成']) assert.ok(resume.includes(text), text);
  assert.match(resume, /计费/);
  for (const text of ['确认新指令', '按这版指令生成', '采用新图', '导出所选']) assert.ok(repair.includes(text), text);
  assert.ok(repair.indexOf('采用新图') < repair.indexOf('导出所选'));
  for (const row of workflow) {
    assert.ok(row.title && row.nav && row.body.length && row.caution && row.check, row.id);
    for (const p of row.prompts || []) {
      assert.ok(p.title && p.text, row.id);
      assert.doesNotMatch(p.text, /就按这个生成|明确生成/);
    }
  }
});

test('FAQ stays separately addressable, including submit and recovery distinctions', () => {
  const ids = Array.from(faq, entry => entry.id);
  assert.equal(ids.length, new Set(ids).size);
  for (const id of ['disabled', 'paused', 'reauthorize', 'uncertain', 'save', 'export-ready']) {
    const entry = faq.find(row => row.id === id);
    assert.ok(entry?.title && entry.body.length && entry.keywords.length, id);
  }
  assert.match(faq.find(row => row.id === 'uncertain').body.join(' '), /不.*重/);
  assert.match(faq.find(row => row.id === 'save').body.join(' '), /补存/);
  assert.match(allText(step('batch')), /已有图/);
});
