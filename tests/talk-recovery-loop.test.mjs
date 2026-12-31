import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveMonitor} from '../protocol/monitor.mjs';

const START=Date.parse('2026-12-31T00:00:00Z');
const flush=async()=>{for(let i=0;i<10;i++)await new Promise(resolve=>setImmediate(resolve));};

function clock(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:START});
  t.mock.method(performance,'now',()=>Date.now()-START);
  return async ms=>{t.mock.timers.tick(ms);await flush();};
}

test('active ahead 只中斷當輪 sync，舊請求落定後才從已持久游標重拉',async t=>{
  const tick=clock(t),polls=[],rounds=[],writes=[];
  const driver={
    monitorRequest(signal,operation){return operation(signal);},
    storage:{get:async()=>({revision:5n}),set:async(_key,value)=>writes.push(value.revision)},
    client:{profile:{mid:'self'},request:{request:async()=>7n},talk:{sync({revision}){
      const poll={...Promise.withResolvers(),revision,signal:driver.signal};polls.push(poll);return poll.promise;
    }}},
  };
  driver.monitorRequest=(signal,operation)=>{driver.signal=signal;return operation();};
  const monitor=new LiveMonitor(driver,()=>{},()=>assert.fail('不應封存訊息'),{
    recoveryMode:'active',onTalkProgress:value=>{if(value.round)rounds.push(value.round);},
  });
  t.after(async()=>{monitor.stop();for(const poll of polls)poll.resolve({operationResponse:{operations:[]}});await monitor.done();});
  monitor.update([{id:'room',kind:'group'}]);await tick(1000);

  await tick(30000);await tick(150);
  assert.equal(polls[0].signal.aborted,true);assert.equal(polls.length,1);
  await tick(2000);assert.equal(polls.length,1,'底層未落定前不得平行重拉');
  polls[0].reject(polls[0].signal.reason);await tick(0);

  assert.equal(polls.length,2);assert.deepEqual(polls.map(p=>p.revision),[5n,5n]);assert.deepEqual(writes,[]);
  assert.deepEqual(rounds.map(({outcome,durable,recoveryReason})=>({outcome,durable,recoveryReason})),[
    {outcome:'interrupted',durable:false,recoveryReason:'progress_ahead'},
  ]);
});

test('跨輪舊訊息只附加同一指定範圍的前輪證據，且不保存游標內容',async t=>{
  const tick=clock(t),responses=[
    {operationResponse:{operations:[]}},
    {operationResponse:{operations:[{type:26,revision:6n,message:{id:'m6',from:'peer',to:'room',createdTime:START+500}}]}},
  ],timings=[],samples=[],writes=[];
  const pending=Promise.withResolvers();
  const driver={
    storage:{get:async()=>({revision:5n}),set:async(_key,value)=>writes.push(value.revision)},
    client:{profile:{mid:'self'},request:{request:async()=>5n},talk:{sync:async()=>responses.shift()??pending.promise}},
    decryptMessage:async raw=>raw,
  };
  const monitor=new LiveMonitor(driver,()=>{},async(_chat,_message,timing)=>{
    timings.push(timing);return {sequence:1,storeMs:0,storedAt:Date.now()};
  },{recoveryMode:'off',onTalkSamples:rows=>samples.push(...rows)});
  t.after(async()=>{monitor.stop();pending.resolve({operationResponse:{operations:[]}});await monitor.done();});
  monitor.update([{id:'room',kind:'group'}]);await tick(1000);await tick(250);await flush();

  const recovery={previousPollStartedAt:START+1000,previousPollEndedAt:START+1000,
    previousPollOutcome:'success',revisionAdvancedAt:null,retryWaitMs:0,recoveryReason:'normal'};
  assert.deepEqual(timings[0].recovery,recovery);assert.deepEqual(samples[0].recovery,recovery);
  assert.deepEqual(writes,[5n,6n]);assert.equal('revision' in recovery,false);
});

test('指定範圍異動會作廢跨輪證據，相同清單更新則保留',async t=>{
  const tick=clock(t),responses=[
    {operationResponse:{operations:[]}},
    {operationResponse:{operations:[{type:26,revision:6n,message:{id:'m6',from:'peer',to:'room',createdTime:START+500}}]}},
  ],timings=[];
  const pending=Promise.withResolvers(),driver={
    storage:{get:async()=>({revision:5n}),set:async()=>{}},
    client:{profile:{mid:'self'},request:{request:async()=>5n},talk:{sync:async()=>responses.shift()??pending.promise}},
    decryptMessage:async raw=>raw,
  };
  const monitor=new LiveMonitor(driver,()=>{},async(_chat,_message,timing)=>timings.push(timing),{recoveryMode:'off'});
  t.after(async()=>{monitor.stop();pending.resolve({operationResponse:{operations:[]}});await monitor.done();});
  monitor.update([{id:'room',kind:'group'}]);await tick(1000);
  monitor.update([{id:'room',kind:'group'}]);monitor.update([{id:'other',kind:'group'}]);monitor.update([{id:'room',kind:'group'}]);
  await tick(250);await flush();

  assert.equal(timings.length,1);assert.equal(timings[0].recovery,undefined);
});
