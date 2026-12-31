import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveMonitor} from '../protocol/monitor.mjs';
import {SQUARE_ACCOUNT_KEY} from '../protocol/square-sync.mjs';

const chat={id:'group',kind:'group'},square={id:'square',kind:'openchat'};
const response=()=>({operationResponse:{operations:[{type:26,revision:6n,message:{id:'6',from:'peer',to:chat.id,createdTime:Date.now()}}]}});
const flush=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture(t,{openchat=false,hold=false}={}){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-25T00:00:00Z')});
  t.mock.method(performance,'now',()=>Date.now());
  const tick=async ms=>{t.mock.timers.tick(ms);await flush();};
  const polls=[],probes=[],writes=[],captured=[],rounds=[],decrypt=Promise.withResolvers(),capture=Promise.withResolvers(),feed=Promise.withResolvers();
  let signal;
  // 故意讓上游忽略取消，分開控制「收到取消」與「請求落定」兩個時點。
  const driver={
    monitorRequest(control,operation){signal=control;return operation();},
    storage:{get:async key=>key==='monitor.talk'?{revision:5n}:undefined,set:async(key,value)=>writes.push([key,value])},
    client:{profile:{mid:'self'},
      request:{request(){const probe={...Promise.withResolvers(),signal};probes.push(probe);return probe.promise;}},
      talk:{sync({revision}){const poll={...Promise.withResolvers(),signal,revision};polls.push(poll);return poll.promise;}},
      square:{fetchMyEvents(){feed.signal=signal;return feed.promise;},fetchSquareChatEvents:async()=>({events:[],syncToken:'room-next'})}},
    async decryptMessage(raw){decrypt.signal=signal;if(hold)await decrypt.promise;return raw;}
  };
  const monitor=new LiveMonitor(driver,()=>{},async(id,message)=>{
    captured.push([id,message.id]);if(hold)await capture.promise;
  },{recoveryMode:'active',onTalkProgress:({round})=>{if(round)rounds.push(round);}});
  t.after(async()=>{
    monitor.stop();
    for(const gate of [...polls,...probes,decrypt,capture,feed])gate.resolve();
    await monitor.done();
  });
  monitor.update(openchat?[chat,square]:[chat]);
  await tick(1000);assert.equal(polls.length,1);
  await tick(30000);assert.equal(probes.length,1,'等待 30 秒應啟動一次自動探查');
  return {monitor,polls,probes,writes,captured,rounds,decrypt,capture,feed,tick};
}

for(const change of ['關閉再開啟','切房再重選','停止'])test(`自動探查晚於${change}才回報 ahead，舊證據不得觸發追趕`,async t=>{
  const {monitor,polls,probes,tick,writes,rounds}=await fixture(t);
  if(change==='停止')monitor.stop();
  else if(change==='切房再重選'){monitor.update([{id:'other',kind:'group'}]);monitor.update([chat]);}
  else{monitor.setRecoveryMode('off');monitor.setRecoveryMode('active');}
  probes[0].resolve(9n);await flush();await tick(500);
  assert.equal(polls.length,1);assert.equal(polls[0].signal.aborted,change==='停止');
  assert.deepEqual(writes,[]);assert.deepEqual(rounds,[]);
  if(change==='停止'){
    polls[0].resolve(response());await monitor.done();await tick(90000);
    assert.equal(probes.length,1);assert.equal(polls.length,1);assert.deepEqual(writes,[]);
  }
});

test('原回應先到，追趕計時不得中斷解密或封存，也不能提前寫游標',async t=>{
  const {polls,probes,tick,decrypt,capture,captured,writes,rounds}=await fixture(t,{hold:true});
  probes[0].resolve(9n);await flush();await tick(50);
  polls[0].resolve(response());await flush();await tick(31000);
  assert.equal(decrypt.signal.aborted,false);assert.deepEqual(captured,[]);assert.deepEqual(writes,[]);
  decrypt.resolve();await flush();await tick(31000);
  assert.deepEqual(captured,[['group','6']]);assert.deepEqual(writes,[]);assert.deepEqual(rounds,[]);
  assert.equal(polls.length,1);assert.equal(probes.length,1);assert.equal(polls[0].signal.aborted,false);
  capture.resolve();await flush();
  assert.deepEqual(writes,[['monitor.talk',{revision:6n}]]);assert.deepEqual(rounds.map(r=>r.outcome),['success']);
});

test('Talk 已收到取消仍回傳成功時只處理一次，並行的 OpenChat 可先完成兩層寫入',async t=>{
  const {polls,probes,tick,captured,writes,rounds,feed}=await fixture(t,{openchat:true});
  probes[0].resolve(9n);await flush();await tick(250);
  assert.equal(polls[0].signal.aborted,true);assert.equal(feed.signal.aborted,false);
  feed.resolve({events:[],syncToken:'account-next'});await flush();await tick(1000);
  assert.deepEqual(writes,[['monitor.square:square',{syncToken:'room-next',ready:true}],[SQUARE_ACCOUNT_KEY,{syncToken:'account-next'}]]);
  assert.equal(polls.length,1);assert.deepEqual(rounds,[]);
  polls[0].resolve(response());await flush();await tick(250);
  assert.deepEqual(captured,[['group','6']]);assert.deepEqual(rounds.map(r=>r.outcome),['success']);
  assert.deepEqual(polls.map(p=>p.revision),[5n,6n]);assert.deepEqual(writes.slice(2),[['monitor.talk',{revision:6n}]]);
});

test('連續 ahead 只追到非訊息事件，不能反覆取消或把探查結果當游標',async t=>{
  const {polls,probes,tick,writes,captured,rounds}=await fixture(t);
  for(let i=0;i<3;i++){
    const revision=5n+BigInt(i),waiting=polls[2*i];
    assert.equal(probes.length,i+1);probes[i].resolve(99n);await flush();await tick(250);
    assert.equal(waiting.signal.aborted,true);waiting.reject(waiting.signal.reason);await flush();await tick(250);
    assert.equal(polls.length,2*i+2);assert.equal(polls.at(-1).revision,revision);
    assert.equal(writes.length,i);
    polls.at(-1).resolve({operationResponse:{operations:[{type:1,revision:revision+1n}]}});await flush();await tick(250);
    await tick(9500);
    assert.equal(polls.length,2*i+3);assert.equal(polls.at(-1).signal.aborted,false);
    assert.equal(probes.length,i+1);assert.equal(polls.at(-1).revision,revision+1n);
    if(i<2)await tick(20500);
  }
  assert.deepEqual(captured,[]);assert.deepEqual(writes.map(([,v])=>v.revision),[6n,7n,8n]);
  assert.deepEqual(rounds.map(r=>r.outcome),Array(3).fill(['interrupted','success']).flat());
});
