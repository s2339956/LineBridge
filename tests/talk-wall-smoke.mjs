// 慢速驗收只用合成帳號與記憶體 SQLite，經真實 worker 管道等待 95 秒。網路及解密全由替身處理。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Hub,adminActor} from '../server/hub.mjs';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {startSource} from './worker-test-utils.mjs';
import {coverageHistory} from '../server/coverage-history.mjs';
import {setTimeout as sleep} from 'node:timers/promises';
test('實際經過 95 秒並使用真正的子程序傳輸，合成指定房收訊、ACK 與封存驗收', {timeout:130000}, async t=>{
 const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
 const a=store.addAccount('Synthetic','line','IOSIPAD'),room='room-only';
 store.putChat(a.id,{id:room,kind:'group',name:'Test'});store.designate(a.id,room,true);
 const storage=new VaultStorage(store,vault,a.id);
 await storage.set('monitor.talk',{revision:5n,globalRev:0n,individualRev:0n});
 const child=startSource(t,hub.worker,`
   import {LineDriver} from './server/drivers.mjs';
   globalThis.fetch=async()=>{throw Error('no upstream network allowed')};
   LineDriver.prototype.login=async function(){
     this.ready=true;this.client.profile={mid:'self',displayName:'Tester'};this.warmTalk=async()=>{};
     this.decryptMessage=async x=>x;
     this.client.request.request=async(_,method)=>{if(method==='getLastOpRevision')return 5n;throw Error('no RPC allowed')};
     let n=0;
     this.client.talk.sync=async()=>{
       n++;
       if(n===1)return {operationResponse:{operations:[]}};
       const signal=this.requestSignal.getStore();
       await new Promise((resolve,reject)=>{
         const timer=setTimeout(resolve,n===2?95000:120000);
         signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason)},{once:true});
       });
       return {operationResponse:{operations:[{type:26,revision:6n,message:{id:'fixture-1',from:'peer',to:'room-only',createdTime:Date.now(),text:'synthetic'}}]}};
     };
     return this.client.profile;
   };
   await import('./protocol/worker.mjs');
 `);
 t.after(async()=>{await hub.drain();store.close()});
 await hub.connect(a.id);await hub.monitor(a.id,true);
 const talk=()=>hub.accounts(adminActor)[0].monitor.streams.talk;
 const until=async(fn,n=25000)=>{const d=performance.now()+n;while(!fn()){if(performance.now()>d)throw Error('deadline');await sleep(200)}};
 await until(()=>talk()?.status==='polling'&&talk().lastSuccessAt);
 console.log('首次輪詢已確認，等待下一輪');
 const start=talk().lastAttemptAt,last=talk().lastSuccessAt;
 await sleep(80500);
 assert.equal(talk().activity,'long_polling');assert.equal(talk().health,'stale');assert.equal(talk().lastSuccessAt,last);
 console.log('80s',talk().health,talk().activity);
 await until(()=>talk().lastSuccessAt!==last);
 const result=coverageHistory(store,a.id,room,start,new Date().toISOString());
 assert.equal(result.intervals[0].state,'recovered');assert.equal(store.archived(a.id,room).messages,1);
 assert.equal(Number((await storage.get('monitor.talk')).revision),6);assert.equal(hub.worker.child,child);
 assert.equal(talk().health,'healthy');assert.equal(store.db.prepare('SELECT count(*) n FROM sends').get().n,0);
 const {items}=hub.talkLatency(a.id,room);
 assert.equal(items.length,1);assert.ok(items[0].stages.receivedAt-items[0].stages.pollStartedAt>=95000-100);
 assert.ok(items[0].stages.ackedAt>=items[0].stages.storedAt);
 console.log('95s',talk().health,result.intervals[0].state,'captured=1, same worker, sends=0');
});
