import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.mjs';
import {initializeTalkLatency,saveTalkSamples,talkLatency} from '../server/talk-latency.mjs';

const DAY=86400000,NOW=Date.UTC(2026,11,1,1),room='SYNTHETIC_ROOM';
const iso=ms=>new Date(ms).toISOString();
function setup(t,path=':memory:'){
  t.mock.timers.enable({apis:['Date'],now:NOW});
  const store=new Store(path);
  t.after(()=>store.close());
  initializeTalkLatency(store.db);
  function add(){
    const id=store.addAccount('Synthetic','demo','IOSIPAD').id;
    store.setSetting(`monitor:${id}`,true);
    for(const [chat,kind] of [[room,'group'],['other','direct'],['square','openchat'],['off','group']]){
      store.putChat(id,{id:chat,name:chat,kind});
      if(chat!=='off')store.designate(id,chat,true);
    }
    return id;
  }
  const id=add(),other=add();
  let key=0;
  const insert=store.db.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at,message_time) VALUES(?,?,?,?,?,?,?)');
  function archive(account=id,chat=room,at=iso(Date.now()-10),timestamp=Date.now()-104010){
    key++;
    return insert.run('EVENT_'+key,account,chat,'MESSAGE_'+key,'BODY',at,timestamp).lastInsertRowid;
  }
  return {store,id,other,archive};
}
function sample(sequence,now=Date.now()){
  return {sequence,pollStartedAt:now-110000,receivedAt:now-50,decryptStartedAt:now-30,decryptMs:5,
    ipcMs:13,storeMs:7,storedAt:now-5,checkpointMs:3,ackedAt:now};
}
const count=store=>store.db.prepare('SELECT COUNT(*) AS n FROM talk_latency').get().n;

test('Talk 延遲以指定房間的封存序號分頁，保留舊訊息和負時差，僅回傳實測階段',t=>{
  const {store,id,other,archive}=setup(t);
  const invalid=archive(id,room,'BODY',null),ahead=archive(id,room,iso(NOW-10),NOW+90),latest=archive();
  archive(id,'other');archive(other);
  const {sequence,...stages}=sample(latest);
  saveTalkSamples(store,id,[sample(latest)]);
  saveTalkSamples(store,id,[{...sample(latest),decryptMs:0}]);
  assert.deepEqual(talkLatency(store,id,room,{limit:2}),{items:[
    {sequence,messageAt:iso(NOW-104010),archiveAt:iso(NOW-10),lagMs:104000,stages},
    {sequence:ahead,messageAt:iso(NOW+90),archiveAt:iso(NOW-10),lagMs:-100,stages:null}
  ],hasMore:true,nextBefore:ahead});
  assert.deepEqual(talkLatency(store,id,room,{before:ahead}),{items:[
    {sequence:invalid,messageAt:null,archiveAt:null,lagMs:null,stages:null}
  ],hasMore:false,nextBefore:null});
  assert.ok(Object.values(store.db.prepare('SELECT * FROM talk_latency').get()).every(Number.isSafeInteger));
  store.db.prepare('DELETE FROM messages WHERE seq=?').run(latest);
  assert.equal(count(store),0);
});

test('Talk 診斷拒絕非指定房、跨帳號、監控停用、異常階段與額外欄位',t=>{
  const {store,id,other,archive}=setup(t);
  const seq=archive();
  saveTalkSamples(store,id,[archive(other),archive(id,'square'),archive(id,'off')].map(n=>sample(n)));
  for(const bad of [{chatId:'other'},{text:'BODY'},{sequence:'1'},{storedAt:NOW-5000},{ackedAt:NOW+1},{ipcMs:-1},
    {decryptMs:1.5},{checkpointMs:NaN},{receivedAt:NOW-20},{storeMs:50000},{pollStartedAt:0}]){
    saveTalkSamples(store,id,[{...sample(seq),...bad}]);
  }
  saveTalkSamples(store,id,Array(101).fill(sample(seq)));
  store.setSetting(`monitor:${id}`,false);
  saveTalkSamples(store,id,[sample(seq)]);
  assert.equal(count(store),0);
  assert.equal(talkLatency(store,id,room).items[0].stages,null);
  for(const chat of ['square','off','missing'])assert.throws(()=>talkLatency(store,id,chat),{code:'scope_denied'});
  for(const input of [{limit:'1'},{limit:0},{limit:101},{before:0},{before:1.5},{before:2**53}]){
    assert.throws(()=>talkLatency(store,id,room,input),{code:'invalid_input'});
  }
});

test('Talk 只保留各帳號最新一萬筆階段，過期即隱藏，分批清理不動訊息',t=>{
  const {store,id,other,archive}=setup(t);
  const first=archive(),foreign=archive(other);
  saveTalkSamples(store,other,[sample(foreign)]);
  saveTalkSamples(store,id,[sample(first)]);
  for(let batch=0;batch<100;batch++){
    const rows=Array.from({length:100},()=>sample(archive()));
    saveTalkSamples(store,id,rows);
  }
  assert.equal(count(store),10001);
  assert.equal(talkLatency(store,id,room,{before:foreign}).items[0].stages,null);
  assert.ok(talkLatency(store,other,room).items[0].stages);
  t.mock.timers.setTime(NOW+30*DAY);
  const old=talkLatency(store,id,room).items;
  assert.equal(old.length,30);
  assert.ok(old.every(row=>row.stages===null&&row.lagMs===104000));
  saveTalkSamples(store,id,[sample(archive())]);
  assert.equal(count(store),9902);
  initializeTalkLatency(store.db);
  assert.equal(count(store),9802);
  assert.equal(store.archived(id,room).messages,10002);
});

test('Talk 診斷遇寫鎖即放棄，還原等候時間，不能提交或回滾主交易',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linebridge-latency-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'synthetic.sqlite'),{store,id,archive}=setup(t,path);
  const row=sample(archive()),writer=new DatabaseSync(path);
  t.after(()=>writer.close());
  writer.exec('BEGIN IMMEDIATE');
  const start=performance.now();
  saveTalkSamples(store,id,[row]);
  assert.ok(performance.now()-start<1000);
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout,5000);
  writer.exec('ROLLBACK');
  store.transaction(()=>{store.setSetting('synthetic',true);saveTalkSamples(store,id,[row]);});
  assert.equal(store.setting('synthetic'),true);
  assert.equal(count(store),0);
  saveTalkSamples(store,id,[row]);
  assert.equal(count(store),1);
});

test('Talk 批次中途失敗時不留部分紀錄，授權與階段資料在查詢當下重新核對',t=>{
  const {store,id,archive}=setup(t);
  assert.deepEqual(talkLatency(store,id,room),{items:[],hasMore:false,nextBefore:null});
  const rows=[sample(archive()),sample(archive(id,'other'))];
  store.db.exec(`CREATE TRIGGER interrupt_latency BEFORE INSERT ON talk_latency
    WHEN EXISTS(SELECT 1 FROM talk_latency) BEGIN SELECT RAISE(ABORT,'SYNTHETIC_SECRET'); END`);
  saveTalkSamples(store,id,rows);
  assert.equal(count(store),0);
  store.db.exec('DROP TRIGGER interrupt_latency');
  saveTalkSamples(store,id,rows);
  assert.equal(count(store),2);
  assert.equal(talkLatency(store,id,'other').items[0].sequence,rows[1].sequence);
  store.designate(id,'other',false);
  assert.throws(()=>talkLatency(store,id,'other'),{code:'scope_denied'});
  store.db.exec('UPDATE talk_latency SET decryptMs=-1');
  assert.equal(talkLatency(store,id,room).items[0].stages,null);
  store.removeAccount(id);
  assert.equal(count(store),0);
  assert.throws(()=>talkLatency(store,id,room),{code:'scope_denied'});
});
