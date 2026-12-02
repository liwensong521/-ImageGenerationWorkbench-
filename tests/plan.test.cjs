const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// Load lazily so the initial RED is an assertion about the missing contract.
function api() {
  const target = path.join(__dirname, '../core/plan.cjs');
  assert(fs.existsSync(target), 'plan pure-function module must exist');
  return require(target);
}
const item = (extra = {}) => ({ itemId: 'cover', number: 1, name: '封面', group: '', scene: '白色桌面', finalPrompt: '白色桌面上的花瓶', size: '1024x1024', count: 1, ...extra });
const candidate = (extra = {}) => ({ title: '花瓶组图', commonRequirements: '柔和光线', expectedCount: 1, questions: [], items: [item()], ...extra });
// Missing boundary normalization must fail; direct/manual validation must remain strict.
test('model reply normalizes only text requirement lists and positive safe digit numbers', () => {
  const { parsePlanReply, validatePlan } = api();
  const input = candidate({ commonRequirements: ['柔和光线', '统一配色'], expectedCount: 2,
    items: [item({ number: '01' }), item({ itemId: 'detail', number: '002' })] });
  const parsed = parsePlanReply(JSON.stringify(input));
  assert.equal(parsed.commonRequirements, '柔和光线\n统一配色');
  assert.deepEqual(parsed.items.map(row => row.number), [1, 2]);
  assert.equal(validatePlan(parsed, { model }).ok, true);
  const strict = validatePlan(input, { model });
  assert(strict.structuralErrors.some(error => error.field === 'commonRequirements'));
  assert(strict.structuralErrors.some(error => error.field === 'number'));
  assert.deepEqual(parsePlanReply(JSON.stringify(candidate())), candidate());
  assert.equal(parsePlanReply(JSON.stringify(candidate({ commonRequirements: [] }))).commonRequirements, '');
  assert.equal(parsePlanReply(JSON.stringify(candidate({ items: [item({ number: '9007199254740991' })] }))).items[0].number, Number.MAX_SAFE_INTEGER);
});

test('model normalization preserves malformed values and unknown fields for strict validation', () => {
  const { parsePlanReply, validatePlan } = api();
  for (const number of ['0', '-1', '1.5', '1e2', ' 1', '+1', '１', '9007199254740992', '']) {
    const parsed = parsePlanReply(JSON.stringify(candidate({ items: [item({ number })] })));
    assert.equal(parsed.items[0].number, number);
    assert(validatePlan(parsed, { model }).structuralErrors.some(error => error.field === 'number'));
  }
  const mixed = parsePlanReply(JSON.stringify(candidate({ commonRequirements: ['x', 1], unexpected: 'keep' })));
  assert.deepEqual(mixed.commonRequirements, ['x', 1]); assert.equal(mixed.unexpected, 'keep');
  assert(validatePlan(mixed, { model }).structuralErrors.some(error => error.field === 'commonRequirements'));
  const duplicate = parsePlanReply(JSON.stringify(candidate({ expectedCount: 2, items: [item({ number: '01' }), item({ itemId: 'detail', number: '001' })] })));
  assert(validatePlan(duplicate, { model }).structuralErrors.some(error => error.field === 'number'));
  const missingId = item(); delete missingId.itemId;
  assert.equal(parsePlanReply(JSON.stringify(candidate({ items: [missingId] }))).items[0].itemId, undefined);
  const badCount = parsePlanReply(JSON.stringify(candidate({ expectedCount: '1', items: [item({ count: '1' })] })));
  assert.equal(badCount.expectedCount, '1'); assert.equal(badCount.items[0].count, '1');
  assert(validatePlan(badCount, { model }).structuralErrors.some(error => error.field === 'count'));
});

const model = { kind: 'image', enabled: true, sizes: ['1024x1024'], referenceImages: true };

test('parse accepts an object or one json fence, rejects prose, code, arrays and oversized replies', () => {
  const { parsePlanReply } = api();
  assert.deepEqual(parsePlanReply('```json\n{"title":"方案"}\n```'), { title: '方案' });
  assert.deepEqual(parsePlanReply(' {"title":"方案"} '), { title: '方案' });
  for (const input of ['null', '[]', '12', 'text {"title":"x"}', '```js\nprocess.exit()\n```', '{', 'x'.repeat(2_000_001)]) {
    assert.throws(() => parsePlanReply(input), error => error.safe === true);
  }
  assert.equal(globalThis.planExecuted, undefined);
  assert.throws(() => parsePlanReply('globalThis.planExecuted=true'));
  assert.equal(globalThis.planExecuted, undefined);
});

test('normalization is pure, preserves stable IDs/order and distinguishes absent from empty references', () => {
  const { validatePlan } = api();
  const input = candidate({ expectedCount: 2, items: [item(), item({ itemId: 'detail', number: 2, referenceAssetIds: [] })] });
  const before = structuredClone(input);
  const result = validatePlan(input, { model, assets: [{ id: 'ref', missing: false }], expectedCount: 2, sharedReferenceAssetIds: ['ref'] });
  assert.equal(result.ok, true);
  assert.deepEqual(result.plan.items.map(i => i.itemId), ['cover', 'detail']);
  assert.deepEqual(result.plan.items.map(i => i.referenceAssetIds), [['ref'], []]);
  assert.equal(result.plan.items[0].finalPrompt, '柔和光线\n\n白色桌面上的花瓶');
  assert.deepEqual(input, before);
});

for (const [label, patch, field] of [
  ['blank name', { name: ' ' }, 'name'], ['blank scene', { scene: '' }, 'scene'],
  ['blank final prompt', { finalPrompt: '' }, 'finalPrompt'], ['invalid item ID', { itemId: '../bad' }, 'itemId'],
  ['multi-image count', { count: 2 }, 'count'], ['unsupported size', { size: '1536x1024' }, 'size'],
  ['missing asset', { referenceAssetIds: ['gone'] }, 'referenceAssetIds'],
  ['too many assets', { referenceAssetIds: ['a', 'b', 'c', 'd', 'e'] }, 'referenceAssetIds'],
]) test(`validation reports item location for ${label}`, () => {
  const result = api().validatePlan(candidate({ items: [item(patch)] }), { model, assets: [], expectedCount: 1 });
  assert.equal(result.ok, false);
  assert(result.errors.some(e => e.itemIndex === 0 && e.field === field && e.message));
});

test('duplicate numbers/IDs, count mismatch, unknown quantity and unanswered questions block confirmation', () => {
  const { validatePlan } = api();
  const duplicate = validatePlan(candidate({ expectedCount: 2, items: [item(), item()] }), { model, assets: [], expectedCount: 2 });
  assert(duplicate.errors.some(e => e.itemIndex === 1 && e.field === 'number'));
  assert(duplicate.errors.some(e => e.itemIndex === 1 && e.field === 'itemId'));
  for (const plan of [candidate({ expectedCount: null }), candidate({ expectedCount: 2 }), candidate({ expectedCount: 201 }), candidate({ questions: ['风格待确认'] }), candidate({ title: '' }), candidate({ commonRequirements: 3 }), candidate({ items: [] })]) {
    assert.equal(validatePlan(plan, { model, assets: [] }).ok, false);
  }
});

test('model capability and missing-on-disk references remain explicit validation errors', () => {
  const { validatePlan } = api();
  const input = candidate({ items: [item({ referenceAssetIds: ['ref'] })] });
  assert.equal(validatePlan(input, { model: { ...model, referenceImages: false }, assets: [{ id: 'ref' }], expectedCount: 1 }).ok, false);
  assert.equal(validatePlan(input, { model, assets: [{ id: 'ref', missing: true }], expectedCount: 1 }).ok, false);
  const unresolved = validatePlan(candidate({ items: [item({ size: '横幅' })] }), { models: [model], assets: [], expectedCount: 1 });
  assert.equal(unresolved.ok, false);
  assert(unresolved.errors.some(e => e.field === 'size'));
});

test('the final composed prompt fits the existing execution limit and does not become valid by normalization', () => {
  const tooLong = candidate({ items: [item({ finalPrompt: 'x'.repeat(32000) })] });
  const result = api().validatePlan(tooLong, { model, assets: [], expectedCount: 1 });
  assert.equal(result.ok, false);
  assert(result.structuralErrors.some(e => e.field === 'finalPrompt'));
  const atLimit = candidate({ commonRequirements: '', items: [item({ finalPrompt: 'x'.repeat(32000) })] });
  assert.equal(api().validatePlan(atLimit, { model, assets: [], expectedCount: 1 }).ok, true);
});

test('final prompt composes once, checksum ignores metadata, export safely encloses model fences', () => {
  const { buildFinalPrompt, validatePlan, planChecksum, planToMarkdown } = api();
  assert.equal(buildFinalPrompt('柔和光线', item()), '柔和光线\n\n白色桌面上的花瓶');
  assert.equal(buildFinalPrompt('柔和光线', { finalPrompt: '柔和光线\n\n白色桌面上的花瓶' }), '柔和光线\n\n白色桌面上的花瓶');
  const plan = { ...validatePlan(candidate(), { model, assets: [], expectedCount: 1 }).plan, version: 3 };
  assert.equal(planChecksum(plan), planChecksum({ ...plan, createdAt: 'tomorrow', confirmedAt: 'later', version: 8 }));
  assert.notEqual(planChecksum(plan), planChecksum({ ...plan, items: [item({ finalPrompt: 'changed' })] }));
  const markdown = planToMarkdown({ ...plan, items: [item({ referenceAssetIds: ['ref'], finalPrompt: 'hello\n```\nworld' })] }, { name: '项目' });
  assert.match(markdown, /v3/);
  assert.match(markdown, /ref/);
  assert.match(markdown, /````text\nhello\n```\nworld\n````/);
});
