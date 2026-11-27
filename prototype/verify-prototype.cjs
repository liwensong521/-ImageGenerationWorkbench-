// 在真实浏览器中运行同一份原型，验证关键交互；不安装依赖、不调用外部 API。
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const source=path.join(__dirname,'prototype-20261127.html');
const html=fs.readFileSync(source,'utf8');
const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];
new vm.Script(script,{filename:source});
const test=`<script>
(async()=>{
 const results=[];
 const check=(name,condition)=>{results.push({name,passed:!!condition});if(!condition)throw Error(name);};
 const click=selector=>{const el=document.querySelector(selector);if(!el)throw Error('找不到元素 '+selector);el.click();};
 try{
  check('页面初始化：两家供应商、四个模型',state.providers.length===2&&$('model-count').textContent==='4');
  check('桌面首屏生成区与演示说明完整可见',$('composer-footnote')===null&&document.querySelector('.composer-footnote').getBoundingClientRect().bottom<=innerHeight);
  click('#model-picker');click('[data-select-model="p2:m3"]');
  check('同名模型切换绑定到备用渠道',selection().p.id==='p2'&&selection().m.apiId==='image-model-pro'&&$('selected-model-label').textContent.includes('备用渠道'));
  state.reference={name:'fixture.png',url:artUrl(0)};renderReference();chooseModel('p1:m2');
  check('不兼容参考图的模型切换需要确认',!$('modal-backdrop').classList.contains('hidden')&&state.selected==='p2:m3');
  click('[data-confirm-model]');check('确认后清除参考图并切换到仅文生图',state.reference===null&&state.selected==='p1:m2'&&$('upload-button').disabled);
  navigate('api');click('[data-action="add-provider"]');
  $('provider-name').value='测试渠道';$('provider-url').value='https://test.example.com/v1';$('provider-key').value='DO_NOT_SAVE_TEST_SECRET';$('first-model-name').value='自定义模型';$('first-model-id').value='test-image';$('provider-form').requestSubmit();
  const added=state.providers.at(-1);
  check('供应商与首个模型保存成功',added.name==='测试渠道'&&added.models[0].apiId==='test-image');
  check('密钥未写入演示状态或持久化存储',!JSON.stringify(state).includes('DO_NOT_SAVE_TEST_SECRET')&&localStorage.length===0&&sessionStorage.length===0);
  manageModels(added.id);$('model-name').value='新增模型';$('model-api-id').value='test-second';$('model-form').requestSubmit();
  check('添加模型后总览计数更新',added.models.length===2&&$('model-count').textContent==='6');closeModal();
  added.name='<img src=x onerror=alert(1)>';renderProviders();
  check('供应商名称按文本显示，不执行 HTML',!$('providers-list').querySelector('img')&&$('providers-list').textContent.includes(added.name));
  added.enabled=false;renderProviders();check('停用当前渠道自动回退到可用模型',selection().p.id!==added.id);
  state.providers.forEach(p=>p.enabled=false);renderProviders();check('无可用模型时禁用生成',$('generate-button').disabled);
  state.providers.forEach(p=>p.enabled=true);renderProviders();chooseModel('p2:m3');navigate('studio');
  $('prompt').value='自动检查：温柔的山峦与湖泊';$('aspect-ratio').value='16:9';$('image-count').value='2';click('#generate-button');click('#generate-button');
  check('生成中避免重复提交',state.busy&&state.works.length===1);
  await new Promise(resolve=>setTimeout(resolve,1300));
  const work=state.works[0];check('演示生成完成并展示两张图片',work.status==='done'&&!state.busy&&$('result-area').querySelectorAll('.result-card img').length===2);
  state.providers.find(p=>p.id==='p2').name='改名后的备用渠道';
  check('历史任务保留原始渠道快照',work.provider==='备用渠道');
  click('[data-reuse]');check('渠道改名后依然通过稳定标识复用模型',selection().p.id==='p2'&&$('aspect-ratio').value==='16:9'&&$('image-count').value==='2');
  click('[data-favorite]');navigate('favorites');check('收藏作品进入收藏页',$('gallery-content').querySelectorAll('.result-card').length===1);
  deleteProvider(added.id);click('[data-confirm-delete]');check('删除渠道后保留已有作品',state.providers.length===2&&state.works.length===1);
  check('页面禁止外部网络请求',document.querySelector('meta[http-equiv="Content-Security-Policy"]').content.includes("connect-src 'none'"));
 }catch(error){results.push({name:'异常：'+error.message,passed:false});}
 const failed=results.filter(x=>!x.passed).length;
 console.info('PROTOTYPE_CHECK '+JSON.stringify({passed:results.length-failed,failed,results}));
 document.title=(failed?'FAIL':'PASS')+' — 绘境原型交互检查';
 const report=document.createElement('pre');report.id='verification-report';report.style='position:fixed;inset:0;overflow:auto;z-index:9999;background:white;padding:30px;color:#17243b;font:15px/1.9 monospace';report.textContent=JSON.stringify({passed:results.length-failed,failed,results},null,2);document.body.append(report);
})();
<\/script>`;
const verification=path.join(__dirname,'verification-20261127.html');
fs.writeFileSync(verification,html.replace('</body>',test+'\n</body>'));
console.log('JavaScript syntax: PASS');
console.log('Browser verification page: '+verification);
