import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {capture} from '../server/inbox.mjs';
import {inspectTalk} from '../server/talk-reconcile.mjs';
import {Hub} from '../server/hub.mjs';
import {HubError} from '../server/errors.mjs';
import {initializeTalkReports,TalkReports} from '../server/talk-reports.mjs';

const admin={id:'local-admin',admin:true},DAY=86400000;
const stamp=ms=>new Date(ms).toISOString();

function fixture(t,{now=Date.UTC(2026,0,15,0,0,0)}={}){
  t.mock.method(Date,'now',()=>now);
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic');
  const account=store.addAccount('Synthetic integrity','demo','IOSIPAD'),chat={id:'talk-room',name:'Talk room',kind:'group'};
  store.putChat(account.id,chat);store.designate(account.id,chat.id,true);
  store.setSetting(`monitor:${account.id}`,true);store.setSetting(`monitorRevision:${account.id}`,7);
  store.setSetting(`monitorRoomsSince:${account.id}`,{[chat.id]:stamp(now-DAY)});
  const calls=[],driver={ready:true,rows:[],async recentTalkIds(requested,limit){calls.push([requested.id,limit]);return structuredClone(this.rows);},
    async recentTalk(){throw new Error('inspect must not request plaintext');},async send(){throw new Error('inspect must not send');}};
  const runtime={status:'connected',driver,profile:{mid:'synthetic-owner'},monitorRevision:7};
  const hub={store,vault,runtime:new Map([[account.id,runtime]]),stopping:false,async serialized(_id,job){return job();}};
  t.after(()=>store.close());
  return {now,store,vault,account,chat,driver,runtime,hub,calls};
}

function local(f,id,messageAt,archiveAt=messageAt){
  const sequence=capture(f.store,f.vault,f.account.id,f.chat.id,{id,senderId:'peer',text:'synthetic',timestamp:stamp(messageAt),contentType:'NONE'});
  f.store.db.prepare('UPDATE messages SET message_time=?,at=? WHERE seq=?').run(messageAt,stamp(archiveAt),sequence);
  return sequence;
}

const inspect=(f,input={action:'inspect',confirmed:true,limit:100},options)=>inspectTalk(f.hub,admin,f.account.id,f.chat.id,input,options);

test('inspect 僅接受管理員明確確認，並在碰觸上游前驗證輸入與目前範圍',async t=>{
  const f=fixture(t);
  await assert.rejects(inspectTalk(f.hub,{id:'client'},f.account.id,f.chat.id,{action:'inspect',confirmed:true}),{status:403,code:'scope_denied'});
  for(const input of [null,{action:'inspect'},{action:'inspect',confirmed:false},{action:'inspect',confirmed:true,limit:0},
    {action:'inspect',confirmed:true,limit:101},{action:'inspect',confirmed:true,automatic:true},{action:'preview',confirmed:true}])
    await assert.rejects(inspect(f,input),{status:400,code:'invalid_input'});
  assert.equal(f.calls.length,0);

  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{});
  await assert.rejects(inspect(f),{status:409,code:'talk_reconcile_unavailable'});
  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{[f.chat.id]:stamp(f.now-DAY)});f.runtime.status='disconnected';
  await assert.rejects(inspect(f),{status:409,code:'talk_reconcile_unavailable'});
  f.runtime.status='connected';f.store.db.prepare('UPDATE chats SET kind=? WHERE account_id=? AND id=?').run('openchat',f.account.id,f.chat.id);
  await assert.rejects(inspect(f),{status:409,code:'talk_reconcile_unavailable'});
  assert.equal(f.calls.length,0,'範圍或連線不符時不得讀取上游');
});

test('inspect 只接受單頁 metadata，以 ID 分開缺件與補存資格且不解密、不傳送、不建立預覽',async t=>{
  const f=fixture(t),{now}=f;
  f.store.setSetting(`archiveRetentionDays:${f.account.id}`,30);
  local(f,'before',now-2*DAY,now-2*DAY+2000);
  local(f,'slow',now-104000,now);
  local(f,'negative',now,now-1000);
  local(f,'local-only',now-40*DAY,now-40*DAY);
  f.store.db.prepare('INSERT INTO archive_tombstones(account_id,chat_id,message_id) VALUES(?,?,?)').run(f.account.id,f.chat.id,'deleted');
  f.driver.rows=[
    {id:'before',timestamp:stamp(now-2*DAY)},{id:'slow',timestamp:stamp(now-104000),encrypted:true},
    {id:'negative',timestamp:stamp(now)},{id:'slow',timestamp:stamp(now-104000)},
    {id:'eligible',timestamp:stamp(now-1000)},{id:'deleted',timestamp:stamp(now-1000)},
    {id:'expired',timestamp:stamp(now-40*DAY)},{id:'invalid',timestamp:null},{id:'wrong-id',timestamp:stamp(now-2000)}
  ];
  f.vault.unseal=()=>{throw new Error('inspect must not decrypt');};
  const result=await inspect(f);
  assert.deepEqual(result,{action:'inspect',partial:true,limit:100,upstreamTotal:9,uniqueUpstream:8,localTotal:4,
    matched:3,missing:5,localOnly:1,duplicates:1,localDuplicates:0,beforeStart:2,deleted:1,expired:1,invalidTime:1,
    eligibleBackfill:2,blockedBackfill:3,from:stamp(now-40*DAY),to:stamp(now),checkedAt:stamp(now),
    latency:{count:2,minMs:2000,medianMs:53000,p95Ms:104000,maxMs:104000,negative:1,over5s:1,over30s:1,over75s:1}});
  assert.equal(f.calls.length,1);assert.deepEqual(f.calls[0],[f.chat.id,100]);
  assert.equal(Object.hasOwn(result,'previewId'),false);assert.equal(Object.hasOwn(result,'inserted'),false);
  assert.equal(f.store.archived(f.account.id,f.chat.id).messages,4);
  assert.doesNotMatch(JSON.stringify(result)+JSON.stringify(f.store.audits()),/wrong-id|local-only/);
});

test('監控起點前六筆仍依 ID 相符，兩筆 104 秒延遲不會被時間窗誤判為遺失',async t=>{
  const f=fixture(t),lags=[104000,104000,5000,4000,3000,2000];
  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{[f.chat.id]:stamp(f.now-1000)});
  f.driver.rows=lags.map((lag,index)=>({id:`old-${index}`,timestamp:stamp(f.now-lag)}));
  for(const [index,lag] of lags.entries())local(f,`old-${index}`,f.now-lag,f.now);
  const result=await inspect(f);
  assert.deepEqual({beforeStart:result.beforeStart,matched:result.matched,missing:result.missing,localOnly:result.localOnly,
    over75s:result.latency.over75s,maxMs:result.latency.maxMs},{beforeStart:6,matched:6,missing:0,localOnly:0,over75s:2,maxMs:104000});
});

test('沒有有效上游時間時不推測本機頁面邊界，仍以 ID 報告相符與缺件',async t=>{
  const f=fixture(t);local(f,'known',f.now-1000,f.now);
  f.driver.rows=[{id:'known',timestamp:null},{id:'missing',timestamp:null}];
  const result=await inspect(f);
  assert.deepEqual({matched:result.matched,missing:result.missing,invalidTime:result.invalidTime,eligibleBackfill:result.eligibleBackfill,
    blockedBackfill:result.blockedBackfill,localTotal:result.localTotal,localOnly:result.localOnly,from:result.from,to:result.to},
    {matched:1,missing:1,invalidTime:2,eligibleBackfill:0,blockedBackfill:1,localTotal:null,localOnly:null,from:null,to:null});
  assert.deepEqual(result.latency,{count:0,minMs:null,medianMs:null,p95Ms:null,maxMs:null,negative:0,over5s:0,over30s:0,over75s:0});
});

test('排程 inspect 在讀取前後檢查 active，取消或狀態改變都不接受舊頁面',async t=>{
  const f=fixture(t),wait=Promise.withResolvers();let active=false,checks=0;
  await assert.rejects(inspect(f,undefined,{automatic:true,active:()=>{checks++;return active;}}),{status:409,code:'talk_reconcile_changed'});
  assert.equal(f.calls.length,0);assert.equal(checks,1);

  active=true;f.driver.recentTalkIds=async(...args)=>{f.calls.push([args[0].id,args[1]]);await wait.promise;return [];};
  const pending=inspect(f,undefined,{automatic:true,active:()=>{checks++;return active;}});
  await new Promise(resolve=>setImmediate(resolve));active=false;wait.resolve();
  await assert.rejects(pending,{status:409,code:'talk_reconcile_changed'});
  assert.equal(f.calls.length,1);assert.equal(checks,3,'讀取前後各重驗一次');

  active=true;f.driver.recentTalkIds=async()=>{f.runtime.profile.mid='replacement';return [];};
  await assert.rejects(inspect(f,undefined,{automatic:true,active:()=>true}),{status:409,code:'talk_reconcile_changed'});
});

test('malformed metadata 與上游原始錯誤都固定去敏，且不留下比較結果',async t=>{
  for(const rows of [[{id:'x',timestamp:stamp(Date.UTC(2026,0,1)),text:'PRIVATE_BODY'}],[{id:'',timestamp:null}],new Array(101).fill({id:'x',timestamp:null})]){
    const f=fixture(t);f.driver.rows=rows;
    await assert.rejects(inspect(f),error=>error.status===502&&error.code==='talk_reconcile_failed'&&!/PRIVATE|text/.test(error.message));
  }
  const f=fixture(t);f.driver.recentTalkIds=async()=>{throw new Error('PRIVATE_UPSTREAM_DETAIL');};
  await assert.rejects(inspect(f),error=>error.status===502&&error.code==='talk_reconcile_failed'&&!/PRIVATE/.test(error.message));
  f.driver.recentTalkIds=async()=>{throw new HubError(502,'talk_reconcile_failed','PRIVATE_FIXED_CODE_DETAIL');};
  await assert.rejects(inspect(f),error=>error.status===502&&error.code==='talk_reconcile_failed'&&!/PRIVATE/.test(error.message));
  assert.equal(f.store.audits().filter(row=>row.action.includes('inspect')).length,0);
});

test('inspect 不取得 SQLite 寫鎖，時間窗大量本機列只回傳彙總',async t=>{
  const f=fixture(t),insert=f.store.db.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at,message_time) VALUES(?,?,?,?,?,?,?)');
  for(let i=0;i<500;i++)insert.run(`event-${i}`,f.account.id,f.chat.id,`local-${i}`,'synthetic',stamp(f.now-500+i),f.now-500+i);
  f.driver.rows=[{id:'local-0',timestamp:stamp(f.now-500)},{id:'upstream-only',timestamp:stamp(f.now-1)}];
  f.store.transaction=()=>{throw new Error('inspect acquired a writer transaction');};
  const result=await inspect(f);
  assert.deepEqual({localTotal:result.localTotal,localOnly:result.localOnly,localDuplicates:result.localDuplicates,matched:result.matched,missing:result.missing},
    {localTotal:500,localOnly:499,localDuplicates:0,matched:1,missing:1});
});

test('Hub 僅由管理員分流手動 inspect，排程入口自行建立不可由 HTTP 注入的 automatic 選項',async t=>{
  const f=fixture(t);f.driver.rows=[];
  const manual=await Hub.prototype.talkReconcile.call(f.hub,admin,f.account.id,f.chat.id,{action:'inspect',confirmed:true,limit:1});
  const scheduled=await Hub.prototype.inspectScheduled.call(f.hub,f.account.id,f.chat.id,()=>true);
  assert.deepEqual([manual.action,scheduled.action],['inspect','inspect']);
  assert.deepEqual(f.calls,[[f.chat.id,1],[f.chat.id,100]]);
});

test('報告 claim 僅由正式 Hub.initialize 接管，監控變更會喚醒且 close 會停止排程',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic reports','line','IOSIPAD');
  store.putChat(account.id,{id:'room',name:'Room',kind:'group'});store.designate(account.id,'room',true);initializeTalkReports(store.db);
  store.db.prepare(`INSERT INTO talk_report_settings(account_id,chat_id,frequency,revision,next_at,last_period,running_token)
    VALUES(?,?,'daily',1,?,?,'synthetic-token')`).run(account.id,'room',stamp(Date.now()),'daily:2026-01-01');
  store.db.prepare(`INSERT INTO talk_report_runs(account_id,chat_id,at,frequency,period,status)
    VALUES(?,?,?,'daily',?,'running')`).run(account.id,'room',stamp(Date.now()),'daily:2026-01-01');
  const hub=new Hub(store,vault);
  t.after(()=>{hub.close();if(store.db.isOpen)store.close();});
  assert.ok(hub.talkReports instanceof TalkReports);assert.equal(store.db.prepare('SELECT status FROM talk_report_runs').get().status,'running');
  await hub.initialize();assert.equal(store.db.prepare('SELECT status FROM talk_report_runs').get().status,'interrupted');
  let wakes=0,closes=0;t.mock.method(hub.talkReports,'wake',()=>{wakes++;});t.mock.method(hub.talkReports,'close',()=>{closes++;});
  await hub.monitor(account.id,false);assert.equal(wakes,1);
  hub.close();assert.equal(closes,1);
});
