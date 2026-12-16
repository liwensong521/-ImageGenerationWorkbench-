'use strict';

const { randomUUID } = require('node:crypto');
const { parsePlanReply, validatePlan, planChecksum, stripCommonPrefix, buildFinalPrompt } = require('./plan.cjs');
const { contextChecksum, materialSignature } = require('./planning-chat.cjs');
const { revisionMatches } = require('./refinement-confirmation.cjs');

const QUESTION_RULES = '仅问影响本轮制作的未决问题，不追问已排除内容。先区分独立背景、底板、边框、图标、锁、加号、各状态和动态文字，说明共用件、系列合图和不确定处。questions 保留可读文本数组；同一 plan 另提供一一对应的 planningQuestions:[{id:"稳定英文ID",text:"问题",itemIds:["相关素材ID"],recommendation:{text:"具体建议",changes:[{itemId:"素材ID",selected:false}]}}]。全局问题 itemIds 为 []；没有明确可执行建议则省略 recommendation，保留开放问题。修改画面须同时提供 description、scene 和完整独立 finalPrompt，恢复制作还要提供 size；非执行建议不能伪装为默认答案。';
const DELTA_RULES = '你是文字策划助手。仅解释本轮用户的直接回答，不执行工具或提交图片。题号固定，明确答复优先，不猜测开放题。只输出本次差量 JSON 对象：{"changes":[{"itemId":"稳定ID","selected":false}],"answeredQuestionIds":["已解决的问题ID"],"questions":[{"id":"新ID或原问题ID","text":"仍需澄清的内容","itemIds":["素材ID"]}]}。保留未答题由程序负责，不重复列出；仅取消时 selected:false，保留素材记录；修改画面须返回 description、scene、完整独立 finalPrompt；恢复制作须 selected:true 和有效 scene、finalPrompt、size。修改公共要求时可给 commonRequirements，不改则省略。只改当前明确对象，不删除、重写整书或更改参考图；未提供原文时不能替用户补写原意。仅清单模式无须写指令。无法判断请返回待澄清的问题。不得以文字总结代替变更。';
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const object = value => value && typeof value === 'object' && !Array.isArray(value);
const nonempty = (value, max = 32000) => typeof value === 'string' && !!value.trim() && value.length <= max;
const selectedCount = p => p.materials.filter(m => m.selected).length;
function reject(message) { throw Object.assign(new Error(message), { safe: true }); }
function check(condition, message) { if (!condition) reject(message); }

function changesOf(rows, validIds) {
  check(Array.isArray(rows) && rows.length <= 200, '缺少可应用的变更数组。');
  const seen = new Set();
  for (const row of rows) {
    check(object(row) && validIds.has(row.itemId) && !seen.has(row.itemId), '变更的素材 ID 缺失、重复或不属于当前范围。');
    seen.add(row.itemId);
    check(Object.keys(row).length > 1 && Object.keys(row).every(k => ['itemId','selected','description','scene','finalPrompt','size'].includes(k)), '变更含未知字段或未给出具体改动。');
    if (Object.hasOwn(row, 'selected')) check(typeof row.selected === 'boolean', '素材选择必须为布尔值。');
    for (const k of ['description','scene','finalPrompt','size']) if (Object.hasOwn(row,k)) {
      check(nonempty(row[k], k === 'description' ? 4000 : k === 'size' ? 100 : 32000), '素材变更字段缺失或超长：' + k);
    }
    check(!(row.selected !== false && /^(?:本轮)?(?:暂缓|先不做|不制作|暂不制作)[。！!]?$/.test(row.description || '')), '暂缓素材必须明确取消选中。');
  }
  return rows;
}

// Keep old questions readable but never infer a recommendation from prose.
function questionRows(raw, ids, offset = 0) {
  check(Array.isArray(raw) && raw.length <= 200, '待确认问题数量或格式无效。');
  const numbers = new Set(), keys = new Set();
  return raw.map((entry, index) => {
    const q = typeof entry === 'string' ? { text: entry, itemIds: [] } : entry;
    check(object(q) && nonempty(q.text, 2000), '请提供明确的问题文字。');
    const id = q.id ?? randomUUID(), number = q.number ?? (offset + index + 1);
    check(typeof id === 'string' && ID.test(id) && !keys.has(id) && Number.isSafeInteger(number) && number > 0 && !numbers.has(number), '问题标识或编号无效、重复。');
    keys.add(id); numbers.add(number);
    const itemIds = q.itemIds ?? [];
    check(Array.isArray(itemIds) && new Set(itemIds).size === itemIds.length && itemIds.every(key => ids.has(key)), '问题关联了未知素材。');
    const row = { id, number, text: q.text.trim(), itemIds };
    if (q.recommendation != null) {
      const rec = q.recommendation;
      check(object(rec) && nonempty(rec.text, 2000), '建议需要明确的展示文本。');
      const changes = changesOf(rec.changes, itemIds.length ? new Set(itemIds) : ids);
      check(changes.length > 0, '不能把开放问题当作确定的建议。');
      row.recommendation = { text: rec.text.trim(), changes };
    }
    return row;
  });
}
function normalizeQuestions(candidate, rows) {
  if (!object(candidate) || !Array.isArray(candidate.questions)) return candidate;
  const ids = new Set(rows.map(m => m.id));
  const details = questionRows(candidate.planningQuestions ?? candidate.questions, ids);
  check(details.length === candidate.questions.length && candidate.questions.every((q,i) => (typeof q === 'string' ? q : q?.text)?.trim() === details[i].text), '问题文本与关联信息不一致。');
  return { ...candidate, questions: details.map(q => q.text), planningQuestions: details };
}
function displayedQuestions(version) {
  const rows = version?.planningQuestions || [];
  return rows.map(q => {
    const rec = q.recommendation;
    const changeSummary = rec?.changes.map(change => {
      const name = version.materialSnapshot?.materials?.find(m => m.id === change.itemId)?.name || change.itemId;
      return name + '：' + [change.selected === false ? '本轮暂缓' : change.selected === true ? '加入制作' : '', change.description, change.scene, change.finalPrompt, change.size].filter(Boolean).join('；');
    }).join('、');
    return q.number + '. ' + q.text + (rec ? '\n建议：' + rec.text + '（' + changeSummary + '）' : '');
  }).join('\n');
}
function currentVersion(store, project) {
  const key = project.draftVersionId || project.confirmedVersionId;
  const version = key && store.get('planVersions', key);
  if (!version || version.deletedAt || version.supersededBy || version.projectId !== project.id || version.materialBatchId !== project.materialBatchId ||
      version.functionBatchId && version.functionBatchId !== project.functionBatchId ||
      version.materialListId && version.materialListId !== project.activeMaterialListId) return null;
  return version;
}
function scopeToken(store, p) {
  // Full contents (including question changes, manual metadata, references,
  // and target identity) are significant even when execution hashes match.
  return contextChecksum([p.id,p.functionBatchId,p.materialBatchId,p.activeFunctionBatchId,p.activeBatchId,p.activeMaterialListId,
    p.materialsRevision,p.materialsConfirmedRevision,p.materials,p.summary,p.referenceAssetIds,p.draftVersionId,
    p.confirmedVersionId,p.generationVersionId,p.archived,p.instructionOverrides,currentVersion(store,p),
    store.list('batchRuns').filter(run => run.projectId === p.id && run.materialBatchId === p.materialBatchId).map(run => [run.id,run.status])]);
}
function eligibleQuestions(version, materials) {
  if (!version?.questions?.length) return [];
  if (version.planningQuestions) return normalizeQuestions(version,materials).planningQuestions;
  return version.questions.map((text,i) => ({ id: 'legacy-' + (i+1), number:i+1, text, itemIds: [] }));
}
const accept = /^(?:确认|就这样|按建议(?:来|办|执行)?|全部按建议|可以|同意|好的?)[。！!]?$/;
const decline = /(?:不(?:要|用|必|想)|先不|暂不|别|暂时不)(?:再|急着|自动|直接|去|动手|马上)?(?:修改|更改|改|调整|更新|同步|执行|生成|生图|应用)|^(?:如果|假如|假设|能否|为什么|怎么|如何|是否|讨论|只是|转述|引用|例如|比如)|[?？]|(?:吗|怎么样|怎样|如何|会不会)[。！!]?$/;
const defer = /^(?:(?:请|把|将|这项|这个|本轮|这次|暂时|先|暂|仍|还是|目前|就|都|可以|决定)\s*)*(?:暂缓|不做|不画|不要|不制作|取消选中|取消制作|去掉|排除)(?:了|吧|把|即可|谢谢|[。！!])?$/;
function explicitDefer(answer, row) {
  const text = answer.replace(row.name,'').trim();
  return defer.test(text) || (row.name.endsWith('人物') && defer.test(text.replace(/人物$/,'').trim()));
}
const rest = /(?:其他|其余|剩余|剩下)(?:的|项|问题|都|全部|待确认项|\s)*(?:按建议|按推荐|照建议|采用建议|可以|确认)/;
function referencedRows(rows, text) {
  const hits = rows.filter(m => text.includes(m.name));
  return hits.filter(m => !hits.some(other => other.name.length > m.name.length && other.name.includes(m.name)));
}
function classify(p, v, prompt, shown) {
  const pending = eligibleQuestions(v,p.materials);
  const history = v?.answeredPlanningQuestions || [];
  const all = [...pending, ...history];
  const msg = prompt.trim(), explicit = new Map(), resolved = new Set(), suggestions = new Map();
  const no = content => ({ local:true, note:content });
  if (decline.test(msg) || /[“”「」"'《》]/.test(msg) && !/改(?:为|成)|只留/.test(msg)) return { discussionOnly:true };
  if (accept.test(msg)) {
    if (!pending.length) return no('当前没有明确的待接受建议；未修改，未生图。');
    if (!shown) return no('没有可核对的已展示建议，请具体回答问题；未修改，未生图。');
  }
  const numbered = [...msg.matchAll(/(?:^|[，,；;。\n]\s*|\s+)第?\s*(\d{1,3})(?:[.、:：)）]\s*|题\s*|\s+)([^，,；;。\n]+)/g)];
  const mentioned = referencedRows(p.materials,msg);
  const relevant = new Set(mentioned.map(m => m.id));
  const explicitQuestions = new Set();
  let needsModel = false;
  for (const [,number,answer] of numbered) {
    const q = all.find(row => row.number === Number(number));
    if (!q) return no('没有第 ' + number + ' 题，请核对当前显示的编号。未修改，未生图。');
    if (explicitQuestions.has(q.id)) return no('同一题有多组答复，请说明采用哪一组。未修改，未生图。');
    explicitQuestions.add(q.id);
    q.itemIds.forEach(id => relevant.add(id));
    if (q.itemIds.length === 1 && explicitDefer(answer, p.materials.find(m=>m.id===q.itemIds[0]))) {
      explicit.set(q.itemIds[0],{ itemId:q.itemIds[0], selected:false }); resolved.add(q.id);
    } else if (accept.test(answer.trim()) && q.recommendation && shown && pending.includes(q)) {
      for (const change of q.recommendation.changes) explicit.set(change.itemId,change);
      resolved.add(q.id);
    } else if (accept.test(answer.trim())) return no('第 ' + q.number + ' 题没有已展示的可执行建议，请具体回答。未修改，未生图。');
    else needsModel = true;
  }
  const blanket = accept.test(msg), other = rest.test(msg);
  const allOff = /^(?:本轮)?(?:全部|全都|都)(?:先|暂时)?(?:暂缓|不做|不画|不制作)[。！!]?$/;
  if (allOff.test(msg)) {
    p.materials.forEach(m => explicit.set(m.id,{itemId:m.id, selected:false}));
    pending.forEach(q => resolved.add(q.id));
  } else if (!blanket) {
    for (const clause of msg.split(/[，,；;。\n]/)) {
      if (!clause.trim() || rest.test(clause) || /^\s*第?\d+(?:[.、:：)）题]|\s)/.test(clause)) continue;
      const hits = referencedRows(p.materials, clause);
      if (hits.length > 1 && hits.some(m => hits.filter(other=>other.name===m.name).length>1)) return no('有多个同名素材，请用题号或分组说明对象。未修改，未生图。');
      if (hits.length === 1 && explicitDefer(clause,hits[0])) {
        const target = hits[0].id;
        explicit.set(target,{itemId:target,selected:false});
        for (const q of pending) if (q.itemIds.length === 1 && q.itemIds[0] === target) resolved.add(q.id);
      } else needsModel = true;
    }
  }
  if (blanket || other) {
    for (const q of pending) {
      if (!shown || !q.recommendation || explicitQuestions.has(q.id) || resolved.has(q.id)) continue;
      if (q.recommendation.changes.some(m => explicit.has(m.itemId) || !blanket && relevant.has(m.itemId))) continue;
      for (const change of q.recommendation.changes) {
        const previous = suggestions.get(change.itemId);
        if (previous && contextChecksum(previous) !== contextChecksum(change)) return no('建议之间存在冲突，请说明采用哪项。未修改，未生图。');
        suggestions.set(change.itemId,change);
      }
      resolved.add(q.id);
    }
    if (blanket && !resolved.size) return no('剩余问题没有可直接采用的明确建议，请具体回答。未修改，未生图。');
  }
  const direct = [...suggestions.values(),...explicit.values()];
  const intent = /\d+\s*[、.：:题]|\b(?:yes|no)\b|改为|改成|换成|只留|保留|暂缓|不要|不做|不画|制作|恢复|颜色|背景|沿用|透明|确认|按建议|使用|取消|去掉|暂不|改口|更正|纠正|选择/.test(msg);
  if (!direct.length && !numbered.length && !relevant.size && !(pending.length && intent)) return { discussionOnly:true };
  if (!direct.length && !numbered.length && !intent && !/(?:调|换|改|加|删|移)/.test(msg)) return { discussionOnly:true };
  if (!relevant.size && !numbered.length && !blanket) pending.forEach(q => q.itemIds.forEach(id => relevant.add(id)));
  if (needsModel && !relevant.size && !pending.length && !numbered.length) return no('请明确要修改的素材。未修改，未生图。');
  const allowed = numbered.length ? all.filter(q => explicitQuestions.has(q.id)) : pending.filter(q => !q.itemIds.length || q.itemIds.some(id => relevant.has(id)));
  const global = allowed.some(q => !q.itemIds.length);
  return { local:!needsModel, direct, resolved:[...resolved], relevant:[...relevant], allowed:allowed.map(q => q.id), global,
    permitted:global && !relevant.size ? p.materials.map(m => m.id) : [...relevant] };
}

function deltaRequest(p, v, action, prompt) {
  const details = {
    commonRequirements:v?.commonRequirements || '', summary:p.summary || '', listOnly:!v,
    questions:[...eligibleQuestions(v,p.materials),...(v?.answeredPlanningQuestions || []).filter(q => action.allowed.includes(q.id))],
    materials:p.materials.map(({id,name,group,selected,description}) => ({id,name,group,selected,...(action.relevant.includes(id) ? {description} : {})})),
    originals:(v?.items || []).filter(row => action.relevant.includes(row.itemId)).map(({itemId,scene,finalPrompt,size}) =>
      ({ itemId, scene, size, finalPrompt:stripCommonPrefix(v.commonRequirements,finalPrompt) })),
    alreadyAppliedLocally:action.direct.map(change => change.itemId),
  };
  const messages = [{role:'system',content:DELTA_RULES},{role:'user',content:JSON.stringify(details)},{role:'user',content:prompt}];
  if (messages.reduce((n,m) => n+m.content.length,0) > 64000) return null;
  return messages;
}
function makeDelta(p, v, action, answer) {
  check(object(answer) && Object.keys(answer).every(key => ['reply','changes','answeredQuestionIds','questions','commonRequirements'].includes(key)), '回复不是所需的增量格式。');
  const pending = eligibleQuestions(v,p.materials), history = v?.answeredPlanningQuestions || [];
  const all = [...pending,...history];
  const ids = new Set(p.materials.map(m => m.id));
  const direct = new Map(action.direct.map(row => [row.itemId,row]));
  const modelChanges = changesOf(answer.changes || [], new Set(action.permitted));
  const byId = new Map(modelChanges.map(row => [row.itemId,row]));
  // The server, not the model, decides the effective result of an explicit answer.
  for (const [key,row] of direct) byId.set(key,row);
  const answered = answer.answeredQuestionIds ?? [];
  check(Array.isArray(answered) && new Set(answered).size === answered.length &&
    answered.every(key => action.allowed.includes(key)), '回复中的问题 ID 没有对应本轮答案。');
  const resolved = new Set([...action.resolved,...answered]);
  const nextCommon = answer.commonRequirements ?? v?.commonRequirements ?? '';
  const commonChanged = !!v && nextCommon !== v.commonRequirements;
  check(!Object.hasOwn(answer,'commonRequirements') || v && action.global && typeof nextCommon === 'string' && nextCommon.length <= 16000, '本轮未授权改写公共要求。');
  const rows = p.materials.map(m => {
    const change = byId.get(m.id);
    if (!change) return m;
    const description = change.description ?? m.description;
    const selected = change.selected ?? m.selected;
    if (v && selected && (change.description !== undefined || change.scene !== undefined || change.finalPrompt !== undefined)) {
      check(nonempty(change.finalPrompt) && nonempty(change.scene) && nonempty(change.description,4000), '修改画面须同时提供素材描述、画面和完整执行指令：' + m.name);
    }
    if (!v && (change.finalPrompt || change.scene || change.size)) check(change.description, '没有文档时请提供清单描述。');
    return { ...m,selected,description };
  });
  const selected = rows.filter(m => m.selected);
  const items = [];
  const known = new Map((v?.items || []).map(row => [row.itemId,row]));
  if (v) {
    const ordered = [...v.items.map(item => item.itemId),...selected.filter(m => !known.has(m.id)).map(m => m.id)];
    for (const key of ordered) {
      const m = selected.find(m => m.id === key);
      if (!m) continue;
      const old = known.get(key), change = byId.get(key);
      if (!old) check(nonempty(change?.scene) && nonempty(change?.finalPrompt) && nonempty(change?.size,100), '恢复制作缺少实际执行指令或尺寸：' + m.name);
      let item = old || { itemId:key, name:m.name, group:m.group || '', count:1, referenceAssetIds:[] };
      if (change) {
        const {selected:ignored,...fields} = change;
        item = { ...item,...fields };
      }
      if (change?.finalPrompt || commonChanged && (!v.commonRequirements || stripCommonPrefix(v.commonRequirements,item.finalPrompt) !== item.finalPrompt)) {
        const body = stripCommonPrefix(v.commonRequirements,item.finalPrompt);
        item = { ...item, finalPrompt:buildFinalPrompt(nextCommon,{finalPrompt:body}) };
      }
      items.push({ ...item, number:items.length+1 });
    }
    check(items.length === selected.length && new Set(items.map(row => row.itemId)).size === items.length, '选中素材与指令无法一一对应。');
  }
  const newQuestions = questionRows(answer.questions ?? [],ids,Math.max(0,...all.map(q => q.number)));
  check(newQuestions.filter(q => !all.some(old => old.id===q.id)).length + all.length <= 200, '累计问题过多，请先整理现有问题。');
  const remaining = pending.filter(q => !resolved.has(q.id));
  for (const q of newQuestions) {
    const old = all.find(row => row.id === q.id);
    check(!resolved.has(q.id) && (!old || action.allowed.includes(q.id)), '不可重新打开未关联或已答复的问题。');
    const index = remaining.findIndex(row => row.id === q.id);
    const updated = { ...q, number:old?.number ?? Math.max(0,...all.map(row => row.number),...remaining.map(row => row.number))+1 };
    if (index === -1) remaining.push(updated);
    else remaining[index] = updated;
  }
  const answeredPlanningQuestions = all.filter(q => !remaining.some(r => r.id === q.id)).map(({id,number,text,itemIds}) => ({id,number,text,itemIds}));
  const changed = new Set(rows.filter((m,i) => m.selected !== p.materials[i].selected || m.description !== p.materials[i].description).map(m => m.id));
  for (const item of items) {
    const old = known.get(item.itemId);
    if (!old || ['scene','size','finalPrompt','description'].some(k => old[k] !== item[k])) changed.add(item.itemId);
  }
  for (const id of answered) {
    const q = all.find(row => row.id === id);
    check(q && (q.itemIds.length ? q.itemIds.some(key => byId.has(key)) : byId.size || commonChanged), '回复只声称已解决问题，缺少对应修改。');
  }
  check(changed.size || action.resolved.length || newQuestions.length || commonChanged || byId.size && answered.length, '未收到可保存的具体变更。');
  check(v || !newQuestions.length, '清单尚无文档，请说明需要修改的素材。');
  const nextPlan = v && items.length ? { title:v.title,commonRequirements:nextCommon,expectedCount:items.length,items,
    questions:remaining.map(q=>q.text),planningQuestions:remaining,answeredPlanningQuestions } : null;
  return {rows, nextPlan, changedItemIds:[...changed]};
}

function createPlanningAnswers({ store, materials, projectUnlocked, writeVersion, reviseDocument, getProject, planOptions, changed, assertIdle }) {
  const versionFor = p => currentVersion(store,p);
  function checkVersion(p, expected, taskId) {
    check(p.activeBatchId === p.materialBatchId && p.activeFunctionBatchId === p.functionBatchId &&
      !p.archived && scopeToken(store,p) === expected, '清单、草稿、问题或当前批次已变化，请核对后重试。');
    projectUnlocked(p);
    assertIdle(p);
    const busy = store.list('tasks').some(t => t.id !== taskId && materials.sameFunction(p,t) && ['running','queued','uncertain'].includes(t.status));
    check(!busy,'本功能批次还有未完成或待核对的请求。');
  }
  function prepare(p, input, prompt, planRequested, hasFiles) {
    const version = versionFor(p);
    for (const [field,actual] of [['expectedDraftId',p.draftVersionId],['expectedListId',p.activeMaterialListId],
      ['expectedMaterialsRevision',p.materialsRevision],...(version ? [['expectedPlanningRevision',version.planningRevision]] : [])]) {
      if (input[field] !== undefined && (input[field] ?? null) !== (actual ?? null)) reject('当前清单或问题已更新，请刷新后再回答。');
    }
    const token = scopeToken(store,p);
    const guard = { materialBatchId:p.materialBatchId, planningToken:token, planRequested, requiresActiveScope:!!p.materials.length || !!version };
    if (planRequested) return {guard};
    // Explicit list-only management creates a separate list revision. It never
    // fabricates a prompt or authorizes a change to the existing document.
    if (!decline.test(prompt) && /^(?:(?:请|帮我)?(?:重新)?(?:整理|生成|列出|创建)(?:一份|新的|新)?素材(?:清单|列表)|只更新素材说明|[^，。！？]{1,180}加入制作清单)[。！!]?$/.test(prompt)) return {guard};
    if (hasFiles) return {guard:{...guard,discussionOnly:accept.test(prompt) || decline.test(prompt)}};
    if (!p.materials.length) return accept.test(prompt)
      ? {guard,local:true,note:'当前没有待接受的建议。未修改，未生图。'}
      : {guard:{...guard,discussionOnly:/^(?:先不改|不改|如果改|转述|引用)/.test(prompt)}};
    // Never use a recommendation merely found inside an attachment, raw response
    // or old snapshot. It must have been presented for this very draft revision.
    const shown = !!version?.planningRevision && store.list('messages').some(m =>
      m.role === 'assistant' && m.status === 'succeeded' && m.conversationId === p.conversationId &&
      m.materialBatchId === p.materialBatchId && m.planVersionId === version.id &&
      m.presentedPlanningRevision === version.planningRevision && m.presentedPlanningToken === token);
    const action = classify(p,version,prompt,shown);
    if (action.discussionOnly) return {guard:{...guard, discussionOnly:!!version || decline.test(prompt)}};
    if (p.activeBatchId !== p.materialBatchId || version && version.materialsRevision !== undefined && !revisionMatches(p, version, materials, store)) {
      return {guard,local:true,note:'清单修订与草稿不一致，请先核对当前清单。未修改，未生图。'};
    }
    if (action.note) return {guard,local:true,note:action.note};
    const messages = action.local ? null : deltaRequest(p,version,action,prompt);
    if (!action.local && !messages) return {guard,local:true,error:'相关问题和指令超出上下文预算，请缩小改动范围。已保留本轮回答。'};
    return {guard:{...guard,planningDelta:action},local:action.local,messages};
  }
  function presentation(p,v) {
    return { planVersionId:v.id,presentedPlanningRevision:v.planningRevision,presentedPlanningToken:scopeToken(store,p) };
  }
  function feedback(p,reason,status='not-applied') {
    const v = versionFor(p), n=selectedCount(p);
    return { content:status === 'noop' ? reason : '未更新，保留原稿。' + reason + ' 你的回答已保留，未生图。',
      planningReceipt:{status,beforeCount:n,afterCount:n,pendingCount:v?.questions?.length || 0,changedItemIds:[],
        versionId:v?.id || null,imageRequests:0,canUndo:false,ready:false} };
  }
  function apply(p,task,raw) {
    const context = task.snapshot.planContext, action=context.planningDelta, previous=versionFor(p);
    let delta, next;
    try {
      checkVersion(p,context.planningToken,task.id);
      const answer = action.local ? {} : parsePlanReply(raw);
      const effective = previous && { ...previous, items: materials.effectiveItems(p, previous) };
      delta = makeDelta(p,effective,action,answer);
      const listChanged = materialSignature(delta.rows) !== materialSignature(p.materials);
      next = { ...p,materials:delta.rows,materialsRevision:p.materialsRevision+(listChanged ? 1 : 0),
        materialsConfirmedRevision:listChanged ? null : p.materialsConfirmedRevision,expectedCount:delta.rows.filter(m=>m.selected).length || null,
        candidate:null,updatedAt:new Date().toISOString() };
      if (delta.nextPlan) {
        const checkPlan=validatePlan(delta.nextPlan,planOptions(next,{preserveFinalPrompts:true}));
        if (checkPlan.structuralErrors.length) reject(checkPlan.structuralErrors[0].message);
        normalizeQuestions(delta.nextPlan,next.materials);
      }
    } catch (error) { return feedback(p,error.safe ? error.message : '无法识别答复中的变更。'); }
    // All validation precedes the first write. Any subsequent exception escapes
    // to the outer service transaction, rolling back rows, version and receipt.
    const locked = previous?.confirmedAt || previous && store.list('batchRuns').some(run => run.planVersionId === previous.id);
    const revise = previous && p.activeMaterialListId && (locked || previous.supersedes);
    const replacement = previous && !locked && !revise ? {versionId:previous.id,contentChecksum:previous.contentChecksum} : null;
    let version = null;
    if (delta.nextPlan) {
      version = revise ? reviseDocument(next, previous, delta.nextPlan, 'planning', {sourceTaskId:task.id}) :
        writeVersion(next,delta.nextPlan,true,{sourceTaskId:task.id},replacement);
    } else {
      if (!next.expectedCount) Object.assign(next,{draftVersionId:null,generationVersionId:null,confirmedVersionId:null});
      materials.save(next);
    }
    const current = getProject(p.id,p.materialBatchId);
    const beforeCount=selectedCount(p), afterCount=selectedCount(current), pendingCount=version?.questions.length || 0;
    const ready = !!version && !pendingCount && !version.validationErrors.length;
    const receipt = {status:'saved',beforeCount,afterCount,changedItemIds:delta.changedItemIds,pendingCount,
      versionId:version?.id || null,imageRequests:0,canUndo:true,ready};
    const undo = {projectId:p.id,materialBatchId:p.materialBatchId,functionBatchId:p.functionBatchId,listId:p.activeMaterialListId,
      token:scopeToken(store,current),versionId:version?.id || null,previousVersion:replacement ? previous : null,
      before:{materials:p.materials,materialsRevision:p.materialsRevision,materialsConfirmedRevision:p.materialsConfirmedRevision,
        expectedCount:p.expectedCount,draftVersionId:p.draftVersionId,confirmedVersionId:p.confirmedVersionId,generationVersionId:p.generationVersionId}};
    const names = current.materials.filter(row => delta.changedItemIds.includes(row.id)).map(row => row.name);
    const info = !afterCount ? '本轮没有要制作的素材，尚未生图。' : !version ? '已更新清单，尚未生图。' : pendingCount ?
      '尚未生图。\n' + displayedQuestions(version) : ready ? '指令已就绪，尚未生图。' :
      '尚未生图。请检查图片模型、尺寸或参考图：' + version.validationErrors[0].message;
    const content = '变更已保存。制作数 ' + beforeCount + ' → ' + afterCount + '，剩余 ' + pendingCount + ' 个问题。' +
      (names.length ? '\n改动：' + names.join('、') + '。' : '') + '\n' + info;
    // Keep at most the most recent rollback payload for this scope.
    for (const m of store.list('messages')) if (m.planningUndo?.projectId === p.id && m.planningUndo.materialBatchId === p.materialBatchId) {
      const {planningUndo:old,...prior}=m;
      store.put('messages',{...prior,planningReceipt:{...prior.planningReceipt,canUndo:false}});
    }
    return { content,planningReceipt:receipt,planningUndo:undo,...(version ? presentation(current,version) : {}) };
  }
  function local(p,requestId,prompt,prepared) {
    const createdAt=new Date().toISOString(), taskId=randomUUID();
    const base={conversationId:p.conversationId,materialBatchId:p.materialBatchId,functionBatchId:p.functionBatchId,status:'succeeded',createdAt};
    const task={...base,id:taskId,requestId,projectId:p.id,userMessageId:randomUUID(),assistantMessageId:randomUUID(),purpose:'planning-chat',
      materialsRevision:p.materialsRevision,localPlanning:true,updatedAt:createdAt,snapshot:{kind:'chat',modelName:'本地同步',prompt,params:{},
        referenceAssetIds:[],planContext:prepared.guard}};
    const result=prepared.error ? feedback(p,prepared.error) : prepared.note ? feedback(p,prepared.note,'noop') : apply(p,task,null);
    store.put('tasks',task);
    store.put('messages',{...base,id:task.userMessageId,taskId,assetIds:[],role:'user',content:prompt});
    store.put('messages',{...base,id:task.assistantMessageId,taskId,assetIds:[],role:'assistant',...result});
    store.put('conversations',{...store.get('conversations',p.conversationId),updatedAt:createdAt});
    changed(); return task;
  }
  function undo(input) {
    const result=store.transaction(() => {
      const p=getProject(input.projectId,input.materialBatchId);
      const task=store.get('tasks',input.taskId);
      check(task?.projectId===p.id && task.materialBatchId===p.materialBatchId && task.purpose==='planning-chat','未找到本批次可撤销的修改。');
      const m=store.get('messages',task.assistantMessageId), state=m?.planningUndo;
      check(state && state.projectId===p.id && state.materialBatchId===p.materialBatchId && state.functionBatchId===p.functionBatchId &&
        p.activeMaterialListId===state.listId && m.planningReceipt?.canUndo,'此修改已撤销或已过期。');
      checkVersion(p,state.token);
      if (state.versionId) {
        const current=versionFor(p);
        check(current?.id===state.versionId && !current.confirmedAt && !store.list('batchRuns').some(run=>run.planVersionId===current.id),'文档已锁定或已提交。');
        if (state.previousVersion) store.put('planVersions',state.previousVersion);
        else if (current.revisionKind === 'planning' && current.supersedes) {
          const base = store.get('planVersions', current.supersedes);
          check(base?.supersededBy === current.id && current.sourceTaskId === task.id, '原文档关联已变化，不能撤销。');
          const { supersededBy, supersededAt, ...restored } = base;
          const { supersedes, revisionKind, revisionAt, ...undone } = current;
          store.put('planVersions', restored);
          store.put('planVersions', { ...undone, deletedAt:new Date().toISOString() });
        } else store.put('planVersions',{...current,deletedAt:new Date().toISOString()});
      }
      const {planningUndo:old,...record}=m;
      store.put('messages',{...record,planningReceipt:{...record.planningReceipt,status:'undone',canUndo:false,ready:false},
        content:'已撤销本轮自动修改，恢复原清单、文档和待答问题；未生图。'});
      return materials.save({...p,...state.before,candidate:null,updatedAt:new Date().toISOString()});
    });
    changed(); return result;
  }
  return {prepare,presentation,apply,local,undo,feedback,token:p=>scopeToken(store,p)};
}

function checkPlanningBackup(maps) {
  function verifyQuestions(v) {
    if (!v?.planningQuestions) return;
    const rows=v.materialSnapshot?.materials || [];
    normalizeQuestions(v,rows);
    const pending=v.planningQuestions, prior=v.answeredPlanningQuestions ?? [];
    check(Array.isArray(prior) && prior.length<=200 && ID.test(v.planningRevision),'备份文档问题修订无效。');
    questionRows([...pending,...prior],new Set(rows.map(m=>m.id)));
  }
  for (const version of maps.planVersions.values()) verifyQuestions(version);
  for (const m of maps.messages.values()) {
    if (!m.planningReceipt && !m.planningUndo && !m.presentedPlanningRevision) continue;
    const task=maps.tasks.get(m.taskId), project=maps.projects.get(task?.projectId);
    const batch=project?.materialBatches?.find(b=>b.id===m.materialBatchId);
    check(batch && task.assistantMessageId===m.id && m.role==='assistant' && m.conversationId===project.conversationId &&
      task.materialBatchId===batch.id && task.functionBatchId===batch.functionBatchId && m.functionBatchId===batch.functionBatchId,'备份策划回执所属批次无效。');
    const owns = key => {
      const v=maps.planVersions.get(key);
      return v && v.projectId===project.id && v.materialBatchId===batch.id && v.functionBatchId===batch.functionBatchId;
    };
    if (m.presentedPlanningRevision) check(owns(m.planVersionId) && ID.test(m.presentedPlanningRevision),'备份策划问题所属文档无效。');
    const receipt=m.planningReceipt, undo=m.planningUndo;
    if (!receipt && !undo) continue;
    check(receipt && ['saved','not-applied','undone','noop'].includes(receipt.status) && receipt.imageRequests===0 &&
      (!receipt.versionId || owns(receipt.versionId)) && !!undo===receipt.canUndo,'备份自动修改回执无效。');
    if (!undo) continue;
    const before=undo.before;
    check(undo.projectId===project.id && undo.materialBatchId===batch.id && undo.functionBatchId===batch.functionBatchId &&
      undo.versionId===receipt.versionId && (!undo.listId || batch.materialLists.some(list=>list.id===undo.listId)) &&
      typeof undo.token==='string' && /^[a-f0-9]{64}$/.test(undo.token) && object(before) &&
      Object.keys(before).every(k=>['materials','materialsRevision','materialsConfirmedRevision','expectedCount','draftVersionId','confirmedVersionId','generationVersionId'].includes(k)) &&
      Array.isArray(before.materials) && before.materials.length<=200 && Number.isSafeInteger(before.materialsRevision) &&
      before.materials.every(row=>object(row) && ID.test(row.id) && typeof row.selected==='boolean' && nonempty(row.name,200) &&
        typeof row.description==='string' && typeof row.group==='string' && Array.isArray(row.sourceAssetIds) && row.sourceAssetIds.every(id=>maps.assets.has(id))) &&
      before.expectedCount===(selectedCount(before)||null),'备份自动修改撤销范围无效。');
    for (const key of ['draftVersionId','confirmedVersionId','generationVersionId']) if (before[key]) {
      const v=maps.planVersions.get(before[key]);
      check(v && v.projectId===project.id && v.functionBatchId===batch.functionBatchId,'备份撤销文档归属无效。');
    }
    const v=undo.previousVersion;
    if (v) {
      check(v.id===receipt.versionId && v.projectId===project.id && v.materialBatchId===batch.id && v.functionBatchId===batch.functionBatchId &&
        !v.confirmedAt && !v.deletedAt && (!v.materialListId || v.materialListId===undo.listId) &&
        validatePlan(v,{preserveFinalPrompts:true,allowIncomplete:true}).structuralErrors.length===0 && planChecksum(v)===v.contentChecksum,'备份撤销草稿归属或校验无效。');
      verifyQuestions(v);
    }
  }
}
module.exports = { QUESTION_RULES, normalizeQuestions, displayedQuestions, createPlanningAnswers, checkPlanningBackup };
