// 用法：node scripts/benchmark-talk-recovery.mjs --baseline <v0.10.0 隔離目錄>
import assert from 'node:assert/strict';
import {mock} from 'node:test';
import {parseArgs} from 'node:util';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {LINEStruct,Protocols} from '@evex/linejs/thrift';

const start=Date.UTC(2026,11,1),room='c-group',self='u-self';
const arrivals=[5000,7706,30000,75000,95000,105000];
const warmup=20,rounds=100;
const tick=async ms=>{mock.timers.tick(ms);await new Promise(resolve=>process.nextTick(resolve));};

async function load(root){
  const {VERSION}=await import(new URL('server/version.mjs',root));
  const {LiveMonitor}=await import(new URL('protocol/monitor.mjs',root));
  const {LineDriver}=await import(new URL('server/drivers.mjs',root));
  return {VERSION,LiveMonitor,LineDriver};
}

function page(client,messages){
  // SDK 沒有 SyncResponse 編碼器，以固定的 Thrift 欄位組成真正可解碼的回應。
  const operations=messages.map(({id,createdTime})=>[[10,1,Number(id)],[8,3,25],
    [12,20,LINEStruct.Message({from:self,to:room,id,createdTime,text:'synthetic',contentType:0})]]);
  return new Response(client.thrift.writeThrift([[12,0,[[12,1,[[15,1,[12,operations]]]]]]],'sync',Protocols[4]));
}

async function run({LiveMonitor,LineDriver},mode,firstMs){
  mock.timers.enable({apis:['Date','setTimeout'],now:start-1000});
  mock.method(performance,'now',()=>Date.now()-start+1000);
  const fast=firstMs===undefined,hint=mode==='active+send',elapsed=()=>Date.now()-start;
  const syncAtMs=[],latestAtMs=[],captured=[],stored=[],checkpoints=[],wall=[];
  const messages=fast?[]:[firstMs,firstMs+654].map((offset,i)=>({id:String(i+6),createdTime:start+offset}));
  let monitor,inSync=false,aborted=0,invalid=false,probes=0;
  const storage={
    get:async key=>key==='monitor.talk'?{revision:5n,globalRev:0,individualRev:0}:undefined,
    set:async(key,value)=>{if(key==='monitor.talk')checkpoints.push(Number(value.revision));else invalid=true;}
  };
  const driver=new LineDriver({device:'IOSIPAD'},storage,{fault:()=>{invalid=true;}},{fetch:async(url,{signal})=>{
    const path=new URL(url).pathname;
    if(path==='/S4'){
      latestAtMs.push(elapsed());if(inSync)probes++;
      await delay(100,signal);
      const latest=5+messages.filter(m=>m.createdTime<=Date.now()).length;
      return new Response(client.thrift.writeThrift([[10,0,latest]],'getLastOpRevision',Protocols[4]));
    }
    if(path!=='/SYNC4'||inSync){invalid=true;throw new Error('unexpected_rpc');}
    inSync=true;syncAtMs.push(elapsed());
    try{
      if(!fast&&syncAtMs.length===1){
        if(hint)setTimeout(()=>monitor.hintTalkSend(room,messages[0].id),firstMs);
        await delay(110050,signal);
        return new Response(null,{status:410});
      }
      if(fast){
        const id=String(5+syncAtMs.length);
        messages.push({id,createdTime:Date.now()});
        if(hint)monitor.hintTalkSend(room,id);
      }
      // 恰好在 30 秒建立時，第二筆可能尚未出現，不能預先放進同一頁。
      const remaining=messages.slice((checkpoints.at(-1)??5)-5);
      await delay(Math.max(0,remaining[0].createdTime-Date.now())+50,signal);
      return page(client,remaining.filter(m=>m.createdTime<=Date.now()));
    }catch(error){if(signal.aborted)aborted++;throw error;}
    finally{inSync=false;}
  }});
  const {client}=driver;
  client.legy.encrypted=false;client.authToken='synthetic-token-only';client.profile={mid:self,displayName:'Synthetic'};
  const sync=mock.method(client.talk,'sync');
  monitor=new LiveMonitor(driver,()=>{},async(chat,message)=>{
    const created=Date.parse(message.timestamp);
    if(chat!==room||message.id!==messages[captured.length]?.id||created!==messages[captured.length]?.createdTime||created>Date.now())invalid=true;
    captured.push(Date.now()-created);
    await delay(1);
    stored.push(Date.now()-created);
    return {sequence:stored.length,storeMs:1,storedAt:Date.now()};
  },{recoveryMode:hint?'active':mode,random:()=>0.5,onTalkSamples:()=>{}});
  try{
    monitor.update([{id:room,kind:'group'}]);
    if(fast){
      // 虛擬時鐘固定網路與封存，另用未模擬的單調時鐘實測每輪程式與測試框架成本。
      for(let i=0;i<warmup+rounds;i++){
        const before=process.hrtime.bigint();
        await tick(i===0?1000:250);await tick(50);await tick(1);
        if(i>=warmup)wall.push(Number(process.hrtime.bigint()-before)/1000);
        assert.equal(checkpoints.at(-1),6+i);
      }
      assert.equal(invalid,false);assert.equal(latestAtMs.length,0);assert.equal(syncAtMs.length,warmup+rounds);
      assert.equal(stored.length,warmup+rounds);assert.ok(stored.every(ms=>ms===51));
      wall.sort((a,b)=>a-b);
      const middle=rounds/2;
      return {rounds,warmup,medianUs:(wall[middle-1]+wall[middle])/2,p95Us:wall[Math.ceil(rounds*.95)-1],
        sync:syncAtMs.length-warmup,latest:latestAtMs.length,storedMs:stored[0]};
    }
    await tick(1000);
    // 每毫秒讓 SDK 處理完 Promise，避免跨過尚未排入的計時器而扭曲取消及重試時間。
    while(elapsed()<120000&&checkpoints.at(-1)!==7&&!invalid)await tick(1);
    assert.equal(invalid,false);assert.equal(checkpoints.at(-1),7);assert.equal(stored.length,2);
    assert.deepEqual(sync.mock.calls.map(call=>Number(call.arguments[0].revision)),syncAtMs.map((_,i)=>i<2?5:6));
    if(firstMs===7706&&mode!=='active'&&!hint)assert.deepEqual(captured,[104694,104041]);
    return {firstMs,captureMs:captured,storedMs:stored,syncAtMs,latestAtMs,aborted,probes,
      confirmations:latestAtMs.length-probes,rpc:syncAtMs.length+latestAtMs.length};
  }finally{
    monitor.stop();await monitor.done();driver.stop();mock.restoreAll();mock.timers.reset();
  }
}

function delay(ms,signal){
  return new Promise((resolve,reject)=>{
    signal?.throwIfAborted();
    const timer=setTimeout(resolve,ms);
    signal?.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason);},{once:true});
  });
}

async function measure(build,mode){
  const held=[];
  for(const offset of arrivals)held.push(await run(build,mode,offset));
  return {version:build.VERSION,held,fast:await run(build,mode)};
}

const {values}=parseArgs({options:{baseline:{type:'string'}}});
assert.ok(values.baseline,'請提供 --baseline <v0.10.0 隔離目錄>');
const baseline=await load(pathToFileURL(resolve(values.baseline)+'/'));
assert.equal(baseline.VERSION,'0.10.0');
const result={node:process.version,baseline:await measure(baseline,'off')};
const current=await load(new URL('../',import.meta.url));
for(const mode of ['off','observe','active','active+send']){
  const measured=result[mode]=await measure(current,mode);
  for(const [i,row] of measured.held.entries()){
    const previous=result.baseline.held[i];
    if(mode==='off')assert.deepEqual(row,previous);
    else if(mode==='observe'){
      assert.deepEqual(row.captureMs,previous.captureMs);
      assert.deepEqual(row.syncAtMs,previous.syncAtMs);
      assert.ok(row.probes>=1&&row.probes<=3);
      if(row.firstMs>90000)assert.deepEqual(row.latestAtMs,[30000,60000,90000,110050]);
    }else{
      assert.ok(row.captureMs[0]<previous.captureMs[0]);
      if(mode==='active+send'&&row.firstMs===7706)assert.ok(row.latestAtMs[0]<30000);
    }
    row.savedMs=previous.captureMs.map((ms,j)=>ms-row.captureMs[j]);
    row.extraSync=row.syncAtMs.length-previous.syncAtMs.length;
    row.extraRpc=row.rpc-previous.rpc;
  }
}
console.log(JSON.stringify(result));
