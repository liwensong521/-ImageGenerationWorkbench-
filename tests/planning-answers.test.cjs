'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const vm = require('node:vm');
const { randomUUID } = require('node:crypto');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

function question(id, text, itemId, change) {
  return { id, text, itemIds:[itemId], ...(change ? { recommendation:{ text:'按方案执行', changes:[{itemId,...change}] } } : {}) };
}
test('the exact copyable guide revision changes the red description and defers only blue', async t => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer/project-guide-content.js'), 'utf8'), context);
  const prompt = context.window.projectGuideContent.workflow.find(step => step.id === 'revise').prompts[0].text;
  const f = fixture(t);
  const examples = candidate().items;
  const v = await f.start([], [
    { ...examples[0], itemId:'red', name:'红药水' },
    { ...examples[1], itemId:'blue', name:'蓝药水' },
  ]);
  const list = f.project().activeMaterialListId;
  f.respond({ changes:[{itemId:'red',description:'透明背景、圆肚瓶',scene:'透明背景',finalPrompt:'红药水，透明背景、圆肚瓶'}] });
  const task = f.send(prompt);
  await f.idle();
  const reply = f.reply(task);
  assert.equal(reply.planningReceipt?.status, 'saved', reply.content);
  assert.equal(f.project().activeMaterialListId, list);
  assert.equal(f.draft().id, v.id);
  const red = f.project().materials.find(m => m.id === 'red');
  const blue = f.project().materials.find(m => m.id === 'blue');
  assert.equal(red.description, '透明背景、圆肚瓶');
  assert.equal(blue.selected, false);
  assert.match(f.draft().items.find(item => item.itemId === 'red').finalPrompt, /透明背景、圆肚瓶/);
  assert.equal(f.calls.length, 2);
  assert.equal(f.images(), 0);
});
test('the copyable numbered guide answers update the existing document without submitting images', async t => {
  const context = { window: {} };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../app/renderer/project-guide-content.js'), 'utf8'), context);
  const prompt = context.window.projectGuideContent.workflow.find(step => step.id === 'questions').prompts[0].text;
  const f = fixture(t);
  const base = candidate().items[0];
  const entries = [['blue','蓝药水'],['red','红药水'],['count','数量角标']]
    .map(([itemId,name],i)=>({...base,itemId,name,number:i+1}));
  const v = await f.start([
    question('q-background','物品图标用什么背景？','blue'),
    question('q-view','红药水采用什么视角？','red'),
    question('q-badge','数量角标是否制作？','count'),
  ], entries);
  const list = f.project().activeMaterialListId;
  f.respond({ answeredQuestionIds:['q-background','q-view'], changes:[
    {itemId:'blue',description:'蓝药水透明背景',scene:'透明背景',finalPrompt:'蓝药水，透明背景'},
    {itemId:'red',description:'红药水正面居中留白',scene:'正面居中',finalPrompt:'红药水，正面视角，主体居中留白'},
  ] });
  const task = f.send(prompt);
  await f.idle();
  const reply = f.reply(task), updated = f.draft();
  assert.equal(reply.planningReceipt?.status, 'saved', reply.content);
  assert.equal(f.project().activeMaterialListId,list);
  assert.equal(updated.id,v.id);
  assert.equal(updated.questions.length,0);
  assert.equal(f.project().materials.find(m=>m.id==='count').selected,false);
  assert.ok(!updated.items.some(item=>item.itemId==='count'));
  assert.match(updated.items.find(item=>item.itemId==='blue').finalPrompt,/透明背景/);
  assert.match(updated.items.find(item=>item.itemId==='red').finalPrompt,/正面视角，主体居中留白/);
  assert.equal(f.calls.length,2);
  assert.equal(f.images(),0);
});
function fixture(t) {
  const calls=[];
  let next, images=0;
  const f=setup(t,{chat:async input=>{ calls.push(input); return {text:JSON.stringify(await next)}; },
    generate:async()=>{ images++; throw Error('Unexpected image call'); }});
  const p=f.project();
  const project=()=>f.invoke('state.get').projects.find(row=>row.id===p.id);
  const draft=()=>f.invoke('plan.get',{projectId:p.id});
  const reply=task=>f.invoke('state.get').messages.find(m=>m.id===task.assistantMessageId);
  const send=(prompt,opts={})=>f.invoke('project.chat',{projectId:p.id,modelBindingId:f.chat.id,requestId:randomUUID(),prompt,...opts});
  async function start(questions,items=candidate().items,additional=[]) {
    const materials=items.map(item=>({id:item.itemId,name:item.name,group:item.group,description:item.scene,selected:true,sourceAssetIds:[]}));
    next={reply:'请审阅',materials:[...materials,...additional],plan:candidate({items,expectedCount:items.length,questions})};
    const task=send('生成图片指令文档');
    await f.idle();
    assert.ok(reply(task).planVersionId,reply(task).content);
    return draft();
  }
  return {...f,p,calls,images:()=>images,send,start,reply,draft,project,respond:obj=>{ next=obj; }};
}
test('confirmed suggestions apply locally to the same draft, retain open numbers, persist across restart and can be undone once',async t=>{
  const f=fixture(t);
  const v=await f.start([question('q-cover','封面本轮先不做？','cover',{selected:false}),question('q-detail','细节用什么色？','detail')]);
  const task=f.send('确认',{modelBindingId:undefined});
  assert.equal(task.localPlanning,true);
  assert.equal(f.calls.length,1);
  assert.equal(f.images(),0);
  assert.equal(f.reply(task).planningReceipt.status,'saved',f.reply(task).content);
  assert.equal(f.draft().id,v.id);
  assert.deepEqual(f.draft().questions,['细节用什么色？']);
  assert.equal(f.draft().planningQuestions[0].number,2);
  assert.equal(f.draft().items.length,1);
  assert.equal(f.project().materials[0].selected,false);
  assert.equal(f.project().materialLists.at(-1).materials[0].selected,false);
  assert.equal(f.send('确认',{requestId:task.requestId}).id,task.id);
  assert.equal(f.reply(f.send('按建议来')).planningReceipt.status,'noop');
  const destination=path.join(f.outputDirectory,'answer-roundtrip');
  await createBackup({store:f.store(),destination});
  await restoreBackup({store:f.store(),source:destination});
  f.reopen();
  assert.equal(f.draft().id,v.id);
  const undo=()=>f.invoke('project.chat.undo',{projectId:f.p.id,materialBatchId:v.materialBatchId,taskId:task.id});
  undo();
  assert.deepEqual(f.draft(),v);
  assert.equal(f.project().materials[0].selected,true);
  assert.throws(undo,/过期|撤销/);
});
test('64 rows and five questions: direct choice wins, remaining suggestions do not rewrite unrelated prompts',async t=>{
  const f=fixture(t);
  const names=['头像人物','头像框','徽记','遮罩','系列合图'];
  const rows=Array.from({length:63},(_,i)=>({...candidate().items[0],itemId:'r'+i,number:i+1,name:names[i] || '素材'+i,finalPrompt:'原稿'+i}));
  const questions=[question('people','头像人物做吗？','r0',{selected:true}),question('series','按系列合图？','r4',{selected:true}),
    question('badge','徽记保留哪些部分？','r2'),question('mask','遮罩保留吗？','r3',{selected:true}),question('portrait','立绘做吗？','portrait',{selected:false})];
  const first=await f.start(questions,rows,[{id:'portrait',name:'立绘',selected:false}]);
  f.respond({answeredQuestionIds:['badge'],changes:[{itemId:'r2',description:'徽记只留底',scene:'空白底',finalPrompt:'只画空白底，不画文字'}]});
  const task=f.send('1 先不做人物，3 只留底，其他按建议');
  await f.idle();
  const result=f.reply(task);
  assert.equal(result.planningReceipt?.status,'saved',result.content);
  const v=f.draft();
  assert.equal(v.id,first.id); assert.equal(f.project().materials.length,64);
  assert.equal(f.project().materials.filter(m=>m.selected).length,62);
  assert.equal(v.items.length,62); assert.equal(v.questions.length,0);
  assert.equal(v.items[0].itemId,'r1');
  assert.equal(v.items.at(-1).finalPrompt,first.items.at(-1).finalPrompt);
  assert.equal(v.items[1].finalPrompt,'柔和光线\n\n只画空白底，不画文字');
  assert.deepEqual(v.items.map(x=>x.number),Array.from({length:62},(_,i)=>i+1));
  assert.equal(f.calls.length,2); assert.equal(f.images(),0);
  const context=JSON.parse(f.calls[1].messages[1].content);
  assert.ok(context.originals.length<=2); assert.equal(context.currentPlan,undefined);
  assert.equal(result.planningReceipt.ready,true);
  f.reopen(); assert.deepEqual(f.draft(),v);
});
test('legacy open questions, no-op discussion, invalid deltas, and a questions-only race cannot falsely report a saved edit',async t=>{
  const f=fixture(t);
  const v=await f.start(['封面底色？']);
  assert.equal(f.reply(f.send('确认')).planningReceipt.status,'noop');
  assert.equal(f.calls.length,1);
  for (const [prompt,response] of [['如果改会怎样？',{reply:'已经改好',materials:[]}],['先不改',{reply:'已更新',materials:[]}],
    ['把封面改成浅色',{reply:'已修改'}],['把封面改成浅色',{changes:[{itemId:'other',selected:false}]}],
    ['把封面改成浅色',{changes:[{itemId:'cover',description:'浅色'}]}]]) {
    f.respond(response); const task=f.send(prompt); await f.idle();
    assert.equal(f.reply(task).planningReceipt?.status,'not-applied',f.reply(task).content);
    assert.deepEqual(f.draft(),v);
  }
  let resolve;
  f.respond(new Promise(done=>{ resolve=done; }));
  const stale=f.send('把封面改成浅色'); await new Promise(done=>setImmediate(done));
  f.store().put('planVersions',{...v,questions:['变更后的问题？']});
  resolve({changes:[{itemId:'cover',selected:false}]}); await f.idle();
  assert.equal(f.reply(stale).planningReceipt.status,'not-applied');
  assert.equal(f.project().materials[0].selected,true);
  assert.deepEqual(f.draft().questions,['变更后的问题？']);
  assert.equal(f.images(),0);
});
test('deferring all items disables the current document and a locked edit retains its logical number and frozen history',async t=>{
  const f=fixture(t), v=await f.start([]);
  f.invoke('plan.confirm',{projectId:f.p.id,versionId:v.id,modelBindingId:f.image.id});
  const locked=f.draft();
  const first=f.send('封面先不做');
  assert.equal(f.reply(first).planningReceipt.status,'saved',f.reply(first).content);
  const active=f.draft();
  assert.notEqual(active.id,v.id);
  assert.equal(active.version,locked.version);
  assert.deepEqual(f.invoke('plan.list',{projectId:f.p.id}),[active]);
  const {supersededBy,supersededAt,...archived}=f.store().get('planVersions',v.id);
  assert.equal(supersededBy,active.id);
  assert.equal(supersededAt,active.revisionAt);
  assert.deepEqual(archived,locked);
  assert.throws(()=>f.invoke('plan.get',{projectId:f.p.id,versionId:v.id}),/已更新/);
  const task=f.send('全部暂缓');
  assert.match(f.reply(task).content,/没有要制作/);
  assert.equal(f.project().draftVersionId,null);
  assert.equal(f.project().generationVersionId,null);
  assert.equal(f.project().materials.length,2);
  assert.equal(f.images(),0);
});
