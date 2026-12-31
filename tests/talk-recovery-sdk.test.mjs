import test from 'node:test';
import assert from 'node:assert/strict';
import {Protocols} from '@evex/linejs/thrift';
import {LineDriver} from '../server/drivers.mjs';
import {LiveMonitor} from '../protocol/monitor.mjs';

const start=Date.UTC(2026,11,31,0,0,0);
// 只替換網路。觀察發給傳輸層的 signal，防止 SDK 忽略取消時舊請求尚未結束就重拉。
async function fixture(t,mode,probeStatus=200){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start});
  t.mock.method(performance,'now',()=>Date.now()-start);
  const tick=async ms=>{t.mock.timers.tick(ms);for(let i=0;i<20;i++)await new Promise(resolve=>setImmediate(resolve));};
  const states=[],rounds=[],requests=[],writes=[],probes=[];
  let driver;
  driver=new LineDriver({device:'IOSIPAD'},{},{fault:()=>{}},{fetch:async(url,{signal})=>{
    if(new URL(url).pathname==='/SYNC4'){
      const sync=Promise.withResolvers();requests.push({sync,signal,at:Date.now()});
      return sync.promise;
    }
    assert.equal(new URL(url).pathname,'/S4');
    probes.push(Date.now());
    if(probeStatus!==200)return new Response(null,{status:probeStatus,headers:{'retry-after':'80'}});
    return new Response(driver.client.thrift.writeThrift([[10,0,7]],'getLastOpRevision',Protocols[4]));
  }});
  const client=driver.client;client.legy.encrypted=false;client.authToken='synthetic';client.profile={mid:'owner'};
  driver.storage={get:async()=>({revision:5,individualRev:0,globalRev:0}),set:async(_,value)=>writes.push(value.revision)};
  const monitor=new LiveMonitor(driver,(_,v)=>states.push(v),()=>assert.fail('沒有訊息不得寫入'),{
    recoveryMode:mode,onTalkProgress:v=>{if(v.round)rounds.push(v.round);}});
  monitor.update([{id:'room',kind:'group'}]);
  t.after(async()=>{monitor.stop();for(const {sync,signal} of requests)sync.reject(signal.reason);await monitor.done();driver.stop();});
  await tick(1000);
  return {tick,states,rounds,requests,writes,probes};
}

test('SDK 提早恢復僅取消 sync，等待舊傳輸真正落定，不偽造成功或保存探查進度',async t=>{
  const f=await fixture(t,'active');
  await f.tick(30000);assert.equal(f.probes.length,1);
  await f.tick(250);const first=f.requests[0];assert.equal(first.signal.aborted,true);
  await f.tick(2000);assert.equal(f.requests.length,1);
  first.sync.reject(first.signal.reason);await f.tick(0);await f.tick(500);
  assert.equal(f.requests.length,2);assert.equal(f.requests.at(-1).signal.aborted,false);
  assert.deepEqual(f.writes,[]);assert.ok(f.states.every(s=>!s.lastSuccessAt));
  assert.equal(f.rounds[0].outcome,'interrupted');
});

test('SDK 觀測模式只查進度，主 sync 持續等待',async t=>{
  const f=await fixture(t,'observe');
  for(let i=0;i<3;i++)await f.tick(30000);
  assert.equal(f.probes.length,3);assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].signal.aborted,false);assert.deepEqual(f.writes,[]);
});

test('探查遭 HTTP 429 且有 Retry-After，不在限制期間重查或取消原輪詢',async t=>{
  const f=await fixture(t,'active',429);
  for(let i=0;i<3;i++)await f.tick(30000);
  assert.equal(f.probes.length,1);assert.equal(f.requests.length,1);
  assert.equal(f.requests[0].signal.aborted,false);assert.deepEqual(f.writes,[]);
});

for(const mode of ['off','observe','active'])test('長輪詢截止時的空 410 重新核對進度，僅主動模式可縮短首次追趕：'+mode,async t=>{
  const f=await fixture(t,mode);
  // 此處模擬事件迴圈暫停，跳過 30/60/90 秒的計時機會。不能補發過期的探查。
  t.mock.timers.setTime(start+111050);
  f.requests[0].sync.resolve(new Response(null,{status:410}));await f.tick(0);
  assert.equal(f.probes.length,1);
  const state=f.states.at(-1);assert.equal(state.status,'retrying');assert.equal(state.lastSuccessAt,null);
  assert.equal(f.rounds[0].revisionCheck,'ahead');assert.equal(f.rounds[0].durable,false);
  const wait=state.lastFailure.retryInMs;
  assert.ok(mode==='active'?wait>=250&&wait<=500:wait>=2000&&wait<=2400);
  await f.tick(wait-1);assert.equal(f.requests.length,1);
  await f.tick(1);assert.equal(f.requests.length,2);assert.deepEqual(f.writes,[]);
  t.mock.timers.setTime(Date.now()+110050);
  f.requests[1].sync.resolve(new Response(null,{status:410}));await f.tick(0);
  assert.equal(f.probes.length,2);assert.ok(f.states.at(-1).lastFailure.retryInMs>=4000);
});

test('即使 410 確認進度領先，較長 Retry-After 仍優先',async t=>{
  const f=await fixture(t,'active');
  t.mock.timers.setTime(start+111050);
  f.requests[0].sync.resolve(new Response(null,{status:410,headers:{'retry-after':'12'}}));await f.tick(0);
  assert.equal(f.states.at(-1).lastFailure.retryInMs,12000);
  await f.tick(11999);assert.equal(f.requests.length,1);
  await f.tick(1);assert.equal(f.requests.length,2);assert.deepEqual(f.writes,[]);
});

test('410 後進度確認本身遭限流時尊重該次 Retry-After',async t=>{
  const f=await fixture(t,'active',429);
  t.mock.timers.setTime(start+111050);
  f.requests[0].sync.resolve(new Response(null,{status:410}));await f.tick(0);
  assert.equal(f.probes.length,1);
  assert.equal(f.states.at(-1).lastFailure.retryInMs,80000);
  await f.tick(79999);assert.equal(f.requests.length,1);
  await f.tick(1);assert.equal(f.requests.length,2);assert.deepEqual(f.writes,[]);
});

test('傳輸忽略主動取消後回傳 HTTP 429，必須讓限流結果優先',async t=>{
  const f=await fixture(t,'active');
  await f.tick(30000);await f.tick(200);
  assert.ok(f.requests[0].signal.aborted);
  f.requests[0].sync.resolve(new Response(null,{status:429,headers:{'retry-after':'24'}}));await f.tick(0);
  assert.equal(f.rounds.at(-1).outcome,'failed');
  assert.equal(f.states.at(-1).lastFailure.httpStatus,429);
  assert.equal(f.states.at(-1).lastFailure.retryInMs,24000);
  await f.tick(23999);assert.equal(f.requests.length,1);
  await f.tick(1);assert.equal(f.requests.length,2);
});

test('探查被限流後原 sync 才收到空白 410，不可在同一進度端點的冷卻期內再查',async t=>{
  const f=await fixture(t,'active',429);
  await f.tick(30000);assert.equal(f.probes.length,1);
  await f.tick(10000);
  f.requests[0].sync.resolve(new Response(null,{status:410}));await f.tick(0);
  assert.equal(f.probes.length,1);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.rounds.at(-1).outcome,'failed');
});

test('取消與非取消型傳輸錯誤相撞，不得吞掉實際錯誤或跳過失敗退避',async t=>{
  const f=await fixture(t,'active');
  await f.tick(30000);await f.tick(200);
  assert.ok(f.requests[0].signal.aborted);
  f.requests[0].sync.reject(Object.assign(new TypeError('synthetic'),{code:'ECONNRESET'}));
  await f.tick(0);
  assert.equal(f.rounds.at(-1).outcome,'failed');
  assert.equal(f.states.at(-1).status,'retrying');
  assert.equal(f.requests.length,1);
  assert.deepEqual(f.writes,[]);
});
