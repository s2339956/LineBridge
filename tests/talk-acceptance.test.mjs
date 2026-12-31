import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {talkAcceptance,observeAcceptance} from '../server/talk-acceptance.mjs';

const base=Date.parse('2026-12-30T00:00:00.000Z');
const iso=ms=>new Date(ms).toISOString();

function fixture(t,{kind='line',connected=true,enabled=true,monitor=true}={}){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:base});
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic acceptance',kind,'IOSIPAD');
  store.putChat(account.id,{id:'room',name:'Room',kind:'group'});store.putChat(account.id,{id:'other',name:'Other',kind:'direct'});
  store.designate(account.id,'room',enabled);store.designate(account.id,'other',true);
  store.setSetting(`monitor:${account.id}`,monitor);store.setSetting(`monitorRevision:${account.id}`,7);store.setSetting(`chatScopeRevision:${account.id}`,3);
  const driver={ready:true},runtime={status:connected?'connected':'disconnected',driver,profile:{mid:'self-mid'},monitorRevision:7,
    monitorStreams:kind==='demo'?{demo:{channel:'demo',status:'running',ready:true}}:{talk:{channel:'talk',status:'polling',ready:true}},
    talkPoll:{startedAt:iso(base),revision:7,mid:'self-mid',scope:3,clean:true}};
  const hub={store,vault,runtime:new Map([[account.id,runtime]]),stopping:false,record(id){const row=store.account(id);if(!row)throw Object.assign(Error('missing'),{code:'account_not_found'});return row;}};
  t.after(()=>store.close());
  return {hub,store,vault,id:account.id,runtime,driver};
}

function archived(f,{chatId='room',text,senderId='other-mid',messageAt,archiveAt=messageAt+100,unreadable=0,id=randomUUID()}={}){
  const event=randomUUID(),message={id,senderId,text,timestamp:messageAt===null?'invalid':iso(messageAt),contentType:'NONE'};
  const result=f.store.db.prepare(`INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at,message_time,unreadable)
    VALUES(?,?,?,?,?,?,?,?)`).run(event,f.id,chatId,id,f.vault.seal(message,`message:${event}`),iso(archiveAt),messageAt,unreadable);
  return Number(result.lastInsertRowid);
}

function sample(sequence,{poll=base+1000,received=poll+50,stored=received+30,acked=stored+20}={}){
  return {sequence,pollStartedAt:poll,receivedAt:received,decryptStartedAt:received,decryptMs:0,ipcMs:10,storeMs:20,storedAt:stored,checkpointMs:5,ackedAt:acked};
}

function start(f,{targetSeconds=5,burst=false}={}){
  return talkAcceptance(f.hub,f.id,'room',{action:'start',targetSeconds,burst,confirmed:true});
}

test('demo 未啟動時回傳固定 inactive 狀態，輸入採嚴格白名單',t=>{
  const f=fixture(t,{kind:'demo',connected:false,enabled:false,monitor:false}),status=talkAcceptance(f.hub,f.id,'room',{action:'status'});
  assert.deepEqual(status,{state:'inactive',targetSeconds:null,burst:false,codes:[],expiresAt:null,pollStartedAt:null,
    serverNow:iso(base),results:[],duplicates:0,inOrder:true});
  for(const input of [null,{}, {action:'status',confirmed:true},{action:'cancel',extra:true},
    {action:'start',targetSeconds:6,burst:false,confirmed:true},{action:'start',targetSeconds:5,burst:0,confirmed:true},
    {action:'start',targetSeconds:5,burst:false,confirmed:false}])assert.throws(()=>talkAcceptance(f.hub,f.id,'room',input),{code:'invalid_input'});
  assert.throws(()=>talkAcceptance(f.hub,'a'.repeat(151),'room',{action:'status'}),{code:'invalid_input'});
  assert.throws(()=>talkAcceptance(f.hub,f.id,'r'.repeat(151),{action:'status'}),{code:'invalid_input'});
});

test('start 只建立單次代碼並綁定目前連線、MID、世代與指定 Talk 範圍，不呼叫 driver',t=>{
  const f=fixture(t),calls=[];f.driver.send=(...args)=>calls.push(args);f.driver.read=(...args)=>calls.push(args);f.driver.recentTalk=(...args)=>calls.push(args);
  const waiting=start(f,{targetSeconds:105,burst:true});
  assert.equal(waiting.state,'waiting');assert.equal(waiting.targetSeconds,105);assert.equal(waiting.burst,true);
  assert.equal(waiting.codes.length,3);assert.equal(new Set(waiting.codes).size,3);assert.ok(waiting.codes.every(code=>/^LB-[A-Za-z0-9_-]{12}$/.test(code)));
  assert.equal(waiting.expiresAt,iso(base+600000));assert.equal(waiting.pollStartedAt,iso(base));assert.deepEqual(calls,[]);
});

test('只接受啟動後同房、非本人且已 ACK 的新封存，完成後不再輸出代碼',t=>{
  const f=fixture(t),waiting=start(f),poll=base+1000,messageAt=poll+5000,sequence=archived(f,{text:waiting.codes[0],messageAt,archiveAt:messageAt+100});
  f.runtime.talkPoll={...f.runtime.talkPoll,startedAt:iso(poll)};t.mock.timers.setTime(messageAt+300);
  const complete=observeAcceptance(f.hub,f.id,[sample(sequence,{poll,received:messageAt+20,stored:messageAt+100,acked:messageAt+200})]);
  assert.deepEqual(complete.results,[{index:1,offsetMs:5000,lagMs:100,withinTarget:true}]);
  assert.equal(complete.state,'complete');assert.deepEqual(complete.codes,[]);assert.equal(complete.duplicates,0);assert.equal(complete.inOrder,true);
  assert.deepEqual(talkAcceptance(f.hub,f.id,'room',{action:'status'}),complete);
});

test('超出目標 ±3 秒仍保留實測結果，但明確標成未達標',t=>{
  const f=fixture(t),waiting=start(f),poll=base+1000,messageAt=poll+9000;
  const sequence=archived(f,{text:waiting.codes[0],messageAt,archiveAt:messageAt+80});t.mock.timers.setTime(messageAt+200);
  const complete=observeAcceptance(f.hub,f.id,[sample(sequence,{poll,received:messageAt+20,stored:messageAt+80,acked:messageAt+120})]);
  assert.deepEqual(complete.results,[{index:1,offsetMs:9000,lagMs:80,withinTarget:false}]);assert.equal(complete.state,'complete');
});

test('跨輪收到的訊息可保留負 offset，不會被誤判為漏收',t=>{
  const f=fixture(t),waiting=start(f),messageAt=base+1000,poll=base+5000;
  const sequence=archived(f,{text:waiting.codes[0],messageAt,archiveAt:base+6100});t.mock.timers.setTime(base+6300);
  const complete=observeAcceptance(f.hub,f.id,[sample(sequence,{poll,received:base+6000,stored:base+6100,acked:base+6200})]);
  assert.deepEqual(complete.results,[{index:1,offsetMs:-4000,lagMs:5100,withinTarget:false}]);assert.equal(complete.state,'complete');
});

test('burst 依實際收到順序呈現，重複代碼只計數，不冒充缺少項目',t=>{
  const f=fixture(t),waiting=start(f,{targetSeconds:30,burst:true}),poll=base+1000;
  t.mock.timers.setTime(base+40000);
  const add=(code,n)=>{const messageAt=poll+30000+n;return sample(archived(f,{text:code,messageAt,archiveAt:messageAt+100}),{poll,received:messageAt+20,stored:messageAt+100,acked:messageAt+200});};
  let state=observeAcceptance(f.hub,f.id,[add(waiting.codes[1],0),add(waiting.codes[1],1),add(waiting.codes[0],2)]);
  assert.equal(state.state,'waiting');assert.deepEqual(state.results.map(row=>row.index),[2,1]);assert.equal(state.duplicates,1);assert.equal(state.inOrder,false);
  state=observeAcceptance(f.hub,f.id,[add(waiting.codes[2],3)]);
  assert.equal(state.state,'complete');assert.deepEqual(state.results.map(row=>row.index),[2,1,3]);assert.equal(state.duplicates,1);assert.equal(state.inOrder,false);
});

test('歷史、錯房、本人、未知發言者、不可讀、無效時間、無 ACK 與重播都不列入結果',t=>{
  const f=fixture(t),old=archived(f,{text:'old',messageAt:base-1000}),waiting=start(f),code=waiting.codes[0],poll=base+1000;
  const candidates=[
    sample(old,{poll}),
    sample(archived(f,{chatId:'other',text:code,messageAt:base+6000}),{poll}),
    sample(archived(f,{text:code,senderId:'self-mid',messageAt:base+6000}),{poll}),
    sample(archived(f,{text:code,senderId:'',messageAt:base+6000}),{poll}),
    sample(archived(f,{text:code,messageAt:base+6000,unreadable:1}),{poll}),
    sample(archived(f,{text:code,messageAt:null,archiveAt:base+6100}),{poll}),
    {...sample(archived(f,{text:code,messageAt:base+6000}),{poll}),ackedAt:base},
    sample(archived(f,{text:code,messageAt:base-1}),{poll})
  ];
  t.mock.timers.setTime(base+10000);
  const state=observeAcceptance(f.hub,f.id,candidates);
  assert.equal(state.state,'waiting');assert.deepEqual(state.results,[]);assert.equal(state.duplicates,0);
  const valid=sample(archived(f,{text:code,messageAt:base+6001}),{poll,received:base+6021,stored:base+6101,acked:base+6201});
  const done=observeAcceptance(f.hub,f.id,[valid,valid]);assert.equal(done.state,'complete');assert.equal(done.results.length,1);assert.equal(done.duplicates,0);
});

test('斷線、driver/MID/監控世代或 scope 改變、停止監控都永久使當次驗收失效',async t=>{
  const mutations=[
    f=>{f.runtime.status='disconnected';},f=>{f.runtime.driver={ready:true};},f=>{f.runtime.profile.mid='changed';},
    f=>{f.runtime.monitorRevision=8;},f=>{f.store.setSetting(`chatScopeRevision:${f.id}`,4);},
    f=>{f.store.setSetting(`monitor:${f.id}`,false);},f=>{f.store.designate(f.id,'room',false);},f=>{f.hub.stopping=true;}
  ];
  for(const [index,mutate] of mutations.entries())await t.test('失效邊界 '+index,t=>{
    const f=fixture(t),waiting=start(f);mutate(f);
    const invalid=talkAcceptance(f.hub,f.id,'room',{action:'status'});assert.equal(invalid.state,'invalidated');assert.deepEqual(invalid.codes,[]);
    assert.equal(observeAcceptance(f.hub,f.id,[]).state,'invalidated');assert.doesNotMatch(JSON.stringify(invalid),new RegExp(waiting.codes[0]));
  });
});

test('完成或部分完成後若 MID／scope 改變，status 不回傳舊結果',async t=>{
  await t.test('完成後 MID 改變',t=>{
    const f=fixture(t),waiting=start(f),poll=base+1000,messageAt=base+6000;
    const sequence=archived(f,{text:waiting.codes[0],messageAt,archiveAt:base+6100});t.mock.timers.setTime(base+6300);
    assert.equal(observeAcceptance(f.hub,f.id,[sample(sequence,{poll,received:base+6020,stored:base+6100,acked:base+6200})]).state,'complete');
    f.runtime.profile.mid='replacement-mid';
    const state=talkAcceptance(f.hub,f.id,'room',{action:'status'});assert.equal(state.state,'invalidated');assert.deepEqual(state.results,[]);assert.deepEqual(state.codes,[]);
  });
  await t.test('部分完成後 scope 改變',t=>{
    const f=fixture(t),waiting=start(f,{burst:true}),poll=base+1000,messageAt=base+6000;
    const sequence=archived(f,{text:waiting.codes[0],messageAt,archiveAt:base+6100});t.mock.timers.setTime(base+6300);
    assert.equal(observeAcceptance(f.hub,f.id,[sample(sequence,{poll,received:base+6020,stored:base+6100,acked:base+6200})]).results.length,1);
    f.store.setSetting(`chatScopeRevision:${f.id}`,4);
    const state=talkAcceptance(f.hub,f.id,'room',{action:'status'});assert.equal(state.state,'invalidated');assert.deepEqual(state.results,[]);assert.deepEqual(state.codes,[]);
  });
});

test('10 分鐘即使沒有 status 也主動到期並釋放結果',t=>{
  t.mock.method(performance,'now',()=>100);
  const f=fixture(t),waiting=start(f),poll=base+1000,messageAt=base+6000;
  const sequence=archived(f,{text:waiting.codes[0],messageAt,archiveAt:base+6100});t.mock.timers.setTime(base+6300);
  assert.equal(observeAcceptance(f.hub,f.id,[sample(sequence,{poll,received:base+6020,stored:base+6100,acked:base+6200})]).state,'complete');
  t.mock.timers.tick(600000);
  const expired=talkAcceptance(f.hub,f.id,'room',{action:'status'});assert.equal(expired.state,'expired');assert.deepEqual(expired.results,[]);assert.deepEqual(expired.codes,[]);
});

test('替換與取消驗收會清理原計時器',t=>{
  const f=fixture(t),clear=globalThis.clearTimeout;let cleared=0;
  t.mock.method(globalThis,'clearTimeout',timer=>{cleared++;return clear(timer);});
  start(f);start(f,{targetSeconds:30});assert.equal(cleared,1);
  talkAcceptance(f.hub,f.id,'room',{action:'cancel'});assert.equal(cleared,2);
});

test('單調期限、取消與換房不讓舊代碼或舊 ACK 復活',t=>{
  let monotonic=100;t.mock.method(performance,'now',()=>monotonic);
  const f=fixture(t),waiting=start(f);monotonic+=600000;t.mock.timers.setTime(base+600000);
  assert.equal(talkAcceptance(f.hub,f.id,'room',{action:'status'}).state,'expired');
  assert.equal(talkAcceptance(f.hub,f.id,'room',{action:'cancel'}).state,'inactive');
  assert.equal(talkAcceptance(f.hub,f.id,'other',{action:'status'}).state,'inactive');
  const sequence=archived(f,{text:waiting.codes[0],messageAt:base+1,archiveAt:base+2});
  assert.equal(observeAcceptance(f.hub,f.id,[sample(sequence,{poll:base,stored:base+2,acked:base+3})]),undefined);
});

test('未連線、非指定房、非 Talk 房與未就緒接收器一律拒絕 start',async t=>{
  for(const [index,setup] of [
    f=>{f.runtime.status='disconnected';},f=>{f.store.designate(f.id,'room',false);},
    f=>{f.store.db.prepare("UPDATE chats SET kind='openchat' WHERE account_id=? AND id='room'").run(f.id);},
    f=>{f.runtime.monitorStreams.talk.ready=false;},f=>{f.runtime.monitorStreams.talk.status='retrying';}
  ].entries())await t.test('拒絕邊界 '+index,t=>{
    const f=fixture(t);setup(f);assert.throws(()=>start(f),error=>['account_disconnected','scope_denied','talk_acceptance_unavailable'].includes(error.code));
  });
});

test('切房取消僅適用原驗收，延遲取消不可中止同房新一輪',t=>{
  const f=fixture(t),a=start(f),b=start(f);
  assert.match(a.trialId,/^[a-zA-Z0-9_-]{16}$/);
  const cancel=trialId=>talkAcceptance(f.hub,f.id,'room',{action:'cancel',trialId});
  assert.throws(()=>cancel('bad'),{code:'invalid_input'});
  cancel(a.trialId);
  assert.equal(talkAcceptance(f.hub,f.id,'room',{action:'status'}).trialId,b.trialId);
  cancel(b.trialId);
  const sequence=archived(f,{text:b.codes[0],messageAt:base+5100});
  t.mock.timers.setTime(base+6000);
  assert.equal(observeAcceptance(f.hub,f.id,[sample(sequence,{poll:base,received:base+5120,stored:base+5200,acked:base+5300})]),undefined);
});
