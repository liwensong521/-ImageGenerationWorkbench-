// 检查离线文档链接、内容边界、脚本语法与迁移校验清单；不代替真实后端验收。
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm'),crypto=require('node:crypto');
const root=path.resolve(__dirname,'..');
const assert=(ok,message)=>{if(!ok)throw Error(message);};
const read=file=>fs.readFileSync(path.join(root,file),'utf8');
const d=JSON.parse(read('docs/long-term-plan.json'));
assert(['D07','D08','D09'].every(id=>d.decisions.some(x=>x.id===id)),'桌面工具决策记录缺失');
assert(d.roadmap.map(x=>x.id).join(',')==='P0,P1,P2,P3,P4,P5,P6','阶段清单不完整');
assert(d.inventory.some(x=>x.item==='注册与登录'&&x.state==='尚未开发'),'不能把注册后端标记为已实现');
assert(d.roadmap.some(x=>x.id==='P1'&&x.status.includes('暂缓')),'网页账户路线必须标记为暂缓');
const html=read('index.html');
let links=0;
for(const match of html.matchAll(/(?:href|src)="([^"]+)"/g)){
 const value=match[1].replace(/&amp;/g,'&');
 if(value.startsWith('#')){assert(html.includes('id="'+value.slice(1)+'"'),'失效锚点：'+value);}
 else{assert(!/^(https?:|file:|[A-Z]:)/i.test(value),'长期计划必须使用可迁移的相对链接：'+value);assert(fs.existsSync(path.resolve(root,value.split('#')[0])),'失效文件链接：'+value);}
 links++;
}
for(const file of ['scripts/build-plan.cjs','scripts/check-project.cjs','prototype/verify-prototype.cjs'])new vm.Script(read(file),{filename:file});
const prototype=read('prototype/prototype-20261127.html');
new vm.Script(prototype.match(/<script>([\s\S]*?)<\/script>/)[1]);
assert(prototype.includes("connect-src 'none'"),'演示原型必须继续禁止真实 API 调用');
let verified=0;
const manifestPath=path.join(root,'migration-manifest.json');
if(fs.existsSync(manifestPath)){
 const manifest=JSON.parse(fs.readFileSync(manifestPath,'utf8'));
 const approved=new Map((manifest.approvedChanges||[]).map(change=>[change.relativePath,change.sha256]));
 const verifyHash=(relativePath,expected)=>{
  const target=path.resolve(root,relativePath);
  assert(target.startsWith(root+path.sep),'清单路径越界：'+relativePath);
  assert(fs.existsSync(target),'清单文件不存在：'+relativePath);
  const bytes=fs.readFileSync(target);
  const hash=value=>crypto.createHash('sha256').update(value).digest('hex').toUpperCase();
  const matches=hash(bytes)===expected.toUpperCase();
  // Git on Windows may check text files out with CRLF. Accept only that exact
  // normalization; binary assets still require their original byte hash.
  const normalized=/\.(html|md|json|cjs|ps1)$/.test(relativePath)&&hash(bytes.toString('utf8').replace(/\r\n/g,'\n'))===expected.toUpperCase();
  assert(matches||normalized,'校验值不符：'+relativePath);verified++;
 };
 for(const file of manifest.files)verifyHash(file.relativePath,approved.get(file.relativePath)||file.sha256);
 for(const change of manifest.approvedChanges||[])if(!manifest.files.some(file=>file.relativePath===change.relativePath))verifyHash(change.relativePath,change.sha256);
}
console.log(JSON.stringify({result:'PASS',relativeLinks:links,decisions:d.decisions.length,phases:d.roadmap.length,scriptSyntax:'PASS',manifestFilesVerified:verified},null,2));
