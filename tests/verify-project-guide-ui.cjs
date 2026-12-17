'use strict';
// Electron entry point, production HTML/preload and isolated data. No real clipboard or provider.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const base = path.resolve(process.argv.find(v => v.startsWith('--output='))?.slice(9) || 'test-results');
fs.mkdirSync(base, { recursive: true });
const profile = fs.mkdtempSync(path.join(base, 'project-guide-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();

const materials = Array.from({ length: 10 }, (_, i) => ({ id: 'i' + i, name: '道具 ' + (i + 1), selected: true }));
const list = { id: 'list', number: 1, functionBatchId: 'bag', activeMaterialListId: 'reply', materials,
  materialsRevision: 1, materialLists: [{ id: 'reply', number: 1, materials }] };
const owner = { id: 'bag', name: '背包', activeMaterialBatchId: list.id,
  draftVersionId: 'doc', confirmedVersionId: 'doc', generationVersionId: 'doc' };
const project = { id: 'project', name: '中世纪像素背包与道具栏 · 独立测试用长项目标题', conversationId: 'chat',
  activeBatchId: list.id, materialBatches: [list], activeFunctionBatchId: owner.id, functionBatches: [owner] };
const scope = { projectId: project.id, materialBatchId: list.id, functionBatchId: owner.id };
const items = materials.map((m, i) => ({ itemId: m.id, number: i + 1, name: m.name, size: '1024x1024',
  count: 1, scene: '背包', finalPrompt: m.name, referenceAssetIds: [] }));
const version = { id: 'doc', ...scope, materialListId: 'reply', version: 1, title: '道具指令', expectedCount: items.length,
  items, questions: [], commonRequirements: '像素', confirmedAt: '2026-12-16T00:00:00Z', confirmedModelBindingId: 'image' };
const run = { id: 'original', ...scope, planVersionId: version.id, planVersion: 1, outputDirectory: 'test-only',
  status: 'paused', pauseReason: 'batch-complete', mode: 'batch', batchSize: 4,
  items: items.map((row, i) => ({ ...row, status: i < 4 ? 'succeeded' : 'pending', saveStatus: i < 4 ? 'saved' : 'pending' })) };
const state = { projects: [project], planVersions: [version], batchRuns: [run], batchOutputs: [], assets: [],
  tasks: [], messages: [], documents: [], conversations: [], settings: {},
  providers: [{ id: 'provider', enabled: true, name: '测试' }],
  models: ['chat', 'image'].map(kind => ({ id: kind, kind, name: kind, enabled: true, vision: true,
    providerId: 'provider', sizes: ['1024x1024'] })) };
const calls = [], network = [], errors = [], checks = [];
async function verify() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, reply) => {
    network.push('blocked'); reply({ cancel: true });
  });
  ipcMain.handle('workbench:invoke', (_, method) => {
    calls.push(method);
    if (method === 'state.get') return { ok: true, data: state };
    if (method === 'project.update') return { ok: true, data: project };
    errors.push(method);
    return { ok: false, error: 'Unexpected IPC' };
  });
  for (const [width, height, needsDirectory] of [[1440, 960, false], [900, 680, true]]) {
    run.outputNeedsSelection = needsDirectory;
    const help = needsDirectory ? 'reauthorize' : 'paused';
    const nextAction = needsDirectory ? 'pick-run-directory' : 'resume-next';
    const win = new BrowserWindow({ width, height, useContentSize: true, show: false, webPreferences: {
      preload: path.resolve(__dirname, '../app/preload.cjs'), sandbox: true, nodeIntegration: false,
      contextIsolation: true, backgroundThrottling: false
    } });
    const evaluate = code => win.webContents.executeJavaScript(code, true);
    const wait = async expression => {
      const deadline = Date.now() + 6000;
      while (!(await evaluate('Boolean(' + expression + ')'))) {
        if (Date.now() > deadline) throw new Error('Not ready: ' + expression);
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    };
    const click = selector => evaluate('(() => { const node = document.querySelector(' + JSON.stringify(selector) +
      '); if (!node?.getClientRects().length || node.disabled) throw Error("Hidden/missing: " + ' + JSON.stringify(selector) +
      '); node.focus({preventScroll:true}); node.click(); })()');
    const check = async (expression, label) => { assert.ok(await evaluate(expression), width + ': ' + label); checks.push(width + ': ' + label); };
    const key = value => evaluate('document.activeElement.dispatchEvent(new KeyboardEvent("keydown",{bubbles:true,cancelable:true,key:' + JSON.stringify(value) + '}))');
    const screenshot = async name => {
      await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
      const shot = await win.webContents.capturePage();
      if (!shot.isEmpty()) fs.writeFileSync(path.join(base, 'guide-' + width + '-' + name + '.png'), shot.toPNG());
    };
    const opener = '#batch-project-header [data-project-guide]';
    const close = async () => { await click('[data-guide-close]'); await wait('!$("projectGuide")'); };

    await win.loadFile(path.resolve(__dirname, '../app/renderer/index.html'));
    await wait('data.projects.length === 1');
    await evaluate('window.q = selector=>document.querySelector(selector); window.copies=[]; Object.defineProperty(navigator,"clipboard",{value:{writeText:async s=>copies.push(s)}}); true');
    await click('[data-view=batch]');
    await check('!q("[data-project-guide]").getClientRects().length && !$("projectGuide")', 'project list has no guide or auto-open');
    await click('.batch-project-link[data-batch-project=project]');
    await wait('q("[data-batch-field=chatPrompt]")');
    await check('q("[data-project-guide]").getBoundingClientRect().right < q(".batch-refresh").getBoundingClientRect().left && $("batch-tabs").children.length === 5', 'guide fits next to refresh without a new project tab');
    await evaluate('window.draft=q("[data-batch-field=chatPrompt]"); draft.value="保留未发送草稿"; draft.dispatchEvent(new Event("input",{bubbles:true})); draft.setSelectionRange(1,3); true');
    const before = calls.length;
    await click(opener);
    await check('$("projectGuide").matches(":modal") && q("#projectGuide [aria-selected=true]").textContent==="操作流程" && document.querySelectorAll("#projectGuide [role=tab]").length===2', 'true modal opens on workflow with only two tabs');
    await check('document.querySelectorAll("[data-guide-step]").length===8 && document.querySelectorAll("[data-guide-step=scope] [data-guide-copy]").length===2 && document.querySelectorAll("[data-guide-copy]").length===projectGuideContent.workflow.flatMap(s=>s.prompts||[]).length', 'all steps and both first prompts are present, with every later copy example');
    await check('document.querySelectorAll("[data-guide-step] > .guide-caution").length===8 && document.querySelectorAll("[data-guide-step] > .guide-after").length>0', 'each chapter has an inline caution and follow-up text is rendered');
    await check('["#projectGuide",".guide-reading",".guide-steps"].every(s=>q(s).scrollWidth<=q(s).clientWidth+1) && $("projectGuide").getBoundingClientRect().bottom<=innerHeight', 'no horizontal overflow or offscreen dialog');
    await screenshot('flow');
    await click('.guide-steps button:nth-child(7)');
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
    await check('q(".guide-steps [aria-current]").textContent.startsWith("07")', 'penultimate step stays selected when the scroll area reaches bottom');
    await click('.guide-steps button:last-child');
    await check('q(".guide-steps [aria-current]").textContent.startsWith("08")', 'last step is independently selectable');
    await click('.guide-steps button:nth-child(2)');
    await check('q(".guide-reading").scrollTop>0 && q(".guide-steps [aria-current]").textContent.startsWith("02")', 'step navigator jumps to the follow-up chapter');
    await check('q("[data-guide-step=followup]").textContent.includes("当前素材") && q("[data-guide-step=questions]").textContent.includes("就按这个生成") && q("[data-guide-step=export]").textContent.includes("采用新图")', 'the workflow itself includes missing list, authorization and repair guidance');
    await evaluate('document.querySelectorAll("[data-guide-copy]").forEach(b=>b.click()); true');
    await check('copies.length>=7 && projectGuideContent.workflow.flatMap(s=>s.prompts||[]).every((p,i)=>p.text===copies[i]) && !copies.some(p=>p.includes("就按这个生成"))', 'copy buttons only copy their own prompt, never a generation command');
    await evaluate('navigator.clipboard.writeText=async()=>{throw Error("blocked")};q("[data-guide-copy]").click();true');
    await check('q(".guide-feedback").textContent.includes("手动复制")', 'clipboard denial leaves readable fallback');
    await click('#guide-tab-0'); await key('ArrowRight');
    await check('q("#projectGuide [aria-selected=true]").textContent==="常见问题" && document.activeElement===$("guide-tab-1")', 'keyboard switches tab and focus');
    await evaluate('window.search=q("#projectGuide input[type=search]");search.focus();search.value="暂停"; search.dispatchEvent(new Event("input",{bubbles:true}));true');
    await check('!q("[data-guide-faq=paused]").hidden && q("[data-guide-faq=split]").hidden', 'FAQ filters by symptom');
    await evaluate('search.value="没有匹配 abc123"; search.dispatchEvent(new Event("input",{bubbles:true}));true');
    await check('!q(".guide-empty").hidden && !q("[data-guide-faq]:not([hidden])")', 'unmatched search shows empty state');
    await key('Escape'); await wait('!$("projectGuide")');
    await check('document.activeElement===q("[data-project-guide]") && draft===q("[data-batch-field=chatPrompt]") && draft.value==="保留未发送草稿" && draft.selectionStart===1 && draft.selectionEnd===3', 'Escape restores opener and leaves draft and selection intact');
    assert.equal(calls.length, before, 'guide triggered application IPC');

    await click('#batch-tabs [data-tab=run]');
    await wait('q("[data-project-guide=' + help + ']")');
    await click('[data-batch-select=i5]');
    await evaluate('window.selection=Array.from(document.querySelectorAll("[data-batch-select]:checked"),el=>el.dataset.batchSelect).join(","); window.grid=q(".batch-grid-scroll"); grid.scrollTop=180;window.y=grid.scrollTop;true');
    const paused = calls.length;
    await click('[data-project-guide=' + help + ']');
    await check('q("[data-guide-faq=' + help + ']").open && q("#projectGuide [aria-selected=true]").textContent==="常见问题" && q("#projectGuide input").value===""', 'paused or reauthorization helper opens matching answer with fresh search');
    await screenshot(help);
    await close();
    await check('grid.scrollTop===y && grid===q(".batch-grid-scroll") && selection===Array.from(document.querySelectorAll("[data-batch-select]:checked"),el=>el.dataset.batchSelect).join(",") && q("[data-batch-action=' + nextAction + ']").dataset.runId==="original"', 'grid selection, scroll and original paused task preserved');
    assert.equal(calls.length, paused, 'help resumed or updated a run');

    await click('#batch-tabs [data-tab=history]');
    await wait('q("[data-project-guide=save]")');
    const history = calls.length;
    for (const id of ['save','uncertain']) {
      await click('[data-project-guide=' + id + ']');
      await check('q("[data-guide-faq=' + id + ']").open', 'history help: ' + id);
      await close();
    }
    await click(opener);
    await check('q("#projectGuide [aria-selected=true]").textContent==="操作流程" && q(".guide-reading").scrollTop===0', 'normal entry always starts at first step');
    if (needsDirectory) {
      win.setContentSize(720, 640);
      await wait('innerWidth<=760');
      await check('q(".guide-jump").getClientRects().length && !q(".guide-steps").getClientRects().length && q(".guide-reading").scrollWidth<=q(".guide-reading").clientWidth+1', 'at 720px the dropdown replaces the rail without overflow');
      await evaluate('const j=q(".guide-jump");j.value="export";j.dispatchEvent(new Event("change",{bubbles:true}));true');
      await check('q(".guide-jump").value==="export" && q(".guide-reading").scrollTop>0', 'compact dropdown jumps to the full repair and export chapter');
    }
    await close();
    assert.equal(calls.length, history, 'history help touched application state');
    win.destroy();
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(network, []);
  console.log(JSON.stringify({ electron: process.versions.electron, passed: checks.length, checks, calls, errors, network }));
}
app.on('window-all-closed', () => {});
app.whenReady().then(verify).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
