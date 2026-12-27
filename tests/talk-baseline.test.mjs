import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {LiveMonitor} from '../protocol/monitor.mjs';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {capture as archiveCapture} from '../server/inbox.mjs';

const empty={operationResponse:{operations:[]}};
const flush=async()=>{for(let i=0;i<4;i++)await new Promise(resolve=>setImmediate(resolve));};
async function tick(t,ms){t.mock.timers.tick(ms);await flush();}

function fixture(t){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:Date.parse('2026-10-08T00:00:00Z')});
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic Talk','line','IOSIPAD');
  const chat={id:'talk-room',name:'Talk room',kind:'group'};
  store.putChat(account.id,chat);store.designate(account.id,chat.id,true);store.setSetting(`monitor:${account.id}`,true);
  const storage=new VaultStorage(store,vault,account.id),monitors=new Set(),releases=[];
  t.after(async()=>{
    for(const release of releases)release();
    for(const monitor of monitors){monitor.stop();await monitor.done();}
    store.close();
  });
  return {store,vault,account,chat,storage,track:monitor=>{monitors.add(monitor);return monitor;},release:job=>releases.push(job)};
}

function driverFor(storage,{getLast=5,sync=()=>empty}={}){
  const calls={getLast:0,sync:[]};
  const driver={storage,client:{config:{timeout:30000},profile:{mid:'self'},request:{request:async(...args)=>{
    if(args[1]!=='getLastOpRevision')throw new Error('unexpected synthetic RPC');
    calls.getLast++;return typeof getLast==='function'?getLast():getLast;
  }},talk:{sync:async options=>{
    calls.sync.push(structuredClone(options));return sync(options,calls.sync.length);
  }}},decryptMessage:async raw=>raw};
  return {driver,calls};
}

function monitorFor(f,driver,capture=()=>{},states=[]){
  return f.track(new LiveMonitor(driver,(_event,state)=>states.push(state),capture,{refreshIntervalMs:1000,random:()=>0,pollJitter:()=>0}));
}

test('首次 Talk 收訊先確認 revision 5 的基準落盤，才進入 sync',async t=>{
  const f=fixture(t),timeline=[],baseline=Promise.withResolvers(),originalGet=f.storage.get.bind(f.storage),originalSet=f.storage.set.bind(f.storage);
  f.storage.get=async key=>{timeline.push(['get',key]);return originalGet(key);};
  f.release(baseline.resolve);let holdBaseline=true;
  f.storage.set=async(key,value)=>{
    timeline.push(['set-start',key,structuredClone(value)]);
    if(key==='monitor.talk'&&holdBaseline){holdBaseline=false;await baseline.promise;timeline.push(['set-ack',key]);}
    const result=await originalSet(key,value);timeline.push(['set-done',key]);return result;
  };
  const {driver,calls}=driverFor(f.storage,{sync:()=>{timeline.push(['sync']);return empty;}}),monitor=monitorFor(f,driver);
  monitor.update([f.chat]);await tick(t,1000);
  assert.equal(calls.sync.length,0,'基準尚未取得 storage ACK，不得送出 Talk sync');
  assert.deepEqual(timeline.slice(0,2).map(([kind,key])=>[kind,key]),[['get','monitor.talk'],['set-start','monitor.talk']]);
  baseline.resolve();await flush();
  assert.equal(calls.sync.length,1);assert.equal(calls.sync[0].revision,5);
  const baselineAck=timeline.findIndex(([kind])=>kind==='set-done'),sync=timeline.findIndex(([kind])=>kind==='sync');
  assert.ok(baselineAck>=0&&sync>baselineAck,'sync 必須排在基準 storage ACK 之後');
  assert.deepEqual(await f.storage.get('monitor.talk'),{revision:5,globalRev:0,individualRev:0});
});

test('初始基準落盤失敗時不算成功，重試仍使用同一 revision 5 後才 sync',async t=>{
  const f=fixture(t),attempts=[],originalSet=f.storage.set.bind(f.storage),states=[];
  f.storage.set=async(key,value)=>{
    if(key==='monitor.talk'){
      attempts.push(structuredClone(value));
      if(attempts.length===1)throw new Error('synthetic vault write failure');
    }
    return originalSet(key,value);
  };
  const {driver,calls}=driverFor(f.storage),monitor=monitorFor(f,driver,()=>{},states);
  monitor.update([f.chat]);await tick(t,1000);
  assert.equal(calls.sync.length,0,'初始 checkpoint 失敗不可假裝已完成並進 sync');
  assert.equal(monitor.pollStates.get('talk').lastSuccessAt,null);assert.equal(monitor.pollStates.get('talk').status,'retrying');
  await tick(t,2000);
  assert.equal(calls.sync.length,1);assert.equal(calls.sync[0].revision,5);
  assert.equal(calls.getLast,1);assert.deepEqual(attempts.slice(0,2),[{revision:5,globalRev:0,individualRev:0},{revision:5,globalRev:0,individualRev:0}]);
  assert.ok(monitor.pollStates.get('talk').lastSuccessAt);assert.ok(!states.some(state=>state.status==='running'&&state.lastSuccessAt===null));
});

test('初輪 storage 請求在途時停止，重建同一 VaultStorage 會重做基準再收訊',async t=>{
  const f=fixture(t),gate=Promise.withResolvers(),attempts=[],originalSet=f.storage.set.bind(f.storage);let first=true,cancelled=false;
  f.storage.set=async(key,value)=>{
    if(key==='monitor.talk'){
      attempts.push(structuredClone(value));
      if(first){first=false;await gate.promise;if(cancelled)throw new Error('synthetic cancelled storage');}
    }
    return originalSet(key,value);
  };
  f.release(()=>{cancelled=true;gate.resolve();});
  const {driver,calls}=driverFor(f.storage),firstMonitor=monitorFor(f,driver);
  firstMonitor.update([f.chat]);await tick(t,1000);assert.equal(calls.sync.length,0);
  cancelled=true;firstMonitor.stop();gate.resolve();await firstMonitor.done();
  assert.equal(await f.storage.get('monitor.talk'),undefined,'停止中的未完成基準不可留下游離 cursor');
  const restarted=monitorFor(f,driver);restarted.update([f.chat]);await tick(t,1000);
  assert.deepEqual(attempts.slice(0,2),[{revision:5,globalRev:0,individualRev:0},{revision:5,globalRev:0,individualRev:0}]);
  assert.deepEqual(calls.sync.map(options=>options.revision),[5]);
  assert.equal((await f.storage.get('monitor.talk')).revision,5);
});

test('首次 capture 失敗後重啟仍從 revision 5 重收 revision 6，資料庫只入庫一次',async t=>{
  const f=fixture(t),attempted=[],states=[];let fail=true;
  const response={operationResponse:{operations:[{type:'RECEIVE_MESSAGE',revision:6,message:{id:'message-6',from:'friend',to:f.chat.id,text:'synthetic message',createdTime:Date.now()}}]}};
  const capture=async(chatId,message)=>{attempted.push(message.id);if(fail){fail=false;throw new Error('synthetic capture failure');}return archiveCapture(f.store,f.vault,f.account.id,chatId,message);};
  const {driver,calls}=driverFor(f.storage,{getLast:()=>fail?5:6,sync:({revision})=>revision<6?response:empty});
  const first=monitorFor(f,driver,capture,states);first.update([f.chat]);await tick(t,1000);
  assert.deepEqual(calls.sync.map(options=>options.revision),[5]);assert.deepEqual(attempted,['message-6']);
  assert.equal((await f.storage.get('monitor.talk')).revision,5);assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,0);
  assert.equal(first.pollStates.get('talk').lastFailure.kind,'capture');first.stop();await first.done();
  const restarted=monitorFor(f,driver,capture);restarted.update([f.chat]);await tick(t,1000);
  assert.deepEqual(calls.sync.map(options=>options.revision),[5,5]);assert.deepEqual(attempted,['message-6','message-6']);
  assert.equal(f.store.db.prepare('SELECT COUNT(*) AS n FROM messages').get().n,1);
  assert.equal((await f.storage.get('monitor.talk')).revision,6);
});

test('既有 Talk cursor 不重置為最新 revision，直接以既有游標 sync',async t=>{
  const f=fixture(t),cursor={revision:42,globalRev:7,individualRev:8};await f.storage.set('monitor.talk',cursor);
  const writes=[],originalSet=f.storage.set.bind(f.storage);
  f.storage.set=async(key,value)=>{writes.push([key,structuredClone(value)]);return originalSet(key,value);};
  const {driver,calls}=driverFor(f.storage,{getLast:()=>{throw new Error('must not read latest revision');}}),monitor=monitorFor(f,driver);
  monitor.update([f.chat]);await tick(t,1000);
  assert.equal(calls.getLast,0);assert.deepEqual(calls.sync[0],{...cursor,limit:100,timeout:180000});
  assert.deepEqual(writes,[['monitor.talk',cursor]]);assert.deepEqual(await f.storage.get('monitor.talk'),cursor);
});

test('停止時，尚未完成的基準不得偷跑 Talk sync',async t=>{
  const f=fixture(t),gate=Promise.withResolvers(),originalSet=f.storage.set.bind(f.storage);let cancelled=false;
  f.storage.set=async(key,value)=>{if(key==='monitor.talk'&&!cancelled){await gate.promise;if(cancelled)throw new Error('synthetic stopped storage');}return originalSet(key,value);};
  f.release(gate.resolve);const {driver,calls}=driverFor(f.storage),monitor=monitorFor(f,driver);monitor.update([f.chat]);await tick(t,1000);assert.equal(calls.sync.length,0);
  cancelled=true;monitor.stop();gate.resolve();await monitor.done();assert.equal(calls.sync.length,0);assert.equal(await f.storage.get('monitor.talk'),undefined);
});

test('聊天室取消指定時，正在完成的基準不得偷跑 Talk sync',async t=>{
  const f=fixture(t),gate=Promise.withResolvers(),originalSet=f.storage.set.bind(f.storage);let hold=true;
  f.storage.set=async(key,value)=>{if(key==='monitor.talk'&&hold){hold=false;await gate.promise;}return originalSet(key,value);};
  f.release(gate.resolve);const {driver,calls}=driverFor(f.storage),monitor=monitorFor(f,driver);monitor.update([f.chat]);await tick(t,1000);assert.equal(calls.sync.length,0);
  monitor.update([]);gate.resolve();await flush();assert.equal(calls.sync.length,0);assert.equal((await f.storage.get('monitor.talk')).revision,5);
});
