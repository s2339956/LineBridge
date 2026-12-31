import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {initializeTalkReports,TalkReports} from '../server/talk-reports.mjs';

const NOW=Date.UTC(2026,11,30,18),ROOM='SYNTHETIC_ROOM',ADMIN={id:'local-admin',admin:true};
const iso=ms=>new Date(ms).toISOString();
const result=(overrides={})=>({
  action:'inspect',checked:100,matched:96,missing:4,localOnly:2,duplicates:3,eligibleBackfill:1,
  latency:{count:96,medianMs:104000,maxMs:105000,over30s:2},...overrides
});

function fixture(t,{path=':memory:',admin=ADMIN}={}){
  t.mock.timers.enable({apis:['Date'],now:NOW});
  const store=new Store(path),vault=new Vault(randomBytes(32),'synthetic');
  initializeTalkReports(store.db);
  const account=store.addAccount('Synthetic','demo','IOSIPAD'),chat={id:ROOM,name:'Synthetic room',kind:'group'};
  store.connect(account.id,true);store.putChat(account.id,chat);store.designate(account.id,chat.id,true);
  store.setSetting(`monitor:${account.id}`,true);store.setSetting(`monitorRevision:${account.id}`,7);
  store.setSetting(`monitorRoomsSince:${account.id}`,{[chat.id]:iso(NOW-60000)});
  const driver={ready:true},runtime={status:'connected',driver,profile:{mid:'SYNTHETIC_OWNER'},monitorRevision:7};
  const calls=[],hub={store,vault,runtime:new Map([[account.id,runtime]]),stopping:false,
    async inspectScheduled(id,chatId,active){calls.push({id,chatId,active});assert.equal(active(),true);return result();}};
  const reports=new TalkReports(hub,admin);
  t.after(()=>{reports.close();if(store.db.isOpen)store.close();});
  return {store,vault,account,chat,driver,runtime,hub,reports,calls};
}

const list=f=>f.reports.request(f.account.id,f.chat.id,{action:'list'});
const configure=(f,frequency,revision=0)=>f.reports.request(f.account.id,f.chat.id,{action:'configure',frequency,revision,confirmed:true});

test('排程預設關閉，嚴格限制本機管理者、輸入、指定 Talk 房與基準',t=>{
  const f=fixture(t);
  assert.deepEqual(list(f),{frequency:'off',revision:0,nextAt:null,reports:[]});
  for(const input of [null,{}, {action:'list',extra:true},{action:'configure',frequency:'hourly',revision:0,confirmed:true},
    {action:'configure',frequency:'daily',revision:-1,confirmed:true},{action:'configure',frequency:'daily',revision:0,confirmed:false},
    {action:'configure',frequency:'daily',revision:0,confirmed:true,extra:true}])
    assert.throws(()=>f.reports.request(f.account.id,f.chat.id,input),{code:'invalid_input'});
  assert.throws(()=>f.reports.request('',ROOM,{action:'list'}),{code:'invalid_input'});
  const denied=new TalkReports(f.hub,{id:'client'});t.after(()=>denied.close());
  assert.throws(()=>denied.request(f.account.id,f.chat.id,{action:'list'}),{code:'scope_denied'});

  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{});
  assert.throws(()=>configure(f,'daily'),{code:'talk_report_unavailable'});
  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{[f.chat.id]:iso(NOW-60000)});
  f.store.db.prepare('UPDATE chats SET kind=? WHERE account_id=? AND id=?').run('openchat',f.account.id,f.chat.id);
  assert.throws(()=>configure(f,'daily'),{code:'talk_report_unavailable'});
  assert.equal(f.calls.length,0);
});

test('明確確認才綁定 vault keyed MID，revision 防止舊設定覆寫，離線仍可查看與關閉',t=>{
  const f=fixture(t),enabled=configure(f,'daily');
  assert.deepEqual(enabled,{frequency:'daily',revision:1,nextAt:iso(NOW),reports:[]});
  const saved=f.store.db.prepare('SELECT identity_tag FROM talk_report_settings').get().identity_tag;
  assert.match(saved,/^[a-f0-9]{64}$/);assert.notEqual(saved,f.runtime.profile.mid);
  assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM talk_report_settings').all()),/SYNTHETIC_OWNER/);
  assert.throws(()=>configure(f,'weekly',0),{code:'talk_report_changed'});
  f.runtime.status='disconnected';
  assert.equal(list(f).frequency,'daily');
  assert.deepEqual(configure(f,'off',1),{frequency:'off',revision:2,nextAt:null,reports:[]});
  assert.throws(()=>configure(f,'weekly',2),{code:'talk_report_unavailable'});
  assert.equal(f.calls.length,0);
});

test('同一期持久化只執行一次，重啟不重跑，次期只跑一房且只保存彙總與本期異常',async t=>{
  const f=fixture(t);
  f.store.db.prepare(`INSERT INTO coverage_history(account_id,chat_id,start_time,end_time,state,reason)
    VALUES(?,?,?,?,'gap','talk_full_sync'),(?,?,?,?,'unknown','receiver_retry'),(?,?,?,?,'unknown','receiver_stale')`).run(
      f.account.id,f.chat.id,iso(NOW-1000),iso(NOW-1000),
      f.account.id,f.chat.id,iso(NOW-900),iso(NOW-800),
      f.account.id,f.chat.id,iso(NOW-700),iso(NOW-600));
  configure(f,'daily');
  assert.equal(await f.reports.tick(),true);assert.equal(f.calls.length,1);
  assert.equal(f.calls[0].id,f.account.id);assert.equal(f.calls[0].chatId,f.chat.id);assert.equal(f.calls[0].active(),false);
  assert.equal(await f.reports.tick(),false);assert.equal(f.calls.length,1);
  const first=list(f);
  assert.equal(first.nextAt,'2026-12-31T16:00:00.000Z');
  assert.deepEqual(first.reports,[{at:iso(NOW),frequency:'daily',status:'ok',checked:100,matched:96,missing:4,
    localOnly:2,duplicates:3,eligibleBackfill:1,gaps:1,stale:1,retries:1,latency:{count:96,medianMs:104000,maxMs:105000,over30s:2}}]);
  assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM talk_report_runs').all()),/SYNTHETIC_OWNER|MESSAGE|BODY/);

  f.reports.close();const restarted=new TalkReports(f.hub,ADMIN);t.after(()=>restarted.close());
  assert.equal(await restarted.tick(),false);assert.equal(f.calls.length,1);
  t.mock.timers.setTime(NOW+86400000);
  assert.equal(await restarted.tick(),true);assert.equal(f.calls.length,2);
  assert.equal(list({...f,reports:restarted}).reports.length,2);
});

test('離線不執行但可關閉；取消指定、停監控及刪帳號會永久停用或清除',async t=>{
  const f=fixture(t);configure(f,'daily');f.runtime.status='disconnected';
  assert.equal(await f.reports.tick(),false);assert.equal(f.calls.length,0);
  f.hub.runtime.delete(f.account.id);assert.equal(await f.reports.tick(),false);assert.equal(list(f).frequency,'daily','重啟尚無 runtime 不得撤銷原核准');
  f.hub.runtime.set(f.account.id,f.runtime);
  assert.equal(configure(f,'off',1).frequency,'off');
  f.runtime.status='connected';configure(f,'daily',2);f.store.designate(f.account.id,f.chat.id,false);
  const undesignated=list(f);assert.equal(undesignated.frequency,'off');assert.equal(undesignated.revision,4);
  f.store.designate(f.account.id,f.chat.id,true);assert.equal(list(f).frequency,'off','重新指定不可復原舊核准');
  f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{[f.chat.id]:iso(NOW-60000)});
  configure(f,'weekly',4);f.store.setSetting(`monitor:${f.account.id}`,false);
  const stopped=list(f);assert.equal(stopped.frequency,'off');assert.equal(stopped.revision,6);
  f.store.setSetting(`monitor:${f.account.id}`,true);assert.equal(list(f).frequency,'off','重新監控不可復原舊核准');
  f.store.removeAccount(f.account.id);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM talk_report_settings').get().n,0);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) n FROM talk_report_runs').get().n,0);
});

test('執行中跨 await 重新核對世代與 MID；換帳號立即取消且不繼承核准',async t=>{
  const f=fixture(t),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  f.hub.inspectScheduled=async(_id,_chatId,active)=>{f.calls.push({active});assert.equal(active(),true);entered.resolve();await gate.promise;assert.equal(active(),false);return result();};
  configure(f,'daily');const running=f.reports.tick();await entered.promise;
  f.reports.wake();assert.equal(f.calls[0].active(),true,'其他喚醒不可取消已核准的本房執行');
  f.runtime.profile.mid='REPLACEMENT_OWNER';gate.resolve();
  assert.equal(await running,true);
  const state=list(f);assert.equal(state.frequency,'off');assert.equal(state.revision,2);
  assert.equal(state.reports[0].status,'interrupted');
  assert.equal(state.reports[0].checked,0,'中斷時不可寫入舊帳號的比對結果');
  assert.equal(state.reports[0].latency.maxMs,null);
  assert.equal(configure(f,'daily',2).revision,3,'不同 MID 必須再次明確核准');
});

test('離線房不阻塞其他到期房；日週切換及時鐘回撥也不重複同一期',async t=>{
  const f=fixture(t),offline=f.store.addAccount('Offline','demo','IOSIPAD'),room='OFFLINE_ROOM';
  f.store.connect(offline.id,true);f.store.putChat(offline.id,{id:room,name:'Offline',kind:'direct'});f.store.designate(offline.id,room,true);
  f.store.setSetting(`monitor:${offline.id}`,true);f.store.setSetting(`monitorRevision:${offline.id}`,3);
  f.store.setSetting(`monitorRoomsSince:${offline.id}`,{[room]:iso(NOW-60000)});
  const offlineRuntime={status:'connected',driver:{ready:true},profile:{mid:'OFFLINE_OWNER'},monitorRevision:3};f.hub.runtime.set(offline.id,offlineRuntime);
  f.reports.request(offline.id,room,{action:'configure',frequency:'daily',revision:0,confirmed:true});
  f.store.db.prepare('UPDATE talk_report_settings SET next_at=? WHERE account_id=?').run(iso(NOW-1000),offline.id);
  offlineRuntime.status='disconnected';configure(f,'daily');
  assert.equal(await f.reports.tick(),true);assert.equal(f.calls.length,1);assert.equal(f.calls[0].id,f.account.id);

  assert.equal(configure(f,'weekly',1).revision,2);assert.equal(await f.reports.tick(),true);
  assert.equal(configure(f,'daily',2).revision,3);assert.equal(await f.reports.tick(),false);
  f.store.db.prepare('UPDATE talk_report_settings SET next_at=? WHERE account_id=?').run(iso(NOW-1),f.account.id);
  assert.equal(await f.reports.tick(),false,'已落盤的同一期不得因 stale nextAt 或時鐘回撥重跑');
  assert.equal(f.calls.filter(call=>call.id===f.account.id).length,2);
});

test('上游無有效時間時 localOnly 保持 null，不把未知誤報為零',async t=>{
  const f=fixture(t);f.hub.inspectScheduled=async(_id,_chatId,active)=>{assert.equal(active(),true);return result({localOnly:null});};
  configure(f,'daily');assert.equal(await f.reports.tick(),true);
  assert.equal(list(f).reports[0].localOnly,null);
});

test('零時報告統計剛結束的完整週期，排除未來與結束恰等於區間起點的異常',async t=>{
  const f=fixture(t),midnight=Date.UTC(2026,11,30,16),start=midnight-86400000;
  t.mock.timers.setTime(midnight);f.store.setSetting(`monitorRoomsSince:${f.account.id}`,{[f.chat.id]:iso(midnight-60000)});
  const add=(state,reason,from,to)=>f.store.db.prepare(`INSERT INTO coverage_history(account_id,chat_id,start_time,end_time,state,reason)
    VALUES(?,?,?,?,?,?)`).run(f.account.id,f.chat.id,iso(from),to===null?null:iso(to),state,reason);
  add('gap','talk_full_sync',midnight-3600000,midnight-3600000);
  add('unknown','receiver_stale',start-3600000,start+3600000);
  add('unknown','receiver_retry',start-3600000,null);
  add('unknown','receiver_stale',start-7200000,start);
  add('gap','talk_full_sync',midnight+3600000,midnight+3600000);
  configure(f,'daily');assert.equal(await f.reports.tick(),true);
  const [report]=list(f).reports;assert.deepEqual({gaps:report.gaps,stale:report.stale,retries:report.retries},{gaps:1,stale:1,retries:1});
});

test('故障與畸形上游結果固定去敏、不中途重試，最近每房只保留 30 筆',async t=>{
  const f=fixture(t),secret='SYNTHETIC_PRIVATE_DETAIL';let attempts=0;
  f.hub.inspectScheduled=async()=>{attempts++;throw new Error(secret);};
  configure(f,'daily');await f.reports.tick();await f.reports.tick();
  assert.equal(attempts,1);assert.equal(list(f).reports[0].status,'failed');
  assert.doesNotMatch(JSON.stringify(f.store.db.prepare('SELECT * FROM talk_report_runs').all()),new RegExp(secret));

  for(let day=1;day<=31;day++){
    t.mock.timers.setTime(NOW+day*86400000);
    f.hub.inspectScheduled=async()=>day===31?result({checked:secret}):result();
    await f.reports.tick();
  }
  const reports=list(f).reports;
  assert.equal(reports.length,30);assert.equal(reports.filter(row=>row.status==='failed').length,1);
  assert.doesNotMatch(JSON.stringify(reports),new RegExp(secret));
});

test('重啟把未完成紀錄標成 interrupted，鎖競爭立即讓步且解鎖後只執行一次',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linebridge-reports-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'synthetic.sqlite'),f=fixture(t,{path});configure(f,'daily');
  f.store.db.prepare(`INSERT INTO talk_report_runs(account_id,chat_id,at,frequency,period,status)
    VALUES(?,?,?,?,?,'running')`).run(f.account.id,f.chat.id,iso(NOW),'daily','daily:2026-12-31');
  f.store.db.prepare("UPDATE talk_report_settings SET running_token='synthetic-token',last_period='daily:2026-12-31',next_at=?").run('2026-12-31T16:00:00.000Z');
  f.reports.close();f.store.close();
  const reopened=new Store(path);t.after(()=>{if(reopened.db.isOpen)reopened.close();});initializeTalkReports(reopened.db);
  assert.equal(reopened.db.prepare('SELECT status FROM talk_report_runs').get().status,'interrupted');
  assert.equal(reopened.db.prepare('SELECT running_token FROM talk_report_settings').get().running_token,null);

  const vault=f.vault,runtime={status:'connected',driver:{ready:true},profile:{mid:'SYNTHETIC_OWNER'},monitorRevision:7};
  const hub={store:reopened,vault,runtime:new Map([[f.account.id,runtime]]),stopping:false,inspectScheduled:async()=>result()};
  const reports=new TalkReports(hub,ADMIN);t.after(()=>reports.close());
  const writer=new DatabaseSync(path);t.after(()=>writer.close());writer.exec('BEGIN IMMEDIATE');
  const start=performance.now();assert.equal(await reports.tick(),false);assert.ok(performance.now()-start<1000);
  writer.exec('ROLLBACK');t.mock.timers.setTime(NOW+86400000);
  assert.equal(await reports.tick(),true);assert.equal(await reports.tick(),false);
});

test('完成落盤暫時被鎖時保留待收斂狀態；其後停監控只能寫 interrupted',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linebridge-reports-pending-'));t.after(()=>rm(dir,{recursive:true,force:true}));
  const path=join(dir,'synthetic.sqlite'),f=fixture(t,{path}),gate=Promise.withResolvers(),entered=Promise.withResolvers();
  f.hub.inspectScheduled=async(_id,_chatId,active)=>{assert.equal(active(),true);entered.resolve();await gate.promise;return result();};
  configure(f,'daily');const running=f.reports.tick();await entered.promise;
  const writer=new DatabaseSync(path);t.after(()=>writer.close());writer.exec('BEGIN IMMEDIATE');gate.resolve();
  assert.equal(await running,true);writer.exec('ROLLBACK');
  f.store.setSetting(`monitor:${f.account.id}`,false);
  assert.equal(await f.reports.tick(),false);
  const [report]=list(f).reports;assert.equal(report.status,'interrupted');assert.equal(report.checked,0);
});
