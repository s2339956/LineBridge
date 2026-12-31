import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor,localActor} from '../server/hub.mjs';

const period={period:'day',date:'2026-12-31',offset:'+08:00'};
async function setup(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'Demo',kind:'demo'}),chatId='demo-group';
  for(const chat of [chatId,'demo-openchat'])hub.designate(id,chat,true);
  await hub.monitor(id,true);
  let serial=0;
  const add=(text,fields={},chat=chatId)=>hub.capture(id,chat,{id:'m'+(++serial),timestamp:'2026-12-31T00:00:00Z',senderId:'peer',senderName:'甲',text,contentType:'NONE',...fields});
  function token(read=true){return hub.authenticate(hub.createToken({name:'synthetic',grants:[{accountId:id,read,send:!read,chatIds:[chatId]}]}).token);}
  const one=token(),two=token(),send=token(false);
  const run=(actor,action,opts={})=>hub.knowledge(actor,{accountId:id,chatId,action,...opts});
  const admin=(action,opts)=>run(adminActor,action,opts);
  const configure=(writers=[one.id],extra={})=>admin('configure',{autoDay:false,autoWeek:false,writerIds:writers,offset:'+08:00',confirmed:true,revision:admin('settings').revision,...extra});
  const prepare=(actor=one,overrides={})=>run(actor,'prepare',{...period,...overrides});
  const submit=(batch,items,actor=one,override={})=>run(actor,'commit',{...period,batchId:batch.batchId,through:batch.through,items:items??[{kind:'digest',title:'本批重點',sources:[batch.through]}],...override});
  return {store,vault,hub,id,chatId,add,one,two,send,admin,run,prepare,submit,configure};
}

test('管理員核准獨立於傳送權限；不可用舊設定恢復已撤銷授權或重播舊批次',async t=>{
  const {admin,one,two,send,prepare,submit,configure,run,store,id,chatId,add}=await setup(t);
  add('test');const initial=admin('settings');assert.equal(initial.autoDay,false);assert.deepEqual(initial.writerIds,[]);
  for(const actor of [one,send,localActor])assert.throws(()=>prepare(actor),{status:403});
  assert.throws(()=>configure([send.id]),{status:403});
  const permitted=configure([one.id,two.id]);assert.ok(permitted.revision>initial.revision);
  const batch=prepare();assert.throws(()=>submit(batch,undefined,two),{status:409});
  assert.throws(()=>run(one,'configure',{}));assert.throws(()=>run(one,'clearPreview'),{status:403});
  assert.throws(()=>run(one,'prepare',{...period,chatId:'demo-openchat'}),{status:403});
  const revoked=configure([]);assert.throws(()=>prepare(),{status:403});assert.throws(()=>submit(batch),{status:403});
  assert.throws(()=>configure([one.id],{revision:permitted.revision}),{status:409});
  assert.deepEqual(admin('settings').writerIds,[]);
  const again=configure();assert.ok(again.revision>revoked.revision);
  assert.throws(()=>submit(batch),{status:409});assert.equal(prepare().cursor,0);
  store.setTokenGrants(one.id,[{accountId:id,read:true,send:true,chatIds:[chatId]}]);
  assert.throws(()=>prepare(),{status:403});assert.deepEqual(admin('settings').writerIds,[]);
});

test('只在交易成功後推進，支援晚到、冪等重送、不同主體、跨日週與多筆來源',async t=>{
  const {one,two,add,run,configure,prepare,submit,store,admin}=await setup(t);configure([one.id,two.id]);
  add('前一天',{timestamp:'2026-12-30T15:59:59Z'});
  const start=add('本日',{timestamp:'2026-12-30T16:00:00Z'});
  const other=add('不可引用',{},'demo-openchat'),last=add('最後一筆');
  add('隔天',{timestamp:'2026-12-31T16:00:00Z'});add('沒有時間',{timestamp:null});
  const first=prepare();assert.deepEqual(first.messages.map(m=>m.sequence),[start,last]);assert.equal(first.through,last);
  const rows=[{kind:'digest',title:'獨有摘要內容',sources:[start,last]}];
  assert.throws(()=>submit(first,[{...rows[0],sources:[other]}]));assert.throws(()=>submit(first,rows,one,{through:last+1}));
  assert.equal(prepare().cursor,0);
  store.db.exec("CREATE TRIGGER fail_audit BEFORE INSERT ON audit WHEN new.action LIKE 'knowledge.%' BEGIN SELECT RAISE(ABORT,'artificial');END");
  assert.throws(()=>submit(first,rows));store.db.exec('DROP TRIGGER fail_audit');
  assert.equal(prepare().cursor,0);assert.equal(admin('list').items.length,0);
  const late=add('晚到',{timestamp:'2026-12-30T16:02:00Z'});
  assert.equal(submit(first,rows).saved,1);assert.equal(submit(first,rows).replayed,true);
  assert.throws(()=>submit(first,[{...rows[0],title:'其他內容'}]),{status:409});
  assert.equal(prepare().cursor,last);assert.deepEqual(prepare().messages.map(m=>m.sequence),[late]);
  assert.equal(prepare(two).cursor,0);assert.equal(prepare(one,{period:'week'}).cursor,0);
  const item=run(one,'list').items[0];assert.equal(item.title,'獨有摘要內容');assert.deepEqual(item.citations.map(c=>c.sequence),[start,last]);
  assert.equal(item.citations[0].messageId,'m2');assert.equal(run(two,'list').items.length,0);
  assert.throws(()=>run(two,'source',{id:item.id,sequence:start}));assert.throws(()=>run(one,'source',{id:item.id,sequence:late}));
  assert.equal(run(one,'source',{id:item.id,sequence:start}).around,start);
  assert.ok(!JSON.stringify(store.audits()).includes('獨有摘要內容'));
});

test('每一批都要重驗有效期間、撤銷、暫停、遮罩與來源；對已失效的 grant 不先解密',async t=>{
  const {one,two,prepare,submit,run,store,hub,id,add,configure,vault,admin}=await setup(t);configure([one.id,two.id]);
  const seq=add('驗證碼 851302');const batch=prepare();
  store.setSetting('aiEnabled',false);assert.throws(()=>submit(batch),{code:'gateway_paused'});store.setSetting('aiEnabled',true);
  hub.setMaskCodes(id,{enabled:true});assert.throws(()=>submit(batch),{status:409});
  const current=prepare();assert.doesNotMatch(JSON.stringify(current),/851302/);
  submit(current,[{kind:'digest',title:'驗證碼',detail:'851302',sources:[seq]}]);
  assert.doesNotMatch(JSON.stringify(run(one,'list')),/851302/);
  const item=admin('list').items[0];assert.doesNotMatch(JSON.stringify(run(one,'source',{id:item.id,sequence:seq})),/851302/);
  store.setTokenExpiry(two.id,'2001-01-01T00:00:00Z');store.revoke(one.id);
  vault.unseal=()=>assert.fail('不得解密');for(const a of [one,two])assert.throws(()=>run(a,'list'),{code:'invalid_token'});
});

test('刪除同批未引用的來源也會使外部衍生資料與進度失效；管理員獨立清除不刪訊息',async t=>{
  const {hub,id,chatId,admin,configure,add,prepare,submit,store}=await setup(t);configure();
  const first=add('甲');add('乙');const b=prepare();submit(b);
  assert.equal(admin('list').items.length,1);
  hub.purgeArchive(id,chatId,{confirmed:true,sequence:first});
  assert.equal(admin('list').items.length,0);assert.equal(prepare().cursor,0);
  assert.throws(()=>submit(b),{status:409});
  submit(prepare());const review=admin('clearPreview');assert.equal(review.items,1);add('丙');submit(prepare());
  assert.throws(()=>admin('clear',{revision:review.revision,confirmed:true}),{status:409});
  const counts=store.archived(id,chatId);const cleared=admin('clear',{revision:admin('clearPreview').revision,confirmed:true});
  assert.equal(cleared.deleted,2);assert.equal(cleared.walCleared,true);assert.deepEqual(store.archived(id,chatId),counts);
  assert.deepEqual(admin('settings').writerIds,[]);assert.equal(admin('list').items.length,0);
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('分頁無遺漏，僅限管理員改任務與需求狀態，最終報價需人工確認並保留取代版本',async t=>{
  const {add,one,run,admin,prepare,submit,configure}=await setup(t);configure();
  const a=add('先前價格'),b=add('目前價格');const quote={kind:'quote',title:'專案單價',subject:'服務費',customer:'客戶',currency:'TWD'};
  submit(prepare(),[{kind:'digest',title:'摘要',sources:[a,b]},{...quote,amount:'110.00',sources:[a]},{...quote,amount:'95.50',sources:[b]},
    {kind:'task',title:'寄信',sources:[a]},{kind:'requirement',title:'需求調整',customer:'客戶',sources:[b]},{kind:'reply',title:'回覆客戶',sources:[b]}]);
  const first=admin('list',{kind:'quote',limit:1}),next=admin('list',{kind:'quote',before:first.nextBefore,limit:1});
  assert.equal(first.hasMore,true);assert.equal(next.hasMore,false);assert.notEqual(first.items[0].id,next.items[0].id);
  const update=(item,changes)=>admin('update',{id:item.id,version:item.version,changes}).item;
  const prior=update(next.items[0],{status:'confirmed'});assert.equal(prior.status,'confirmed');
  assert.equal(update(first.items[0],{status:'confirmed'}).amount,'95.50');
  const quotes=admin('list',{kind:'quote',query:'服務費'}).items;
  assert.equal(quotes.filter(q=>q.status==='confirmed').length,1);assert.equal(quotes.find(q=>q.id===prior.id).status,'superseded');
  const task=admin('list',{kind:'task'}).items[0];assert.throws(()=>run(one,'update',{id:task.id,version:task.version,changes:{status:'done'}}),{status:403});
  const changed=update(task,{status:'done',assignee:'王先生',due:'2027-01-05'});assert.equal(changed.version,2);
  assert.equal(changed.history[0].status,'open');assert.throws(()=>update(task,{status:'open'}),{status:409});
  assert.doesNotMatch(JSON.stringify(run(one,'list')),/王先生/);
  assert.equal(update(admin('list',{kind:'reply'}).items[0],{status:'done'}).status,'done');
  assert.equal(update(admin('list',{kind:'requirement'}).items[0],{status:'confirmed',detail:'需求已確認'}).history.length,1);
});

test('跨批次回覆只提供發言證據，不逕自結案；未知幣別或缺品項不得標為最終報價',async t=>{
  const {admin,add,prepare,configure,submit}=await setup(t);configure();
  const first=add('明天可以寄出嗎？');
  admin('run',period);
  assert.equal(admin('list',{kind:'reply'}).items[0].laterReplyAt,undefined);
  const replyTime='2026-12-31T01:00:00Z';
  add('預定明天',{senderId:'synthetic',timestamp:replyTime});
  const reply=admin('list',{kind:'reply'}).items[0];assert.equal(reply.laterReplyAt,replyTime);assert.equal(reply.status,'open');
  const b=prepare();
  submit(b,[{kind:'digest',sources:[first],title:'有待確認的報價'},{kind:'quote',title:'報價',subject:'服務',amount:'500',currency:'UNKNOWN',sources:[first]}]);
  const q=admin('list',{kind:'quote'}).items[0];
  const update=changes=>admin('update',{id:q.id,version:q.version,changes});
  assert.throws(()=>update({status:'confirmed'}),{code:'invalid_input'});
  assert.throws(()=>update({status:'confirmed',currency:'TWD',subject:'原文未標示品項（訊息1、金額500）'}),{code:'invalid_input'});
  assert.equal(update({status:'confirmed',currency:'TWD'}).item.status,'confirmed');
});

test('從報價追查同品項或同客戶時不混入相似名稱或內文提及的其他項目',async t=>{
  const {add,admin,prepare,submit,configure}=await setup(t);configure();
  const source=add('合成報價');
  const quote={kind:'quote',title:'方案 A，甲客戶',sources:[source],currency:'TWD',amount:'100',subject:'方案 A',customer:'甲客戶'};
  submit(prepare(),[{kind:'digest',title:'摘要',sources:[source]},quote,
    {...quote,amount:'200',subject:'方案 A PLUS',customer:'甲客戶分店'},
    {...quote,amount:'300',subject:'方案 B',customer:'乙客戶'}]);
  const find=fields=>admin('list',{kind:'quote',...fields}).items.map(q=>q.amount);
  assert.equal(find({query:'方案 A'}).length,3);
  assert.deepEqual(find({query:'方案 ａ',queryField:'subject'}),['100']);
  assert.deepEqual(find({query:'甲客戶',queryField:'customer'}),['100']);
  assert.throws(()=>find({queryField:'subject'}),{code:'invalid_input'});
  assert.throws(()=>find({query:'甲',queryField:'owner'}),{code:'invalid_input'});
});

test('來源與施作範圍遇到曆月或自訂 30 天區間仍能查歷史，不允許無界讀取',async t=>{
  const {admin}=await setup(t);
  const range={startTime:'2026-12-01T00:00:00+08:00',endTime:'2026-12-31T00:00:00+08:00'};
  const result=admin('coverage',range);
  assert.equal(result.startTime,'2026-11-30T16:00:00.000Z');assert.equal(result.endTime,'2026-12-30T16:00:00.000Z');
  for(const bad of [{startTime:range.startTime},{...range,endTime:range.startTime},{...range,period:'day',date:'2026-12-30'},{...range,startTime:'2020-01-01T00:00:00Z'}])assert.throws(()=>admin('coverage',bad),{code:'invalid_input'});
});

test('查詢近期時段不逐筆走訪整個聊天室；時間亂序時仍依序號完整續批',async t=>{
  const {store,add,prepare,submit,configure}=await setup(t);configure();
  const wanted=[];
  for(let i=0;i<3500;i++){
    if(i%36===0)wanted.push(add('要保留的內容',{timestamp:i%2?'2026-12-30T21:00:00Z':'2026-12-31T01:00:00Z'}));
    else add('過去的內容',{timestamp:'2025-01-01T02:00:00Z'});
  }
  let visits=0;
  store.db.function('knowledgeVisit',seq=>{visits++;return 1;});
  // 在實際查詢插入計數器，保留 INDEXED BY（暫存 view 不能指定原表索引）。
  const prepareStatement=store.db.prepare.bind(store.db);
  store.db.prepare=sql=>prepareStatement(sql.replace(/FROM messages (?:INDEXED BY messages_time )?WHERE /,'$&knowledgeVisit(seq) AND '));
  const received=[];
  for(;;){
    visits=0;const batch=prepare();
    assert.ok(visits<400,'每輪應只探測固定筆數與限定日期的候選，實際 '+visits);
    received.push(...batch.messages.map(m=>m.sequence));submit(batch);
    if(!batch.hasMore)break;
  }
  assert.deepEqual(received,wanted);assert.equal(prepare().processed,0);
});

test('批次同時綁定對外呈現的暱稱、房間種類與本人識別，變更時不得儲存過期摘要',async t=>{
  const {store,vault,hub,id,chatId,configure,add,prepare,submit}=await setup(t);
  configure();add('請問何時能出貨？');
  const alias=(name,expires=Date.now()+60000)=>store.putSecret(id,'bridge.aliases.v1',vault.seal([['talk:peer',{name,expires}]],id+':bridge.aliases.v1'));
  alias('先前名稱');let old=prepare();assert.equal(old.messages[0].senderName,'先前名稱');
  for(const change of [()=>alias('後來名稱'),()=>alias('已過期',Date.now()-1000),()=>{hub.runtime.get(id).profile.mid='peer';},
    ()=>store.putChat(id,{id:chatId,kind:'openchat',name:'另一種房間'})]){
    change();const next=prepare();
    assert.notEqual(old.batchId,next.batchId);
    assert.throws(()=>submit(old),{code:'knowledge_changed'});
    for(const table of ['knowledge_progress','knowledge_items','knowledge_receipts'])assert.equal(store.db.prepare('SELECT COUNT(*) n FROM '+table).get().n,0);
    old=next;
  }
  assert.equal(submit(old).saved,1);
});
