// 只使用合成內容與記憶體 SQLite；基準版只比較原有封存 API，知識功能僅在現版執行。
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {Store as CurrentStore} from '../server/store.mjs';
import {Vault as CurrentVault} from '../server/vault.mjs';
import {Hub as CurrentHub,adminActor as currentAdmin} from '../server/hub.mjs';
import {capture as currentCapture} from '../server/inbox.mjs';
import {searchArchive as currentSearch} from '../server/search.mjs';
import {analyzeKnowledge} from '../server/knowledge-analysis.mjs';

const {values}=parseArgs({options:{baseline:{type:'string'},rows:{type:'string',default:'1000'}}});
const rows=Number(values.rows),baselineRoot=values.baseline&&resolve(values.baseline);
if(!baselineRoot||!Number.isSafeInteger(rows)||rows<1||rows>1_000_000)throw new Error('用法：node scripts/benchmark-knowledge.mjs --baseline OLD_CHECKOUT [--rows N]，N 必須介於 1 到 1000000。');

const FIXED_MS=Date.parse('2026-12-30T00:00:00.000Z'),FIXED_TIMESTAMP='2026-12-30T01:00:00.000Z';
const REAL_DATE=Date;
class FixedDate extends REAL_DATE {
  constructor(...args){super(...(args.length?args:[FIXED_MS]));}
  static now(){return FIXED_MS;}
}
// capture、status 及知識項目都會寫入目前時間；固定時鐘讓回傳值可做等價比較。
globalThis.Date=FixedDate;

const WARMUPS=4,SAMPLES=21,CHAT_ID='synthetic-room',KNOWLEDGE_DATE='2026-12-30',OFFSET='+08:00';
const WINDOW={period:'day',date:KNOWLEDGE_DATE,offset:OFFSET};
const FIXED_KEY=Buffer.alloc(32,0x42);

const baselineModules=await Promise.all(['store','vault','hub','inbox','search'].map(async name=>[
  name,await import(pathToFileURL(resolve(baselineRoot,'server',`${name}.mjs`)))
]));
const legacy=Object.fromEntries(baselineModules);
const versions=[
  {name:'baseline',Store:legacy.store.Store,Vault:legacy.vault.Vault,Hub:legacy.hub.Hub,admin:legacy.hub.adminActor,
    capture:legacy.inbox.capture,search:legacy.search.searchArchive},
  {name:'current',Store:CurrentStore,Vault:CurrentVault,Hub:CurrentHub,admin:currentAdmin,
    capture:currentCapture,search:currentSearch}
];
assert.notEqual(versions[0].search,versions[1].search,'基準必須與待測版本分開');

const messageText=index=>{
  if(index===0)return '請於明天回覆客戶：會議重點與後續安排，服務費 TWD 1200。';
  if(index===1)return '客戶問：會議何時可以交付？';
  if(index===2)return '需求變更：改為電子發票，請確認。';
  if(index===3)return '報價：服務費 TWD 980。';
  return `會議合成訊息 ${index+1}：固定內容供效能測試。`;
};
const syntheticMessage=(index,id=`m${index+1}`)=>({id,senderId:'synthetic-peer',senderName:'合成成員',text:messageText(index),timestamp:FIXED_TIMESTAMP,contentType:'NONE'});

function makeEnvironment(version,count){
  const store=new version.Store(':memory:');
  const vault=new version.Vault(FIXED_KEY,'synthetic');
  const hub=new version.Hub(store,vault);
  const account=store.addAccount('Synthetic benchmark','demo','sandbox').id;
  store.putChat(account,{id:CHAT_ID,name:'合成聊天室',kind:'group'});
  store.setSetting(`monitor:${account}`,true);
  store.designate(account,CHAT_ID,true);
  for(let index=0;index<count;index++)version.capture(store,vault,account,CHAT_ID,syntheticMessage(index));
  return {version,store,vault,hub,account,chatId:CHAT_ID};
}

function closeEnvironment(environment){
  try{environment.hub.close();}finally{environment.store.close();}
}

function stats(values){
  assert.ok(values.length>0,'必須有量測樣本');
  const sorted=[...values].sort((a,b)=>a-b),pick=percentile=>sorted[Math.min(sorted.length-1,Math.ceil(percentile*sorted.length)-1)];
  return {samples:values.length,medianMs:+pick(.5).toFixed(4),p95Ms:+pick(.95).toFixed(4),minMs:+sorted[0].toFixed(4),maxMs:+sorted.at(-1).toFixed(4)};
}

function projectMessage(message){
  const fields=['id','senderId','senderName','senderNameStatus','text','timestamp','contentType','unavailableReason'];
  return Object.fromEntries(fields.filter(field=>Object.hasOwn(message,field)).map(field=>[field,message[field]]));
}
function projectSearch(result){
  return {query:result.query,mode:result.mode,hasMore:result.hasMore,nextBefore:result.nextBefore,scanned:result.scanned,
    results:result.results.map(({sequence,chatId,chatName,chatKind,message})=>({sequence,chatId,chatName,chatKind,message:projectMessage(message)}))};
}
function projectEvents(result){
  return {cursor:result.cursor,retention:result.retention,
    events:result.events.map(({sequence,chatId,chatName,chatKind,message})=>({sequence,chatId,chatName,chatKind,message:projectMessage(message)}))};
}
function projectStatus(status){
  return {enabled:status.enabled,status:status.status,health:status.health,storedMessages:status.storedMessages,lastSequence:status.lastSequence,
    lastMessage:status.lastMessage,unreadableMessages:status.unreadableMessages,retention:status.retention,retentionPolicy:status.retentionPolicy,
    searchable:status.searchable,streams:Object.fromEntries(Object.entries(status.streams).map(([key,value])=>[key,{channel:value.channel,status:value.status,health:value.health,lastSuccessAt:value.lastSuccessAt}])),
    rooms:status.rooms.map(room=>({chatId:room.chatId,lastCapturedAt:room.lastCapturedAt,coverageSince:room.coverageSince}))};
}

function genericOperation(environment,name,phase,index){
  const {version,store,vault,hub,account,chatId}=environment;
  if(name==='talkReady')return environment.ready();
  if(name==='capture')return version.capture(store,vault,account,chatId,syntheticMessage(index,`bench-${phase}-${index}`));
  if(name==='search')return projectSearch(hub.search(version.admin,{accountId:account,chatId,query:'會議',limit:30}));
  if(name==='events')return projectEvents(hub.events(version.admin,account,0,30,chatId));
  if(name==='status')return projectStatus(hub.view(store.account(account)).monitor);
  throw new Error(`未知的原有 API：${name}`);
}

// 使用實際的 Hub 回報處理器，排除網路等待。一次 Talk 成功回報涵蓋 50 個合成聊天室。
async function measureMonitor(){
  const pair=[];
  try{
    for(const version of versions){
      const store=new version.Store(':memory:'),vault=new version.Vault(FIXED_KEY,'synthetic');
      let report;
      const hub=new version.Hub(store,vault,(_account,_storage,events)=>{
        report=events.monitor;
        return {ready:true,login:async()=>({mid:'fixture',displayName:'測試'}),startMonitor:async()=>{},stop(){}};
      });
      const {id}=store.addAccount('poll','line','IOSIPAD');
      const ready=()=>{
        const runtime=hub.runtime.get(id);
        report({channel:'talk',status:'running',ready:true,lastSuccessAt:new Date().toISOString()},runtime.monitorRevision);
        return runtime.monitorStreams.talk.status;
      };
      pair.push({hub,store,ready});
      for(let i=0;i<50;i++){
        const chatId='room-'+i;
        store.putChat(id,{id:chatId,name:chatId,kind:'group'});store.designate(id,chatId,true);
      }
      await hub.connect(id);await hub.monitor(id,true);assert.equal(ready(),'running');
    }
    const result=measureGenericPair(pair,'talkReady');
    assert.equal(pair[1].store.db.prepare("SELECT COUNT(*) n FROM coverage_history WHERE state='observed'").get().n,50);
    return result;
  }finally{for(const env of pair)closeEnvironment(env);}
}

function measureGenericPair(pair,name){
  const times=[[],[]];
  const run=(phase,index)=>{
    const order=index%2?[1,0]:[0,1],outputs=[undefined,undefined];
    for(const slot of order){const started=performance.now();outputs[slot]=genericOperation(pair[slot],name,phase,index);if(phase==='sample')times[slot].push(performance.now()-started);}
    assert.deepEqual(outputs[0],outputs[1],`${name} 原版回傳關鍵資料不等價`);
    return outputs;
  };
  for(let index=0;index<WARMUPS;index++)run('warmup',index);
  for(let index=0;index<SAMPLES;index++)run('sample',index);
  return {baseline:stats(times[0]),current:stats(times[1])};
}

function validateGeneric(pair){
    const outcomes=pair.map(environment=>{
      const {version,store,vault,hub,account,chatId}=environment,extra=syntheticMessage(rows,'duplicate-check');
      const inserted=version.capture(store,vault,account,chatId,extra),duplicate=version.capture(store,vault,account,chatId,extra);
      assert.equal(inserted,rows+1);assert.equal(duplicate,null);
      const count=store.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE account_id=? AND chat_id=?').get(account,chatId).n;
      return {inserted,duplicate,count,search:projectSearch(hub.search(version.admin,{accountId:account,chatId,query:'會議',limit:30})),
        events:projectEvents(hub.events(version.admin,account,0,30,chatId)),status:projectStatus(hub.view(store.account(account)).monitor)};
    });
    assert.deepEqual(outcomes[0].search,outcomes[1].search,'search 原版回傳關鍵資料不等價');
    assert.deepEqual(outcomes[0].events,outcomes[1].events,'events 原版回傳關鍵資料不等價');
    assert.deepEqual(outcomes[0].status,outcomes[1].status,'status 原版回傳關鍵資料不等價');
    assert.deepEqual(outcomes[0].count,outcomes[1].count);
    return {captureWrite:{baseline:outcomes[0].inserted,current:outcomes[1].inserted},duplicateCaptureNull:true,
      archivedRows:outcomes[0].count,searchEquivalent:true,eventsEquivalent:true,statusEquivalent:true};
}

function buildKnowledge(count){
  return makeEnvironment({name:'current',Store:CurrentStore,Vault:CurrentVault,Hub:CurrentHub,admin:currentAdmin,capture:currentCapture},count);
}
function knowledgeRequest(environment,action,extra={}){
  const room={accountId:environment.account,chatId:environment.chatId};
  const data=['prepare','run','list'].includes(action)?WINDOW:{};
  return environment.hub.knowledge(currentAdmin,{action,...room,...data,...extra});
}
function resetKnowledge(environment){
  environment.store.transaction(()=>{
    environment.store.db.exec('DELETE FROM knowledge_sources; DELETE FROM knowledge_items; DELETE FROM knowledge_progress; DELETE FROM knowledge_receipts;');
  });
}
function prepareKnowledge(environment){return knowledgeRequest(environment,'prepare');}
function runKnowledge(environment){return knowledgeRequest(environment,'run');}
function listKnowledge(environment){return knowledgeRequest(environment,'list');}

function measureReadOnlyKnowledge(environment,operation){
  const times=[];
  for(let index=0;index<WARMUPS;index++)operation(index);
  for(let index=0;index<SAMPLES;index++){const started=performance.now();operation(index);times.push(performance.now()-started);}
  return stats(times);
}

function measureKnowledge(knowledgeRows){
  const timings={};
  let environment=buildKnowledge(knowledgeRows);
  try{timings.prepare=measureReadOnlyKnowledge(environment,()=>prepareKnowledge(environment));}finally{closeEnvironment(environment);}

  environment=buildKnowledge(knowledgeRows);
  try{
    for(let index=0;index<WARMUPS;index++){resetKnowledge(environment);runKnowledge(environment);}
    const times=[];
    for(let index=0;index<SAMPLES;index++){resetKnowledge(environment);const started=performance.now();runKnowledge(environment);times.push(performance.now()-started);}
    timings.run=stats(times);
  }finally{closeEnvironment(environment);}

  environment=buildKnowledge(knowledgeRows);
  try{
    const first=runKnowledge(environment);assert.ok(first.processed>0);
    timings.list=measureReadOnlyKnowledge(environment,()=>listKnowledge(environment));
  }finally{closeEnvironment(environment);}

  environment=buildKnowledge(knowledgeRows);
  try{
    const first=runKnowledge(environment),item=listKnowledge(environment).items[0];
    assert.ok(item?.id&&item.citations?.[0]?.sequence);
    const source=extra=>knowledgeRequest(environment,'source',{id:item.id,sequence:item.citations[0].sequence,radius:5,...extra});
    timings.source=measureReadOnlyKnowledge(environment,()=>source());
    assert.equal(source().around,item.citations[0].sequence);assert.ok(first.saved>0);
  }finally{closeEnvironment(environment);}

  environment=buildKnowledge(knowledgeRows);
  try{
    runKnowledge(environment);
    const times=[];
    for(let index=0;index<WARMUPS;index++){const result=runKnowledge(environment);assert.equal(result.processed,0);assert.equal(result.saved,0);}
    for(let index=0;index<SAMPLES;index++){const started=performance.now();const result=runKnowledge(environment);times.push(performance.now()-started);assert.equal(result.processed,0);assert.equal(result.saved,0);}
    timings.repeatRunZero=stats(times);
  }finally{closeEnvironment(environment);}

  environment=buildKnowledge(knowledgeRows);
  try{
    runKnowledge(environment);let next=knowledgeRows;
    const times=[];
    for(let index=0;index<WARMUPS;index++){next++;currentCapture(environment.store,environment.vault,environment.account,environment.chatId,syntheticMessage(next,`increment-warmup-${index}`));runKnowledge(environment);}
    for(let index=0;index<SAMPLES;index++){next++;currentCapture(environment.store,environment.vault,environment.account,environment.chatId,syntheticMessage(next,`increment-sample-${index}`));const started=performance.now();const result=runKnowledge(environment);times.push(performance.now()-started);assert.equal(result.processed,1);}
    timings.incrementOne=stats(times);
  }finally{closeEnvironment(environment);}
  return timings;
}

function validateKnowledge(knowledgeRows){
  const environment=buildKnowledge(knowledgeRows);
  try{
    const prepared=prepareKnowledge(environment);assert.equal(prepared.processed,knowledgeRows);assert.equal(prepared.messages.length,knowledgeRows);
    const firstRun=runKnowledge(environment),before=listKnowledge(environment);assert.ok(firstRun.saved>0&&before.items.length>0);
    const item=before.items[0],sequence=item.citations[0].sequence,source=knowledgeRequest(environment,'source',{id:item.id,sequence,radius:5});
    assert.equal(source.around,sequence);assert.ok(source.results.some(result=>result.sequence===sequence));
    const originalCount=environment.store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_items').get().n;
    const repeated=runKnowledge(environment);assert.equal(repeated.processed,0);assert.equal(repeated.saved,0);
    const countBefore=environment.store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_items').get().n;
    assert.equal(countBefore,originalCount);
    currentCapture(environment.store,environment.vault,environment.account,environment.chatId,syntheticMessage(knowledgeRows,`knowledge-increment-${knowledgeRows}`));
    const increment=runKnowledge(environment),after=listKnowledge(environment),countAfter=environment.store.db.prepare('SELECT COUNT(*) AS n FROM knowledge_items').get().n;
    const dedups=environment.store.db.prepare('SELECT dedup FROM knowledge_items WHERE account_id=? AND chat_id=?').all(environment.account,environment.chatId).map(row=>row.dedup);
    assert.equal(increment.processed,1);assert.ok(countAfter>=countBefore);assert.equal(new Set(after.items.map(item=>item.id)).size,after.items.length);assert.equal(new Set(dedups).size,dedups.length);
    assert.equal(runKnowledge(environment).processed,0);
    return {prepare:{processed:prepared.processed,messages:prepared.messages.length},run:{processed:firstRun.processed,saved:firstRun.saved},list:{items:before.items.length},source:{around:source.around,results:source.results.length},
      repeatRunZero:{processed:repeated.processed,saved:repeated.saved,itemsBefore:originalCount,itemsAfter:countBefore},incrementOne:{processed:increment.processed,itemsAfter:countAfter},noDuplicates:{itemIds:true,dedupKeys:true}};
  }finally{closeEnvironment(environment);}
}

function measureAnalysis(knowledgeRows){
  const environment=buildKnowledge(knowledgeRows);
  try{
    const messages=prepareKnowledge(environment).messages,increment=[{...messages.at(-1),sequence:knowledgeRows+1,messageId:`analysis-${knowledgeRows+1}`,text:'會議新增：請於明天回覆客戶。'}];
    const options={...WINDOW,chatName:'合成聊天室',chatKind:'group'};
    const run=(input)=>measureReadOnlyKnowledge(environment,()=>analyzeKnowledge(input,options));
    const recompute=run([...messages,...increment]),incremental=run(increment);
    return {inputMessages:{recompute:messages.length+1,incremental:increment.length},recompute,incremental};
  }finally{closeEnvironment(environment);}
}

const genericPair=versions.map(version=>makeEnvironment(version,rows));
const genericCorrectness=validateGeneric(genericPair);
let genericTimings,largeArchive;
try{
  genericTimings=Object.fromEntries(['capture','search','events','status'].map(name=>[name,measureGenericPair(genericPair,name)]));
  const current=genericPair[1];
  // 用大封存另測首批、前段已處理時的增量，以及時段內沒有訊息的情境。
  const first=measureReadOnlyKnowledge(current,()=>prepareKnowledge(current));
  const absent=measureReadOnlyKnowledge(current,()=>knowledgeRequest(current,'prepare',{date:'2026-12-25'}));
  assert.equal(knowledgeRequest(current,'prepare',{date:'2026-12-25'}).processed,0);
  const capturedBefore=current.hub.view(current.store.account(current.account)).monitor.storedMessages;
  let processed=0,batches=0,saved=0;
  const started=performance.now();
  for(;;){
    const result=runKnowledge(current);processed+=result.processed;saved+=result.saved;batches++;
    if(!result.hasMore)break;
    assert.ok(result.processed>0);assert.ok(batches<=Math.ceil(capturedBefore/40));
  }
  const totalMs=performance.now()-started;
  assert.equal(processed,capturedBefore);
  const empty=runKnowledge(current);assert.equal(empty.saved,0);assert.equal(empty.processed,0);
  currentCapture(current.store,current.vault,current.account,current.chatId,syntheticMessage(1,'last-unique'));
  const stamp=performance.now(),added=runKnowledge(current),oneMs=performance.now()-stamp;
  assert.equal(added.processed,1);assert.equal(runKnowledge(current).processed,0);
  largeArchive={first,absent,capturedBefore,processed,batches,saved,totalMs:+totalMs.toFixed(2),oneNewMessageMs:+oneMs.toFixed(4)};
}
finally{for(const environment of genericPair)closeEnvironment(environment);}
genericTimings.talkReady=await measureMonitor();
const knowledgeRows=Math.min(rows,40);
const knowledgeCorrectness=validateKnowledge(knowledgeRows);
const knowledgeTimings=measureKnowledge(knowledgeRows);
const analysis=measureAnalysis(knowledgeRows);

console.log(JSON.stringify({benchmark:'knowledge',node:process.version,clock:new Date(FIXED_MS).toISOString(),
  dataset:{genericRows:rows,knowledgeRows,knowledgeBatchLimit:40,chatId:CHAT_ID,database:':memory:',content:'固定合成訊息'},
  samples:{warmups:WARMUPS,measured:SAMPLES,percentiles:'median and p95; each version alternates first in every sample'},
  correctness:{generic:genericCorrectness,knowledge:knowledgeCorrectness},timings:{generic:genericTimings,knowledge:knowledgeTimings,largeArchive},analysisComparison:analysis},null,2));
