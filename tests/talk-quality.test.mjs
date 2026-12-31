import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.mjs';
import {recordTalkRound,recordTalkCheck,talkQuality,flushTalkQuality} from '../server/talk-quality.mjs';

const DAY=86400000;
function open(t,path=':memory:'){
  const store=new Store(path);
  t.after(()=>{if(store.db.isOpen)store.close();});
  return store;
}
async function database(t){
  const dir=await mkdtemp(join(tmpdir(),'linebridge-talk-quality-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return join(dir,'synthetic.sqlite');
}
const add=store=>store.addAccount('Synthetic','demo','IOSIPAD').id;
const rows=store=>store.db.prepare('SELECT * FROM talk_quality').all();

test('Talk quality counts only one preview, separates outcomes and keeps only allowed numeric observations',t=>{
  const store=open(t),id=add(store),other=add(store);
  const privateFields={token:'SECRET',cursor:'CURSOR',text:'BODY',chatId:'ROOM',messageId:'MESSAGE',previewId:'PREVIEW'};
  recordTalkRound(store,id,{outcome:'success',totalMs:12,upstreamMs:1,oldestLagMs:0,captureMs:2,checkpointMs:4,...privateFields});
  recordTalkRound(store,id,{outcome:'idle',totalMs:75000,upstreamMs:74000,checkpointMs:0});
  recordTalkRound(store,id,{outcome:'failed',totalMs:180000,timeout:true,fullSync:true,gap:true,captureMs:-1,checkpointMs:'SECRET'});
  recordTalkRound(store,id,{outcome:'SECRET',totalMs:1});
  recordTalkCheck(store,id,{action:'preview',missing:3,inserted:7,...privateFields});
  recordTalkCheck(store,id,{action:'apply',missing:3,inserted:2,...privateFields});
  recordTalkCheck(store,id,{action:'SECRET',missing:10,inserted:10});
  const empty={count:0,avg:null,p50:null,p95:null,p99:null};
  assert.deepEqual(talkQuality(store,other),{days:30,rounds:0,success:0,idle:0,failed:0,timeouts:0,fullSyncs:0,gaps:0,checks:0,missing:0,inserted:0,
    totalMs:empty,upstreamMs:empty,oldestLagMs:empty,captureMs:empty,checkpointMs:empty});
  const before=talkQuality(store,id);
  assert.deepEqual(before,{days:30,rounds:3,success:1,idle:1,failed:1,timeouts:1,fullSyncs:1,gaps:1,checks:1,missing:3,inserted:2,
    totalMs:{count:3,avg:85004,p50:75000,p95:180000,p99:180000},
    upstreamMs:{count:2,avg:37000.5,p50:1,p95:75000,p99:75000},
    oldestLagMs:{count:1,avg:0,p50:0,p95:0,p99:0},
    captureMs:{count:1,avg:2,p50:2,p95:2,p99:2},
    checkpointMs:{count:2,avg:2,p50:0,p95:5,p99:5}});
  assert.equal(rows(store).length,0);
  flushTalkQuality(store);flushTalkQuality(store);
  assert.deepEqual(talkQuality(store,id),before);
  assert.doesNotMatch(JSON.stringify([rows(store),before]),/SECRET|CURSOR|BODY|ROOM|MESSAGE|PREVIEW/);
});

test('Talk quality merges batches once per minute and combines percentile ranks across restart',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.UTC(2026,11,1)});
  const path=await database(t),store=open(t,path),id=add(store);
  for(let i=0;i<95;i++)recordTalkRound(store,id,{outcome:'success',totalMs:i<50?3:10});
  t.mock.timers.tick(59999);assert.equal(rows(store).length,0);
  t.mock.timers.tick(1);assert.equal(rows(store).length,1);
  store.close();
  const restarted=open(t,path);
  for(let i=0;i<5;i++)recordTalkRound(restarted,id,{outcome:'idle',totalMs:i<4?42:1000,oldestLagMs:31*DAY});
  const summary=talkQuality(restarted,id);
  assert.deepEqual(summary.totalMs,{count:100,avg:17.68,p50:5,p95:10,p99:50});
  assert.equal(summary.oldestLagMs.p99,31*DAY);
  restarted.close();
  const closedBatch=open(t,path);
  assert.equal(rows(closedBatch).length,1);
  assert.deepEqual(talkQuality(closedBatch,id),summary);
});

test('Talk quality drops expired UTC days across accounts and never revives deleted accounts',t=>{
  const start=Date.UTC(2026,9,1,23,59,59);
  t.mock.timers.enable({apis:['Date'],now:start});
  const store=open(t),id=add(store),other=add(store);
  recordTalkRound(store,other,{outcome:'idle',totalMs:1});
  for(let day=0;day<30;day++){
    t.mock.timers.setTime(start+day*DAY);
    recordTalkRound(store,id,{outcome:'success',totalMs:1});flushTalkQuality(store);
  }
  assert.equal(talkQuality(store,id).rounds,30);
  t.mock.timers.setTime(start+29*DAY+1000);
  assert.equal(talkQuality(store,id).rounds,29);
  assert.equal(talkQuality(store,other).rounds,0);
  recordTalkCheck(store,id,{action:'preview',missing:2});flushTalkQuality(store);
  assert.equal(rows(store).length,30);
  recordTalkCheck(store,id,{action:'apply',inserted:2});
  store.removeAccount(id);
  assert.equal(rows(store).length,0);
  assert.equal(talkQuality(store,id).inserted,0);
  recordTalkRound(store,id,{outcome:'idle',totalMs:1});
  recordTalkRound(store,other,{outcome:'success',totalMs:2});flushTalkQuality(store);
  assert.equal(rows(store).length,1);
  assert.equal(talkQuality(store,other).success,1);
});

test('Talk quality yields to a held writer, restores busy_timeout and retries without double counting',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const path=await database(t),store=open(t,path),id=add(store),other=new DatabaseSync(path);
  t.after(()=>other.close());
  other.exec('BEGIN IMMEDIATE');
  recordTalkRound(store,id,{outcome:'idle',totalMs:1});
  const start=performance.now();t.mock.timers.tick(60000);
  assert.ok(performance.now()-start<1000);
  assert.equal(store.db.prepare('PRAGMA busy_timeout').get().timeout,5000);
  assert.equal(rows(store).length,0);assert.equal(talkQuality(store,id).idle,1);
  other.exec('ROLLBACK');t.mock.timers.tick(60000);
  assert.equal(rows(store).length,1);assert.equal(talkQuality(store,id).idle,1);
});

test('Talk quality failures cannot roll back caller transactions or publish corrupt diagnostics',t=>{
  const store=open(t),id=add(store);
  recordTalkRound(store,id,{outcome:'idle',totalMs:1});
  store.transaction(()=>{store.setSetting('synthetic',true);flushTalkQuality(store);});
  assert.equal(store.setting('synthetic'),true);
  flushTalkQuality(store);assert.equal(talkQuality(store,id).idle,1);
  store.db.exec(`UPDATE talk_quality SET data='{"idle":"SECRET","totalMs":{"bins":["SECRET"]}}'`);
  assert.doesNotMatch(JSON.stringify(talkQuality(store,id)),/SECRET/);
  store.db.exec('DROP TABLE talk_quality');
  assert.doesNotThrow(()=>{recordTalkRound(store,id,{outcome:'failed',totalMs:2});flushTalkQuality(store);});
  assert.equal(talkQuality(store,id).failed,1);
});

test('Talk quality retries an interrupted batch even without a new round and does not partially commit',t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const store=open(t),a=add(store),b=add(store);
  recordTalkRound(store,a,{outcome:'failed',totalMs:500});
  recordTalkRound(store,b,{outcome:'idle',totalMs:100});
  store.db.exec(`CREATE TRIGGER interrupt_batch BEFORE INSERT ON talk_quality
    WHEN EXISTS(SELECT 1 FROM talk_quality) BEGIN SELECT RAISE(ABORT,'synthetic failure'); END`);
  flushTalkQuality(store);
  assert.equal(rows(store).length,0);
  assert.equal(talkQuality(store,a).failed,1);
  assert.equal(talkQuality(store,b).idle,1);
  store.db.exec('DROP TRIGGER interrupt_batch');t.mock.timers.tick(60000);
  assert.equal(rows(store).length,2);
  assert.equal(talkQuality(store,a).failed,1);
  assert.equal(talkQuality(store,b).idle,1);
});
