import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {capture,captureInTransaction} from '../server/inbox.mjs';
import {reconcileTalk} from '../server/talk-reconcile.mjs';

const admin={id:'local-admin',admin:true};
const iso=offset=>new Date(Date.now()+offset).toISOString();

function fixture(t,{kind='demo'}={}){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic',kind,'IOSIPAD');
  const chat={id:'talk-room',name:'Talk room',kind:'group'};
  store.putChat(account.id,chat);store.designate(account.id,chat.id,true);
  store.setSetting(`monitor:${account.id}`,true);store.setSetting(`monitorRevision:${account.id}`,7);
  store.setSetting(`monitorRoomsSince:${account.id}`,{[chat.id]:iso(-90*86400000)});
  const calls=[],driver={ready:true,messages:[],async recentTalk(requested,limit){calls.push([requested.id,limit]);return structuredClone(this.messages).slice(-limit);}};
  const runtime={status:'connected',driver,profile:{mid:'synthetic-owner'},monitorRevision:7};
  const hub={store,vault,runtime:new Map([[account.id,runtime]]),stopping:false,async serialized(_id,job){return job();}};
  t.after(()=>store.close());
  return {store,vault,account,chat,driver,runtime,hub,calls};
}

async function preview(f,limit=100){return reconcileTalk(f.hub,admin,f.account.id,f.chat.id,{action:'preview',limit});}
async function apply(f,result){return reconcileTalk(f.hub,admin,f.account.id,f.chat.id,{action:'apply',previewId:result.previewId,confirmed:true});}

test('F1/F2：管理權限、指定房、監控起點、連線與輸入都在讀取上游前驗證',async t=>{
  const f=fixture(t);
  await assert.rejects(reconcileTalk(f.hub,{id:'client'},f.account.id,f.chat.id,{action:'preview'}),{status:403,code:'scope_denied'});
  for(const input of [{action:'preview',limit:0},{action:'preview',limit:101},{action:'apply',previewId:'x',confirmed:false},{action:'other'}])
    await assert.rejects(reconcileTalk(f.hub,admin,f.account.id,f.chat.id,input),{status:400,code:'invalid_input'});
  assert.equal(f.calls.length,0);

  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{});
  await assert.rejects(preview(f),{status:409,code:'talk_reconcile_unavailable'});
  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{[f.chat.id]:iso(-1000)});f.runtime.status='disconnected';
  await assert.rejects(preview(f),{status:409,code:'talk_reconcile_unavailable'});
  f.runtime.status='connected';f.store.db.prepare('UPDATE chats SET kind=? WHERE account_id=? AND id=?').run('openchat',f.account.id,f.chat.id);
  await assert.rejects(preview(f),{status:409,code:'talk_reconcile_unavailable'});
  assert.equal(f.calls.length,0,'資格不符時不可觸碰 recentTalk');

  const invalid=fixture(t);invalid.store.setSetting(`monitorRoomsSince:${invalid.account.id}`,{[invalid.chat.id]:new Date().toISOString().replace(/\.\d{3}Z$/,'Z')});
  await assert.rejects(preview(invalid),{status:409,code:'talk_reconcile_unavailable'});
  invalid.store.setSetting(`monitorRoomsSince:${invalid.account.id}`,{[invalid.chat.id]:iso(-1000)});
  invalid.store.setSetting(`archiveRetentionDays:${invalid.account.id}`,-1);
  await assert.rejects(preview(invalid),{status:409,code:'talk_reconcile_unavailable'});
  assert.equal(invalid.calls.length,0,'非法 coverage 或 retention 必須 fail closed');
});

test('F1/F3/F4：單頁只按原始 ID 分類，嚴格排除時間、刪除、重複與不可讀內容',async t=>{
  const f=fixture(t),day=86400000;
  f.store.setSetting(`archiveRetentionDays:${f.account.id}`,30);
  capture(f.store,f.vault,f.account.id,f.chat.id,{id:'existing',senderId:'peer',text:'local',timestamp:iso(-day)});
  f.store.db.prepare('INSERT INTO archive_tombstones(account_id,chat_id,message_id) VALUES(?,?,?)').run(f.account.id,f.chat.id,'deleted');
  f.driver.messages=[
    {id:'existing',senderId:'peer',text:'same id',timestamp:iso(-day),contentType:'NONE'},
    {id:'existing',senderId:'peer',text:'page duplicate',timestamp:iso(-day),contentType:'NONE'},
    {id:'deleted',senderId:'peer',text:'deleted body',timestamp:iso(-day),contentType:'NONE'},
    {id:'before',senderId:'peer',text:'old',timestamp:iso(-100*day),contentType:'NONE'},
    {id:'expired',senderId:'peer',text:'expired',timestamp:iso(-40*day),contentType:'NONE'},
    {id:'unreadable',senderId:'peer',text:'',timestamp:iso(-day),unavailableReason:'private upstream detail'},
    {id:'missing-time',senderId:'peer',text:'no time',timestamp:null,contentType:'NONE'},
    {id:'future',senderId:'peer',text:'future',timestamp:iso(day),contentType:'NONE'},
    {id:'missing',senderId:'peer',text:'eligible secret body',timestamp:iso(-day),contentType:'NONE'}
  ];
  const result=await preview(f,100);
  assert.deepEqual({checked:result.checked,matched:result.matched,missing:result.missing,excluded:result.excluded},{
    checked:9,matched:1,missing:1,excluded:{duplicate:1,deleted:1,beforeStart:1,expired:1,unreadable:1,invalidTime:2}
  });
  assert.equal(result.partial,true);assert.equal(result.inserted,0);assert.equal(typeof result.previewId,'string');
  assert.ok(Date.parse(result.expiresAt)>Date.now());assert.ok(Date.parse(result.since)>Date.now()-31*day);
  assert.doesNotMatch(JSON.stringify(f.store.audits()),/eligible secret body|private upstream detail|deleted body|missing-time/);
});

test('F5：確認識別同步一次性消耗，內容或權限快照變更就拒絕且不派送',async t=>{
  const f=fixture(t),message={id:'new',senderId:'peer',text:'first',timestamp:iso(-1000),contentType:'NONE'};
  f.driver.messages=[message];const first=await preview(f);
  f.driver.messages=[{...message,text:'changed'}];
  await assert.rejects(apply(f,first),{status:409,code:'talk_reconcile_changed'});
  await assert.rejects(apply(f,first),{status:409,code:'talk_reconcile_changed'});
  assert.equal(f.store.archived(f.account.id,f.chat.id).messages,0);

  f.driver.messages=[message];const second=await preview(f),wait=Promise.withResolvers(),recent=f.driver.recentTalk.bind(f.driver);
  f.driver.messages=[{contentType:'NONE',timestamp:message.timestamp,text:'first',senderId:'peer',id:'new'}];
  f.driver.recentTalk=async(...args)=>{await wait.promise;return recent(...args);};
  const inFlight=apply(f,second);
  await assert.rejects(apply(f,second),{status:409,code:'talk_reconcile_changed'});
  wait.resolve();const applied=await inFlight;
  assert.equal(applied.inserted,1);assert.equal(applied.missing,1);
  assert.equal(f.store.archived(f.account.id,f.chat.id).messages,1);
  assert.equal(f.store.audits().filter(row=>row.action==='talk.reconcile-apply').length,1);
  assert.equal(f.store.setting(`talkGap:${f.account.id}`,null),null);
  assert.equal(f.store.setting(`monitorRevision:${f.account.id}`,0),7);
});

test('F5：120 秒單調期限及 runtime、driver、MID、範圍、保留設定皆綁定預覽',async t=>{
  let tick=1000n;t.mock.method(process.hrtime,'bigint',()=>tick*1000000n);
  const expired=fixture(t);expired.driver.messages=[{id:'e',senderId:'peer',text:'x',timestamp:iso(-1000),contentType:'NONE'}];
  const result=await preview(expired);tick+=120001n;
  await assert.rejects(apply(expired,result),{status:409,code:'talk_reconcile_changed'});
  assert.equal(expired.calls.length,1,'過期確認不得重新讀取上游');

  for(const [label,mutate] of [
    ['scope',f=>{const key=`chatScopeRevision:${f.account.id}`;f.store.setSetting(key,f.store.setting(key,0)+1);}],
    ['MID',f=>{f.runtime.profile.mid='replacement';}],
    ['driver',f=>{f.runtime.driver={...f.driver,ready:true,recentTalk:f.driver.recentTalk.bind(f.driver)};}],
    ['monitor revision',f=>{f.store.setSetting(`monitorRevision:${f.account.id}`,8);}],
    ['retention',f=>{f.store.setSetting(`archiveRetentionDays:${f.account.id}`,30);}]
  ]){
    tick+=1n;const f=fixture(t);f.driver.messages=[{id:'m',senderId:'peer',text:'x',timestamp:iso(-1000),contentType:'NONE'}];
    const pending=await preview(f);mutate(f);
    await assert.rejects(apply(f,pending),{status:409,code:'talk_reconcile_changed'},label);
    assert.equal(f.calls.length,1,'快照變更不得重新讀取上游');
  }
});

test('F5：補存、索引與稽核共用單一交易，任一步驟失敗就整批回滾並固定去敏',async t=>{
  const f=fixture(t);
  f.driver.messages=[
    {id:'one',senderId:'peer',text:'PRIVATE_ONE',timestamp:iso(-2000),contentType:'NONE'},
    {id:'two',senderId:'peer',text:'PRIVATE_TWO',timestamp:iso(-1000),contentType:'NONE'}
  ];
  const result=await preview(f);
  f.store.db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON messages WHEN new.message_id='two' BEGIN SELECT RAISE(ABORT,'PRIVATE_STORAGE_DETAIL');END");
  await assert.rejects(apply(f,result),error=>{
    assert.equal(error.status,502);assert.equal(error.code,'talk_reconcile_failed');
    assert.doesNotMatch(error.message,/PRIVATE_STORAGE_DETAIL|PRIVATE_ONE|PRIVATE_TWO/);return true;
  });
  assert.equal(f.store.archived(f.account.id,f.chat.id).messages,0);
  assert.equal(f.store.audits().filter(row=>row.action==='talk.reconcile-apply').length,0);
  assert.doesNotMatch(JSON.stringify(f.store.audits()),/PRIVATE_ONE|PRIVATE_TWO|PRIVATE_STORAGE_DETAIL/);

  // 共用核心不可自行開巢狀交易，既有 capture 對外契約仍由自己的交易包覆。
  f.store.db.exec('DROP TRIGGER fail_second');
  assert.throws(()=>captureInTransaction(f.store,f.vault,f.account.id,f.chat.id,{id:'outside-core',text:'no'}),{code:'transaction_required'});
  f.store.transaction(()=>assert.ok(captureInTransaction(f.store,f.vault,f.account.id,f.chat.id,{id:'inside',text:'ok',timestamp:iso(-1)})));
  assert.ok(capture(f.store,f.vault,f.account.id,f.chat.id,{id:'outside',text:'ok',timestamp:iso(-1)}));

  const auditFailure=fixture(t);auditFailure.driver.messages=[{id:'audit',senderId:'peer',text:'PRIVATE_AUDIT',timestamp:iso(-1),contentType:'NONE'}];
  const pending=await preview(auditFailure),audit=auditFailure.store.audit.bind(auditFailure.store);
  auditFailure.store.audit=(...args)=>{if(args[1]==='talk.reconcile-apply')throw new Error('PRIVATE_AUDIT_FAILURE');return audit(...args);};
  await assert.rejects(apply(auditFailure,pending),error=>error.code==='talk_reconcile_failed'&&!/PRIVATE/.test(error.message));
  assert.equal(auditFailure.store.archived(auditFailure.account.id,auditFailure.chat.id).messages,0,'稽核失敗必須連同訊息與索引回滾');
});

test('保留期限改動後即使改回原值也不接受舊預覽，重新指定亦同',async t=>{
  const f=fixture(t);
  f.hub.retentionChanges=new Map();
  f.driver.messages=[{id:'retain',senderId:'peer',text:'sample',timestamp:iso(-500),contentType:'NONE'}];
  for(const mutation of [()=>f.hub.retentionChanges.set(f.account.id,2),()=>f.store.designate(f.account.id,f.chat.id,true)]){
    const before=await preview(f),reads=f.calls.length;
    mutation();await assert.rejects(apply(f,before),{code:'talk_reconcile_changed'});
    assert.equal(f.calls.length,reads);
  }
});
