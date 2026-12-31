import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {saveTalkSamples,talkLatency} from '../server/talk-latency.mjs';
import {observeAcceptance,talkAcceptance} from '../server/talk-acceptance.mjs';

const NOW=Date.UTC(2026,11,31,1),ROOM='SYNTHETIC_ROOM';
const iso=ms=>new Date(ms).toISOString();

function latencyFixture(t){
  t.mock.timers.enable({apis:['Date'],now:NOW});
  const store=new Store(':memory:'),id=store.addAccount('Synthetic','demo','IOSIPAD').id;
  store.putChat(id,{id:ROOM,name:'Room',kind:'group'});store.designate(id,ROOM,true);store.setSetting(`monitor:${id}`,true);
  t.after(()=>store.close());
  let key=0;
  const archive=messageAt=>store.db.prepare(`INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at,message_time)
    VALUES(?,?,?,?,?,?,?)`).run(`EVENT_${++key}`,id,ROOM,`MESSAGE_${key}`,'BODY',iso(NOW-300),messageAt).lastInsertRowid;
  return {store,id,archive};
}

function sample(sequence,pollStartedAt=NOW-60000){
  return {sequence,pollStartedAt,receivedAt:NOW-500,decryptStartedAt:NOW-400,decryptMs:5,ipcMs:10,storeMs:20,
    storedAt:NOW-200,checkpointMs:4,ackedAt:NOW-100};
}

function recovery(overrides={}){
  return {previousPollStartedAt:NOW-120000,previousPollEndedAt:NOW-90001,previousPollOutcome:'idle',
    revisionAdvancedAt:NOW-70000,retryWaitMs:250,recoveryReason:'progress_ahead',...overrides};
}

test('跨輪證據以外鍵子表保存，查詢回傳有界 recovery 與跨輪延遲，舊樣本維持原格式',t=>{
  const {store,id,archive}=latencyFixture(t),old=archive(NOW-1000),cross=archive(NOW-90000);
  saveTalkSamples(store,id,[sample(old),{...sample(cross),recovery:recovery()}]);
  const result=talkLatency(store,id,ROOM),oldItem=result.items.find(item=>item.sequence===old),crossItem=result.items.find(item=>item.sequence===cross);
  assert.equal(Object.hasOwn(oldItem.stages,'recovery'),false);
  assert.deepEqual(crossItem.stages.recovery,{...recovery(),crossPollDelayMs:30000});
  assert.ok(Object.values(store.db.prepare('SELECT * FROM talk_latency WHERE sequence=?').get(cross)).every(Number.isSafeInteger));
  assert.deepEqual({...store.db.prepare('SELECT * FROM talk_latency_recovery WHERE sequence=?').get(cross)},{sequence:cross,...recovery()});
  store.db.prepare('DELETE FROM messages WHERE seq=?').run(cross);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM talk_latency_recovery').get().n,0);
});

test('非法、污染、非跨輪或不同步的 recovery 會連同樣本拒絕，既有階段不受損壞子列污染',t=>{
  const {store,id,archive}=latencyFixture(t),bad=[
    r=>({...r,unknown:1}),
    r=>({...r,previousPollStartedAt:-1}),
    r=>({...r,previousPollStartedAt:8640000000000001}),
    r=>({...r,previousPollEndedAt:NOW-50000}),
    r=>({...r,previousPollOutcome:'unknown'}),
    r=>({...r,revisionAdvancedAt:NOW-130000}),
    r=>({...r,retryWaitMs:-1}),
    r=>({...r,retryWaitMs:1.5}),
    r=>({...r,retryWaitMs:31002}),
    r=>({...r,recoveryReason:'message_missing'})
  ];
  for(const mutate of bad)saveTalkSamples(store,id,[{...sample(archive(NOW-90000)),recovery:mutate(recovery())}]);
  saveTalkSamples(store,id,[{...sample(archive(NOW-60000)),recovery:recovery()}]);
  saveTalkSamples(store,id,[{...sample(archive(NOW-90000)),recovery:null}]);
  saveTalkSamples(store,id,[{...sample(archive(NOW-90000)),recovery:recovery(),extra:true}]);
  const valid=archive(NOW-90000);saveTalkSamples(store,id,[{...sample(valid),recovery:recovery({retryWaitMs:31001})}]);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM talk_latency').get().n,1);
  store.db.prepare('UPDATE talk_latency_recovery SET previousPollEndedAt=? WHERE sequence=?').run(NOW,valid);
  const stages=talkLatency(store,id,ROOM).items.find(item=>item.sequence===valid).stages;
  assert.equal(Object.hasOwn(stages,'recovery'),false);
});

function acceptanceFixture(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:NOW});
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic','demo','IOSIPAD');
  store.putChat(account.id,{id:ROOM,name:'Room',kind:'group'});store.designate(account.id,ROOM,true);
  store.setSetting(`monitor:${account.id}`,true);store.setSetting(`monitorRevision:${account.id}`,7);store.setSetting(`chatScopeRevision:${account.id}`,3);
  const driver={ready:true},runtime={status:'connected',driver,profile:{mid:'self'},monitorRevision:7,
    monitorStreams:{demo:{channel:'demo',status:'running',ready:true}},talkPoll:{startedAt:iso(NOW),revision:7,mid:'self',scope:3,clean:true}};
  const hub={store,vault,runtime:new Map([[account.id,runtime]]),stopping:false,record:id=>store.account(id)};
  t.after(()=>store.close());
  return {store,vault,hub,runtime,id:account.id};
}

function acceptanceMessage(f,text,messageAt,archiveAt){
  const event=randomUUID(),message={id:randomUUID(),senderId:'other',text,timestamp:iso(messageAt),contentType:'NONE'};
  return Number(f.store.db.prepare(`INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at,message_time,unreadable)
    VALUES(?,?,?,?,?,?,?,0)`).run(event,f.id,ROOM,message.id,f.vault.seal(message,`message:${event}`),iso(archiveAt),messageAt).lastInsertRowid);
}

test('驗收接受完全合法的跨輪證據，但拒絕含額外欄位的 optional recovery',t=>{
  const f=acceptanceFixture(t),waiting=talkAcceptance(f.hub,f.id,ROOM,{action:'start',targetSeconds:5,burst:false,confirmed:true});
  const poll=NOW+5000,messageAt=NOW+1000,sequence=acceptanceMessage(f,waiting.codes[0],messageAt,NOW+6100);
  t.mock.timers.setTime(NOW+6300);
  const row={...sample(sequence,poll),receivedAt:NOW+6000,decryptStartedAt:NOW+6000,storedAt:NOW+6100,ackedAt:NOW+6200,
    recovery:{previousPollStartedAt:NOW,previousPollEndedAt:NOW+4000,previousPollOutcome:'success',revisionAdvancedAt:NOW+4500,
      retryWaitMs:0,recoveryReason:'normal'}};
  const complete=observeAcceptance(f.hub,f.id,[row]);
  assert.equal(complete.state,'complete');assert.deepEqual(complete.results,[{index:1,offsetMs:-4000,lagMs:5100,withinTarget:false}]);

  t.mock.timers.setTime(NOW+10000);
  const next=talkAcceptance(f.hub,f.id,ROOM,{action:'start',targetSeconds:5,burst:false,confirmed:true}),nextPoll=NOW+15000,nextAt=NOW+11000;
  const poisoned={...sample(acceptanceMessage(f,next.codes[0],nextAt,NOW+16100),nextPoll),receivedAt:NOW+16000,decryptStartedAt:NOW+16000,
    storedAt:NOW+16100,ackedAt:NOW+16200,recovery:{...recovery({previousPollStartedAt:NOW+10000,previousPollEndedAt:NOW+14000,
      revisionAdvancedAt:null,retryWaitMs:0,recoveryReason:'retry'}),extra:1}};
  t.mock.timers.setTime(NOW+16300);
  assert.equal(observeAcceptance(f.hub,f.id,[poisoned]).state,'waiting');
});
