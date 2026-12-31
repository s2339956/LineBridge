// 基準目錄會載入並執行程式碼，只能指定可信的本機快照。兩版都用合成資料及假 driver。
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {saveTalkSamples,talkLatency} from '../server/talk-latency.mjs';

const {values:{baseline,disk}}=parseArgs({options:{baseline:{type:'string'},disk:{type:'boolean'}}});
assert.ok(baseline,'用法：node scripts/benchmark-integrity.mjs --baseline DIR [--disk]');
async function load(root){
  const [{Hub,adminActor},{Store},{Vault}]=await Promise.all(['hub','store','vault'].map(name=>import(new URL(name+'.mjs',root))));
  return {Hub,adminActor,Store,Vault};
}
const old=await load(pathToFileURL(resolve(baseline,'server')+'/')),current=await load(new URL('../server/',import.meta.url));
assert.notEqual(old.Hub,current.Hub,'基準與現版必須分開');

// 固定每輪的業務時間，讓兩版的預覽及延遲可直接核對。使用獨立的單調時鐘計時。
const warmups=4,samples=21,clock=process.hrtime.bigint,chat='synthetic-room';
let now=Date.UTC(2026,9,1);
globalThis.Date=class extends Date {
  constructor(...args){super(...(args.length?args:[now]));}
  static now(){return now;}
};
const message=(id,lag)=>({id:String(id),timestamp:new Date(now-lag).toISOString(),senderId:'peer',text:'合成訊息 '+id,contentType:'NONE'});
function stats(values){
  assert.equal(values.length,warmups+samples);
  const sorted=values.slice(warmups).sort((a,b)=>a-b);
  const pick=p=>+sorted[Math.ceil(p*samples)-1].toFixed(4);
  return {medianMs:pick(.5),p95Ms:pick(.95)};
}

async function setup(version,size){
  const name=version===old?'baseline':'current',page=[],times={};
  const store=new version.Store(directory?resolve(directory,`${name}-${size}.sqlite`):':memory:');
  const hub=new version.Hub(store,new version.Vault(Buffer.alloc(32,42),'synthetic'),()=>({
    ready:true,login:async()=>({mid:'synthetic-owner'}),stop(){},
    recentTalk:async(_chat,limit)=>page.slice(-limit),
    recentTalkIds:async(_chat,limit)=>page.slice(-limit).map(({id,timestamp})=>({id,timestamp}))
  }));
  await hub.initialize();
  const {id}=store.addAccount('Synthetic','demo','IOSIPAD');
  store.putChat(id,{id:chat,name:'合成聊天室',kind:'group'});store.designate(id,chat,true);
  await hub.connect(id);await hub.monitor(id,true);
  return {store,id,page,hub,
    capture:()=>page.map(row=>hub.capture(id,chat,row)),
    reconcile:action=>hub.talkReconcile(version.adminActor,id,chat,{action,limit:page.length,...(action==='inspect'?{confirmed:true}:{})}),
    record(key,start){(times[key]??=[]).push(Number(clock()-start)/1e6);},
    summary:()=>Object.fromEntries(Object.entries(times).map(([key,values])=>[key,stats(values)])),
    close(){hub.close();store.close();}};
}

async function diagnostics({store,id,page,reconcile,record},sequences){
  let start=clock();
  const result=await reconcile('inspect');record('inspect',start);
  assert.equal(result.matched,page.length);assert.equal(result.missing,0);assert.equal(result.localOnly,0);
  const stages={pollStartedAt:now-1500,receivedAt:now-10,decryptStartedAt:now-5,decryptMs:1,ipcMs:1,storeMs:2,storedAt:now,checkpointMs:0,ackedAt:now};
  const rows=sequences.map(sequence=>({sequence,...stages}));
  start=clock();saveTalkSamples(store,id,rows);record('saveTalkSamples',start);
  start=clock();const {items}=talkLatency(store,id,chat,{limit:page.length});record('talkLatency',start);
  assert.equal(items.length,page.length);
  for(const [i,item] of items.entries()){
    assert.equal(item.sequence,sequences.at(-1-i));assert.equal(item.lagMs,1000);assert.deepEqual(item.stages,stages);
  }
}

async function history({store,id,page,hub,capture,reconcile}){
  // 將前一輪移出比對時間窗。重現監控重啟後，既存六筆都早於起點、其中兩筆延遲 104 秒。
  now+=120000;
  const lags=[104000,104000,5000,4000,3000,2000];
  page.splice(0,page.length,...lags.map((lag,i)=>message(90000+i,lag)));
  capture();await hub.monitor(id,false);now+=1000;await hub.monitor(id,true);
  const {items}=talkLatency(store,id,chat,{limit:6});
  assert.deepEqual(items.map(row=>row.lagMs),lags.toReversed());
  assert.ok(items.every(row=>row.stages===null));
  const {beforeStart,matched,missing,latency}=await reconcile('inspect');
  const actual={beforeStart,matched,missing,over75s:latency.over75s,maxMs:latency.maxMs};
  assert.deepEqual(actual,{beforeStart:6,matched:6,missing:0,over75s:2,maxMs:104000});
  return actual;
}

async function benchmark(size){
  const a=await setup(old,size),b=await setup(current,size);
  try{
    for(let i=0;i<warmups+samples;i++){
      now+=2000;
      const page=Array.from({length:size},(_,j)=>message(i*size+j+1,1000)),results=[];
      for(const f of i%2?[b,a]:[a,b]){
        // 每輪先預覽整頁缺件，再逐筆走原有 capture 交易。計時排除造資料及斷言。
        f.page.splice(0,f.page.length,...page);
        let start=clock();
        const preview=await f.reconcile('preview');f.record('preview',start);
        const {previewId,...summary}=preview;
        assert.ok(previewId);assert.equal(summary.missing,size);assert.equal(summary.inserted,0);
        start=clock();const sequences=f.capture();f.record('capture',start);
        assert.deepEqual(sequences,page.map(row=>Number(row.id)));
        results.push({summary,sequences});
      }
      assert.deepEqual(results[0],results[1]);
      await diagnostics(b,results[0].sequences);
    }
    for(const f of [a,b])assert.equal(f.store.archived(f.id,chat).messages,size*(warmups+samples));
    return {size,baseline:a.summary(),current:b.summary(),history:await history(b)};
  }finally{a.close();b.close();}
}

const directory=disk?mkdtempSync(resolve(tmpdir(),'linebridge-integrity-')):null;
try{
  const results=[await benchmark(1),await benchmark(100)];
  console.log(JSON.stringify({benchmark:'integrity',database:disk?'wal':'memory',node:process.version,warmups,samples,alternating:true,results},null,2));
}finally{if(directory)rmSync(directory,{recursive:true,force:true});}
