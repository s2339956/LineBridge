import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {LiveMonitor} from '../protocol/monitor.mjs';
import {Hub,adminActor,localActor} from '../server/hub.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';

const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('長輪詢、解密、封存與游標確認分段計時，不會提早更新成功時間',async t=>{
  const start=Date.parse('2026-11-01T00:00:00Z'),progress=[],states=[];
  t.mock.timers.enable({apis:['Date','setTimeout'],now:start});
  let monotonic=0;
  t.mock.method(performance,'now',()=>monotonic);
  const advance=async ms=>{monotonic+=ms;t.mock.timers.tick(ms);await flush();};
  const poll=Promise.withResolvers(),decrypt=Promise.withResolvers(),archive=Promise.withResolvers(),checkpoint=Promise.withResolvers();
  const message={id:'private-id',from:'private-sender',to:'private-chat',text:'private-text',createdTime:start+1000};
  const driver={storage:{get:async()=>({revision:73n}),set:()=>checkpoint.promise},client:{profile:{mid:'self'},talk:{sync:()=>poll.promise}},decryptMessage:()=>decrypt.promise};
  const monitor=new LiveMonitor(driver,(_e,value)=>states.push(value),()=>archive.promise,{onTalkProgress:value=>progress.push(value)});
  t.after(async()=>{monitor.stop();poll.resolve();decrypt.resolve(message);archive.resolve();checkpoint.resolve();await monitor.done();});
  monitor.update([{id:message.to,kind:'group'}]);
  await advance(1000);await advance(76000);
  assert.equal(progress.at(-1).phase,'waiting_upstream');assert.equal(states.at(-1).lastSuccessAt,null);
  poll.resolve({operationResponse:{operations:[{revision:74n,type:26,message}]}});await flush();
  await advance(250);assert.equal(progress.at(-1).phase,'decrypt');
  decrypt.resolve(message);await flush();await advance(500);assert.equal(progress.at(-1).phase,'capture');
  archive.resolve();await flush();await advance(300);assert.equal(progress.at(-1).phase,'checkpoint');
  assert.equal(states.at(-1).lastSuccessAt,null);assert.equal(states.length,1);
  checkpoint.resolve();await flush();
  assert.deepEqual(progress.at(-1),{phase:'idle',round:{initializeMs:0,upstreamMs:76000,empty:false,decryptMs:250,captureMs:500,oldestLagMs:76750,checkpointMs:300,totalMs:77050,outcome:'success',advanced:true,durable:true}});
  assert.equal(states.at(-1).lastSuccessAt,new Date().toISOString());
  assert.doesNotMatch(JSON.stringify(progress),/private-|revision|sender/);
});

test('只有本機管理員收到當代 Talk 的八輪白名單摘要，授權、一般檢視和訊息串流都沒有',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic');
  let events,revision;
  const hub=new Hub(store,vault,(_account,_storage,emitter)=>{
    events=emitter;return {ready:true,login:async()=>({}),startMonitor:async(_chats,_reset,_interval,rev)=>{revision=rev;},stop(){}};
  });
  t.after(()=>{hub.close();store.close();});
  const {id}=store.addAccount('Synthetic','line','IOSIPAD');
  store.putChat(id,{id:'room',kind:'group',name:'Room'});store.designate(id,'room',true);
  await hub.connect(id,false);await hub.monitor(id,true);
  const diag=()=>hub.accounts(adminActor)[0].monitor.talkDiagnostics;
  events.talkProgress({phase:'waiting_upstream'},revision-1);assert.equal(diag(),undefined);
  for(let i=0;i<12;i++)events.talkProgress({phase:'idle',secret:'private',round:{outcome:'success',totalMs:i,advanced:true,durable:true,revision:100,body:'private'}},revision);
  events.talkProgress({phase:'private'},revision);
  const d=diag();
  assert.equal(d.phase,'idle');assert.deepEqual(d.recent.map(x=>x.totalMs),[11,10,9,8,7,6,5,4]);
  assert.doesNotMatch(JSON.stringify(d),/private|revision|secret|body/);
  assert.equal(hub.view(store.account(id)).monitor.talkDiagnostics,undefined);
  for(const grant of [{read:true,send:false},{read:true,send:false,chatIds:['room']},{read:false,send:true}]){
    const {token}=hub.createToken({name:'Synthetic',days:1,grants:[{accountId:id,...grant}]});
    assert.doesNotMatch(JSON.stringify(hub.accounts(hub.authenticate(token))),/talkDiagnostics|upstreamMs|advanced/);
  }
  assert.equal(hub.accounts(localActor)[0].monitor.talkDiagnostics,undefined);
  assert.equal(hub.accounts(adminActor)[0].monitor.streams.talk.lastSuccessAt,null);
  const save=store.setSetting.bind(store);let reject=true;
  store.setSetting=(key,value)=>{if(key==='monitorSince:'+id&&reject){reject=false;throw Error('synthetic storage failure');}return save(key,value);};
  const polling={channel:'talk',status:'polling'};
  events.monitor(polling,revision);assert.equal(hub.view(store.account(id)).monitor.coverageSince,null);
  events.monitor(polling,revision);assert.ok(hub.view(store.account(id)).monitor.coverageSince);
  await hub.monitor(id,false);events.talkProgress({phase:'idle'},revision);assert.equal(diag(),undefined);
});
