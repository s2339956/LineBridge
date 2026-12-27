import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveMonitor} from '../protocol/monitor.mjs';

const empty={operationResponse:{operations:[]}};
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function fixture(t,latest,interval=15000){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-10-13T00:00:00Z')});
  t.mock.method(performance,'now',()=>Date.now());
  const pending=Promise.withResolvers(),gate=Promise.withResolvers(),states=[],calls=[],writes=[],signals=[],progress=[];
  const driver={storage:{get:async()=>({revision:5n}),set:async(key,value)=>writes.push([key,value.revision])},
    monitorRequest:(signal,operation)=>{signals.push(signal);return operation();},decryptMessage:async raw=>raw,
    client:{profile:{mid:'self'},request:{request:async(...args)=>{calls.push(args[1]);return latest();}},
      talk:{sync:()=>states.length===1?empty:pending.promise}}};
  const monitor=new LiveMonitor(driver,(_event,state)=>states.push(state),()=>gate.promise,{refreshIntervalMs:interval,onTalkProgress:v=>progress.push(v)});
  t.after(async()=>{monitor.stop();pending.resolve(empty);gate.resolve();await monitor.done();});
  monitor.update([{id:'room',kind:'group'}]);
  const tick=async ms=>{t.mock.timers.tick(ms);await flush();};
  await tick(1000);await tick(250);
  const attempt=states.at(-1).lastAttemptAt;
  return {monitor,pending,gate,states,calls,writes,signals,progress,tick,attempt,probe:()=>monitor.probeTalk(attempt)};
}

test('手動探查以既有健康門檻為界，不能製造成功、推進游標或觸發第二條長輪詢',async t=>{
  const lookup=Promise.withResolvers(),f=await fixture(t,()=>lookup.promise);
  const before=structuredClone(f.states);
  await f.tick(74750);assert.equal(await f.probe(),null);assert.deepEqual(f.calls,[]);
  await f.tick(1);assert.equal(await f.monitor.probeTalk('stale-view'),null);
  assert.deepEqual(f.calls,[]);const pending=f.probe();assert.equal(await f.probe(),null);
  await f.tick(37);lookup.resolve(6n);
  assert.deepEqual(await pending,{outcome:'ahead',durationMs:37});
  assert.equal(await f.probe(),null);assert.deepEqual(f.calls,['getLastOpRevision']);
  assert.deepEqual(f.states,before);assert.deepEqual(f.writes,[['monitor.talk',5n]]);assert.equal(f.signals[1].aborted,false);
  f.pending.resolve({operationResponse:{operations:[{type:26,revision:6n,message:{id:'6',from:'sender',to:'room'}}]}});await flush();
  assert.equal(await f.probe(),null);assert.deepEqual(f.states,before);
  f.gate.resolve();await flush();
  assert.deepEqual(f.writes,[['monitor.talk',5n],['monitor.talk',6n]]);
  assert.equal(f.states.at(-1).status,'running');
  assert.deepEqual(f.progress.at(-1).round.probe,{outcome:'ahead',durationMs:37});
});

for(const [label,revision] of [['unchanged',5],['behind',4n],['unavailable',-1]])test('探查只回傳有界的進度分類 '+label,async t=>{
  const f=await fixture(t,()=>revision,3000);
  await f.tick(63001);assert.deepEqual(await f.probe(),{outcome:label,durationMs:0});assert.equal(f.writes.length,1);
});

test('探查五秒逾時只取消探查本身，忽略不理會取消的晚到結果',async t=>{
  const lookup=Promise.withResolvers(),f=await fixture(t,()=>lookup.promise);
  await f.tick(75001);const pending=f.probe();await f.tick(5000);
  assert.deepEqual(await pending,{outcome:'timeout',durationMs:5000});
  assert.equal(f.signals[2].aborted,true);assert.equal(f.signals[1].aborted,false);
  lookup.resolve(9);await flush();assert.equal(await f.probe(),null);
  assert.equal(f.states.at(-1).status,'polling');assert.equal(f.writes.length,1);
});

for(const reason of ['stop','response','revoked'])test('探查等待中遇到 '+reason+' 立即棄用，晚到結果不可改變狀態',async t=>{
  const lookup=Promise.withResolvers(),f=await fixture(t,()=>lookup.promise);
  await f.tick(75001);const pending=f.probe();
  if(reason==='stop')f.monitor.stop();else if(reason==='response')f.pending.resolve(empty);else f.monitor.update([]);
  await flush();assert.equal(await pending,null);assert.equal(f.signals[2].aborted,true);
  lookup.resolve(6n);await flush();assert.equal(f.writes.length,reason==='response'?2:1);
  assert.ok(!JSON.stringify(f.progress).includes('ahead'));
});

test('已超過長輪詢期限時不再啟動探查',async t=>{
  const f=await fixture(t,()=>6n);await f.tick(180000);
  assert.equal(await f.probe(),null);assert.deepEqual(f.calls,[]);
});
