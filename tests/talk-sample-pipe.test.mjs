import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {ProtocolWorker} from '../server/worker.mjs';
import {Vault} from '../server/vault.mjs';
import {Store} from '../server/store.mjs';
import {capture} from '../server/inbox.mjs';
import {startSource} from './worker-test-utils.mjs';

function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test');
  const a=store.addAccount('Synthetic','line','IOSIPAD'),chat={id:'group',name:'fixture',kind:'group'};
  store.putChat(a.id,chat);store.designate(a.id,chat.id,true);store.setSetting('monitor:'+a.id,true);
  const worker=new ProtocolWorker(store,vault,(id,room,msg)=>capture(store,vault,id,room,msg));
  t.after(()=>{worker.close();store.close();});
  return {store,worker,a,chat};
}

test('只接受同一次連線與輪詢有實際封存回執的序號，舊 ACK 無法重播',t=>{
  const {worker,a,chat}=fixture(t),acks=[],seen=[];
  worker.write=v=>acks.push(v);
  const emit={talkSamples:(rows,revision)=>seen.push({rows,revision})};worker.driver(a,emit);
  const msg={type:'capture',accountId:a.id,chatId:chat.id,id:'first',message:{id:'1',text:'secret'},monitorRevision:7,pollStartedAt:100};
  worker.handle(msg);
  const receipt=acks.at(-1).receipt;
  assert.equal(receipt.sequence,1);assert.ok(receipt.storeMs>=0&&receipt.storedAt>0);assert.equal(acks[0].ok,true);
  const event={type:'event',event:'talk_samples',accountId:a.id,monitorRevision:7,value:[{...receipt,pollStartedAt:100}]};
  worker.handle(event);worker.handle(event);assert.equal(seen.length,1);assert.equal(seen[0].revision,7);
  worker.handle({...msg,id:'duplicate'});assert.equal(acks.at(-1).ok,true);assert.equal(acks.at(-1).receipt,undefined);
  worker.handle({...msg,id:'second',message:{id:'2',text:'secret'}});
  const second={...event,value:[{...acks.at(-1).receipt,pollStartedAt:100}]};
  worker.handle({...second,monitorRevision:8});assert.equal(seen.length,1);
  worker.driver(a,{talkSamples:()=>assert.fail('old session')});worker.handle(second);
  assert.doesNotMatch(JSON.stringify([acks,seen]),/secret/);
});

test('真實私有管道的歷史比對只走識別資料入口，舊連線失效',async t=>{
  const {worker,a,chat}=fixture(t);
  startSource(t,worker,`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(){this.ready=true;return {mid:'self'};};
    LineDriver.prototype.recentTalkIds=async (_,limit)=>[{id:String(limit),timestamp:null}];
    LineDriver.prototype.recentTalk=async()=>{throw Error('wrong route')};
    await import('./protocol/worker.mjs');`);
  const old=worker.driver(a,{});await old.login(false);
  const live=worker.driver(a,{});await live.login(false);
  await assert.rejects(old.recentTalkIds(chat,1),{code:'account_disconnected'});
  assert.deepEqual(await live.recentTalkIds(chat,7),[{id:'7',timestamp:null}]);
});

test('實際 Worker 往返只在游標確認後附上數值樣本，手動補入不偽造接收階段',async t=>{
  const {Hub,adminActor}=await import('../server/hub.mjs');
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),hub=new Hub(store,vault);
  const account=store.addAccount('Synthetic','line','IOSIPAD'),id=account.id,room='c-test';
  store.putChat(id,{id:room,name:'test',kind:'group'});store.designate(id,room,true);
  const source=`import {LineDriver} from './server/drivers.mjs';
    globalThis.fetch=()=>{throw Error('network disabled')};
    LineDriver.prototype.login=async function(){
      this.ready=true;this.client.profile={mid:'u-me',displayName:'Demo'};
      this.client.request.request=async(_,name)=>{if(name==='getLastOpRevision')return 5;throw Error('unexpected RPC')};
      this.decryptMessage=async m=>m;this.warmTalk=async()=>{};
      let calls=0;
      this.client.talk.sync=async()=>{
        if(++calls===1)return {operationResponse:{operations:[{type:26,revision:6,message:{to:'c-test',from:'u-peer',id:'hidden-id',text:'hidden-text',createdTime:Date.now()-800}}]}};
        const signal=this.requestSignal.getStore();return new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      };
      return this.client.profile;
    };
    await import('./protocol/worker.mjs');`;
  startSource(t,hub.worker,source);t.after(async()=>{await hub.drain();store.close();});
  await hub.connect(id);await hub.monitor(id,true);
  const end=Date.now()+7000;
  while(Date.now()<end&&!hub.talkLatency(id,room).items[0]?.stages)await new Promise(ok=>setTimeout(ok,50));
  const page=hub.talkLatency(id,room);
  assert.equal(page.items.length,1);
  const {stages,lagMs}=page.items[0];assert.ok(stages);assert.ok(lagMs>=800);
  assert.ok(stages.ackedAt>=stages.storedAt&&stages.storedAt>=stages.receivedAt);
  assert.equal(store.db.prepare('SELECT COUNT(*) n FROM sends').get().n,0);
  assert.doesNotMatch(JSON.stringify(page),/hidden-|u-peer|c-test/);
  assert.equal(hub.accounts(adminActor)[0].monitor.health,'healthy');
  hub.capture(id,room,{id:'added',senderId:'peer',text:'manual',timestamp:new Date().toISOString()});
  assert.equal(hub.talkLatency(id,room).items[0].stages,null);
});

test('真實 SDK 欄位映射與私有管道：六對六先確認 ID，再辨識同數量卻不同 ID 的歷史缺件',async t=>{
  const {Hub,adminActor}=await import('../server/hub.mjs');
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),hub=new Hub(store,vault);
  const id=store.addAccount('Synthetic','line','IOSIPAD').id,room='u-peer',base=Date.now()-86400000;
  store.putChat(id,{id:room,name:'Test',kind:'direct'});store.designate(id,room,true);store.setSetting('monitor:'+id,true);
  const lags=[194,344,104694,104041,142,470];
  for(const [i,lag] of lags.entries()){
    const time=base+i*120000,seq=hub.capture(id,room,{id:String(100+i),senderId:room,text:'PRIVATE_TEST',timestamp:new Date(time).toISOString()});
    store.db.prepare('UPDATE messages SET at=? WHERE seq=?').run(new Date(time+lag).toISOString(),seq);
  }
  // 實際執行 SDK rename_thrift 和子程序協定，只用替身供應上游的六個 Thrift 訊息。
  const source=`import {LineDriver} from './server/drivers.mjs';
    globalThis.fetch=async()=>{throw Error('no real network')};
    LineDriver.prototype.login=async function(){
      this.ready=true;this.client.profile={mid:'u-me',displayName:'Synthetic'};
      let n=0;
      this.client.request.request=async(_,method)=>{
        if(method!=='getRecentMessagesV2')throw Error('wrong method');
        n++;
        return Array.from({length:6},(_,i)=>({1:'u-peer',2:'u-me',3:0,4:String(n===2&&i===2?999:100+i),5:BigInt(${base}+i*120000),10:'PRIVATE_TEST'}));
      };
      this.decryptMessage=async()=>{throw Error('decrypt forbidden')};
      this.client.talk.sync=async()=>new Promise((_,reject)=>{
        const s=this.requestSignal.getStore();s.addEventListener('abort',()=>reject(s.reason),{once:true});
      });
      return this.client.profile;
    };
    await import('./protocol/worker.mjs');`;
  const storage=(await import('../server/vault.mjs')).VaultStorage;
  await new storage(store,vault,id).set('monitor.talk',{revision:4n,globalRev:0n,individualRev:0n});
  store.setSetting('monitorRoomsSince:'+id,{[room]:new Date().toISOString()});
  startSource(t,hub.worker,source);
  t.after(async()=>{await hub.drain();store.close()});
  await hub.connect(id,false);
  const inspect=()=>hub.talkReconcile(adminActor,id,room,{action:'inspect',confirmed:true});
  const first=await inspect(),second=await inspect();
  assert.deepEqual([first.beforeStart,first.matched,first.missing,first.localOnly,first.latency.medianMs,first.latency.over75s],[6,6,0,0,407,2]);
  assert.deepEqual([second.upstreamTotal,second.localTotal,second.matched,second.missing,second.localOnly,second.eligibleBackfill,second.blockedBackfill],[6,6,5,1,1,0,1]);
  assert.equal(store.archived(id,room).messages,6);
  assert.doesNotMatch(JSON.stringify([first,second]),/PRIVATE_TEST|u-peer|previewId/);
});
