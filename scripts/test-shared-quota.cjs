const assert=require('node:assert/strict');
const {analyzeModelStudy}=require('../build/core/model-study');
const {analyzeAccount,capacityHistory,analyzeWindow}=require('../build/core/quota-monitor');
const now=Date.UTC(2026,8,28,12), minute=60000, id='claude:shared-test';
const q={kind:'claude',accountId:id,window:'week'};
const samples=[0,22,44,66].map((pct,i)=>({account:id,at:now-(3-i)*5*minute,week:pct,weekReset:new Date(now+3*86400000).toISOString(),five:pct,fiveReset:new Date(now+3600000).toISOString()}));
const rows=[1,2,3].map(i=>({key:'r'+i,at:now-(3-i)*5*minute-minute,source:'Claude Code',model:'claude-sonnet-5',effort:'high',session:'test',input:800,output:200,cacheRead:400,cacheWrite:0,reasoning:50,tokens:1000,costUsd:.01,priced:true,calls:1,official:true,account:{id,label:'Test',basis:'session'},status:'match',statusLabel:'match',reasons:[],channel:'Anthropic'}));
const catalog=[{model:'claude-sonnet-5',effort:'high',origins:['observed']}];
const result=analyzeModelStudy(q,samples,rows,catalog,now);
assert.equal(result.selected.used,66,'官方账号总额度必须保持真实值');
assert.equal(result.totals.tokens,3000,'本机 Code Token 不因聊天消耗而改变');
// 0.3.9：同期有本机请求的区间直接折算（同一时刻也在聊天分不出来，只会让容量略偏小），不再要求校准
assert.ok(Math.abs(result.budget.costUsd-0.03/66*100)<1e-9,'每个区间都有本机请求：按本机费用 ÷ 涨幅折算');
const report=analyzeAccount('claude',samples,[{hour:now-3600000,account:id,model:'claude-sonnet-5',tokens:3000,costUsd:.03,requests:3}],now);
assert.equal(report.week.used,66);assert.equal(report.week.capacity,undefined,'按小时账的旧倒推入口仍然关闭（共享账号的容量由 report.ts 用干净区间补上）');
assert.equal(capacityHistory(samples,[], 'week',now).unavailableReason,'unattributed');
console.log('PASS shared-pool baseline: official usage preserved; clean local intervals converted without calibration');
// 0.3.9：用户在设置里声明「只在本机用 Code，不聊天」的账号，按以前的方式直接折算
{
  const local=analyzeAccount('claude',samples,[{hour:now-3600000,account:id,model:'claude-sonnet-5',tokens:3000,costUsd:.03,requests:3}],now,undefined,true);
  assert.equal(local.quotaScope,'local_only');
  assert.ok(Math.abs(local.week.capacity.tokens-3000/0.66)<1,'只在本机用 Code：本机用量 ÷ 已用百分比');
  assert.equal(local.week.capacityReason,undefined);
  assert.equal(local.capacityHistory.week.unavailableReason,undefined,'历史容量恢复显示');
  const study=analyzeModelStudy(q,samples,rows,catalog,now,[],true);
  assert.ok(study.budget.costUsd>0&&study.localOnly===true);
  console.log('PASS local-only accounts: capacity, history and model budget computed directly');
}

// 本机以外的消耗：额度涨了、同期（前后 5 分钟）本机没有请求 → 自动识别，不进折算
const { cleanCapacity, updateMark, readMarks, forgetMarks, mergeOff } = require('../build/core/quota-offmachine');
const deltas=[0,2,4,6,6,6,6,6,26,46,66,66];
const history=deltas.map((week,i)=>({...samples[0],at:now-(11-i)*5*minute,week,five:week}));
const local=rows.map((r,i)=>({...r,at:now-(51-i*5)*minute}));
{
  const study=analyzeModelStudy(q,history,local,catalog,now);
  assert.equal(study.selected.used,66,'官方已用保持真实值');
  assert.ok(Math.abs(study.budget.costUsd-.5)<1e-9,'只用本机区间：0.03 美元 ÷ 6 个点');
  assert.ok(Math.abs(study.capacities[0].estimatedTokens-50000)<1e-8);
  assert.ok(Math.abs(study.capacities[0].remainingTokens-study.capacities[0].capacityTokens*.34)<1e-8,'剩余预测用真实 34% 余量');
  assert.equal(study.offMachine.points,40,'后面两段本机没有请求的涨幅算作本机以外');
  assert.equal(study.offMachine.detected.length,1,'相邻的本机以外区间合成一段');
  // 紧挨着本机请求（5 分钟内）的涨幅说不清，不当成本机以外
  assert.ok(study.offMachine.detected[0].from>=now-15*minute);
  // 标注：这段在网页上用 Sonnet high → 不再显示成待标注，按容量表换算成等价 Token
  const mark={id:'m1',kind:'claude',accountId:id,from:now-20*minute,to:now-5*minute,model:'claude-sonnet-5',effort:'high',source:'chat',note:'',updatedAt:now};
  const marked=analyzeModelStudy(q,history,local,catalog,now,[],false,[mark]);
  assert.equal(marked.offMachine.detected.length,0);
  assert.equal(marked.offMachine.marks[0].points,60);
  assert.ok(Math.abs(marked.offMachine.marks[0].equivalentTokens-marked.capacities[0].capacityTokens*.6)<1e-6,'60 个点 × 这个组合的整窗估计值');
  // 标注盖住有本机请求的区间：可能混用，这个区间不进折算
  const mixed=analyzeModelStudy(q,history,local,catalog,now,[],false,[{...mark,id:'m2',from:now-50*minute,to:now-46*minute}]);
  assert.equal(mixed.excluded.offMachine,1);assert.equal(mixed.budget.points,4);
  // 0.3.13：删除（ignored）的一段不算本机以外，也不进折算；待标注的分段（model 为空）照样盖住、不进折算
  const ignored=analyzeModelStudy(q,history,local,catalog,now,[],false,[{...mark,id:'m3',model:'',effort:'unknown',ignored:true}]);
  assert.equal(ignored.offMachine.points,0);assert.equal(ignored.offMachine.detected.length,0);assert.ok(Math.abs(ignored.budget.costUsd-.5)<1e-9,'删掉的不进分母');
  assert.equal(cleanCapacity('claude',history,local,[{...mark,ignored:true}],'week',now).current.offPoints,0);
  const pieces=analyzeModelStudy(q,history,local,catalog,now,[],false,[{...mark,id:'p1',model:'',effort:'unknown',to:now-12*minute},{...mark,id:'p2',model:'',effort:'unknown',from:now-12*minute}]);
  assert.equal(pieces.offMachine.detected.length,0);assert.equal(pieces.offMachine.marks.length,2);assert.equal(pieces.offMachine.markedPoints,marked.offMachine.markedPoints,'切成两段不改变总量');
  // 合并：中间没有本机请求的，相隔 6 小时以内都算一段（用户自己切）；中间有本机请求就分开；不给 rows 按以前的 30 分钟
  const h=60*minute, iv=[{from:0,to:5*minute,points:1},{from:3*h,to:3*h+5*minute,points:2},{from:10*h,to:10*h+5*minute,points:3}];
  assert.deepEqual(mergeOff(iv,[]).map(x=>[x.from,x.to,x.points]),[[0,3*h+5*minute,3],[10*h,10*h+5*minute,3]]);
  assert.equal(mergeOff(iv,[{at:h}]).length,3,'中间有本机请求就不合并');
  assert.equal(mergeOff(iv).length,3);
  // 额度详情的容量（report.ts 用的同一套）：本机以外的 40 个点不进分母
  const capacity=cleanCapacity('claude',history,local,[],'week',now);
  assert.equal(capacity.current.tokens,50000);assert.equal(capacity.current.offPoints,40);
  assert.equal(capacity.history.points[0].cleanPoints,6);assert.equal(capacity.history.basis,'clean');
  // 区间有缺口（采样隔了半小时以上）说不清，不折算
  const sparse=history.filter((_,i)=>i===0||i>=9);
  const unresolved=analyzeModelStudy(q,sparse,local,catalog,now);assert.equal(unresolved.budget.costUsd,null);
  // 两个周期各一个区间：样本数不够，不能绕过最低样本要求
  const twoCycles=[{at:now-45*minute,five:0,fiveReset:new Date(now-30*minute).toISOString()},{at:now-35*minute,five:8,fiveReset:new Date(now-30*minute).toISOString()},{at:now-25*minute,five:0,fiveReset:new Date(now+270*minute).toISOString()},{at:now-15*minute,five:8,fiveReset:new Date(now+270*minute).toISOString()}].map(s=>({...s,account:id}));
  const tooFew=analyzeModelStudy({...q,window:'five'},twoCycles,[{...rows[0],at:now-40*minute},{...rows[1],at:now-20*minute}],catalog,now);
  assert.equal(tooFew.budget.intervals,2);assert.equal(tooFew.budget.confidence,'insufficient');assert.equal(tooFew.budget.costUsd,null);
  for (const kind of ['grok','chatgpt']) {
    const aid=kind+':shared-test',model=kind==='grok'?'grok-4.6':'gpt-5.5';
    const copy=analyzeModelStudy({...q,kind,accountId:aid},history.map(s=>({...s,account:aid})),local.map(r=>({...r,model,account:{...r.account,id:aid}})),[{model,effort:'high',origins:['observed']}],now);
    assert.equal(copy.selected.used,66);assert.equal(copy.offMachine.points,40);assert.ok(Math.abs(copy.budget.costUsd-.5)<1e-9);
  }
  console.log('PASS off-machine usage: detection, merge, lag guard, marks with token equivalents, mixed-mark exclusion, clean capacity, gaps and minimum samples across providers');
}
// 0.3.70：官方百分比只给整数，容量要从一次跳点数到下一次跳点
{
  const at=(m,week)=>({account:id,at:now-m*minute,week,weekReset:new Date(now+3*86400000).toISOString()});
  const use=m=>({...rows[0],key:'g'+m,at:now-m*minute});
  const points=[at(300,0),at(290,1),at(285,1),at(200,1),at(190,2),at(100,4),at(90,5),at(80,6)];
  const used=[305,295,284,250,195,95,85].map(use);
  const capacity=cleanCapacity('claude',points,used,[],'week',now).current;
  // 窗口开头还是 0%：第一次采样前的请求也算（2000 / 1 点）；隔了 85 分钟但百分比没变，接着累积（3000 / 1 点）；
  // 隔了 90 分钟期间涨了：锚点在两次跳点中间，到下一次跳点的区间（-95 那条）丢掉；之后 1000 / 1 点
  assert.equal(capacity.tokens,6000/3*100,'以前丢了没涨点的空档里的 Token，却把那零点几个点算到下一段，容量只有 100000');
  console.log('PASS clean capacity counts from one official tick to the next: quiet sampling gaps keep accumulating, the first tick after an unclear gap is dropped, a window still at 0% counts from its start');
}
{
  for (const [kind, model] of [['claude', 'claude-sonnet-5'], ['chatgpt', 'gpt-5.5'], ['grok', 'grok-4.6']]) {
    const accountId = kind + ':mixed';
    const at = i => now - (5 - i) * 5 * minute;
    const points = values => values.map((pct, i) => ({ ...samples[0], account: accountId, at: at(i), week: pct, five: pct, plan: 'fixture' }));
    const use = (i, size = 1) => ({ ...rows[0], key: 'mixed' + i, at: at(i) - minute, model, input: 800 * size, output: 200 * size, tokens: 1000 * size, costUsd: .01 * size, account: { ...rows[0].account, id: accountId } });
    const entries = [{ model, effort: 'high', origins: ['observed'] }];
    for (const window of ['week', 'five']) {
      const history = points([0, 2, 4, 6, 26, 28]);
      const requests = [1, 2, 3, 4, 5].map(i => use(i));
      const capacity = cleanCapacity(kind, history, requests, [], window, now);
      const study = analyzeModelStudy({ kind, accountId, window }, history, requests, entries, now);
      assert.equal(study.selected.used, 28, '官方总消耗始终保持原值');
      assert.equal(study.totals.tokens, 5000, '混用可疑区间的本机 Token 仍在明细中');
      assert.equal(Math.round(capacity.current.tokens), 50_000, kind + ' ' + window + ' 同期异常上涨不拉低容量');
      assert.equal(Math.round(study.capacities[0].estimatedTokens), 50_000);
      assert.equal(study.budget.costUsd, .5);
      assert.equal(study.offMachine.points, 0, '不能把同期异常当作已确认的本机外用量');
      assert.equal(study.offMachine.suspectedPoints, 20);
      assert.equal(study.attribution.intervals.find(interval => interval.suspected).kind, 'uncertain');
      const otherEffort = requests.map((request, i) => i === 3 ? { ...request, effort: 'max' } : request);
      assert.equal(analyzeModelStudy({ kind, accountId, window }, history, otherEffort, entries, now).offMachine.suspectedPoints, 0, '不同等级不能作为可疑判断的对照');
      assert.equal(analyzeModelStudy({ kind, accountId, window }, history, requests, entries, now, [], true).offMachine.suspectedPoints, 0, '本机专用声明关闭同期异常过滤');

      const jitter = points([0, 2, 4, 3.7, 5, 7]), jitterRows = [use(1, 2), use(2, 2), use(4), use(5, 2)];
      const restored = cleanCapacity(kind, jitter, jitterRows, [], window, now);
      const jitterStudy = analyzeModelStudy({ kind, accountId, window }, jitter, jitterRows, entries, now);
      assert.equal(restored.history.points[0].cleanPoints, 7);
      assert.equal(Math.round(restored.current.tokens), 100_000);
      assert.equal(jitterStudy.capacities[0].quotaPoints, 7);

      const length = window === 'week' ? 7 * 86400000 : 5 * 3600000;
      const shift = (samples, cycles) => samples.map(s => ({
        ...s, at: s.at - cycles * length,
        [window + 'Reset']: new Date(Date.parse(s[window + 'Reset']) - cycles * length).toISOString(),
      }));
      const earlier = (cycles, size) => [1, 2, 3].map(i => {
        const request = use(i, size);
        return { ...request, key: request.key + ':' + cycles, at: request.at - cycles * length };
      });
      const base = points([0, 2, 4, 6]);
      const windows = [...shift(base, 2), ...shift(base, 1), ...base];
      const usage = [...earlier(2, 20), ...earlier(1, 1), ...earlier(0, 1.2)];
      const recent = cleanCapacity(kind, windows, usage, [], window, now);
      const recentStudy = analyzeModelStudy({ kind, accountId, window }, windows, usage, entries, now);
      assert.deepEqual(recent.history.points.map(point => Math.round(point.capacityTokens)), [1_000_000, 50_000, 60_000], '趋势保留独立窗口的观测值');
      assert.equal(recent.current.basis, 'recent');
      assert.ok(recent.current.tokens > 50_000 && recent.current.tokens < 60_000);
      assert.equal(Math.round(recentStudy.capacities[0].estimatedTokens), Math.round(recent.current.tokens));
      assert.ok(recentStudy.budget.costUsd > .5 && recentStudy.budget.costUsd < .6);
      const newEmpty = [...shift(base, 1), ...points([0])];
      assert.equal(cleanCapacity(kind, newEmpty, earlier(1, 1), [], window, now).current.tokens, 50_000, '同套餐的有效旧窗可用于新窗口初期');
      newEmpty.at(-1).plan = 'upgraded';
      assert.equal(cleanCapacity(kind, newEmpty, earlier(1, 1), [], window, now).current, undefined, '切换套餐后不借用上一套餐的容量');
      assert.equal(analyzeModelStudy({ kind, accountId, window }, newEmpty, earlier(1, 1), entries, now).budget.costUsd, null);
    }
  }
  console.log('PASS Claude, ChatGPT and Grok: shared estimates filter concurrent spikes, keep a high-water mark, use recent windows and respect plan boundaries');
}
const { calibrationContains, updateCalibration, readCalibrations, calibrationStatus, forgetCalibrations } = require('../build/core/quota-calibration');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'tokenpulse-calibration-'));
assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));
const oldDir=process.env.TOKENPULSE_DATA_DIR;process.env.TOKENPULSE_DATA_DIR=root;
try {
 fs.writeFileSync(path.join(root,'official-accounts.json'),JSON.stringify({version:2,active:{},accounts:[{id,kind:'claude',ref:'shared-test',email:'',label:'test',createdAt:now,lastSeenAt:now}]}));
 assert.throws(()=>updateCalibration({kind:'claude',accountId:id,action:'start'},now));
 let state=updateCalibration({kind:'claude',accountId:id,action:'start',confirmedLocalOnly:true,startAt:now-86400000},now);
 const sid=state.active.id;assert.equal(state.active.startAt,now,'客户端不能回填历史时间');assert.equal(state.active.endAt,now+60*minute);
 assert.equal(calibrationContains(state.active,id,now+5*minute,now+15*minute,now+20*minute),false,'前10分钟缓冲不能校准');
 assert.equal(calibrationContains(state.active,id,now+10*minute,now+15*minute,now+20*minute),true);
 assert.throws(()=>updateCalibration({kind:'claude',accountId:id,action:'start',confirmedLocalOnly:true},now+minute));
 assert.throws(()=>updateCalibration({kind:'grok',accountId:'grok:other',action:'discard',sessionId:sid},now+minute));
 state=updateCalibration({kind:'claude',accountId:id,action:'finish',sessionId:sid},now+20*minute);assert.equal(state.active,null);assert.equal(state.sessions[0].stoppedAt,now+20*minute);
 assert.equal(calibrationContains(state.sessions[0],id,now+20*minute,now+25*minute,now+30*minute),false);
 state=updateCalibration({kind:'claude',accountId:id,action:'discard',sessionId:sid},now+25*minute);assert.ok(state.sessions[0].discardedAt);
 assert.equal(calibrationContains(state.sessions[0],id,now+10*minute,now+15*minute,now+30*minute),false);
 updateCalibration({kind:'claude',accountId:id,action:'start',confirmedLocalOnly:true},now+30*minute);
 assert.equal(calibrationStatus('claude',id,now+91*minute).active,null,'60分钟自动结束，不无限期授权');
 assert.throws(()=>updateCalibration({kind:'claude',accountId:id,action:'start',confirmedLocalOnly:true,durationMinutes:9999},now+92*minute));
 const long=updateCalibration({kind:'claude',accountId:id,action:'start',confirmedLocalOnly:true,durationMinutes:240},now+92*minute);assert.equal(long.active.endAt-long.active.startAt,240*minute);
 forgetCalibrations(id);assert.equal(readCalibrations().length,0,'完全删除账号同时清理校准记录');
 // 本机以外的标注：新建 / 修改 / 删除 / 校验 / 完全删除账号时一起清掉
 assert.throws(()=>updateMark({kind:'claude',accountId:id,from:now,to:now-minute,model:'m'},now),/晚于/);
 assert.throws(()=>updateMark({kind:'claude',accountId:id,from:now-minute,to:now,model:''},now),/模型/);
 assert.throws(()=>updateMark({kind:'claude',accountId:id,from:now+86400000,to:now+86400000+minute,model:'m'},now),/还没发生/);
 let marks=updateMark({kind:'claude',accountId:id,from:now-30*minute,to:now-10*minute,model:'claude-opus-5',effort:'high',source:'chat',note:'网页'},now);
 assert.equal(marks.length,1);assert.equal(marks[0].effort,'high');
 marks=updateMark({kind:'claude',accountId:id,id:marks[0].id,from:now-40*minute,to:now-10*minute,model:'claude-opus-5',effort:'bogus'},now);
 assert.equal(marks.length,1);assert.equal(marks[0].from,now-40*minute);assert.equal(marks[0].effort,'unknown','不认识的等级按不确定存');
 assert.throws(()=>updateMark({kind:'claude',accountId:'claude:other',action:'delete',id:marks[0].id},now));
 updateMark({kind:'claude',accountId:id,from:now-5*minute,to:now,model:'claude-opus-5'},now);
 assert.equal(updateMark({kind:'claude',accountId:id,action:'delete',id:marks[0].id},now).length,1);
 // 0.3.13 剪辑：分割检测到的一段 → 两条待标注；分割一条标注 → 后一段复制模型；删除 / 恢复；越界报错
 forgetMarks(id);
 assert.throws(()=>updateMark({kind:'claude',accountId:id,action:'split',from:now-60*minute,to:now-30*minute,at:now-20*minute},now),/中间/);
 marks=updateMark({kind:'claude',accountId:id,action:'split',from:now-60*minute,to:now-30*minute,at:now-45*minute},now);
 assert.deepEqual(marks.map(m=>[m.from,m.to,m.model,m.effort,!!m.ignored]),[[now-60*minute,now-45*minute,'','unknown',false],[now-45*minute,now-30*minute,'','unknown',false]]);
 marks=updateMark({kind:'claude',accountId:id,id:marks[0].id,from:marks[0].from,to:marks[0].to,model:'claude-opus-5',effort:'high',source:'chat'},now);
 const labeled=marks.find(m=>m.model);
 marks=updateMark({kind:'claude',accountId:id,action:'split',id:labeled.id,at:now-50*minute},now);
 assert.equal(marks.length,3);assert.deepEqual(marks.filter(m=>m.model).map(m=>[m.from,m.to,m.effort]),[[now-60*minute,now-50*minute,'high'],[now-50*minute,now-45*minute,'high']],'分割标注：两段都带模型和等级');
 assert.throws(()=>updateMark({kind:'claude',accountId:id,action:'split',id:labeled.id,at:now-40*minute},now),/中间/);
 marks=updateMark({kind:'claude',accountId:id,action:'ignore',id:marks[2].id},now);assert.equal(marks[2].ignored,true);
 marks=updateMark({kind:'claude',accountId:id,action:'restore',id:marks[2].id},now);assert.equal(marks[2].ignored,undefined);
 marks=updateMark({kind:'claude',accountId:id,action:'ignore',from:now-25*minute,to:now-20*minute},now);assert.equal(marks.at(-1).ignored,true);assert.equal(marks.at(-1).model,'');
 assert.throws(()=>updateMark({kind:'claude',accountId:'claude:other',action:'ignore',id:marks[0].id},now),/找不到/);
 assert.throws(()=>updateMark({kind:'claude',accountId:id,action:'restore',id:'nope'},now),/找不到/);
 forgetMarks(id);assert.equal(readMarks().length,0);
 console.log('PASS calibration store (kept for old records) and off-machine marks: create, edit, validate, delete, purge; 0.3.13 split / ignore / restore, ignored excluded from off-machine and capacity, pending pieces, merge across quiet gaps');
} finally { if(oldDir===undefined)delete process.env.TOKENPULSE_DATA_DIR;else process.env.TOKENPULSE_DATA_DIR=oldDir;assert.ok(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(root).startsWith('tokenpulse-calibration-'));fs.rmSync(root,{recursive:true,force:true}); }

{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-shared-capacity-'));
  const env = {
    TOKENPULSE_DATA_DIR: path.join(dir, 'data'),
    HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'),
    CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex'), GROK_HOME: path.join(dir, 'grok'),
  };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  try {
    const { appendRequests } = require('../build/core/request-log');
    const { buildSnapshot } = require('../build/core/report');
    const model = 'claude-fable-5-1', account = 'claude:snapshot-fixture';
    const weekReset = new Date(now + 3 * 86400000).toISOString();
    const fiveReset = new Date(now + 3600000).toISOString();
    const at = i => now - (5 - i) * 5 * minute;
    const samples = [0, 2, 4, 6, 26, 28].map((pct, i) => ({
      at: at(i), account, plan: 'max', week: pct, weekReset, five: pct, fiveReset,
      models: [{ model: 'Fable', pct, reset: weekReset }],
    }));
    function request(i, name) {
      return { id: String(i), at: at(i) - minute, kind: 'claude-code', file: 'fixture.jsonl', model: name, effort: 'high',
        responseId: 'fixture-' + i, routedAccount: account, routedAccountBasis: 'response-id',
        input: 800, output: 200, cacheRead: 400, cacheWrite: 0, reasoning: 0, calls: 1, costUsd: .01 };
    }
    appendRequests([1, 2, 3, 4, 5].map(i => request(i, model)).concat({ ...request(6, 'claude-sonnet-5'), at: now }));
    fs.writeFileSync(path.join(env.TOKENPULSE_DATA_DIR, 'quota-history.json'), JSON.stringify({ version: 1, accounts: { claude: samples } }));
    const report = buildSnapshot(now).accounts.find(report => report.accountId === account);
    assert.equal(report.week.used, 28);
    assert.equal(report.week.capacity.tokens, 62_500, '账号窗口还包含同区间的 Sonnet 请求');
    assert.equal(report.five.capacity.tokens, 62_500);
    assert.equal(report.capacityHistory.week.points[0].suspectedPoints, 20);
    assert.equal(report.modelWeeks[0].window.capacity.tokens, 50_000);
    console.log('PASS snapshot applies the shared estimator to subscription and Claude Fable model-specific quota cards');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    assert.equal(path.dirname(dir), os.tmpdir());
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// 稳态 Token 折算：美元底池不变、仅单窗口缓存命中率骤降（单位成本 4×）时，Token 容量保持稳态而不腰斩；离群异常费用窗口不污染稳态单价
{
  const FIVE_MS = 5 * 3600000;
  for (const [kind, model] of [['claude', 'claude-sonnet-5'], ['chatgpt', 'gpt-5.5'], ['grok', 'grok-4.6']]) {
    const accountId = kind + ':steady-cache';
    const mkCycle = (cyclesAgo, tokensPerReq, costPerReq, pctStep = 5) => {
      const end = now - cyclesAgo * FIVE_MS;
      const reset = new Date(end + 3600000).toISOString();
      const s = [0, pctStep, pctStep * 2].map((pct, i) => ({
        account: accountId,
        plan: 'plus',
        at: end - (2 - i) * 5 * minute,
        five: pct,
        fiveReset: reset,
        week: pct,
        weekReset: new Date(now + 4 * 86400000).toISOString(),
      }));
      const r = [1, 2].map(i => ({
        ...rows[0],
        key: `${kind}-sc-${cyclesAgo}-${i}`,
        at: end - (2 - i) * 5 * minute - minute,
        model,
        input: Math.round(tokensPerReq * 0.9),
        output: Math.round(tokensPerReq * 0.1),
        tokens: tokensPerReq,
        costUsd: costPerReq,
        account: { ...rows[0].account, id: accountId },
      }));
      return { s, r };
    };
    // 前 1 个异常高费用离群窗口（$150/窗，$3.75/M）+ 4 个常规高缓存窗口（$10/窗，$0.25/M -> 40M/窗）+ 最新 1 个低缓存窗口（$10/窗，$1.00/M -> 原始 10M/窗）
    const parts = [
      mkCycle(5, 2_000_000, 7.5),   // 10% -> $150 离群窗
      mkCycle(4, 2_000_000, 0.5),   // 10% -> $10 / 40M ($0.25/M)
      mkCycle(3, 2_000_000, 0.5),   // 10% -> $10 / 40M ($0.25/M)
      mkCycle(2, 2_000_000, 0.5),   // 10% -> $10 / 40M ($0.25/M)
      mkCycle(1, 2_000_000, 0.5),   // 10% -> $10 / 40M ($0.25/M)
      mkCycle(0, 500_000, 0.5),     // 10% -> $10 / 10M ($1.00/M 低缓存)
    ];
    const cap = cleanCapacity(kind, parts.flatMap(p => p.s), parts.flatMap(p => p.r), [], 'five', now);
    assert.ok(Math.abs(cap.current.costUsd - 10) < 0.5, `${kind} 美元底池稳在 ~$10（实际 $${cap.current.costUsd}）`);
    assert.equal(Math.round(cap.history.points.at(-1).capacityTokens), 10_000_000, `${kind} 趋势仍保留单窗口原始观测值 10M`);
    assert.ok(cap.current.tokens >= 35_000_000 && cap.current.tokens <= 45_000_000, `${kind} 低缓存单窗不再把稳态 Token 容量拉垮到 10M–20M（实际 ${Math.round(cap.current.tokens)}）`);
  }
  console.log('PASS Claude, ChatGPT and Grok: steady dollar-to-token conversion resists single-window cache-rate dips and cost outliers');
}
