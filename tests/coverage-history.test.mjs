import test from 'node:test';
import assert from 'node:assert/strict';
import {Store} from '../server/store.mjs';
import {clearCoverage,coverageHistory,recordCoverage,recordMonitorCoverage} from '../server/coverage-history.mjs';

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

const stamp=ms=>new Date(Date.parse(start)+ms).toISOString();

test('Talk 長輪完成只校正本輪，沿用快取的前輪成功並重新開始一般觀察',t=>{
  const {store,account:{id}}=fixture(t);
  t.mock.timers.enable({apis:['Date'],now:Date.parse(start)});
  store.setSetting('monitor:'+id,true);
  for(const room of ['other','square'])store.putChat(id,{id:room,name:room,kind:room==='square'?'openchat':'group'});
  for(const room of ['chat','other','square'])store.designate(id,room,true);
  const poll=evidence=>recordMonitorCoverage(store,id,'observed','talk_baseline','talk',new Date().toISOString(),evidence);
  poll();
  t.mock.timers.tick(10000);poll();
  recordMonitorCoverage(store,id,'observed','openchat_baseline','square');
  recordCoverage(store,id,'other',stamp(10000),'unknown','receiver_retry');
  t.mock.timers.tick(90000);
  const history=room=>coverageHistory(store,id,room,start,stamp(100000)).intervals;
  assert.equal(history('chat').at(-1).state,'unknown');
  const evidence={kind:'confirmed_idle',previousSuccessAt:stamp(10000),startedAt:stamp(10500)};
  poll(evidence);
  recordMonitorCoverage(store,id,'observed','openchat_baseline','square',stamp(100000),evidence);
  assert.deepEqual(history('chat'),[
    {startTime:start,endTime:stamp(10500),state:'observed',reason:'talk_baseline'},
    {startTime:stamp(10500),endTime:stamp(100000),state:'confirmed_idle',reason:'talk_confirmed_idle'}
  ]);
  assert.equal(history('other').at(-1).reason,'receiver_retry');
  assert.equal(history('square').at(-1).reason,'receiver_stale');
  t.mock.timers.tick(75000);poll({kind:'recovered',previousSuccessAt:stamp(100000),startedAt:stamp(100000)});
  assert.deepEqual(coverageHistory(store,id,'chat',stamp(99000),stamp(175000)).intervals,[
    {startTime:stamp(99000),endTime:stamp(100000),state:'confirmed_idle',reason:'talk_confirmed_idle'},
    {startTime:stamp(100000),endTime:stamp(175000),state:'observed',reason:'talk_baseline'}
  ]);
  assert.equal(store.db.prepare("SELECT COUNT(*) n FROM coverage_history WHERE chat_id='chat' AND state='observed'").get().n,3);
});

test('前輪到起點恰好等於門檻仍可校正，重讀只轉譯閉合的新證據',t=>{
  const {store,account:{id}}=fixture(t);
  recordCoverage(store,id,'chat',start,'observed','talk_baseline');
  const evidence={kind:'recovered',previousSuccessAt:start,startedAt:stamp(75000)};
  assert.equal(recordCoverage(store,id,'chat',stamp(75001),'observed','talk_baseline',75000,evidence),true);
  recordCoverage(store,id,'chat',stamp(76000),'observed','talk_recovered');
  recordCoverage(store,id,'chat',stamp(77000),'offline','connection_lost');
  clearCoverage(store,id);
  assert.deepEqual(coverageHistory(store,id,'chat',stamp(74999),stamp(77000)).intervals,[
    {startTime:stamp(74999),endTime:stamp(75000),state:'observed',reason:'talk_baseline'},
    {startTime:stamp(75000),endTime:stamp(75001),state:'recovered',reason:'talk_recovered'},
    {startTime:stamp(75001),endTime:stamp(76000),state:'observed',reason:'talk_baseline'},
    {startTime:stamp(76000),endTime:stamp(77000),state:'observed',reason:'talk_recovered'}
  ]);
});

test('時間、狀態或本程序的前輪證據不符時保留未知，不改寫過去的空窗',t=>{
  const {store,account:{id}}=fixture(t);
  const good={kind:'confirmed_idle',previousSuccessAt:start,startedAt:stamp(100)};
  for(const [room,change] of Object.entries({
    staleStart:{startedAt:stamp(75001)},early:{startedAt:stamp(-1)},late:{startedAt:stamp(100001)},
    malformed:{startedAt:'bad'},missing:{startedAt:null},mismatch:{previousSuccessAt:stamp(1)},
    wrongKind:{kind:'observed'},restart:{},wrongPrevious:{},wrongCurrent:{},failed:{},openchat:{}
  })){
    store.putChat(id,{id:room,name:room,kind:room==='openchat'?'openchat':'group'});
    recordCoverage(store,id,room,start,'observed',room==='wrongPrevious'?'openchat_baseline':'talk_baseline');
    if(room==='restart')clearCoverage(store,id);
    recordCoverage(store,id,room,stamp(100000),room==='failed'?'unknown':'observed',
      room==='failed'?'receiver_retry':room==='wrongCurrent'?'openchat_baseline':'talk_baseline',75000,{...good,...change});
    assert.deepEqual(coverageHistory(store,id,room,start,stamp(100000)).intervals,
      [{startTime:start,endTime:stamp(100000),state:'unknown',reason:'receiver_stale'}],room);
  }
});

test('同毫秒起點可閉合，後續 gap 與重播不會延長已確認區間',t=>{
  const {store,account:{id}}=fixture(t);
  const evidence={kind:'recovered',previousSuccessAt:start,startedAt:start};
  recordCoverage(store,id,'chat',start,'observed','talk_baseline');
  recordCoverage(store,id,'chat',stamp(80000),'observed','talk_baseline',75000,evidence);
  recordCoverage(store,id,'chat',stamp(80000),'gap','talk_full_sync');
  recordCoverage(store,id,'chat',stamp(80000),'observed','talk_baseline',75000,evidence);
  recordCoverage(store,id,'chat',stamp(160000),'observed','talk_baseline',75000,evidence);
  assert.deepEqual(coverageHistory(store,id,'chat',start,stamp(160000)).intervals,[
    {startTime:start,endTime:stamp(80000),state:'recovered',reason:'talk_recovered'},
    {startTime:stamp(80000),endTime:stamp(80000),state:'gap',reason:'talk_full_sync'},
    {startTime:stamp(80000),endTime:stamp(160000),state:'unknown',reason:'receiver_stale'}
  ]);
});

test('閉合證據寫入失敗時整段回滾，下次成功也不能沿用失敗前的快取',t=>{
  const {store,account:{id}}=fixture(t);
  recordCoverage(store,id,'chat',start,'observed','talk_baseline');
  store.db.exec(`CREATE TRIGGER fail_coverage BEFORE INSERT ON coverage_history WHEN new.reason='talk_confirmed_idle'
    BEGIN SELECT RAISE(ABORT,'synthetic coverage failure'); END;`);
  const poll=()=>recordCoverage(store,id,'chat',stamp(80000),'observed','talk_baseline',75000,
    {kind:'confirmed_idle',previousSuccessAt:start,startedAt:stamp(500)});
  assert.equal(poll(),false);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM coverage_history WHERE end_time IS NULL').get().n,1);
  store.db.exec('DROP TRIGGER fail_coverage');
  assert.equal(poll(),true);
  assert.deepEqual(coverageHistory(store,id,'chat',start,stamp(80000)).intervals,
    [{startTime:start,endTime:stamp(80000),state:'unknown',reason:'receiver_stale'}]);
});

test('快取中的前一段已被關閉時，不能再據此建立校正區間',t=>{
  const {store,account:{id}}=fixture(t);
  recordCoverage(store,id,'chat',start,'observed','talk_baseline');
  store.db.prepare('UPDATE coverage_history SET end_time=? WHERE end_time IS NULL').run(stamp(100));
  assert.equal(recordCoverage(store,id,'chat',stamp(80000),'observed','talk_baseline',75000,
    {kind:'recovered',previousSuccessAt:start,startedAt:stamp(500)}),false);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM coverage_history').get().n,1);
});

test('緊接的兩輪 idle 各自保留實際完成時間',t=>{
  const {store,account:{id}}=fixture(t);
  recordCoverage(store,id,'chat',start,'observed','talk_baseline');
  for(const ms of [0,80000])recordCoverage(store,id,'chat',stamp(ms+80000),'observed','talk_baseline',75000,
    {kind:'confirmed_idle',previousSuccessAt:stamp(ms),startedAt:stamp(ms)});
  assert.deepEqual(coverageHistory(store,id,'chat',start,stamp(160000)).intervals,[
    {startTime:start,endTime:stamp(80000),state:'confirmed_idle',reason:'talk_confirmed_idle'},
    {startTime:stamp(80000),endTime:stamp(160000),state:'confirmed_idle',reason:'talk_confirmed_idle'}
  ]);
});

test('多間聊天室的長輪詢校正只提交一次，任何一間寫入失敗都不能留下部分成功或舊快取',t=>{
  const {store,account:{id}}=fixture(t);
  const rooms=['chat','second'];
  store.putChat(id,{id:'second',kind:'group',name:'Second'});
  store.db.prepare('UPDATE chats SET enabled=1 WHERE account_id=?').run(id);
  store.setSetting('monitor:'+id,true);
  const report=(n,evidence)=>recordMonitorCoverage(store,id,'observed','talk_baseline','talk',stamp(n),evidence);
  const evidence=n=>({startedAt:stamp(n+250),previousSuccessAt:stamp(n),kind:'confirmed_idle'});
  report(0);
  const transaction=t.mock.method(store,'transaction');
  report(110000,evidence(0));
  assert.equal(transaction.mock.callCount(),1);
  store.db.exec("CREATE TRIGGER fail_second BEFORE INSERT ON coverage_history WHEN new.chat_id='second' BEGIN SELECT RAISE(ABORT,'fixture'); END");
  report(220000,evidence(110000));
  assert.equal(store.db.isTransaction,false);
  store.db.exec('DROP TRIGGER fail_second');
  report(221000);
  for(const room of rooms){
    const intervals=coverageHistory(store,id,room,start,stamp(221000)).intervals;
    assert.equal(intervals.filter(i=>i.state==='confirmed_idle').length,1);
    assert.equal(intervals.at(-1).state,'unknown');
    assert.equal(intervals.at(-1).startTime,stamp(110000));
  }
});
