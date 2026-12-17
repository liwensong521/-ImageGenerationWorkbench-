'use strict';
// Isolated Windows/Electron integration: production renderer, preload and core, synthetic native inputs and adapter.
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { createStore } = require('../core/store.cjs');
const { createService } = require('../core/service.cjs');
const output = path.resolve(process.argv.find(a => a.startsWith('--output='))?.slice(9) || 'test-results/studio-attachments-ui');
fs.mkdirSync(output, {recursive:true});
const isolated = fs.mkdtempSync(path.join(output, 'isolated-'));
app.setPath('userData', path.join(isolated, 'profile'));
app.setPath('sessionData', path.join(isolated, 'profile'));
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{scheme:'asset',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const doc = 'ATTACHMENT_FIXTURE 文档上下文';
const checks = [], calls = [], requests = [], modelCalls = [], network = [];
const same = (a,b) => JSON.stringify(a) === JSON.stringify(b);
let service, store, win, blockSubmission = true;
async function verify() {
  const keys = new Map();
  store = createStore({directory:path.join(isolated,'data')});
  service = createService({store, vault:{available:()=>true,has:k=>keys.has(k),get:k=>keys.get(k),set:(k,v)=>keys.set(k,v),delete:k=>keys.delete(k)},
    native:{
      importImages: async ({purpose}) => [{bytes:png,name:purpose==='analysis'?'背包截图.png':'绘图参考.png'}],
      importDocuments: async () => [{fileName:'背包规格.md',format:'md',bytes:Buffer.byteLength(doc),text:doc,charCount:doc.length}],
    }, adapter:{
      chat:async input=>{modelCalls.push(input);return {text:'模拟回复',usage:{total_tokens:12}};},
      generate:async()=>{assert.fail('no image generation expected');}
    },
    emit:update=> {if(win && !win.isDestroyed()) win.webContents.send('workbench:update',update);}
  });
  const provider = await service.invoke('provider.save',{name:'模拟供应商',baseUrl:'https://not-used.invalid/v1',apiKey:'synthetic-only'});
  const plain = await service.invoke('model.save',{providerId:provider.id,kind:'chat',modelId:'mock-text',name:'纯文字模型'});
  const vision = await service.invoke('model.save',{providerId:provider.id,kind:'chat',modelId:'mock-vision',name:'识图模型',vision:true});
  await service.invoke('model.save',{providerId:provider.id,kind:'image',modelId:'mock-image',name:'图像模型',sizes:['1024x1024'],referenceImages:true});
  protocol.handle('asset', _ => new Response(png,{headers:{'content-type':'image/png'}}));
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(details,callback)=>{network.push(details.url);callback({cancel:true});});
  ipcMain.handle('workbench:invoke',async(_,method,payload)=>{
    calls.push(method);
    if(method==='task.submit') {
      requests.push(structuredClone(payload));
      if(blockSubmission){blockSubmission=false; return {ok:false,error:'模拟提交失败'};}
    }
    try{return {ok:true,data:await service.invoke(method,payload)};}
    catch(e){return {ok:false,error:e.safe?e.message:'fixture invocation failed: '+e.message};}
  });
  win = new BrowserWindow({width:1440,height:900,show:false,useContentSize:true,webPreferences:{
    preload:path.resolve(__dirname,'../app/preload.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
  await win.loadFile(path.resolve(__dirname,'../app/renderer/index.html'));
  const js = code => win.webContents.executeJavaScript(code);
  const q = s => 'document.querySelector('+JSON.stringify(s)+')';
  const wait = async (code,label) => {const until=Date.now()+10000;while(Date.now()<until){if(await js('Boolean('+code+')'))return;await new Promise(r=>setTimeout(r,35));}throw Error('Timeout: '+label);};
  const click = s => js('(()=>{const n='+q(s)+'; if(!n?.getClientRects().length||n.disabled) throw Error("Hidden or disabled: "+'+JSON.stringify(s)+');n.click();return true;})()');
  const check = async (code,label) => {assert.ok(await js(code),label);checks.push(label);};
  const select = m => js('(()=>{'+q('#model-select')+'.value='+JSON.stringify(m.id)+';'+q('#model-select')+'.dispatchEvent(new Event("change",{bubbles:true}));return true;})()');
  const image = '#chat-attachments [data-remove-chat-image]', documentChip='#chat-attachments [data-remove-chat-document]';
  const addImage='[data-action="import-chat-image"]', addDoc='[data-action="import-chat-document"]';
  const sentFile='.message.user .studio-chat-files';
  await wait('data.models.length===3','models ready');
  await select(vision);
  await check('!'+q('#chat-attachment-row')+'.hidden && '+q('#reference-row')+'.hidden','text and image reference tools are separate');
  await click(addImage); await wait(q(image),'screenshot chip');
  await click(addDoc); await wait(q(documentChip),'document chip');
  assert.equal(modelCalls.length,0,'import must not send');
  checks.push('attachment selection is local');
  await click('[data-mode="image"]'); await wait(q('#confirm-dialog')+'.open','switch warning');
  await click('#confirm-cancel');
  await check(q(image)+' && '+q(documentChip),'cancelled switch keeps unsent screenshot and document');
  await select(plain);
  await check(q('#send-button')+'.disabled','non-vision binding blocks a screenshot in the draft');
  await click(image);
  await check('!'+q('#send-button')+'.disabled && '+q(documentChip),'a document alone works with a non-vision model');
  await select(vision);
  await click(addImage); await wait(q(image),'screenshot reattached');
  await check(q('#prompt')+'.value==="" && !'+q('#send-button')+'.disabled','mixed attachments can be sent without typing');
  await click('#send-button'); await wait(q('#toast')+'.textContent.includes("模拟提交失败")','controlled failure observed');
  await check(q(image)+' && '+q(documentChip),'failed submit preserves both attachments');
  await click('#send-button'); await wait(q(sentFile+' [data-preview-chat-document]'),'history file bubble');
  await service.whenIdle();
  await wait('data.tasks.some(t=>t.status==="succeeded")','mock reply completed');
  assert.equal(requests.length,2);
  assert.ok(requests[0].requestId && requests[0].requestId===requests[1].requestId,'retry must reuse request identity');
  assert.ok(same(requests[0].attachmentAssetIds,requests[1].attachmentAssetIds) && same(requests[0].documentIds,requests[1].documentIds));
  assert.equal(requests[1].attachmentAssetIds.length,1);assert.equal(requests[1].documentIds.length,1);
  assert.equal(modelCalls.length,1);
  const modelRequest = JSON.stringify(modelCalls[0].messages);
  assert.ok(modelRequest.includes('ATTACHMENT_FIXTURE') && modelRequest.includes('data:image/png;'));
  checks.push('accepted ordinary chat reaches only the mock adapter with both attachments and stable retry ID');
  await check(q(sentFile+' [data-preview-asset]')+' && !'+q(image)+' && !'+q(documentChip),'sent bubble keeps attachment links while composer clears');
  await click(sentFile+' [data-preview-chat-document]');
  await wait('document.querySelector("dialog[open]")?.textContent.includes("ATTACHMENT_FIXTURE")','local document preview');
  await js('document.querySelector("dialog[open]").close();true');
  assert.equal(modelCalls.length,1,'preview must not send');
  await select(plain);
  await js(q('#prompt')+'.value="继续";'+q('#prompt')+'.dispatchEvent(new Event("input",{bubbles:true}));true');
  await check(q('#send-button')+'.disabled','retained screenshot context requires a vision model on follow-up');
  await check('/图片理解|识图/.test('+q('#chat-attachment-hint')+'.textContent) && /新对话|新建/.test('+q('#chat-attachment-hint')+'.textContent)','history vision warning tells the user how to continue');
  await js(q('#prompt')+'.value="";'+q('#prompt')+'.dispatchEvent(new Event("input",{bubbles:true}));true');
  await click('[data-mode="image"]');
  await check(q('#chat-attachment-row')+'.hidden && !'+q('#reference-row')+'.hidden','image mode does not inherit or display text-chat attachments');
  await click('[data-mode="chat"]');
  await select(vision);
  await click(addDoc); await wait(q(documentChip),'attachment-only unsent draft');
  await click('[data-action="new-conversation"]'); await wait(q('#confirm-dialog')+'.open','new chat confirmation');
  await click('#confirm-cancel');
  await check(q(documentChip),'cancelling a new chat retains an attachment-only draft');
  await click('[data-action="new-conversation"]'); await wait(q('#confirm-dialog')+'.open','new chat accepted prompt');
  await click('#confirm-ok'); await wait('!'+q(documentChip),'draft reset');
  await check('!'+q(documentChip)+' && !'+q(image),'accepted new chat starts with no attachments');
  win.setContentSize(900,680); await wait('innerWidth===900','compact size');
  await check(q('#composer-form')+'.scrollWidth<='+q('#composer-form')+'.clientWidth+1','toolbar fits 900px');
  assert.equal(store.list('projects').length,0,'ordinary conversation must not create a project');
  assert.equal(store.list('batchRuns').length,0);
  assert.deepEqual(network,[]);
  const snapshot = {passed:true,checks,calls,syntheticCalls:modelCalls.length,network};
  fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(snapshot,null,2));
  console.log('Studio attachment Electron PASS: '+checks.length+' checks');
}
async function finish(code) {service?.close(); if(service)await service.whenIdle(); if(win&&!win.isDestroyed())win.destroy(); store?.close();app.exit(code);}
app.whenReady().then(verify).then(()=>finish(0),error=>{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:false,checks,calls,network,error:error.stack},null,2));console.error(error.stack);return finish(1);});
