import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub} from '../server/hub.mjs';

const GROUP='c'+'1'.repeat(32),OPEN='m'+'2'.repeat(32);
const tick=()=>new Promise(resolve=>setImmediate(resolve));

async function fixture(t,{chats=[{id:GROUP,kind:'group'}]}={}){
  const store=new Store(':memory:'),calls=[],hints=[];
  let sendResult={messageId:'message-1',timestamp:'2026-12-30T00:00:00.000Z',delivery:'accepted_by_line',protection:'letter_sealing'};
  const hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),(_account,_storage,events)=>({
    ready:true,
    login:async()=>({mid:'u'+'9'.repeat(32),displayName:'Synthetic'}),
    startMonitor:async(_rooms,_reset,_ms,revision)=>events.monitor({channel:'talk',ready:true,status:'running',lastSuccessAt:new Date().toISOString()},revision),
    setTalkRecovery:async(revision,mode)=>{calls.push([revision,mode]);return {mode};},
    hintTalkSend:async(revision,chatId,messageId)=>{hints.push([revision,chatId,messageId]);return {ok:true};},
    send:async(_chat,_text,_options,beforeDispatch)=>{beforeDispatch();return sendResult;},
    sendFlex:async(_chat,_input,beforeDispatch)=>{beforeDispatch();return sendResult;},
    stop(){}
  }));
  t.after(()=>{hub.close();store.close();});
  const account=store.addAccount('Synthetic','line','IOSIPAD');
  for(const chat of chats){store.putChat(account.id,{...chat,name:'Synthetic'});store.designate(account.id,chat.id,true);}
  await hub.connect(account.id);await hub.monitor(account.id,true);
  const token=hub.createToken({name:'Synthetic',grants:[{accountId:account.id,read:true,send:true}]}),actor=hub.authenticate(token.token);
  return {store,hub,id:account.id,actor,token,calls,hints,setSendResult:value=>{sendResult=value;}};
}

test('管理模式以 runtime revision 防止過期及同代競態，重啟監聽與重連皆回到 off',async t=>{
  const f=await fixture(t),initial=f.hub.talkRecovery(f.id);
  assert.deepEqual(initial,{mode:'off',revision:initial.revision});
  assert.ok(Number.isSafeInteger(initial.revision)&&initial.revision>=0);

  const active=await f.hub.setTalkRecovery(f.id,{mode:'active',confirmed:true,revision:initial.revision});
  assert.equal(active.mode,'active');
  assert.deepEqual(f.calls,[[f.hub.runtime.get(f.id).monitorRevision,'active']]);
  await assert.rejects(f.hub.setTalkRecovery(f.id,{mode:'observe',confirmed:true,revision:initial.revision}),{code:'talk_recovery_changed'});
  assert.equal(f.calls.length,1,'過期頁面不能再送 IPC 控制');

  await f.hub.monitor(f.id,true);
  const restarted=f.hub.talkRecovery(f.id);assert.equal(restarted.mode,'off');assert.notEqual(restarted.revision,active.revision);
  await assert.rejects(f.hub.setTalkRecovery(f.id,{mode:'active',confirmed:true,revision:active.revision}),{code:'talk_recovery_changed'});

  await f.hub.connect(f.id);
  const reconnected=f.hub.talkRecovery(f.id);assert.equal(reconnected.mode,'off');assert.notEqual(reconnected.revision,restarted.revision);
  await assert.rejects(f.hub.setTalkRecovery(f.id,{mode:'active',confirmed:true,revision:restarted.revision}),{code:'talk_recovery_changed'});
});

test('模式切換只允許已連線且正在監聽指定 Talk 房的 line runtime',async t=>{
  const open=await fixture(t,{chats:[{id:OPEN,kind:'openchat'}]}),state=open.hub.talkRecovery(open.id);
  await assert.rejects(open.hub.setTalkRecovery(open.id,{mode:'active',confirmed:true,revision:state.revision}),{code:'talk_recovery_unavailable'});
  assert.deepEqual(open.calls,[]);

  const live=await fixture(t),before=live.hub.talkRecovery(live.id);
  live.hub.disconnect(live.id);
  await assert.rejects(live.hub.setTalkRecovery(live.id,{mode:'observe',confirmed:true,revision:before.revision}),{code:'talk_recovery_changed'});
  for(const input of [
    {mode:'invalid',confirmed:true,revision:0},
    {mode:'active',confirmed:false,revision:0},
    {mode:'active',confirmed:true,revision:-1},
    {mode:'active',confirmed:true,revision:0,extra:true}
  ])await assert.rejects(live.hub.setTalkRecovery(live.id,input),{name:'ZodError'});
});

test('同一 revision 的並行模式切換只容許一個進入 driver',async t=>{
  const f=await fixture(t),r=f.hub.runtime.get(f.id),state=f.hub.talkRecovery(f.id);
  let release,entered;const waiting=new Promise(resolve=>{entered=resolve;});
  r.driver.setTalkRecovery=async(_revision,mode)=>{entered();await new Promise(resolve=>{release=resolve;});return {mode};};
  const first=f.hub.setTalkRecovery(f.id,{mode:'active',confirmed:true,revision:state.revision});
  await waiting;
  await assert.rejects(f.hub.setTalkRecovery(f.id,{mode:'observe',confirmed:true,revision:state.revision}),{code:'talk_recovery_changed'});
  release();assert.equal((await first).mode,'active');
});

test('worker 結果不確定時同世代補償 off；補償亦無 ACK 時保留保守模式供明確復位',async t=>{
  const f=await fixture(t),r=f.hub.runtime.get(f.id),first=f.hub.talkRecovery(f.id);let workerMode='off',attempt=0;
  r.driver.setTalkRecovery=async(_revision,mode)=>{workerMode=mode;if(++attempt===1)throw new Error('synthetic_lost_ack');return {mode};};
  await assert.rejects(f.hub.setTalkRecovery(f.id,{mode:'active',confirmed:true,revision:first.revision}),/synthetic_lost_ack/);
  assert.equal(workerMode,'off');assert.equal(f.hub.talkRecovery(f.id).mode,'off');assert.equal(attempt,2);

  const active=await f.hub.setTalkRecovery(f.id,{...f.hub.talkRecovery(f.id),mode:'active',confirmed:true});assert.equal(active.mode,'active');
  r.driver.setTalkRecovery=async(_revision,mode)=>{workerMode=mode;throw new Error('synthetic_lost_ack');};
  await assert.rejects(f.hub.setTalkRecovery(f.id,{...active,mode:'off',confirmed:true}),/synthetic_lost_ack/);
  const uncertain=f.hub.talkRecovery(f.id);assert.deepEqual(uncertain,{mode:'active',revision:uncertain.revision,uncertain:true},'雙重不確定時不可假裝已關閉');
  await assert.rejects(f.hub.setTalkRecovery(f.id,{mode:'observe',confirmed:true,revision:uncertain.revision}),{code:'talk_recovery_uncertain'});
  r.driver.setTalkRecovery=async(_revision,mode)=>{workerMode=mode;return {mode};};
  const reset=await f.hub.setTalkRecovery(f.id,{mode:'off',confirmed:true,revision:uncertain.revision});assert.equal(reset.mode,'off');assert.equal(workerMode,'off');
});

test('同一連線重新整理 profile 物件但 mid 不變，不會誤判成換代',async t=>{
  const f=await fixture(t),r=f.hub.runtime.get(f.id),state=f.hub.talkRecovery(f.id);let release,entered;
  const waiting=new Promise(resolve=>{entered=resolve;});
  r.driver.setTalkRecovery=async(_revision,mode)=>{entered();await new Promise(resolve=>{release=resolve;});return {mode};};
  const setting=f.hub.setTalkRecovery(f.id,{mode:'observe',confirmed:true,revision:state.revision});
  await waiting;r.profile={...r.profile,displayName:'Refreshed'};release();assert.equal((await setting).mode,'observe');
});

test('成功 Talk 發送只對未封存的新回執提示目前同世代 monitor，文字與 Flex 共用規則',async t=>{
  const f=await fixture(t),enabled=await f.hub.setTalkRecovery(f.id,{...f.hub.talkRecovery(f.id),mode:'observe',confirmed:true});
  const revision=f.hub.runtime.get(f.id).monitorRevision;
  await f.hub.send(f.actor,f.id,GROUP,'Synthetic','send-hint-001');await tick();
  assert.deepEqual(f.hints,[[revision,GROUP,'message-1']]);

  await f.hub.send(f.actor,f.id,GROUP,'Synthetic','send-hint-001');await tick();
  assert.equal(f.hints.length,1,'冪等 replay 不得再次提示');

  f.setSendResult({messageId:'message-2',timestamp:'2026-12-30T00:00:01.000Z',delivery:'accepted_by_line',protection:'line_transport'});
  await f.hub.sendFlex(f.actor,f.id,GROUP,{altText:'Synthetic',acknowledgeTransportSecurity:true,contents:{type:'bubble',body:{type:'box',layout:'vertical',contents:[{type:'text',text:'Synthetic'}]}}},'send-hint-002');await tick();
  assert.deepEqual(f.hints.at(-1),[revision,GROUP,'message-2']);

  f.hub.capture(f.id,GROUP,{id:'message-3',senderId:'synthetic',text:'captured',timestamp:'2026-12-30T00:00:02.000Z'});
  f.setSendResult({messageId:'message-3',timestamp:'2026-12-30T00:00:02.000Z',delivery:'accepted_by_line',protection:'letter_sealing'});
  await f.hub.send(f.actor,f.id,GROUP,'Already captured','send-hint-003');await tick();
  assert.equal(f.hints.length,2,'本機已封存回執不得提示');
  assert.equal(f.hub.talkRecovery(f.id).revision,enabled.revision);
});

test('提示前若模式、世代、runtime、scope 或權限改變即 fail soft，發送結果不受影響',async t=>{
  const changes={
    mode:f=>f.hub.setTalkRecovery(f.id,{...f.hub.talkRecovery(f.id),mode:'off',confirmed:true}),
    revision:f=>{f.hub.runtime.get(f.id).monitorRevision++;},
    runtime:f=>{f.hub.runtime.set(f.id,{status:'disconnected'});},
    scope:f=>{f.store.designate(f.id,GROUP,false);f.store.designate(f.id,GROUP,true);},
    revoked:f=>{f.store.revoke(f.token.id);}
  };
  for(const [name,change] of Object.entries(changes)){
    const f=await fixture(t);await f.hub.setTalkRecovery(f.id,{...f.hub.talkRecovery(f.id),mode:'active',confirmed:true});
    let release,entered;const waiting=new Promise(resolve=>{entered=resolve;});
    f.hub.runtime.get(f.id).driver.send=async(_chat,_text,_options,beforeDispatch)=>{beforeDispatch();entered();await new Promise(resolve=>{release=resolve;});return {messageId:`message-${name}`,timestamp:'2026-12-30T00:00:00.000Z',delivery:'accepted_by_line',protection:'letter_sealing'};};
    const sent=f.hub.send(f.actor,f.id,GROUP,'Synthetic',`send-${name}-001`);await waiting;await change(f);release();
    assert.equal((await sent).delivery,'accepted_by_line',name);await tick();assert.deepEqual(f.hints,[],name);
  }
});

test('提示傳輸失敗不改寫成功收據，派送結果不明時不發提示也不重送',async t=>{
  const f=await fixture(t),driver=f.hub.driver(f.id);
  await f.hub.setTalkRecovery(f.id,{...f.hub.talkRecovery(f.id),mode:'active',confirmed:true});
  let hints=0;
  driver.hintTalkSend=async()=>{hints++;throw Error('synthetic hint failure');};
  const dispatch=key=>f.hub.send(f.actor,f.id,GROUP,'Synthetic',key);
  const ok=await dispatch('success-test-001');await tick();
  assert.equal(ok.delivery,'accepted_by_line');assert.equal(hints,1);
  assert.equal((await dispatch('success-test-001')).replayed,true);
  let calls=0;
  driver.send=async()=>{calls++;throw Error('synthetic unknown');};
  for(let i=0;i<2;i++)await assert.rejects(dispatch('unknown-test-001'),{code:'delivery_unknown'});
  await tick();assert.equal(hints,1);assert.equal(calls,1);
  assert.equal(f.store.archived(f.id,GROUP).messages,0);
});

test('尚無 Talk 串流、初始化或重試時拒絕新啟用，但允許關閉',async t=>{
  const f=await fixture(t),runtime=f.hub.runtime.get(f.id),streams=runtime.monitorStreams;
  const start=mode=>f.hub.setTalkRecovery(f.id,{mode,revision:f.hub.talkRecovery(f.id).revision,confirmed:true});
  const ready=streams.talk;assert.ok(ready.ready);
  for(const state of [null,{ready:false,status:'polling'},{ready:true,status:'initializing'},{ready:true,status:'retrying'}]){
    if(state)streams.talk=state;else delete streams.talk;
    for(const mode of ['observe','active'])await assert.rejects(start(mode),{code:'talk_recovery_unavailable'});
  }
  assert.equal(f.calls.length,0);
  streams.talk=ready;await start('active');
  streams.talk={ready:true,status:'retrying'};
  assert.equal((await start('off')).mode,'off');
});
