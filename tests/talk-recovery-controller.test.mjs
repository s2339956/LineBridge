import test from 'node:test';
import assert from 'node:assert/strict';
import {TalkRecovery} from '../protocol/talk-recovery.mjs';

const START=Date.UTC(2026,11,30);
const flush=()=>new Promise(resolve=>setImmediate(resolve));

function fixture(t,{mode='off',kind='group',latest}={}){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:START});
  t.mock.method(performance,'now',()=>Date.now()-START);
  const probes=[];
  const monitor={active:true,allowed:new Map([['room',{id:'room',kind}]]),driver:{client:{profile:{mid:'owner'}}},
    latestRevision(signal){
      const probe={signal,...Promise.withResolvers()};probes.push(probe);
      if(latest!==undefined)probe.resolve(typeof latest==='function'?latest(probes.length):latest);
      return probe.promise;
    },
    diagnostic(error){return error.diagnostic??{};}
  };
  const recovery=new TalkRecovery(monitor,mode);
  const poll=()=>({revision:5n,round:{stats:{}},startedAt:performance.now(),pollStartedAt:Date.now(),controller:new AbortController(),scope:Symbol('selection')});
  const start=()=>{const value=poll();monitor.waitingTalk=value;recovery.start(value);return value;};
  const tick=async ms=>{t.mock.timers.tick(ms);for(let i=0;i<5;i++)await flush();};
  t.after(()=>{monitor.active=false;recovery.reset();});
  return {monitor,recovery,probes,poll,start,tick};
}

test('off 不發出新請求；中途啟用只接手尚未錯過的 60、90 秒探查',async t=>{
  const f=fixture(t,{latest:5n}),poll=f.start(),selection=poll.scope;
  await f.tick(45000);assert.equal(f.probes.length,0);
  assert.equal(f.recovery.setMode('observe'),'observe');
  assert.equal(poll.scope,selection,'controller 不得覆蓋 monitor 的指定範圍 token');
  await f.tick(14999);assert.equal(f.probes.length,0);
  await f.tick(1);assert.equal(f.probes.length,1);
  await f.tick(30000);assert.equal(f.probes.length,2);
  assert.deepEqual(poll.round.stats.autoProbe,{outcome:'unchanged',durationMs:0,trigger:'timer',count:2});
  assert.throws(()=>f.recovery.setMode('invalid'),/invalid_recovery_mode/);
});

test('active 的 ahead 先讓原回應 150ms，仍等待才只取消本輪 sync',async t=>{
  const f=fixture(t,{mode:'active',latest:9n}),poll=f.start();
  await f.tick(30000);
  assert.equal(poll.controller.signal.aborted,false);
  assert.equal(poll.revisionAdvancedAt,Date.now());
  assert.deepEqual(poll.round.stats.autoProbe,{outcome:'ahead',durationMs:0,trigger:'timer',count:1});
  await f.tick(149);assert.equal(poll.controller.signal.aborted,false);
  await f.tick(1);assert.equal(poll.controller.signal.aborted,true);
  assert.equal(poll.controller.signal.reason.name,'AbortError');
  assert.equal(poll.recoveryReason,'progress_ahead');
  assert.equal(f.monitor.active,true);
});

test('原回應在 ahead 寬限期內完成時不取消',async t=>{
  const f=fixture(t,{mode:'active',latest:9n}),poll=f.start();
  await f.tick(30000);f.recovery.finish(poll);f.monitor.waitingTalk=null;
  await f.tick(1000);assert.equal(poll.controller.signal.aborted,false);
});

test('observe 會記錄 ahead，但永不取消原 sync',async t=>{
  const f=fixture(t,{mode:'observe',latest:9n}),poll=f.start();
  for(let i=0;i<3;i++)await f.tick(30000);
  assert.equal(f.probes.length,3);
  assert.equal(poll.controller.signal.aborted,false);
  assert.equal(poll.revisionAdvancedAt,START+30000);
});

test('送出提示會合併並延後 4 秒；已封存、非法或 OpenChat 提示不探查',async t=>{
  const f=fixture(t,{mode:'active',latest:9n}),poll=f.start();
  f.recovery.hint('room','sent');f.recovery.hint('room','sent');
  f.recovery.hint('','bad');f.recovery.hint('room','x'.repeat(151));
  await f.tick(3999);assert.equal(f.probes.length,0);
  f.recovery.captured('room','sent');
  await f.tick(1);assert.equal(f.probes.length,0);
  f.recovery.hint('room','next');
  await f.tick(4000);assert.equal(f.probes.length,1);
  assert.equal(poll.round.stats.autoProbe.trigger,'send');
  await f.tick(150);assert.equal(poll.recoveryReason,'send_ahead');

});

test('OpenChat 送出提示不啟動 Talk 探查',async t=>{
  const f=fixture(t,{mode:'active',kind:'openchat',latest:9n});f.start();
  f.recovery.hint('room','message');await f.tick(4000);assert.equal(f.probes.length,0);
});

test('取消後冷卻跨輪與模式保留，且睡眠錯過的計時點不補跑',async t=>{
  const f=fixture(t,{mode:'active',latest:9n}),first=f.start();
  f.recovery.hint('room','one');await f.tick(4000);await f.tick(150);assert.equal(f.probes.length,1);
  f.recovery.finish(first);f.monitor.waitingTalk=null;
  f.recovery.setMode('observe');f.recovery.setMode('active');
  const second=f.start();f.recovery.hint('room','two');
  await f.tick(9849);assert.equal(f.probes.length,1);
  await f.tick(1);assert.equal(f.probes.length,2);
  f.recovery.finish(second);f.monitor.waitingTalk=null;

  const third=f.poll();third.startedAt=performance.now();f.monitor.waitingTalk=third;f.recovery.start(third);
  t.mock.timers.setTime(Date.now()+65000);
  await f.tick(30000);
  assert.equal(f.probes.length,2,'睡眠期間錯過的 30、60 秒探查不可補發');
  await f.tick(60000);assert.equal(f.probes.length,2,'排程晚到時不可把 90 秒探查當成補跑');
});

test('探查逾時但 SDK 忽略 abort 時，跨輪仍不得重疊',async t=>{
  const f=fixture(t,{mode:'active'}),first=f.start();
  await f.tick(30000);assert.equal(f.probes.length,1);
  await f.tick(5000);
  assert.equal(first.round.stats.autoProbe.outcome,'timeout');
  assert.equal(f.probes[0].signal.aborted,true);
  f.recovery.finish(first);f.monitor.waitingTalk=null;
  const second=f.start();
  assert.ok(second.autoProbe,'新輪必須看得到仍未落定的舊探查');
  f.recovery.hint('room','next');await f.tick(30000);assert.equal(f.probes.length,1);
  f.probes[0].resolve(9n);await f.tick(0);assert.equal(second.autoProbe,undefined);
  f.recovery.hint('room','after');await f.tick(4000);assert.equal(f.probes.length,2);
});

test('手動探查 transport 未落定時 auto probe 等待，完成後提示仍可觸發',async t=>{
  const f=fixture(t,{mode:'observe',latest:5n});f.start();
  f.monitor.talkProbeInFlight=Promise.resolve();f.recovery.hint('room','message');
  await f.tick(5000);assert.equal(f.probes.length,0);
  f.monitor.talkProbeInFlight=null;
  await f.tick(1000);assert.equal(f.probes.length,1);
});

test('探查已逾時後才晚到的限流錯誤仍延長帳號冷卻，不改寫 timeout 統計',async t=>{
  const f=fixture(t,{mode:'observe'}),poll=f.start();
  await f.tick(30000);await f.tick(5000);
  assert.equal(poll.round.stats.autoProbe.outcome,'timeout');
  const error=Object.assign(new Error('private'),{diagnostic:{httpStatus:503,retryAfterMs:80000}});
  f.probes[0].reject(error);await f.tick(0);
  assert.equal(f.recovery.blockedUntil,performance.now()+80000);
  assert.equal(poll.round.stats.autoProbe.outcome,'timeout');
});

test('429/503 與 Retry-After 的限制不因換輪或切換模式清除',async t=>{
  const f=fixture(t,{mode:'observe'}),first=f.start();
  await f.tick(30000);assert.equal(f.probes.length,1);
  const error=Object.assign(new Error('private'),{diagnostic:{httpStatus:429,retryAfterMs:80000}});
  f.probes[0].reject(error);await f.tick(0);
  f.recovery.finish(first);f.monitor.waitingTalk=null;
  f.recovery.setMode('off');f.recovery.setMode('observe');f.start();
  await f.tick(79999);assert.equal(f.probes.length,1);
  await f.tick(10001);assert.equal(f.probes.length,2);
});

test('送出提示已過四秒才進入新輪，仍可在存活期內合併探查一次',async t=>{
  const f=fixture(t,{mode:'observe',latest:5n});
  f.recovery.hint('room','slow');
  await f.tick(6300);f.start();await f.tick(1);
  assert.equal(f.probes.length,1);
  await f.tick(10000);assert.equal(f.probes.length,1);
});

test('重複送出提示不延長原四秒計時，未取得帳號識別時一律不探查',async t=>{
  const f=fixture(t,{mode:'observe',latest:5n});
  f.start();f.recovery.hint('room','same');await f.tick(3000);
  f.recovery.hint('room','same');await f.tick(1000);
  assert.equal(f.probes.length,1);
  f.monitor.driver.client.profile={};f.recovery.reset();f.start();
  await f.tick(12000);f.recovery.hint('room','other');await f.tick(4000);
  assert.equal(f.probes.length,1);
});

test('合併提示只有一筆已封存時，仍處理其餘待收訊息',async t=>{
  const f=fixture(t,{mode:'active',latest:7n}),poll=f.start();
  f.recovery.hint('room','a');f.recovery.hint('room','b');await f.tick(4000);
  f.recovery.captured('room','a');await f.tick(150);
  assert.equal(poll.controller.signal.aborted,true);
});

test('系統時鐘向前跳動不能繞過進度端點的限流',async t=>{
  const f=fixture(t,{mode:'observe'});
  let mono=0;t.mock.method(performance,'now',()=>mono);
  f.start();mono=30000;await f.tick(30000);
  assert.equal(f.probes.length,1);
  f.probes[0].reject(Object.assign(new Error('limited'),{diagnostic:{httpStatus:429,retryAfterMs:80000}}));
  await f.tick(0);
  t.mock.timers.setTime(Date.now()+600000);
  mono=60000;await f.tick(30000);
  assert.equal(f.probes.length,1);
});
