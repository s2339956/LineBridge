// 只讀取指定的本機基準程式。兩版各用獨立的 SQLite、合成帳號及假 driver。
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {recordTalkRound,flushTalkQuality} from '../server/talk-quality.mjs';

const {values:{baseline,disk}}=parseArgs({options:{baseline:{type:'string'},disk:{type:'boolean'}}});
assert.ok(baseline,'用法：node scripts/benchmark-talk.mjs --baseline OLD_CHECKOUT [--disk]');
async function load(root){
  const [{Hub,adminActor},{Store},{Vault},{coverageHistory}]=await Promise.all(
    ['hub','store','vault','coverage-history'].map(name=>import(new URL(name+'.mjs',root))));
  return {Hub,adminActor,Store,Vault,coverageHistory};
}
const old=await load(pathToFileURL(resolve(baseline,'server')+'/')),current=await load(new URL('../server/',import.meta.url));
assert.notEqual(old.Hub,current.Hub,'基準與現版必須分開');

// 同步推進兩種業務時鐘。以獨立的高精度時鐘量測，排除模擬等待與斷言。
const warmups=4,samples=21,runs=warmups+samples,clock=process.hrtime.bigint,epoch=Date.UTC(2026,9,1);
let elapsed=0;
globalThis.Date=class extends Date {
  constructor(...args){super(...(args.length?args:[epoch+elapsed]));}
  static now(){return epoch+elapsed;}
};
performance.now=()=>elapsed;
const iso=(offset=0)=>new Date(Date.now()+offset).toISOString();
const message=(id,offset=0)=>({id,senderId:'u-peer',timestamp:iso(offset),contentType:'NONE',text:'合成訊息 '+id});

function stats(values){
  assert.equal(values.length,runs);
  const sorted=values.slice(warmups).sort((a,b)=>a-b);
  const pick=p=>+sorted[Math.ceil(samples*p)-1].toFixed(4);
  return {medianMs:pick(.5),p95Ms:pick(.95)};
}

async function setup(version,rooms){
  const file=directory?resolve(directory,(version===current?'new':'old')+'-'+rooms+'.sqlite'):':memory:';
  const store=new version.Store(file),chats=Array.from({length:rooms},(_,i)=>'c-room-'+i);
  const page=[],timings={};
  let events,reads=0;
  const hub=new version.Hub(store,new version.Vault(Buffer.alloc(32,42),'synthetic'),(_a,_s,emitter)=>{
    events=emitter;
    return {ready:true,login:async()=>({mid:'u-self'}),startMonitor:async()=>{},stop(){},
      async recentTalk(chat,limit){
        assert.equal(chat.id,chats[0]);assert.equal(limit,100);reads++;return page;
      }};
  });
  const {id}=store.addAccount('Synthetic','line','IOSIPAD');
  for(const chat of chats){store.putChat(id,{id:chat,name:chat,kind:'group'});store.designate(id,chat,true);}
  await hub.connect(id);await hub.monitor(id,true);
  const rev=hub.runtime.get(id).monitorRevision;
  const report=data=>events.monitor({channel:'talk',ready:true,...data},rev);
  const progress=(phase,round)=>events.talkProgress({phase,round},rev);
  report({status:'running',lastSuccessAt:iso()});
  function save(name,start){(timings[name]??=[]).push(Number(clock()-start)/1e6);}
  function measure(name,fn){const start=clock(),value=fn();save(name,start);return value;}
  const view=()=>hub.view(store.account(id)).monitor;
  const history={unknownBefore:0,unknownAfter:0,confirmedIdleAfter:0};
  function checkIdle(startTime,after,record){
    const confirmed=after&&version===current,endTime=iso();
    for(const chat of chats){
      const {intervals}=version.coverageHistory(store,id,chat,startTime,endTime);
      assert.deepEqual(intervals,[{startTime,endTime,state:confirmed?'confirmed_idle':'unknown',
        reason:confirmed?'talk_confirmed_idle':'receiver_stale'}]);
      if(record)history[confirmed?'confirmedIdleAfter':after?'unknownAfter':'unknownBefore']++;
    }
  }
  return {hub,store,id,chats,page,reads:()=>reads,report,progress,measure,save,view,checkIdle,history,
    summary:()=>Object.fromEntries(Object.entries(timings).map(([key,values])=>[key,stats(values)])),
    close(){hub.close();store.close();}};
}

function round(pair,idle,record){
  const lastSuccessAt=iso(),ms=idle?110000:1000;
  elapsed+=250;
  const poll={status:'polling',lastAttemptAt:iso(),lastSuccessAt,pollDeadlineAt:iso(180000),pollTimeoutMs:180000};
  for(const f of pair){f.progress('waiting_upstream');f.report(poll);}
  elapsed+=ms;
  for(const f of pair){
    if(idle){
      const talk=f.view().streams.talk;
      assert.equal(talk.health,'stale');assert.equal(talk.lastSuccessAt,lastSuccessAt);
      if(f.hub instanceof current.Hub)assert.equal(talk.activity,'long_polling');
      f.checkIdle(poll.lastAttemptAt,false,record);
    }
    // 量測從上游返回到完成 ACK 的回報處理；逐房查詢不計入此項。
    f.measure(idle?'idleCompletion':'normalCompletion',()=>{
      f.progress(idle?'idle_confirm':'received');f.progress('checkpoint');
      f.progress('idle',{outcome:idle?'idle':'success',durable:true,advanced:!idle,empty:idle,
        totalMs:ms,upstreamMs:ms-101,checkpointMs:1,...(idle?{revisionCheck:'unchanged',idleConfirmMs:100}:{captureMs:100})});
      f.report({...poll,status:'running',lastSuccessAt:iso(),pollDeadlineAt:null,...(idle?{lastIdleExpiryAt:iso()}:{})});
    });
    if(idle)f.checkIdle(poll.lastAttemptAt,true,record);
  }
}

function quality({hub,id,store,measure}){
  // 實際建立 30 個 UTC 日的彙總，包含先前 25 個正常輪與 25 個閒置輪。
  for(let day=1;day<30;day++){
    elapsed+=86400000;
    recordTalkRound(store,id,{outcome:'success',totalMs:12,upstreamMs:10,checkpointMs:2});
  }
  flushTalkQuality(store);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM talk_quality').get().n,30);
  for(let i=0;i<runs;i++){
    const q=measure('quality30Days',()=>hub.talkQuality(id));
    assert.equal(q.days,30);assert.equal(q.rounds,2*runs+29);assert.equal(q.idle,runs);
  }
}

async function reconcile({hub,id,chats,page,reads,save,view}){
  const call=input=>hub.talkReconcile(current.adminActor,id,chats[0],input);
  const before=view();
  for(let i=0;i<runs;i++){
    // 每輪都是新的一頁；兩次讀取同一組原始時間，避免量到重複訊息的捷徑。
    elapsed+=200;
    for(let j=0;j<100;j++)page[j]=message('page-'+i+'-'+j,j-100);
    let start=clock();
    const preview=await call({action:'preview',limit:100});save('preview100',start);
    assert.equal(preview.checked,100);assert.equal(preview.missing,100);assert.equal(preview.inserted,0);
    start=clock();
    const applied=await call({action:'apply',previewId:preview.previewId,confirmed:true});save('apply100',start);
    assert.equal(applied.inserted,100);assert.equal(reads(),(i+1)*2);
  }
  const after=view();
  assert.equal(after.storedMessages-before.storedMessages,100*runs);
  assert.deepEqual(after.streams.talk,before.streams.talk);
}

async function benchmark(rooms){
  const a=await setup(old,rooms),b=await setup(current,rooms);
  try{
    for(let i=0;i<runs;i++){
      const pair=i%2?[b,a]:[a,b];
      round(pair,false,i>=warmups);
      const input=message('live-'+i),views=[];
      for(const f of pair){
        assert.equal(f.measure('capture',()=>f.hub.capture(f.id,f.chats[i%rooms],input)),i+1);
        const status=f.measure('status',f.view);
        assert.equal(status.health,'healthy');assert.equal(status.storedMessages,i+1);
        delete status.streams.talk.activity;views.push(status);
      }
      assert.deepEqual(views[0],views[1]);
      round(pair,true,i>=warmups);
    }
    await reconcile(b);
    quality(b);
    return {rooms,history:{baseline:a.history,current:b.history},baseline:a.summary(),current:b.summary()};
  }finally{a.close();b.close();}
}

// 實體檔測試保留產品的 WAL 與完整同步設定；只刪除本次建立的臨時目錄。
const directory=disk?mkdtempSync(resolve(tmpdir(),'linebridge-talk-bench-')):null,results=[];
try{
  for(const rooms of [1,50])results.push(await benchmark(rooms));
  console.log(JSON.stringify({benchmark:'talk',database:disk?'wal':'memory',node:process.version,warmups,samples,alternating:true,idleMs:110000,results},null,2));
}finally{if(directory)rmSync(directory,{recursive:true,force:true});}
