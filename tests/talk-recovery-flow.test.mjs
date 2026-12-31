import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {LiveMonitor} from '../protocol/monitor.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {normalizeMessage} from '../server/drivers.mjs';
import {coverageHistory} from '../server/coverage-history.mjs';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const now=()=>new Date().toISOString();

async function fixture(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-12-25T00:00:00Z')});
  let elapsed=0;
  t.mock.method(performance,'now',()=>elapsed);
  const tick=async ms=>{elapsed+=ms;t.mock.timers.tick(ms);await flush();};
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  const {id}=store.addAccount('Synthetic','line','IOSIPAD'),room='group';
  store.putChat(id,{id:room,kind:'group',name:'Group'});store.designate(id,room,true);
  const storage=new VaultStorage(store,vault,id),worker=hub.worker;
  const poll=Promise.withResolvers(),checkpoint=Promise.withResolvers(),revisions=[];
  const raw={id:'m6',to:room,from:'peer',text:'synthetic',createdTime:Date.now()+4000};
  let monitor,ack,reads=0;
  // 只替換子程序傳輸，讓真正的父端處理事件、加密入庫與逐筆 ACK。
  worker.write=value=>{ack=value;};
  function persist(type,data){
    ack=null;worker.handle({type,id:type,accountId:id,...data});
    if(!ack?.ok||ack.type!==type+'_ack'||ack.id!==type)throw new Error('synthetic write rejected');
  }
  const driver={
    storage:{get:key=>storage.get(key),async set(key,value){
      if(value.revision===6)await checkpoint.promise;
      persist('storage',{operation:'set',key,value});
    }},
    client:{profile:{mid:'self'},request:{request:async()=>5},talk:{sync:async({revision})=>{
      revisions.push(revision);
      return revisions.length===1?{operationResponse:{operations:[]}}:poll.promise;
    }}},
    decryptMessage:async message=>message
  };
  worker.call=async(method,params)=>{
    if(method==='connect')return driver.client.profile;
    if(method==='recent_talk'){reads++;return [normalizeMessage(raw)];}
    if(method!=='monitor_start')throw new Error('unexpected synthetic RPC');
    monitor?.stop();await monitor?.done();
    const notify=(event,value)=>worker.handle({type:'event',accountId:id,event,value,monitorRevision:params.monitorRevision});
    monitor=new LiveMonitor(driver,notify,(chatId,message)=>persist('capture',{chatId,message}),
      {onTalkProgress:value=>notify('talk_progress',value),refreshIntervalMs:params.refreshIntervalMs,random:()=>0});
    monitor.update(params.chats);
  };
  t.after(async()=>{monitor?.stop();poll.resolve();checkpoint.resolve();await monitor?.done();hub.close();store.close();});
  const stream=()=>hub.accounts(adminActor)[0].monitor.streams.talk;
  const quality=()=>hub.talkQuality(id),events=()=>hub.events(adminActor,id).events;
  const cursor=async()=>(await storage.get('monitor.talk')).revision;
  await hub.connect(id);await hub.monitor(id,true);await tick(1000);
  const previous=now();assert.equal(stream().lastSuccessAt,previous);
  await tick(250);
  const start=now(),history=()=>coverageHistory(store,id,room,start,now()).intervals;
  const receive=async()=>{poll.resolve({operationResponse:{operations:[{type:26,revision:6,message:raw}]}});await flush();};
  const commit=async()=>{checkpoint.resolve();await flush();};
  return {id,room,hub,store,tick,stream,quality,events,cursor,previous,start,history,receive,commit,revisions,reads:()=>reads};
}

for(const seconds of [95,170])test(`Talk 等待 ${seconds} 秒後指定房仍能入庫，游標 ACK 才能確認恢復`,async t=>{
  const f=await fixture(t);
  await f.tick(seconds*1000);
  assert.equal(f.stream().health,'stale');assert.equal(f.stream().activity,'long_polling');
  assert.equal(f.stream().lastSuccessAt,f.previous);assert.equal(f.history()[0].reason,'receiver_stale');
  assert.equal(f.reads(),0);assert.equal(f.events().length,0);
  await f.receive();await f.tick(80);
  assert.deepEqual(f.events().map(e=>[e.chatId,e.message.id,e.message.text]),[['group','m6','synthetic']]);
  assert.equal(await f.cursor(),5);assert.equal(f.stream().lastSuccessAt,f.previous);
  assert.equal(f.stream().activity,'unconfirmed');assert.equal(f.quality().rounds,1);
  assert.equal(f.history()[0].state,'unknown');
  await f.commit();
  assert.equal(await f.cursor(),6);assert.equal(f.stream().lastSuccessAt,now());assert.equal(f.stream().health,'healthy');
  assert.deepEqual(f.history(),[{state:'recovered',reason:'talk_recovered',startTime:f.start,endTime:now()}]);
  const q=f.quality();
  assert.deepEqual([q.rounds,q.success,q.failed,q.checks],[2,2,0,0]);
  assert.deepEqual([q.upstreamMs.avg,q.captureMs.count,q.checkpointMs.avg],[seconds*500,1,40]);
});

test('長輪詢中手動補存不移動游標，之後自然重播只保留原事件',async t=>{
  const f=await fixture(t);await f.tick(95000);
  const reconcile=input=>f.hub.talkReconcile(adminActor,f.id,f.room,input);
  const preview=await reconcile({action:'preview'});
  assert.equal(preview.missing,1);assert.equal(f.events().length,0);
  const applied=await reconcile({action:'apply',previewId:preview.previewId,confirmed:true});
  assert.equal(applied.inserted,1);assert.equal(f.reads(),2);
  const saved=f.events();assert.equal(saved.length,1);assert.equal(saved[0].message.id,'m6');
  assert.equal(await f.cursor(),5);assert.equal(f.stream().lastSuccessAt,f.previous);
  assert.equal(f.history()[0].state,'unknown');assert.equal(f.stream().activity,'long_polling');
  await f.tick(75000);await f.receive();await f.commit();
  assert.deepEqual(f.events(),saved);assert.equal(await f.cursor(),6);
  assert.equal(f.history()[0].state,'recovered');assert.equal(f.reads(),2);
  const q=f.quality();assert.deepEqual([q.checks,q.missing,q.inserted,q.success],[1,1,1,2]);
});

test('SQLite 拒絕游標更新時保留未知區段，重試從舊游標重播並去重',async t=>{
  const f=await fixture(t);await f.tick(95000);
  f.store.db.exec("CREATE TRIGGER reject_checkpoint BEFORE UPDATE ON secrets WHEN new.key='monitor.talk' BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  await f.receive();await f.commit();
  assert.equal(f.stream().activity,'retrying');assert.equal(f.stream().lastFailure.stage,'checkpoint');
  assert.equal(f.stream().lastSuccessAt,f.previous);assert.equal(await f.cursor(),5);
  assert.equal(f.quality().failed,1);assert.equal(f.quality().success,1);
  const saved=f.events();assert.equal(saved.length,1);
  f.store.db.exec('DROP TRIGGER reject_checkpoint');await f.tick(2000);
  assert.deepEqual(f.revisions,[5,5,5]);assert.deepEqual(f.events(),saved);assert.equal(await f.cursor(),6);
  assert.equal(f.stream().lastSuccessAt,now());assert.equal(f.quality().success,2);
  assert.deepEqual(f.history().map(i=>i.reason),['receiver_stale','receiver_retry']);
});

test('監聽重啟後送達的前代成功回報不能恢復收訊或重複計入品質',async t=>{
  const f=await fixture(t);await f.tick(95000);await f.receive();
  // 暫存父端收到的最後兩個回報，在新世代建立後才交付。
  const worker=f.hub.worker,handle=worker.handle.bind(worker),delayed=[];
  worker.handle=message=>message.type==='event'?delayed.push(message):handle(message);
  await f.commit();worker.handle=handle;
  assert.deepEqual(delayed.map(m=>m.event),['talk_progress','monitor_status']);
  assert.equal(delayed[1].value.status,'running');assert.equal(await f.cursor(),6);
  await f.hub.monitor(f.id,true,{restore:true});
  for(const report of delayed)worker.handle(report);
  assert.equal(f.stream().lastSuccessAt,null);assert.equal(f.stream().activity,'waiting');
  assert.equal(f.quality().rounds,1);assert.deepEqual(f.history().map(i=>i.reason),['receiver_stale']);
});
