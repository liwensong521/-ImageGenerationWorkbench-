'use strict';
// Isolated Windows/Electron integration: production renderer, preload and core, synthetic native inputs and adapter.
const { app, BrowserWindow, ipcMain, protocol, session } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const { createStore } = require('../core/store.cjs');
const { createService } = require('../core/service.cjs');
const output = path.resolve(process.argv.find(a => a.startsWith('--output='))?.slice(9) || 'test-results/studio-resend-ui');
fs.mkdirSync(output, {recursive:true});
const isolated = fs.mkdtempSync(path.join(output, 'isolated-'));
app.setPath('userData', path.join(isolated, 'profile'));
app.setPath('sessionData', path.join(isolated, 'profile'));
app.disableHardwareAcceleration();
protocol.registerSchemesAsPrivileged([{scheme:'asset',privileges:{standard:true,secure:true,supportFetchAPI:true}}]);
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
const doc = 'ATTACHMENT_FIXTURE 文档上下文';
const checks = [], calls = [], requests = [], modelCalls = [], network = [];
const generated = [];
let service, store, win, blockSubmissions = 2, seed = true, pause = false, release, failReply = false, dropEvents = false;
async function verify() {
  const keys = new Map();
  store = createStore({directory:path.join(isolated,'data')});
  service = createService({store, vault:{available:()=>true,has:k=>keys.has(k),get:k=>keys.get(k),set:(k,v)=>keys.set(k,v),delete:k=>keys.delete(k)},
    native:{
      importImages: async ({purpose}) => [{bytes:png,name:purpose==='analysis'?'背包截图.png':'绘图参考.png'}],
      importDocuments: async () => [{fileName:'背包规格.md',format:'md',bytes:Buffer.byteLength(doc),text:doc,charCount:doc.length}],
    }, adapter:{
      chat:async input=>{
        if(seed) return {text:'模拟回复',usage:{total_tokens:12}};
        const index = modelCalls.push(input);
        if(pause) await new Promise(resolve=>{release=resolve;});
        if(failReply) throw Object.assign(new Error('模拟拒绝'),{safe:true,uncertain:false});
        return {text:'新版回复 '+index,usage:{total_tokens:12}};
      },
      generate:async input=>{
        if(!seed) generated.push(input);
        return {images:Array.from({length:input.params.n},()=>({bytes:png}))};
      }
    },
    emit:update=> {if(!dropEvents && win && !win.isDestroyed()) win.webContents.send('workbench:update',update);}
  });
  const provider = await service.invoke('provider.save',{name:'模拟供应商',baseUrl:'https://not-used.invalid/v1',apiKey:'synthetic-only'});
  const other = await service.invoke('provider.save',{name:'不同的服务',baseUrl:'https://other.invalid/v1',apiKey:'synthetic-only'});
  const plain = await service.invoke('model.save',{providerId:other.id,kind:'chat',modelId:'mock-text',name:'纯文字模型'});
  const vision = await service.invoke('model.save',{providerId:provider.id,kind:'chat',modelId:'gpt-6.3-astra',name:'识图模型',vision:true,reasoningEffort:'low',reasoningEfforts:['low','high']});
  const image = await service.invoke('model.save',{providerId:provider.id,kind:'image',modelId:'mock-image',name:'图像模型',
    sizes:['1024x1024','1536x1024'],qualities:['standard','high'],maxImages:4,referenceImages:true});
  const source = await service.invoke('conversation.create',{title:'原对话'});
  const asset = async purpose => (await service.invoke('asset.import',{purpose,limit:1}))[0].id;
  const documentId = (await service.invoke('document.import',{limit:1}))[0].id;
  const shotB = await asset('analysis'), shotC = await asset('analysis'), ref = await asset('reference');
  async function turn(prompt, options = {}) {
    const task = await service.invoke('task.submit',{requestId:'seed-'+prompt,conversationId:source.id,providerId:provider.id,
      modelBindingId:vision.id,kind:'chat',prompt,...options});
    await service.whenIdle();
    assert.equal(store.get('tasks',task.id).status,'succeeded');
    return task.id;
  }
  const first = await turn('PREFIX_A',{documentIds:[documentId]});
  const target = await turn('TARGET_B',{attachmentAssetIds:[shotB],reasoningEffort:'high'});
  const later = await turn('LATER_C',{attachmentAssetIds:[shotC]});
  const originalImage = await turn('IMAGE_D',{kind:'image',modelBindingId:image.id,referenceAssetIds:[ref],params:{n:2,size:'1536x1024',quality:'high'}});
  const original = store.list('messages'), originalTasks = store.list('tasks');
  const originals = store.list('assets').filter(a=>a.taskId===originalImage);
  assert.equal(originals.length,2);
  seed = false;
  protocol.handle('asset', _ => new Response(png,{headers:{'content-type':'image/png'}}));
  session.defaultSession.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(details,callback)=>{network.push(details.url);callback({cancel:true});});
  ipcMain.handle('workbench:invoke',async(_,method,payload)=>{
    calls.push(method);
    if(method==='task.submit') {
      requests.push(structuredClone(payload));
      if(payload.prompt==='LOST_ACK' || dropEvents) {
        await service.invoke(method,payload);
        return {ok:false,error:'已受理但回执丢失'};
      }
      if(blockSubmissions>0){blockSubmissions--; return {ok:false,error:'模拟提交失败'};}
    }
    try{return {ok:true,data:await service.invoke(method,payload)};}
    catch(e){return {ok:false,error:e.safe?e.message:'fixture invocation failed: '+e.message};}
  });
  win = new BrowserWindow({width:1440,height:900,show:false,useContentSize:true,webPreferences:{
    preload:path.resolve(__dirname,'../app/preload.cjs'),sandbox:true,nodeIntegration:false,contextIsolation:true,backgroundThrottling:false}});
  await win.loadFile(path.resolve(__dirname,'../app/renderer/index.html'));
  const js = code => win.webContents.executeJavaScript(code);
  const q = s => 'document.querySelector('+JSON.stringify(s)+')';
  const wait = async (code,label) => {const until=Date.now()+10000;while(Date.now()<until){if(await js('Boolean('+code+')'))return;await new Promise(r=>setTimeout(r,35));}throw Error('Timeout: '+label+' / '+await js('JSON.stringify([$("toast").textContent,$("confirm-dialog").open,$("confirm-message").textContent,$("studio-edit-detail").textContent,$("send-button").disabled])'));};
  const click = s => js('(()=>{const n='+q(s)+'; if(!n?.getClientRects().length||n.disabled) throw Error("Hidden or disabled: "+'+JSON.stringify(s)+');n.click();return true;})()');
  const check = async (code,label) => {assert.ok(await js(code),label);checks.push(label);};
  const select = m => js('(()=>{'+q('#model-select')+'.value='+JSON.stringify(m.id)+';'+q('#model-select')+'.dispatchEvent(new Event("change",{bubbles:true}));return true;})()');
  const prompt = value => js('$("prompt").value='+JSON.stringify(value)+';$("prompt").dispatchEvent(new Event("input",{bubbles:true}));true');
  const param = (id,value) => js('$("'+id+'").value='+JSON.stringify(value)+';$("'+id+'").dispatchEvent(new Event("change",{bubbles:true}));true');
  const dialog = () => wait('$("confirm-dialog").open','confirmation');
  const editLink = id => '[data-edit-task="'+id+'"]';
  const edit = async id => {
    await click(editLink(id));
    await wait('!ui.loadingDraft && ui.edit?.taskId==='+JSON.stringify(id),'editing '+id);
  };
  const screenshot = async name => {
    await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
    await new Promise(resolve=>setTimeout(resolve,260));
    fs.writeFileSync(path.join(output,name+'.png'),(await win.webContents.capturePage()).toPNG());
  };
  const ready = async n => wait('!ui.edit && !ui.submitting && data.tasks.length==='+n+' && data.tasks.every(t=>!isActive(t))','complete '+n);
  const fits = '["composer-form","message-scroll"].every(id=>$(id).scrollWidth<=$(id).clientWidth+1) && ["send-button","studio-edit-cancel","prompt"].every(id=>$(id).getBoundingClientRect().bottom<=$("message-scroll").getBoundingClientRect().bottom+1 && $(id).getBoundingClientRect().top>=$("message-scroll").getBoundingClientRect().top-1)';
  const key = (name, options={}) => js('$("prompt").dispatchEvent(new KeyboardEvent("keydown",{key:'+JSON.stringify(name)+',bubbles:true,cancelable:true,...'+JSON.stringify(options)+'}));true');
  const transcript = async (expected,label) => {
    assert.deepEqual(await js('Array.from(document.querySelectorAll("#messages .message.user .message-body:not(.reference-previews)"),e=>e.textContent)'),expected);
    assert.equal(await js('document.querySelectorAll("#messages .message.assistant").length'),expected.length);
    assert.equal(await js('ui.conversationId'),source.id);
    assert.equal(store.list('conversations').length,1);
    checks.push(label);
  };
  const byRequest = i => store.list('tasks').find(t=>t.requestId===requests[i].requestId);
  const tab = async () => {
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Tab'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Tab'});
    await new Promise(r=>setTimeout(r,80));
  };
  await wait('data.models.length===3','models ready');
  await click('[data-view="history"]');
  await click('#history-list [data-conversation="'+source.id+'"]');
  await check('document.querySelectorAll(".message.user [data-edit-task]").length===4 && !document.querySelector(".message.assistant [data-edit-task]") && document.querySelectorAll("#messages [data-reuse-task]").length===4','edit only on own messages; reuse kept');
  await click('[data-mode="chat"]');
  await select(vision);
  await prompt('原草稿');
  await click('#chat-document-button');
  await wait('!ui.chatImport && ui.documentIds.length===1','draft doc');
  const unsentDoc=await js('ui.documentIds[0]');
  await edit(target);
  await check('$("prompt").value==="TARGET_B" && $("reasoning-select").value==="high" && ui.attachmentAssetIds.join()==="'+shotB+'" && !ui.documentIds.length && $("studio-edit-detail").textContent.includes("文档 1 份")','restore exact target, effort and B screenshot; prefix A doc separate');
  await check('document.activeElement===$("prompt") && $("prompt").closest(".message.user").querySelector("[data-edit-task]").dataset.editTask==="'+target+'" && !document.querySelector("#studio-view > #composer-form") && $("send-label").textContent==="发送" && $("studio-edit-cancel").textContent==="取消" && '+fits,'real inline form in original bubble with cancel/send in view, no bottom send target');
  await key('Enter',{shiftKey:true}); await key('Enter',{isComposing:true}); await key('Enter',{repeat:true});
  await js('$("prompt").setSelectionRange(2,5);refresh().then(()=>true)');
  await check('document.activeElement===$("prompt") && $("prompt").selectionStart===2 && $("prompt").selectionEnd===5','refresh preserves caret, Shift+Enter/composition/repeat cannot submit');
  await screenshot('chat-edit');
  await click('[data-view="providers"]'); await click('[data-view="studio"]');
  await click('[data-action="new-conversation"]');
  await check('$("prompt").value==="TARGET_B" && ui.edit && !ui.submitting','page changes and new-chat guard do not lose edit');
  await click('#studio-edit-cancel');
  await check('!ui.edit && $("prompt").value==="原草稿" && ui.documentIds.join()==="'+unsentDoc+'" && !ui.attachmentAssetIds.length && $("reasoning-select").value==="inherit"','cancel restores original unsent draft and model choices');
  await edit(later);
  await click('#chat-attachments [data-remove-chat-image]');
  await click('#studio-edit-settings'); await select(plain);
  await check('$("send-button").disabled && $("chat-attachment-hint").textContent.includes("历史截图")','prefix screenshot requires vision even after removing current screenshot');
  await key('Escape');
  await check('!ui.edit && document.activeElement?.dataset.editTask==="'+later+'" && $("prompt").value==="原草稿"','Escape restores draft and keyboard focus');
  await edit(target);
  await click('#chat-attachments [data-remove-chat-image]'); await click('#studio-edit-settings'); await select(plain);
  await prompt('REVISED_B');
  await check('!$("send-button").disabled','later screenshot does not block text-only edit with document prefix');
  await click('#send-button'); await dialog();
  await check('$("confirm-message").textContent.includes("other.invalid") && $("confirm-message").textContent.includes("文档 1 份") && $("confirm-message").textContent.includes("供应商")','cross-provider consent covers prefix attachments and destination');
  await click('#confirm-cancel');
  assert.equal(requests.length,0); checks.push('edit, cancel, navigation and provider review submit nothing');
  await click('#send-button'); await dialog(); await click('#confirm-ok');
  await wait('$("toast").textContent.includes("模拟提交失败") && !ui.submitting','mock disconnect');
  await check('ui.edit && $("prompt").value==="REVISED_B" && $("studio-edit-detail").textContent.includes("未确认")','unacknowledged send retains edit and warning');
  await prompt('ALTERNATE_B');
  await click('#send-button'); await dialog(); await click('#confirm-ok');
  await wait('!ui.submitting && ui.edit','second disconnect');
  await click('#studio-edit-cancel'); await edit(target);
  await check('$("studio-edit-detail").textContent.includes("未确认")','cancel and reopen preserves unresolved warning');
  await click('#chat-attachments [data-remove-chat-image]'); await click('#studio-edit-settings'); await select(plain);
  await prompt('REVISED_B');
  pause = true;
  await click('#send-button'); await dialog(); await click('#confirm-ok');
  await wait('!ui.edit && !ui.submitting && document.querySelector(".studio-resend-status [data-cancel-task]")','running replacement');
  await transcript(['PREFIX_A','TARGET_B','LATER_C','IMAGE_D'],'pending edit keeps all old bubbles, same conversation');
  await check('$("messages").innerText.includes("正在重发") && $("messages").querySelectorAll(".task-response")[1].textContent==="模拟回复" && $("send-button").disabled && $("prompt").value==="原草稿"','pending status with cancellation, old reply and normal composer restored');
  await screenshot('pending');
  pause = false; release();
  await ready(5);
  assert.equal(requests.length,3);assert.deepEqual(requests[0],requests[2]);
  assert.notEqual(requests[0].requestId,requests[1].requestId);
  assert.equal(requests[2].replaceTaskId,target);assert.equal(requests[2].conversationId,source.id);
  assert.ok(requests[2].editContextToken);assert.equal(requests[2].editFromTaskId,undefined);
  assert.equal(modelCalls.length,1);
  const history = JSON.stringify(modelCalls[0].messages);
  assert.match(history,/PREFIX_A/); assert.match(history,/ATTACHMENT_FIXTURE/); assert.match(history,/REVISED_B/);
  assert.doesNotMatch(history,/TARGET_B|LATER_C|IMAGE_D|data:image/);
  await transcript(['PREFIX_A','REVISED_B','LATER_C','IMAGE_D'],'only B changed at original position; A→B→cancel→reopen A retains ID and one adapter call');
  await check('document.querySelectorAll("#messages [data-edit-task]").length===4 && document.querySelectorAll("#messages [data-task-card]").length===4 && document.querySelectorAll("#messages .task-response")[1].textContent==="新版回复 1" && !$("messages").innerText.includes("正在重发")','success replaces the matching answer rather than appending');
  await check('$("prompt").value==="原草稿" && ui.documentIds.join()==="'+unsentDoc+'" && !ui.attachmentAssetIds.length && $("reasoning-select").value==="inherit"','unsent draft, model, effort and document restored automatically');
  await screenshot('replaced-chat');
  win.setContentSize(900,680); await wait('innerWidth===900','compact size');
  await edit(originalImage);
  await check('ui.mode==="image" && ui.referenceAssetIds.join()==="'+ref+'" && !ui.documentIds.length && $("image-count").value==="2" && $("image-quality").value==="high" && $("image-size").value==="1536x1024" && '+fits,'narrow image edit restores only original references and exact parameters');
  await click('#studio-edit-settings');
  await prompt('修订图片'); await param('image-count','3');
  await screenshot('image-edit-narrow');
  await js('$("prompt").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true,cancelable:true}));true');
  await dialog();
  await check('$("confirm-ok").textContent==="生成 3 张" && ["费用","参考图 1 张","1536x1024","high","修订图片","mock-image"].every(t=>$("confirm-message").textContent.includes(t)) && $("confirm-ok").getBoundingClientRect().bottom<=innerHeight','Enter opens exact paid review with reachable confirmation');
  await screenshot('image-review-narrow');
  await click('#confirm-cancel');
  await check('$("prompt").value==="修订图片" && ui.edit && $("image-count").value==="3"','cancelling review keeps edited draft');
  await click('#send-button'); await dialog();
  await service.invoke('model.save',{...image,name:'已变更模型'});
  await wait('selectedModel().name==="已变更模型"','configuration change during review');
  await click('#confirm-ok');
  await wait('$("toast").textContent.includes("未发送")','stale review rejected');
  assert.equal(requests.length,3);assert.equal(generated.length,0);
  checks.push('stale approval invalidated without submit');
  await click('#send-button'); await dialog();
  const assetBefore = store.get('assets',ref);
  store.put('assets',{...assetBefore,sha256:'0'.repeat(64)});
  await js('refresh().then(()=>true)');
  store.put('assets',assetBefore);
  await js('refresh().then(()=>true)');
  await click('#confirm-ok');
  await wait('!ui.reviewPending && !ui.submitting','asset change rejected');
  assert.equal(requests.length,3);
  checks.push('same-ID asset digest change, even changed back, invalidates review');
  await click('#send-button'); await dialog();
  await js('$("confirm-ok").click();$("confirm-ok").click();$("composer-form").requestSubmit();true');
  await ready(6);
  assert.equal(requests.length,4); assert.equal(generated.length,1);assert.equal(modelCalls.length,1);
  assert.deepEqual(requests[3].referenceAssetIds,[ref]); assert.equal(requests[3].conversationId,source.id);
  assert.equal(requests[3].replaceTaskId,originalImage);assert.ok(requests[3].editContextToken);
  assert.equal(requests[3].editFromTaskId,undefined);
  assert.deepEqual(generated[0].params,{size:'1536x1024',n:3,quality:'high'});
  assert.equal(generated[0].referenceImages.length,1);
  assert.deepEqual(store.list('assets').filter(a=>a.taskId===originalImage),originals);
  assert.deepEqual(store.list('tasks').slice(0,4),originalTasks);
  assert.deepEqual(store.list('messages').slice(0,8),original);
  checks.push('double confirmation + submit produced exactly one generation; original rows and image files retained');
  await transcript(['PREFIX_A','REVISED_B','LATER_C','修订图片'],'new image prompt occupies the original image slot');
  await check('document.querySelectorAll("#messages .asset-card").length===3 && $("prompt").value==="原草稿" && ui.documentIds[0]==="'+unsentDoc+'" && ui.mode==="chat"','only new images in transcript and prior unsent chat draft restored');
  await click('[data-view="gallery"]');
  await check('document.querySelectorAll("#gallery-content .asset-card").length===5','all old and new images remain in gallery');
  await check('document.querySelectorAll("#gallery-content .asset-snapshot").length===2 && document.querySelector("#gallery-content .asset-snapshot").textContent.includes("IMAGE_D") && !document.querySelector(\'#gallery-content [data-open-task="'+originalImage+'"]\')','archived image exposes original snapshot, not a link to the replacement');
  await click('[data-view="history"]');
  await js('$("history-search").value="IMAGE_D";renderHistory();true');
  await check('!document.querySelector("#history-list [data-conversation]") && $("history-usage").textContent.includes("/ 6")','archived-only prompts hidden from transcript search; full request count preserved');
  await js('$("history-search").value="";renderHistory();true');
  await click('[data-view="studio"]');

  await edit(first);
  await check('ui.documentIds[0]==="'+documentId+'" && '+fits,'first turn in compact layout preserves original document');
  await prompt('LOST_ACK'); await click('#send-button');
  await ready(7);
  assert.equal(requests.length,5);assert.equal(modelCalls.length,2);
  assert.equal(requests[4].replaceTaskId,first);
  assert.deepEqual(requests[4].documentIds,[documentId]);
  assert.match(JSON.stringify(modelCalls[1].messages),/ATTACHMENT_FIXTURE/);
  assert.doesNotMatch(JSON.stringify(modelCalls[1].messages),/PREFIX_A|REVISED_B|LATER_C|修订图片/);
  await transcript(['LOST_ACK','REVISED_B','LATER_C','修订图片'],'lost acknowledgement reconciles from state; first reply replaced and no duplicate');
  const firstAgain = byRequest(4).id;
  await edit(firstAgain);
  await click('#chat-attachments [data-remove-chat-document]');
  await prompt('');
  await check('$("send-button").disabled','empty message without attachments cannot submit');
  await prompt('REJECTED');
  await js('$("prompt").focus();true');
  await tab();
  await check('document.activeElement===$("studio-edit-cancel")','Tab reaches Cancel in collapsed editor');
  await tab();
  await check('document.activeElement===$("send-button")','next Tab reaches Send');
  failReply=true;
  await click('#send-button'); await ready(8);
  failReply=false;
  assert.equal(byRequest(5).status,'failed');
  await transcript(['LOST_ACK','REVISED_B','LATER_C','修订图片'],'failed retry does not overwrite previous successful pair');
  await check('document.querySelector(".studio-resend-status").textContent.includes("重发失败") && $("messages").querySelector(".task-response").textContent==="新版回复 2"','failed retry preserves old answer with actionable status');
  await click('[data-view="history"]');
  await click('#history-list [data-conversation="'+source.id+'"]');
  await check('document.querySelector(".studio-resend-status").textContent.includes("重发失败")','failure status survives reopening history');
  await edit(firstAgain);
  await click('#chat-attachments [data-remove-chat-document]');
  await js('$("prompt").select();true'); await win.webContents.insertText('FINAL_A');
  await check('$("prompt").value==="FINAL_A" && '+fits,'real text entry on 900×680 with inline buttons in view');
  await screenshot('chat-edit-narrow');
  await key('Enter'); await ready(9);
  assert.equal(requests[6].replaceTaskId,firstAgain);
  assert.equal(requests[6].documentIds,undefined);
  await transcript(['FINAL_A','REVISED_B','LATER_C','修订图片'],'editing first turn twice keeps both new head and original position');
  await check('!document.querySelector(".studio-resend-status") && $("messages").querySelector(".task-response").textContent==="新版回复 4" && !studioHistory().documentIds.length && studioHistory().attachmentAssetIds.join()==="'+shotC+'"','failed status cleared; removed historical attachments not inherited from stale snapshots');
  await edit(later); await prompt('FINAL_C'); await click('#send-button'); await dialog();
  await check('$("confirm-message").textContent.includes("供应商")','new prefix destination requires explicit review');
  await click('#confirm-ok'); await ready(10);
  assert.deepEqual(requests[7].attachmentAssetIds,[shotC]);
  assert.match(JSON.stringify(modelCalls[4].messages),/data:image/);
  assert.match(JSON.stringify(modelCalls[4].messages),/FINAL_A/);
  assert.doesNotMatch(JSON.stringify(modelCalls[4].messages),/ATTACHMENT_FIXTURE|LOST_ACK|LATER_C/);
  await transcript(['FINAL_A','REVISED_B','FINAL_C','修订图片'],'screenshot preserved, only currently visible prefix transmitted');
  await click('#messages [data-reuse-task="'+byRequest(7).id+'"]'); await dialog(); await click('#confirm-ok');
  await wait('!ui.loadingDraft && $("prompt").value==="FINAL_C"','reuse prefill');
  await check('!ui.edit && $("composer-form").parentElement===$("studio-view")','reuse remains a separate append-only composer flow');
  await prompt('APPEND'); await click('#send-button'); await dialog();
  await check('$("confirm-message").textContent.includes("供应商")','ordinary continuation reviews mixed-provider prefix');
  await click('#confirm-ok'); await ready(11);
  assert.equal(requests[8].replaceTaskId,undefined);
  await transcript(['FINAL_A','REVISED_B','FINAL_C','修订图片','APPEND'],'explicit parameter reuse appends one new pair');
  assert.equal(generated.length,1);
  assert.equal(modelCalls.length,6);
  // No ACK and no state event: reopening must first consult the persisted task.
  const editedHead = byRequest(6).id;
  await edit(editedHead); await prompt('MISSED_BOTH');
  dropEvents=true;
  await click('#send-button');
  await wait('!ui.submitting && ui.edit && $("studio-edit-detail").textContent.includes("未确认")','lost ACK and event');
  await service.whenIdle(); dropEvents=false;
  await click('#studio-edit-cancel'); await click(editLink(editedHead));
  await wait('!ui.loadingDraft && !ui.edit && $("messages").innerText.includes("MISSED_BOTH")','reconciled existing success before retry');
  assert.equal(requests.length,10); assert.equal(modelCalls.length,7);
  await transcript(['MISSED_BOTH','REVISED_B','FINAL_C','修订图片','APPEND'],'lost ACK and state event reconciled on reopen without a second request');

  // Historical branches must still open, with inherited messages read-only.
  seed=true;
  const branchSource = byRequest(7);
  const draft = await service.invoke('task.reuse',{id:branchSource.id,forEdit:true,conversationId:source.id,userMessageId:branchSource.userMessageId});
  const {replaceTaskId,...legacy} = requests[7];
  const branch = await service.invoke('task.submit',{...legacy,requestId:'legacy-branch',editFromTaskId:branchSource.id,editContextToken:draft.editContext.token,prompt:'LEGACY'});
  await service.whenIdle();
  await js('refresh().then(()=>true)');
  await click('[data-view="history"]'); await click('#history-list [data-conversation="'+branch.conversationId+'"]');
  await check('!$("studio-edit-origin").hidden && document.querySelectorAll("#messages [data-edit-task]").length===1 && $("messages").innerText.includes("继承记录")','historical branch opens; inherited turns read-only');
  await click('#studio-edit-origin');
  await wait('ui.conversationId==="'+source.id+'"','return to original');

  const uncertain = await turn('UNCERTAIN',{kind:'image',modelBindingId:image.id,referenceAssetIds:[ref],params:{n:1,size:'1536x1024',quality:'high'}});
  const targetImage=store.get('tasks',uncertain);
  store.put('tasks',{...targetImage,status:'uncertain'});
  store.put('messages',{...store.get('messages',targetImage.assistantMessageId),status:'uncertain'});
  await service.invoke('asset.delete',{id:ref}); await service.invoke('model.delete',{id:image.id});
  await js('refresh().then(()=>true)');
  await click(editLink(uncertain)); await dialog();
  await check('$("confirm-message").textContent.includes("计费") && !ui.edit','uncertain source requires billing warning before draft');
  await click('#confirm-cancel'); await wait('!ui.loadingDraft && !ui.edit','uncertain cancel');
  await click(editLink(uncertain)); await dialog(); await click('#confirm-ok');
  await wait('$("confirm-dialog").open && $("confirm-title").textContent.includes("缺失")','missing original reference');
  await click('#confirm-ok'); await wait('!ui.loadingDraft && ui.edit','missing binding edit');
  await check('$("send-button").disabled && !$("model-select").value && !ui.referenceAssetIds.length && $("prompt").value==="UNCERTAIN"','missing reference acknowledged, missing binding blocks silent fallback');
  await click('#studio-edit-cancel');
  assert.equal(requests.length,10);assert.equal(generated.length,1);
  assert.equal(store.list('projects').length,0);
  assert.deepEqual(network,[]);
  const snapshot={passed:true,checks,calls,attempts:requests.length,chat:modelCalls.length,image:generated.length,network};
  fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(snapshot,null,2));
  console.log('Studio resend Electron PASS: '+checks.length+' checks');
}
async function finish(code) {release?.(); service?.close(); if(service)await service.whenIdle(); if(win&&!win.isDestroyed())win.destroy(); store?.close();app.exit(code);}
app.whenReady().then(verify).then(()=>finish(0),error=>{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify({passed:false,checks,calls,network,error:error.stack},null,2));console.error(error.stack);return finish(1);});
