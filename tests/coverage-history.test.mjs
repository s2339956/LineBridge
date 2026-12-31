import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../server/store.mjs';
import {coverageHistory,recordCoverage,recordMonitorCoverage} from '../server/coverage-history.mjs';

const start='2026-01-01T00:00:00.000Z',end='2026-01-01T04:00:00.000Z';

function fixture(t){
  const store=new Store(':memory:'),account=store.addAccount('Synthetic coverage','demo','IOSIPAD');
  store.putChat(account.id,{id:'chat',name:'Synthetic chat',kind:'group'});
  t.after(()=>store.close());
  return {store,account};
}

test('coverage history returns an unknown interval when no evidence exists',async t=>{
  const {store,account}=fixture(t);
  assert.deepEqual(coverageHistory(store,account.id,'chat',start,end),{
    startTime:start,endTime:end,intervals:[{startTime:start,endTime:end,state:'unknown',reason:'no_history'}],truncated:false
  });
});

test('coverage history clips and preserves observed, offline and gap segments',async t=>{
  const {store,account}=fixture(t);
  assert.equal(recordCoverage(store,account.id,'chat',start,'observed','talk_baseline'),true);
  // 連續觀察必須持續有成功輪詢，不能用單一成功回報推測兩小時的狀況。
  for(let i=1;i<120;i++)recordCoverage(store,account.id,'chat',new Date(Date.parse(start)+i*60000).toISOString(),'observed','talk_baseline');
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T02:00:00.000Z','offline','connection_lost'),true);
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T03:00:00.000Z','gap','talk_full_sync'),true);
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T03:30:00.000Z','observed','talk_recovered'),true);
  for(let i=211;i<=240;i++)recordCoverage(store,account.id,'chat',new Date(Date.parse(start)+i*60000).toISOString(),'observed','talk_recovered');
  assert.deepEqual(coverageHistory(store,account.id,'chat','2026-01-01T01:00:00.000Z','2026-01-01T04:00:00.000Z'),{
    startTime:'2026-01-01T01:00:00.000Z',endTime:end,intervals:[
      {startTime:'2026-01-01T01:00:00.000Z',endTime:'2026-01-01T02:00:00.000Z',state:'observed',reason:'talk_baseline'},
      {startTime:'2026-01-01T02:00:00.000Z',endTime:'2026-01-01T03:00:00.000Z',state:'offline',reason:'connection_lost'},
      {startTime:'2026-01-01T03:00:00.000Z',endTime:'2026-01-01T03:30:00.000Z',state:'gap',reason:'talk_full_sync'},
      {startTime:'2026-01-01T03:30:00.000Z',endTime:end,state:'observed',reason:'talk_recovered'}
    ],truncated:false
  });
});

test('repeated polls do not create rows and stale events cannot rewrite history',async t=>{
  const {store,account}=fixture(t),at='2026-01-01T01:00:00.000Z';
  assert.equal(recordCoverage(store,account.id,'chat',at,'observed','talk_baseline'),true);
  assert.equal(recordCoverage(store,account.id,'chat',at,'observed','talk_baseline'),true);
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T00:30:00.000Z','offline','old_revision'),false);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM coverage_history').get().count,1);
});

test('a nested coverage write rolls back with its outer transaction without poisoning the cache',async t=>{
  const {store,account}=fixture(t);
  recordCoverage(store,account.id,'chat',start,'observed','talk_baseline');
  assert.throws(()=>store.transaction(()=>{
    recordCoverage(store,account.id,'chat','2026-01-01T01:00:00.000Z','offline','connection_lost');
    throw new Error('synthetic rollback');
  }),/synthetic rollback/);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM coverage_history').get().count,1);
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T01:00:00.000Z','offline','connection_lost'),true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM coverage_history WHERE state='offline'").get().count,1);
});

test('a committed nested write invalidates the fast path before the next state change',async t=>{
  const {store,account}=fixture(t);
  recordCoverage(store,account.id,'chat',start,'observed','talk_baseline');
  store.transaction(()=>recordCoverage(store,account.id,'chat','2026-01-01T01:00:00.000Z','offline','connection_lost'));
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T02:00:00.000Z','observed','talk_recovered'),true);
  assert.equal(store.db.prepare("SELECT COUNT(*) AS count FROM coverage_history WHERE state='observed'").get().count,2);
});

test('repeating designation does not reset a confirmed observed interval',async t=>{
  const {store,account}=fixture(t);
  const observedAt=new Date(Date.now()+50).toISOString();
  store.designate(account.id,'chat',true);
  recordCoverage(store,account.id,'chat',observedAt,'observed','talk_baseline');
  store.designate(account.id,'chat',true);
  await new Promise(resolve=>setTimeout(resolve,100));
  const observedEnd=new Date().toISOString();
  assert.deepEqual(coverageHistory(store,account.id,'chat',observedAt,observedEnd).intervals,[{startTime:observedAt,endTime:observedEnd,state:'observed',reason:'talk_baseline'}]);
});

test('future and missing evidence remain unknown, and acknowledged gaps stay in history',async t=>{
  const {store,account}=fixture(t);
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T01:00:00.000Z','observed','talk_baseline'),true);
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T02:00:00.000Z','gap','talk_full_sync'),true);
  // ACK is deliberately not a deletion operation; a later recovered interval closes the gap.
  assert.equal(recordCoverage(store,account.id,'chat','2026-01-01T03:00:00.000Z','observed','talk_recovered'),true);
  const futureStart='2099-01-01T00:00:00.000Z',futureEnd='2099-01-01T01:00:00.000Z';
  assert.deepEqual(coverageHistory(store,account.id,'chat',futureStart,futureEnd),{
    startTime:futureStart,endTime:futureEnd,intervals:[{startTime:futureStart,endTime:futureEnd,state:'unknown',reason:'future'}],truncated:false
  });
  const history=coverageHistory(store,account.id,'chat',start,end);
  assert.ok(history.intervals.some(interval=>interval.state==='gap'&&interval.reason==='talk_full_sync'));
});

test('account removal cascades coverage history',async t=>{
  const {store,account}=fixture(t);
  recordCoverage(store,account.id,'chat',start,'observed','talk_baseline');
  store.removeAccount(account.id);
  assert.equal(store.db.prepare('SELECT COUNT(*) AS count FROM coverage_history').get().count,0);
  assert.deepEqual(coverageHistory(store,account.id,'chat',start,end).intervals,[{startTime:start,endTime:end,state:'unknown',reason:'no_history'}]);
});

test('只記錄當前接收管道的指定聊天室，診斷寫入不等待鎖也不改變原本的等待設定',t=>{
  const {store,account:{id}}=fixture(t);
  for(const [chatId,kind] of [['other','group'],['square','openchat'],['ignored','group']])store.putChat(id,{id:chatId,name:chatId,kind});
  for(const room of ['chat','other','square'])store.designate(id,room,true);
  store.setSetting('monitor:'+id,true);
  store.db.exec('PRAGMA busy_timeout=2123');
  const timeout=()=>store.db.prepare('PRAGMA busy_timeout').get().timeout;
  const active=()=>store.db.prepare("SELECT chat_id FROM coverage_history WHERE state='observed' AND end_time IS NULL ORDER BY chat_id").all().map(r=>r.chat_id);
  const chat=store.chat.bind(store);let checked=0;
  store.chat=(...args)=>{checked++;assert.equal(timeout(),0);return chat(...args);};
  recordMonitorCoverage(store,id,'observed','talk_baseline','talk');
  assert.deepEqual(active(),['chat','other']);
  recordMonitorCoverage(store,id,'observed','openchat_baseline','square');
  assert.deepEqual(active(),['chat','other','square']);assert.ok(checked>=3);
  recordMonitorCoverage(store,id,'gap','talk_full_sync','talk');
  assert.deepEqual(active(),['square']);assert.equal(timeout(),2123);
  store.setSetting('monitor:'+id,false);
  recordMonitorCoverage(store,id,'observed','talk_baseline','talk');
  assert.deepEqual(active(),['square']);
});

test('程序中斷未關閉的觀察區間只到最後確認，不可跨重啟補成連續接收',t=>{
  const {store,account}=fixture(t);
  recordCoverage(store,account.id,'chat',start,'observed','talk_baseline');
  recordCoverage(store,account.id,'chat','2026-01-01T00:00:10Z','observed','talk_baseline');
  recordCoverage(store,account.id,'chat','2026-01-01T01:00:00Z','offline','service_restart');
  const result=coverageHistory(store,account.id,'chat',start,end);
  assert.ok(result.intervals.some(i=>i.state==='unknown'&&i.endTime==='2026-01-01T01:00:00.000Z'));
  assert.ok(!result.intervals.some(i=>i.state==='observed'&&i.endTime>'2026-01-01T00:00:10.000Z'));
});

test('長時間沒有新的成功紀錄時顯示未知；恢復時保留空窗與同毫秒的 gap 偵測證據',t=>{
  const {store,account}=fixture(t);
  t.mock.timers.enable({apis:['Date'],now:Date.parse(start)});
  const event=(state,reason)=>recordCoverage(store,account.id,'chat',new Date().toISOString(),state,reason);
  event('observed','talk_baseline');
  t.mock.timers.tick(60000);event('observed','talk_baseline');
  t.mock.timers.tick(150000);
  const interval=()=>coverageHistory(store,account.id,'chat',start,end).intervals;
  assert.ok(interval().some(i=>i.state==='unknown'&&i.reason==='receiver_stale'));
  event('observed','talk_baseline');t.mock.timers.tick(10000);
  event('gap','talk_full_sync');event('observed','talk_baseline');
  t.mock.timers.tick(1000);
  assert.ok(interval().some(i=>i.state==='unknown'&&i.endTime==='2026-01-01T00:03:30.000Z'));
  assert.ok(interval().some(i=>i.state==='gap'));
});
