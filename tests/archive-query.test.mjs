import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {initializeSearch} from '../server/search.mjs';

async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  t.after(()=>{hub.close();store.close();});
  const account=async label=>{
    const {id}=await hub.addAccount({label,kind:'demo'});
    for(const c of ['demo-group','demo-openchat'])hub.designate(id,c,true);
    await hub.monitor(id,true);return id;
  };
  const id=await account('A'),second=await account('B'),chatId='demo-group',scope={accountId:id,chatId};
  const token=hub.createToken({name:'reader',grants:[{accountId:id,read:true,send:false,chatIds:[chatId]}]}),actor=hub.authenticate(token.token);
  let next=0;
  const add=(fields={},chat=chatId,accountId=id)=>hub.capture(accountId,chat,{id:'m'+(++next),senderId:'one',text:'needle',contentType:'NONE',timestamp:'2026-01-01T00:00:00Z',...fields});
  return {hub,store,vault,id,second,scope,add,actor,token};
}

test('最近事件只計算可見項目，取消聊天室後可讀滿 100 筆且可銜接增量',async t=>{
  const {hub,id,second,add,actor}=await fixture(t),expected=[];
  for(let i=0;i<100;i++){expected.push(add());add({},'demo-group',second);}
  for(let i=0;i<101;i++)add({},'demo-openchat');
  const latest=who=>hub.events(who,id,undefined,undefined,undefined,100);
  assert.deepEqual(latest(actor).events.map(e=>e.sequence),expected);
  hub.designate(id,'demo-openchat',false);
  const page=latest(adminActor);assert.deepEqual(page.events.map(e=>e.sequence),expected);assert.equal(page.cursor,expected.at(-1));
  assert.deepEqual(hub.events(actor,id,undefined,undefined,'demo-group',2).events.map(e=>e.sequence),expected.slice(-2));
  const fresh=add();assert.deepEqual(hub.events(actor,id,page.cursor).events.map(e=>e.sequence),[fresh]);
  for(const n of [0,101,1.5,null])assert.throws(()=>hub.events(actor,id,undefined,undefined,undefined,n));
  assert.throws(()=>hub.events(actor,id,0,1,undefined,3));
});

test('純時間、發送者與類型可分開或合併，保留非文字訊息、遮罩與聊天室權限',async t=>{
  const {hub,store,actor,add,id,second}=await fixture(t);
  const first=add({text:'驗證碼 456789'}),image=add({contentType:'1',text:'',senderId:'two'}),audio=add({contentType:'AUDIO',senderId:'two',text:''});
  add({timestamp:'2026-01-02T00:00:00Z'});add({timestamp:null});add({},'demo-openchat');add({},'demo-group',second);
  store.setSetting('maskCodes:'+id,true);
  const time={startTime:'2026-01-01T08:00:00+08:00',endTime:'2026-01-02T00:00:00Z'};
  const results=filter=>hub.search(actor,filter).results,seq=filter=>results(filter).map(r=>r.sequence);
  assert.deepEqual(seq(time),[audio,image,first]);assert.equal(results(time)[2].message.codesMasked,true);
  assert.deepEqual(seq({senderId:'two'}),[audio,image]);assert.deepEqual(seq({contentType:'IMAGE'}),[image]);
  assert.deepEqual(seq({...time,senderId:'two',contentType:'3'}),[audio]);assert.deepEqual(seq({contentType:'NONE',query:'needle',senderId:'two'}),[]);
  assert.deepEqual(seq({...time,before:image}),[first]);assert.deepEqual(seq({senderId:'TWO'}),[]);
  for(const body of [{},{accountId:id},{query:''},{senderId:' '},{contentType:'x y'},{radius:1,query:'q'}])assert.throws(()=>hub.search(actor,body));
});

test('前後文限定同一帳號聊天室與實際存在的錨點，依封存順序列出並重新驗權',async t=>{
  const {hub,store,actor,scope,add,id,second,token}=await fixture(t);
  add();const before=add(),other=add({},'demo-openchat'),around=add({text:'驗證碼 456789'});add({},'demo-group',second);const after=add();add();
  const body={...scope,around,radius:1};store.setSetting('maskCodes:'+id,true);
  const page=hub.search(actor,body);assert.deepEqual(page.results.map(e=>e.sequence),[before,around,after]);
  assert.equal(page.results[1].message.codesMasked,true);assert.equal(page.hasMore,false);
  for(const extra of [{around:other},{around:0},{radius:26},{query:'needle'},{before:1},{limit:1},{chatId:undefined},{chatId:'demo-openchat'}])assert.throws(()=>hub.search(actor,{...body,...extra}));
  store.revoke(token.id);assert.throws(()=>hub.search(actor,body),{code:'invalid_token'});
});

test('發送者條件仍可越過空白候選頁，較冷門聊天室的關鍵字搜尋排除其他聊天室的較新列',async t=>{
  const {hub,store,scope,actor,add}=await fixture(t);
  const first=add({senderId:'rare'});
  for(let i=0;i<500;i++)add();
  const page=hub.search(actor,{senderId:'rare'});assert.deepEqual(page.results,[]);assert.equal(page.hasMore,true);
  assert.deepEqual(hub.search(actor,{senderId:'rare',before:page.nextBefore}).results.map(e=>e.sequence),[first]);
  for(let i=0;i<1000;i++)add({},'demo-openchat');
  let visits=0;store.db.function('visit',()=>{visits++;return 1;});
  store.db.exec('CREATE TEMP VIEW messages AS SELECT * FROM main.messages WHERE visit()');
  const found=hub.search(actor,{...scope,query:'needle',limit:30});
  const narrow=visits;visits=0;
  const deep=hub.search(adminActor,{query:'needle',before:501,limit:30});
  assert.equal(deep.results[0].sequence,500);assert.ok(visits<=32,'深分頁不重掃較新命中列，實際 '+visits);
  assert.equal(found.results.length,30);assert.ok(narrow<=36,'只走訪本聊天室的範圍及必要的邊界查詢，實際 '+narrow);
});

test('舊計數依加密訊息校正且不改變訊息、事件或索引版本',async t=>{
  const {hub,store,vault,id,add}=await fixture(t);add({unavailableReason:'synthetic'});add();
  const saved=store.db.prepare('SELECT seq,cipher FROM messages').all();
  store.db.exec('UPDATE messages SET unreadable=NULL');store.setSetting('unreadable:'+id+':demo-group',99);
  initializeSearch(store,vault);initializeSearch(store,vault);
  assert.equal(hub.view(store.account(id)).monitor.unreadableMessages,1);
  assert.deepEqual(store.db.prepare('SELECT seq,cipher FROM messages').all(),saved);
  assert.deepEqual(store.db.prepare('SELECT unreadable FROM messages ORDER BY seq').all().map(r=>r.unreadable),[1,0]);
  assert.equal(store.setting('unreadable:'+id+':demo-group',null),null);
});

test('第二批校正失敗時連同第一批回滾，重試後不重寫既有索引或密文',async t=>{
  const {store,vault,add,id}=await fixture(t);
  for(let i=0;i<202;i++)add(i%2?{}:{unavailableReason:'synthetic'});
  const prior=store.db.prepare('SELECT seq,cipher FROM messages ORDER BY seq').all();
  store.db.exec("UPDATE messages SET unreadable=NULL; CREATE TRIGGER stop_backfill BEFORE UPDATE OF unreadable ON messages WHEN new.seq=201 BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  store.setSetting('unreadable:'+id+':demo-group',999);
  assert.throws(()=>initializeSearch(store,vault),/synthetic/);
  assert.equal(store.db.prepare('SELECT count(*) n FROM messages WHERE unreadable IS NULL').get().n,202);
  assert.equal(store.setting('unreadable:'+id+':demo-group'),999);
  store.db.exec('DROP TRIGGER stop_backfill');
  initializeSearch(store,vault);
  assert.equal(store.db.prepare('SELECT sum(unreadable) n FROM messages').get().n,101);
  assert.deepEqual(store.db.prepare('SELECT seq,cipher FROM messages ORDER BY seq').all(),prior);
  assert.equal(store.db.prepare('SELECT count(*) n FROM message_search').get().n,202);
  initializeSearch(store,{unseal(){assert.fail('已完成的校正不應再次解密');}});
});

test('受限帳號的事件、時間、類型與上下文不解密任何未授權訊息，記錄排除查詢內容',async t=>{
  const {hub,actor,id,second,vault,scope,store,add}=await fixture(t);
  const around=add({senderId:'private-synthetic'});
  const outside=add({},'demo-openchat');add({},'demo-group',second);
  const permitted=store.db.prepare('SELECT cipher FROM messages WHERE seq=?').get(around).cipher;
  const decode=vault.unseal.bind(vault);let reads=0;
  vault.unseal=(data,tag)=>{if(tag.startsWith('message:')){assert.equal(data===permitted,true);reads++;}return decode(data,tag);};
  const input={...scope,around};
  for(const body of [{startTime:'2025-01-01T00:00:00Z'},{senderId:'private-synthetic'},{contentType:'NONE'},input])assert.equal(hub.search(actor,body).results.length,1);
  assert.equal(hub.events(actor,id,undefined,undefined,undefined,1).events.length,1);
  assert.equal(reads,5);
  assert.throws(()=>hub.search(actor,{...input,around:outside}),{code:'message_not_found'});
  assert.throws(()=>hub.search(actor,{...input,chatId:'demo-openchat'}),{code:'scope_denied'});
  const write=hub.authenticate(hub.createToken({name:'send',grants:[{accountId:id,read:false,send:true}]}).token);
  assert.throws(()=>hub.search(write,input),{code:'scope_denied'});
  store.setSetting('aiEnabled',false);
  assert.throws(()=>hub.search(actor,input),{code:'gateway_paused'});
  assert.equal(reads,5);
  assert.doesNotMatch(JSON.stringify(store.audits().filter(e=>e.action==='messages.search')),/private-synthetic|around|senderId|contentType|startTime/);
});
