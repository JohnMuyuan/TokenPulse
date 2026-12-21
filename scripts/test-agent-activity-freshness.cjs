/** Synthetic activity scans: held-open/stale file timestamps, resumed sessions, and subagents. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const zlib = require('node:zlib');
const { ActivityScanner, liveStatus, STALE_MS, WAITING_MS } = require('../build/core/agent-activity.js');
const { petMode } = require('../build/core/desk-pet-model.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tokenpulse-activity-freshness-'));
const T = Date.now(), old = T - 3 * 3600_000;
const iso = at => new Date(at).toISOString();
const checks = [];
const check = (name, run) => checks.push([name, run]);
const rootsFor = name => ({ claude: path.join(root, name, 'claude'), codex: path.join(root, name, 'codex'), codexIndex: path.join(root, name, 'index.jsonl'), grok: path.join(root, name, 'grok'), deepseek: path.join(root, name, 'deepseek'), pi: path.join(root, name, 'pi') });
function events(kind, id, at, { done = false, parent } = {}) {
  if (kind === 'codex') return [
    { type: 'session_meta', payload: { id, cwd: '/synthetic', model_provider: 'synthetic-thirdparty', ...(parent ? { parent_thread_id: parent } : {}) } },
    { type: 'event_msg', timestamp: iso(at - 1000), payload: { type: 'task_started' } },
    done ? { type: 'event_msg', timestamp: iso(at), payload: { type: 'task_complete' } } : { type: 'response_item', timestamp: iso(at), payload: { type: 'function_call', call_id: 'call', name: 'exec_command', arguments: '{}' } }
  ];
  if (kind === 'claude') return [
    { type: 'user', timestamp: iso(at - 1000), sessionId: id, cwd: '/synthetic', isSidechain: !!parent, message: { content: 'synthetic task' } },
    { type: 'assistant', timestamp: iso(at), isSidechain: !!parent, message: { stop_reason: done ? 'end_turn' : 'tool_use', content: done ? [{ type: 'text', text: 'done' }] : [{ type: 'tool_use', id: 'call', name: 'Read', input: {} }] } }
  ];
  if (kind === 'grok') return [
    { timestamp: (at - 1000) / 1000, params: { update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'synthetic task' } } } },
    { timestamp: at / 1000, params: { update: done ? { sessionUpdate: 'turn_completed', stop_reason: 'end_turn' } : { sessionUpdate: 'tool_call', toolCallId: 'call', title: 'read_file' } } }
  ];
  if (kind === 'deepseek') return [
    { type: 'session', id, cwd: '/synthetic', ...(parent ? { origin: 'subagent', delegationDepth: 1, parentSession: parent } : {}) },
    { type: 'turn/start', time: at - 1000, data: {} },
    done ? { type: 'turn/end', time: at, data: { reason: { kind: 'completed' } } } : { type: 'tool/call', time: at, data: { callId: 'call', name: 'read_file' } }
  ];
  return [
    { type: 'session', id, cwd: '/synthetic' },
    { type: 'message', timestamp: iso(at - 1000), message: { role: 'user', content: 'synthetic task' } },
    { type: 'message', timestamp: iso(at), message: { role: 'assistant', provider: 'synthetic-thirdparty', stopReason: done ? 'stop' : 'toolUse', content: done ? [{ type: 'text', text: 'done' }] : [{ type: 'toolCall', id: 'call', name: 'read' }] } }
  ];
}
function fileFor(roots, kind, id, day = new Date(T), parent) {
  if (kind === 'codex') return path.join(roots.codex, String(day.getFullYear()), String(day.getMonth()+1).padStart(2,'0'), String(day.getDate()).padStart(2,'0'), id+'.jsonl');
  if (kind === 'claude') return parent ? path.join(roots.claude, 'project', parent, 'subagents', id+'.jsonl') : path.join(roots.claude, 'project', id+'.jsonl');
  if (kind === 'grok') return path.join(roots.grok, 'project', id, 'updates.jsonl');
  if (kind === 'deepseek') return path.join(roots.deepseek, 'project', 'session-'+id, 'session.v4.jsonl.zstd');
  return path.join(roots.pi, 'project', id+'.jsonl');
}
function write(file, kind, rows, mtime = old) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const data = Buffer.from(rows.map(row => JSON.stringify(row)).join('\n')+'\n');
  fs.writeFileSync(file, kind === 'deepseek' ? zlib.zstdCompressSync(data) : data);
  fs.utimesSync(file, new Date(mtime), new Date(mtime));
}
for (const kind of ['codex','claude','grok','deepseek','pi']) {
  check(kind + ' recent event remains active despite stale mtime on first scan', async () => {
    const roots = rootsFor('fresh-'+kind), id = 'fresh-'+kind;
    write(fileFor(roots,kind,id),kind,events(kind,id,T));
    const scanner = new ActivityScanner(roots, () => T);
    const result = await scanner.scan();
    assert.equal(result.running.find(t=>t.id===id)?.status,'tool');
    assert.equal(petMode(result, 3600),'work');
    assert.equal(result.running[0].updatedAt,T);
  });
  check(kind + ' stale or finished logs are not revived by a recent ctime', async () => {
    const roots = rootsFor('stale-'+kind);
    write(fileFor(roots,kind,'stale'),kind,events(kind,'stale',old));
    write(fileFor(roots,kind,'finished'),kind,events(kind,'finished',T,{done:true}));
    const result = await new ActivityScanner(roots,()=>T).scan();
    assert.equal(result.running.length,0);
    assert.equal(result.recent.filter(t=>t.id==='finished').length,1);
  });
  check(kind + ' observed file growth refreshes activity even if event timestamps and mtime lag', async () => {
    const roots = rootsFor('growth-'+kind), id='growing', file=fileFor(roots,kind,id);
    const content=events(kind,id,T);
    write(file,kind,content,T);
    let now=T;const scanner=new ActivityScanner(roots,()=>now);
    assert.equal((await scanner.scan()).running.length,1);
    now += WAITING_MS+1000;
    const tail=structuredClone(content.at(-1));
    if(tail.payload)tail.payload.call_id='another-longer-call';
    else if(tail.params)tail.params.update.toolCallId='another-longer-call';
    else if(tail.data)tail.data.callId='another-longer-call';
    else if(tail.message)tail.message.content[0].id='another-longer-call';
    write(file,kind,[...content,tail],T);
    assert.equal((await scanner.scan()).running[0]?.status,'tool');
    now += STALE_MS+1;
    assert.equal((await scanner.scan()).running.length,0,'unchanged files must still expire');
  });
}
check('Codex can resume a session whose directory date is more than 30 days old', async () => {
  const roots=rootsFor('old-codex');
  write(fileFor(roots,'codex','resumed',new Date(T-90*86400_000)),'codex',events('codex','resumed',T),T);
  assert.equal((await new ActivityScanner(roots,()=>T).scan()).running[0]?.id,'resumed');
});
for(const kind of ['codex','claude','grok','deepseek']) {
  check(kind+' active child with old mtime keeps its completed parent working',async()=>{
    const roots=rootsFor('child-'+kind), parent='parent',child='child';
    write(fileFor(roots,kind,parent),kind,events(kind,parent,T-1000,{done:true}),T);
    const childFile=fileFor(roots,kind,child,new Date(T),parent);
    write(childFile,kind,events(kind,child,T,{parent}));
    if(kind==='grok')fs.writeFileSync(path.join(path.dirname(childFile),'summary.json'),JSON.stringify({session_kind:'subagent',parent_session_id:parent}));
    const result=await new ActivityScanner(roots,()=>T).scan();
    assert.equal(result.running.length,1);
    assert.equal(result.running[0].id,parent);
    assert.equal(result.running[0].subagents,1);
    assert.equal(result.running[0].children[0].updatedAt,T);
  });
}
check('Grok fresh permission events keep an old updates file active',async()=>{
  const roots=rootsFor('grok-permission'), file=fileFor(roots,'grok','waiting');
  write(file,'grok',events('grok','waiting',old));
  write(path.join(path.dirname(file),'events.jsonl'),'grok',[{type:'permission_requested',timestamp:T/1000,tool_name:'bash'}]);
  const result=await new ActivityScanner(roots,()=>T).scan();
  assert.equal(result.running[0]?.status,'waiting');
  assert.equal(result.running[0].updatedAt,T);
});
check('future event timestamps cannot keep an abandoned task alive indefinitely',()=>{
  assert.equal(liveStatus({status:'tool',since:old,at:T+86400_000},old,T),null);
});
check('watchSpecs avoids recursive Antigravity watching including brain/',()=>{
  const agy=path.join(root,'agy-watch'), agyCli=path.join(root,'agy-cli-watch');
  const roots={...rootsFor('watch-specs'),antigravity:agy,antigravityCli:agyCli};
  const scanner=new ActivityScanner(roots,()=>T);
  const specs=scanner.watchSpecs();
  const find=(dir)=>specs.find((s)=>s.dir===dir);
  assert.equal(find(agy)?.recursive,false,'Antigravity 根目录应仅监听顶层');
  assert.equal(find(path.join(agy,'conversations'))?.recursive,false,'conversations 目录应仅监听顶层');
  assert.equal(find(path.join(agy,'brain'))?.recursive,false,'brain 目录仅监听顶层目录增删，活跃会话由 desk-pet 定点非递归监听');
  assert.equal(find(agyCli)?.recursive,false,'Antigravity CLI 根目录应仅监听顶层');
  assert.equal(find(path.join(agyCli,'conversations'))?.recursive,false);
  assert.equal(find(path.join(agyCli,'brain'))?.recursive,false);
  assert.deepEqual(scanner.antigravityRoots(),[agy,agyCli]);
});
check('Claude active subagent keeps a parent older than 2h visible as running',async()=>{
  const roots=rootsFor('claude-old-parent'), parent='old-parent', child='active-sub';
  write(fileFor(roots,'claude',parent),'claude',events('claude',parent,old,{done:true}),old);
  write(fileFor(roots,'claude',child,new Date(T),parent),'claude',events('claude',child,T,{parent}),T);
  const res=await new ActivityScanner(roots,()=>T).scan();
  assert.equal(res.running.length,1);
  assert.equal(res.running[0].id,parent);
  assert.equal(res.running[0].subagents,1);
});
check('Codex and DeepSeek 3-level nested subagents (root -> mid -> leaf) attribute to root',async()=>{
  for(const kind of ['codex','deepseek']){
    const roots=rootsFor('deep-'+kind), p='root-'+kind, mid='mid-'+kind, leaf='leaf-'+kind;
    write(fileFor(roots,kind,p),kind,events(kind,p,T-2000,{done:true}),T-2000);
    write(fileFor(roots,kind,mid),kind,events(kind,mid,T-1000,{done:true,parent:p}),T-1000);
    write(fileFor(roots,kind,leaf),kind,events(kind,leaf,T,{parent:mid}),T);
    const res=await new ActivityScanner(roots,()=>T).scan();
    assert.equal(res.running.length,1,kind+' root should be running');
    assert.equal(res.running[0].id,p,kind+' grandchild should bubble up to root');
    assert.equal(res.running[0].subagents,1);
    assert.equal(res.running[0].children?.[0]?.id,leaf);
  }
});
check('Codex active subagent whose parent is older than 2h still shows as running via orphan fallback',async()=>{
  const roots=rootsFor('codex-old-parent'), parent='ancient-parent', child='live-child';
  write(fileFor(roots,'codex',parent),'codex',events('codex',parent,old,{done:true}),old);
  write(fileFor(roots,'codex',child),'codex',events('codex',child,T,{parent}),T);
  const res=await new ActivityScanner(roots,()=>T).scan();
  assert.equal(res.running.length,1);
  assert.equal(res.running[0].id,parent);
  assert.equal(res.running[0].subagents,1);
  assert.equal(res.running[0].children?.[0]?.id,child);
});
check('long-running Claude subagent revives immediately on new write after >10m silence without poke',async()=>{
  const roots=rootsFor('claude-revive'), parent='p-rev', child='c-rev';
  write(fileFor(roots,'claude',parent),'claude',events('claude',parent,T-1000,{done:true}),T-1000);
  const subFile=fileFor(roots,'claude',child,new Date(T),parent);
  write(subFile,'claude',events('claude',child,T,{parent}),T);
  let now=T;
  const scanner=new ActivityScanner(roots,()=>now);
  assert.equal((await scanner.scan()).running.length,1);
  now += STALE_MS + 60_000;
  assert.equal((await scanner.scan()).running.length,0,'silent subagent expires after STALE_MS');
  write(subFile,'claude',events('claude',child,now,{parent}),now);
  const revived=await scanner.scan();
  assert.equal(revived.running.length,1,'new subagent write revives immediately without poke');
  assert.equal(revived.running[0].subagents,1);
});
(async()=>{
  let failed=0;
  try{for(const [name,run] of checks){try{await run();console.log('PASS '+name);}catch(e){failed++;console.error('FAIL '+name+': '+e.message);}}}
  finally{assert(path.resolve(root).startsWith(path.resolve(os.tmpdir())+path.sep));fs.rmSync(root,{recursive:true,force:true});}
  console.log((checks.length-failed)+'/'+checks.length+' activity freshness checks passed');process.exitCode=failed?1:0;
})().catch(e=>{console.error(e);process.exitCode=1;});
