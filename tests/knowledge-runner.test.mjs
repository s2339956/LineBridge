import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {Vault} from '../server/vault.mjs';

async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  t.after(()=>{hub.close();store.close();});
  const {id:accountId}=await hub.addAccount({label:'local',kind:'demo'}),chatId='demo-group';
  hub.designate(accountId,chatId,true);await hub.monitor(accountId,true);
  const act=(action,data={})=>hub.knowledge(adminActor,{accountId,chatId,action,...data});
  const enable=(autoDay,autoWeek)=>act('configure',{autoDay,autoWeek,offset:'+08:00',writerIds:[],confirmed:true,revision:act('settings').revision});
  let number=0;
  const add=(timestamp,text='請於明天回覆客戶？',senderId='peer')=>hub.capture(accountId,chatId,{id:'m'+(++number),senderId,text,timestamp,contentType:'NONE'});
  return {hub,store,act,enable,add,accountId,chatId};
}
const day={date:'2026-12-31',period:'day'};

test('大量整理與失敗重試保留各自的稽核上限，不擠掉授權、設定與安全紀錄',async t=>{
  const {store,accountId,chatId}=await fixture(t);
  store.audit('local-admin','knowledge.configure',accountId,chatId,'ok');
  const before=store.audits().length;
  for(let i=0;i<2010;i++)store.audit(i%2?'local-admin':'system',i%2?'knowledge.run':'knowledge.auto',accountId,chatId,i%2?'ok':'failed');
  const rows=store.audits(3000);
  assert.equal(rows.length,before+2000);
  assert.ok(rows.some(r=>r.action==='knowledge.configure'));
  assert.ok(rows.some(r=>r.action==='account.connect'));
});

test('本機規則每批 40 筆且只整理新增訊息，不會連線或派送。相同來源跨日週保留一項待辦',async t=>{
  const {hub,store,act,add,accountId}=await fixture(t);
  const driver=hub.driver(accountId);
  for(const method of ['read','send','sendFlex','media'])driver[method]=()=>assert.fail(method);
  for(let i=0;i<40;i++)add('2026-12-31T00:00:00Z','收到');
  const last=add('2026-12-31T01:00:00Z','請小李在 12/31 前完成測試，報價是 TWD 1,200。');
  const first=act('run',day);assert.equal(first.processed,40);assert.equal(first.hasMore,true);
  const next=act('run',day);assert.equal(next.processed,1);assert.equal(next.through,last);
  const again=act('run',day);assert.equal(again.processed,0);assert.equal(again.saved,0);
  const week={...day,period:'week'};act('run',week);act('run',week);
  assert.ok(act('list',{...week,kind:'digest'}).items.length);
  assert.equal(act('list',{kind:'task'}).items.filter(v=>v.sources.includes(last)).length,1);
  // 同一則待辦只建立一次，日報與週報都應找得到，更改狀態也要同步。
  const [daily]=act('list',{...day,kind:'task'}).items;
  act('update',{id:daily.id,version:daily.version,changes:{status:'done'}});
  const weekly=act('list',{...week,kind:'task'}).items;
  assert.deepEqual(weekly.map(row=>[row.id,row.status]),[[daily.id,'done']]);
  assert.deepEqual(act('list',{...day,date:'2026-12-30',kind:'task'}).items,[]);
  assert.equal(store.db.prepare('SELECT count(*) n FROM sends').get().n,0);
});

test('手動開啟才會背景整理，跨日交錯不跳號，失敗不推進，停止後不再寫入',async t=>{
  const {hub,store,act,enable,add}=await fixture(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-31T00:00:00Z')});
  add('2026-12-30T00:00:00Z','上一日不屬於本日');
  add('2026-12-31T00:00:00Z','週會重點');
  assert.equal(act('settings').autoDay,false);assert.equal(act('list').items.length,0);
  enable(true,true);
  store.db.exec("CREATE TRIGGER fail_auto BEFORE INSERT ON knowledge_items BEGIN SELECT RAISE(ABORT,'simulated'); END");
  t.mock.timers.tick(1500);
  assert.equal(store.db.prepare('SELECT day_cursor FROM knowledge_settings').get().day_cursor,0);
  store.db.exec('DROP TRIGGER fail_auto');
  t.mock.timers.tick(86400000);
  add('2027-01-01T00:00:00Z','隔日一');add('2026-12-31T02:00:00Z','跨日補收');const last=add('2027-01-01T00:00:00Z','隔日二');
  for(let i=0;i<16;i++)t.mock.timers.tick(65000);
  const {day_cursor,week_cursor}=store.db.prepare('SELECT day_cursor,week_cursor FROM knowledge_settings').get();
  assert.equal(day_cursor,last);assert.equal(week_cursor,last);
  const dates=act('list',{kind:'digest'}).items.filter(v=>v.period==='day').map(v=>v.date);
  assert.deepEqual([...new Set(dates)].sort(),['2026-12-31','2027-01-01']);
  const previous=act('list').items.length;enable(false,false);add('2027-01-01T00:01:00Z','停用');
  t.mock.timers.tick(70000);assert.equal(act('list').items.length,previous);
  enable(true,true);hub.close();t.mock.timers.tick(90000);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM knowledge_items').get().n,previous);
});

test('開啟後經過多輪空閒依然整理後續收訊，關閉一個週期不影響另一個週期',async t=>{
  const {hub,store,act,enable,add}=await fixture(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-31T00:00:00Z')});
  enable(true,false);
  for(let i=0;i<3;i++)t.mock.timers.tick(61000);
  const first=add(new Date().toISOString(),'確認第一批');
  t.mock.timers.tick(61000);assert.equal(act('list',{period:'day',date:'2026-12-31'}).items[0].sources[0],first);
  assert.ok(store.audits().some(row=>row.actor==='system'&&row.action==='knowledge.auto'&&row.outcome==='ok'));
  for(let i=0;i<3;i++)t.mock.timers.tick(61000);
  const second=add(new Date().toISOString(),'確認第二批');
  t.mock.timers.tick(61000);
  assert.equal(act('list',{period:'day',date:'2026-12-31'}).items[0].sources[0],second);
  const setting=()=>store.db.prepare('SELECT day_cursor,week_cursor FROM knowledge_settings').get();
  assert.equal(setting().day_cursor,second);assert.equal(setting().week_cursor,0);
  enable(false,true);t.mock.timers.tick(61000);
  assert.equal(setting().week_cursor,second);assert.equal(setting().day_cursor,0);
  await hub.drain();assert.equal(hub.knowledgeRunner.timer,null);
});

test('自動整理首次啟用不必逐批掃過啟用週期以前的歷史',async t=>{
  const {store,enable,add}=await fixture(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-31T00:00:00Z')});
  for(let i=0;i<120;i++)add('2024-01-01T00:00:00Z','舊訊息');
  const current=add('2026-12-31T00:00:00Z','新時段的第一則');
  enable(true,false);t.mock.timers.tick(1100);
  assert.equal(store.db.prepare('SELECT day_cursor FROM knowledge_settings').get().day_cursor,current);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM knowledge_items').get().n,1);
});

test('來源部分移除後日週排程自動重建進度，保留仍在的項目與人工狀態',async t=>{
  const {hub,store,act,enable,add,accountId,chatId}=await fixture(t);
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-31T00:00:00Z')});
  const one=add(new Date().toISOString(),'請提供最新版本。'),two=add(new Date().toISOString(),'請在明天完成驗收。');
  enable(true,true);
  const tick=()=>{for(let i=0;i<4;i++)t.mock.timers.tick(61000);};
  tick();
  const get=()=>[...Object.values(store.db.prepare('SELECT day_cursor,week_cursor FROM knowledge_settings').get())];
  assert.deepEqual(get(),[two,two]);
  const kept=act('list',{kind:'task'}).items.find(i=>i.sources.includes(two));
  act('update',{id:kept.id,version:kept.version,changes:{status:'done'}});
  hub.purgeArchive(accountId,chatId,{confirmed:true,sequence:one});assert.deepEqual(get(),[0,0]);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM knowledge_progress').get().n,0);
  tick();assert.deepEqual(get(),[two,two]);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM knowledge_progress').get().n,2);
  const tasks=act('list',{kind:'task'}).items;assert.equal(tasks.length,1);assert.equal(tasks[0].id,kept.id);assert.equal(tasks[0].status,'done');
});
