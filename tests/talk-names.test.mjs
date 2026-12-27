import test from 'node:test';
import assert from 'node:assert/strict';
import {LiveMonitor} from '../protocol/monitor.mjs';
import {AliasResolver} from '../server/aliases.mjs';
import {cachedNames,inboxMessages,capture} from '../server/inbox.mjs';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {randomBytes} from 'node:crypto';

const flush=()=>new Promise(resolve=>setImmediate(resolve));
const event=(revision,from='member',to='room')=>({type:26,revision,message:{id:String(revision),to,from,text:'synthetic'}});
const page=(...operations)=>({operationResponse:{operations}});

test('名稱查詢延遲八秒時訊息已封存，下一輪照常接收，補名稱後讀取原封存即可顯示',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-10-13T00:00:00Z')});
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),{id}=store.addAccount('Synthetic','line','IOSIPAD');
  const room={id:'room',kind:'group',name:'Room'},storage=new VaultStorage(store,vault,id);
  store.putChat(id,room);store.designate(id,room.id,true);store.setSetting(`monitor:${id}`,true);
  await storage.set('monitor.talk',{revision:1});
  const gate=Promise.withResolvers(),ack=Promise.withResolvers(),calls=[],requests=[],progress=[];
  const client={profile:{mid:'self'},talk:{
    sync:({revision})=>{requests.push(revision);return revision===1?page(event(2),event(3),event(4,'other','excluded')):page(event(5));},
    getContactsV2:async({mids})=>{calls.push(mids);await gate.promise;return {contacts:{member:{displayName:'Synthetic name'}}};}
  }};
  const aliases=new AliasResolver(client,storage,{timeout:9000});
  const driver={client,storage:{get:key=>storage.get(key),set:async(key,value)=>{await ack.promise;await storage.set(key,value);}},
    decryptMessage:async raw=>raw,cachedTalk:m=>aliases.cachedTalk(m),warmTalk:(ids,signal)=>aliases.warmTalk(ids,signal),
    resolveMessageNames:()=>{throw Error('blocking lookup');}};
  const monitor=new LiveMonitor(driver,()=>{},(chat,m)=>capture(store,vault,id,chat,m),{onTalkProgress:v=>progress.push(v)});
  t.after(async()=>{monitor.stop();ack.resolve();gate.resolve();await monitor.done();await flush();store.close();});
  monitor.update([room]);t.mock.timers.tick(1000);await flush();
  const inbox=()=>inboxMessages(store,vault,id,room.id,10);
  assert.equal(inbox().length,2);assert.equal(inbox()[0].senderNameStatus,'unavailable');assert.deepEqual(calls,[]);
  ack.resolve();await flush();
  assert.deepEqual(calls,[['member']]);assert.equal((await storage.get('monitor.talk')).revision,4);
  t.mock.timers.tick(250);await flush();
  assert.deepEqual(requests,[1,4]);assert.equal(inbox().length,3);assert.equal((await storage.get('monitor.talk')).revision,5);
  assert.ok(progress.some(p=>p.warming));assert.equal(cachedNames(store,vault,id).size,0);
  t.mock.timers.setTime(Date.now()+7750);gate.resolve();await flush();
  assert.equal(inbox()[0].senderName,'Synthetic name');assert.equal(inbox().length,3);
  assert.deepEqual(calls,[['member']]);assert.ok(progress.some(p=>p.warming===false));
});

test('背景名稱查詢只保留有界的待辦識別碼，取消指定或停止後丟棄待辦',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout']});
  const gates=[],calls=[],states=[];
  let polls=0;
  const driver={storage:{get:async()=>({revision:1}),set:async()=>{}},decryptMessage:async m=>m,
    client:{profile:{mid:'self'},talk:{sync:()=>{
      if(++polls===1)return page(event(2,'first'));
      return page(...Array.from({length:100},(_,i)=>event(polls*100+i,'member-'+polls+'-'+i,i<10?'remove':'room')));
    }}},
    warmTalk:(ids,signal)=>{const gate=Promise.withResolvers();calls.push({ids,signal});gates.push(gate);return gate.promise;}};
  const monitor=new LiveMonitor(driver,(_e,s)=>states.push(s),async()=>{});
  t.after(async()=>{monitor.stop();for(const gate of gates)gate.resolve();await monitor.done();});
  monitor.update([{id:'room',kind:'group'},{id:'remove',kind:'group'}]);
  for(const ms of [1000,250,250]){t.mock.timers.tick(ms);await flush();}
  assert.equal(polls,3);assert.equal(calls.length,1);assert.equal(states.at(-1).status,'running');
  monitor.update([{id:'room',kind:'group'}]);gates[0].resolve();await flush();
  assert.equal(calls.length,2);assert.equal(calls[1].ids.length,90);assert.ok(calls[1].ids.every(id=>/^member-2-\d{2}$/.test(id)));
  t.mock.timers.tick(250);await flush();monitor.stop();await monitor.done();
  assert.ok(calls[1].signal.aborted);gates[1].resolve();await flush();assert.equal(calls.length,2);
});
