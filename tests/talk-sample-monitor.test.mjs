import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveMonitor} from '../protocol/monitor.mjs';

const start=Date.parse('2026-12-30T00:00:00Z');
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const operation=(n=1,to='private-room')=>({type:26,revision:n+1,message:{id:'private-'+n,from:'private-sender',to,text:'private-body',createdTime:start}});
const receipt=(sequence=1,storeMs=0)=>({sequence,storeMs,storedAt:Date.now()});

function fixture(t,{operations=[operation()],full,decode=raw=>raw,capture=()=>receipt(),checkpoint=()=>{},report}={}){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start});
  let monotonic=0;
  t.mock.method(performance,'now',()=>monotonic);
  const advance=ms=>{monotonic+=ms;t.mock.timers.tick(ms);};
  const tick=async ms=>{advance(ms);await flush();};
  const batches=[],states=[],writes=[],timings=[],revisions=[],order=[];
  const driver={storage:{get:async()=>({revision:1}),set:(key,value)=>{
    writes.push([key,value.revision]);if(key==='monitor.talk')return checkpoint();
  }},client:{profile:{mid:'self'},talk:{sync:({revision})=>{
    revisions.push(revision);return {operationResponse:{operations},fullSyncResponse:full};
  }}},decryptMessage:decode};
  const monitor=new LiveMonitor(driver,(_event,state)=>{states.push(state);order.push(state.status);},(chat,message,timing)=>{
    timings.push(timing);return capture(chat,message,timing);
  },{random:()=>0,onTalkProgress:v=>{if(v.round)order.push(v.round.outcome);},onTalkSamples:rows=>{
    order.push('samples');batches.push(rows);return report?.();
  }});
  t.after(async()=>{monitor.stop();await monitor.done();});
  monitor.update([{id:'private-room',kind:'group'}]);
  return {advance,tick,batches,states,writes,timings,revisions,order,monitor,driver};
}

test('同輪共用輪詢時間，逐則扣掉寫入耗時，等游標 ACK 與既有成功通知後才回報',async t=>{
  const poll=Promise.withResolvers(),decode=Promise.withResolvers(),archive=Promise.withResolvers(),ack=Promise.withResolvers();
  const f=fixture(t,{decode:raw=>raw.id==='private-1'?decode.promise:raw,
    capture:(_chat,m)=>m.id==='private-1'?archive.promise:receipt(9,1),checkpoint:()=>ack.promise});
  f.driver.client.talk.sync=()=>poll.promise;
  await f.tick(1000);await f.tick(65000);
  poll.resolve({operationResponse:{operations:[operation(),operation(2)]}});await flush();
  await f.tick(31);decode.resolve(operation().message);await flush();
  await f.tick(20);const waitingCapture=[f.writes.length,f.batches.length];
  archive.resolve({...receipt(7,13),storedAt:start+66049,sender:'private',body:'private'});await flush();
  await f.tick(17);const waitingCheckpoint=[...f.writes,f.batches.length,f.states.at(-1).lastSuccessAt];
  ack.resolve();await flush();
  assert.deepEqual(waitingCapture,[0,0]);assert.deepEqual(waitingCheckpoint,[['monitor.talk',3],0,null]);
  assert.deepEqual(f.timings[0],{pollStartedAt:start+1000,receivedAt:start+66000,decryptStartedAt:start+66000,decryptMs:31});
  const common={pollStartedAt:start+1000,receivedAt:start+66000,checkpointMs:17,ackedAt:start+66068};
  assert.deepEqual(f.batches,[[
    {...common,sequence:7,decryptStartedAt:start+66000,decryptMs:31,ipcMs:7,storeMs:13,storedAt:start+66049},
    {...common,sequence:9,decryptStartedAt:start+66051,decryptMs:0,ipcMs:0,storeMs:1,storedAt:start+66051}
  ]]);
  assert.deepEqual(f.order,['polling','success','running','samples']);
});

test('牆鐘回撥不會扭曲解密、IPC 或游標的單調耗時',async t=>{
  const f=fixture(t,{decode:raw=>{f.advance(9);t.mock.timers.setTime(start+500);return raw;},
    capture:()=>{f.advance(12);t.mock.timers.setTime(start+300);return receipt(3,8);},
    checkpoint:()=>{f.advance(4);t.mock.timers.setTime(start+100);}});
  await f.tick(1000);
  assert.deepEqual(f.batches,[[{sequence:3,pollStartedAt:start+1000,receivedAt:start+1000,decryptStartedAt:start+1000,
    decryptMs:9,ipcMs:4,storeMs:8,storedAt:start+300,checkpointMs:4,ackedAt:start+100}]]);
});

test('只採樣有效且不重複的新寫入收據，未指定房間與非訊息事件不觸發封存',async t=>{
  const receipts=[undefined,null,{},receipt(0),receipt(-1),receipt(1.5),receipt('5'),receipt(6,-1),receipt(7,1.2),
    {...receipt(8),storedAt:Infinity},{get sequence(){throw Error('private');}},receipt(9),receipt(9)];
  const f=fixture(t,{operations:[operation(10,'elsewhere'),{...operation(),type:1},...receipts.map((_,i)=>operation(i+11))],
    capture:()=>receipts.shift()});
  await f.tick(1000);
  assert.equal(f.timings.length,13);assert.equal(f.states.at(-1).status,'running');
  assert.deepEqual(f.batches.map(batch=>batch.map(r=>r.sequence)),[[9]]);
});

for(const failure of ['capture','checkpoint'])test(failure+' 失敗丟棄整批，重播已存訊息不補造時間',async t=>{
  let first=true;
  const fail=()=>{first=false;throw Error('private');};
  const f=fixture(t,{operations:[operation(),operation(2)],capture:(_chat,m)=>{
    if(first&&failure==='capture'&&m.id==='private-2')fail();
    if(first)return receipt(m.id==='private-1'?1:2);
    if(failure==='capture'&&m.id==='private-2')return receipt(2);
  },checkpoint:()=>{if(first)fail();}});
  await f.tick(1000);assert.equal(f.states.at(-1).status,'retrying');
  assert.equal(f.writes.length,failure==='capture'?0:1);assert.deepEqual(f.batches,[]);
  await f.tick(2000);assert.deepEqual(f.revisions,[1,1]);assert.equal(f.states.at(-1).status,'running');
  assert.deepEqual(f.batches.flat().map(r=>r.sequence),failure==='capture'?[2]:[]);
});

for(const mode of ['stop','revoke','reselect','full'])test(mode+' 即使收到游標 ACK 也不送出樣本',async t=>{
  const ack=Promise.withResolvers(),f=fixture(t,{full:mode==='full'?{nextRevision:2}:undefined,checkpoint:()=>ack.promise});
  await f.tick(1000);
  if(mode==='stop')f.monitor.stop();
  if(mode==='revoke'||mode==='reselect')f.monitor.update([]);
  if(mode==='reselect')f.monitor.update([{id:'private-room',kind:'group'}]);
  ack.resolve();await flush();
  assert.deepEqual(f.writes.at(-1),['monitor.talk',2]);assert.deepEqual(f.batches,[]);
});

test('自動探索重送同一份指定範圍時，仍保留當輪診斷',async t=>{
  const f=fixture(t,{checkpoint:()=>f.monitor.update([{id:'private-room',kind:'group',name:'changed'}])});
  await f.tick(1000);assert.deepEqual(f.batches.flat().map(r=>r.sequence),[1]);
});

test('單輪最多保留一百筆診斷，回報同步及非同步失敗都不影響後續收訊',async t=>{
  let sequence=0,reports=0;
  const f=fixture(t,{operations:Array.from({length:101},(_,i)=>operation(i+1)),capture:()=>receipt(++sequence),
    report:()=>{if(++reports===1)throw Error('private');return Promise.reject(Error('private'));}});
  await f.tick(1000);await f.tick(250);await f.tick(250);
  assert.equal(sequence,303);assert.deepEqual(f.batches.map(b=>b.length),[100,100,100]);
  assert.deepEqual(f.revisions,[1,102,102]);assert.equal(f.states.filter(s=>s.status==='running').length,3);
  assert.ok(!f.states.some(s=>s.status==='retrying'));
});
