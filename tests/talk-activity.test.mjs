import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {coverageHistory} from '../server/coverage-history.mjs';

async function setup(t){
  const start=Date.parse('2026-12-26T00:00:00Z');
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start});
  let elapsed=0,events;
  t.mock.method(performance,'now',()=>elapsed);
  const tick=ms=>{elapsed+=ms;t.mock.timers.tick(ms);};
  const store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),(_a,_s,emitter)=>{
    events=emitter;return {ready:true,login:async()=>({mid:'self'}),startMonitor:async()=>{},stopMonitor:async()=>{},stop(){}};
  });
  t.after(()=>{hub.close();store.close();});
  const account=store.addAccount('Talk','line','IOSIPAD'),id=account.id;
  store.putChat(id,{id:'g',name:'group',kind:'group'});store.designate(id,'g',true);
  await hub.connect(id,false);await hub.monitor(id,true);
  const r=hub.runtime.get(id),rev=r.monitorRevision,at=()=>new Date().toISOString();
  const emit=(data,generation=rev)=>events.monitor({channel:'talk',ready:true,...data},generation);
  const progress=(phase,round,generation=rev)=>events.talkProgress({phase,round},generation);
  const monitor=()=>hub.accounts(adminActor)[0].monitor;
  const prev=at();emit({status:'running',lastSuccessAt:prev});
  tick(250);
  const begin=at(),poll={status:'polling',lastSuccessAt:prev,lastAttemptAt:begin,pollDeadlineAt:new Date(Date.now()+180000).toISOString(),pollTimeoutMs:180000};
  progress('waiting_upstream');emit(poll);
  const end=(idle=false,extra={})=>{
    const ms=Date.now()-Date.parse(begin);
    progress(idle?'idle_confirm':'received');progress('checkpoint');
    progress('idle',{outcome:idle?'idle':'success',durable:true,advanced:!idle,empty:idle,
      ...(idle?{revisionCheck:'unchanged',idleConfirmMs:100}:{}),totalMs:ms,upstreamMs:ms-101,checkpointMs:1,...extra});
    emit({...poll,status:'running',lastSuccessAt:at(),pollDeadlineAt:null,...(idle?{lastIdleExpiryAt:at()}:{})});
  };
  const history=()=>coverageHistory(store,id,'g',prev,at()).intervals;
  return {store,hub,r,id,prev,begin,tick,emit,progress,poll,monitor,end,history};
}

test('有效等待與成功時間分離，逾期、實際處理中及舊世代不得誤標',async t=>{
  const f=await setup(t),talk=()=>f.monitor().streams.talk;
  f.tick(74750);assert.equal(talk().activity,'healthy');
  f.tick(1);assert.equal(talk().health,'stale');assert.equal(talk().activity,'long_polling');
  assert.equal(talk().lastSuccessAt,f.prev);
  f.progress('received',undefined,f.r.monitorRevision-1);assert.equal(talk().activity,'long_polling');
  f.progress('received');assert.equal(talk().activity,'unconfirmed');
  f.tick(106000);assert.equal(talk().activity,'timeout');
  f.store.setSetting('talkGap:'+f.id,f.prev);assert.equal(talk().activity,'gap');
  f.emit({...f.poll,status:'retrying',error:'monitor_poll_failed'});assert.equal(talk().activity,'retrying');
});
for(const idle of [true,false])test('同輪持久化後只校正實際等待 '+(idle?'confirmed_idle':'recovered'),async t=>{
  const f=await setup(t);f.tick(110000);const before=f.history();
  assert.ok(before.some(i=>i.reason==='receiver_stale'));f.end(idle);
  const after=f.history();assert.equal(after.at(-1).state,idle?'confirmed_idle':'recovered');
  assert.equal(after.at(-1).startTime,f.begin);assert.equal(f.monitor().health,'healthy');
});
for(const reason of ['scope','restart','rollback','failed','gap','idleMismatch','absent','late'])test('證據不足時不回補未知收訊期間 '+reason,async t=>{
  const f=await setup(t);f.tick(85000);
  if(reason==='scope')f.store.designate(f.id,'g',true);
  if(reason==='restart')await f.hub.monitor(f.id,true,{restore:true});
  if(reason==='rollback')t.mock.timers.setTime(Date.now()+40000);
  if(reason==='gap')f.store.setSetting('talkGap:'+f.id,new Date().toISOString());
  if(reason==='late')f.tick(100000);
  if(reason==='absent')f.emit({...f.poll,status:'running',lastSuccessAt:new Date().toISOString()});
  else f.end(reason==='idleMismatch',reason==='idleMismatch'?{revisionCheck:'ahead'}:reason==='failed'?{durable:false}:{});
  assert.ok(!f.history().some(i=>['confirmed_idle','recovered'].includes(i.state)));
});

test('管理層統計與公開狀態分離，間隔過長卻仍在本機處理不能視為有效等待',async t=>{
  const f=await setup(t);f.tick(86000);
  const observer=f.hub.authenticate(f.hub.createToken({name:'viewer',grants:[{accountId:f.id,read:true,send:false,chatIds:['g']}]}).token);
  const view=f.hub.accounts(observer)[0].monitor;
  assert.equal(view.streams.talk.activity,'long_polling');
  assert.ok(!view.talkDiagnostics&&!view.talkQuality);
  f.end(false,{upstreamMs:50,captureMs:85949});
  assert.ok(f.history().some(i=>i.reason==='receiver_stale'));
  assert.equal(f.hub.talkQuality(f.id).rounds,1);
  assert.equal(f.hub.talkQuality(f.id).captureMs.avg,85949);
});

test('只計算當代回報，重試及完整同步缺口可量化，但不當成已恢復區間',async t=>{
  const f=await setup(t);f.tick(88000);
  const bad={outcome:'failed',timeout:true,durable:false,totalMs:180000,advanced:false};
  f.progress('retrying',bad,f.r.monitorRevision-1);
  f.end(false,{gap:true});
  assert.ok(!f.history().some(i=>i.state==='recovered'));
  f.progress('retrying',bad);
  const q=f.hub.talkQuality(f.id);assert.equal(q.rounds,2);assert.equal(q.gaps,1);assert.equal(q.failed,1);assert.equal(q.timeouts,1);
});

test('收訊品質的未確認時長按已閉合區間計算，同時多房不重複累計',async t=>{
  const f=await setup(t);
  f.store.putChat(f.id,{id:'other',name:'second',kind:'direct'});f.store.designate(f.id,'other',true);
  const add=(room,start,end)=>f.store.db.prepare("INSERT INTO coverage_history(account_id,chat_id,start_time,end_time,state,reason) VALUES(?,?,?,?,'unknown','receiver_stale')").run(f.id,room,new Date(start).toISOString(),new Date(end).toISOString());
  add('g',Date.now()-10000,Date.now()-4000);
  add('other',Date.now()-8000,Date.now()-1000);
  assert.equal(f.hub.talkQuality(f.id).unconfirmedMs,9000);
  f.tick(95000);f.end();assert.ok(f.hub.talkQuality(f.id).unconfirmedMs>9000);
});

test('等待期間登入身分變更，不得沿用先前的成功回報校正歷史',async t=>{
  const f=await setup(t);f.tick(91000);
  f.r.profile.mid='other';
  assert.equal(f.monitor().streams.talk.activity,'unconfirmed');
  f.end();
  assert.ok(f.history().some(i=>i.reason==='receiver_stale'));
});

test('上游要求完整同步時即使未跳號，也不把長輪判斷為已補齊歷史',async t=>{
  const f=await setup(t);f.tick(96000);
  f.end(false,{fullSync:true,advanced:false});
  const q=f.hub.talkQuality(f.id);
  assert.equal(q.fullSyncs,1);assert.equal(q.gaps,0);
  assert.ok(f.history().some(i=>i.reason==='receiver_stale'));
});
