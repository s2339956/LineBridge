import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub} from '../server/hub.mjs';
import {startSource} from './worker-test-utils.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(check,message,timeout=5000){
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline){if(check())return;await wait(10);}
  assert.fail(message);
}
async function within(promise,message,timeout=5000){
  let timer;
  try{return await Promise.race([promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(message)),timeout);})]);}
  finally{clearTimeout(timer);}
}

test('private Talk pipe waits for durable baseline ACK before coverage and ignores stale starts',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  const account=store.addAccount('Synthetic Talk','line','IOSIPAD'),chat={id:'talk-room',name:'Talk room',kind:'group'};
  store.putChat(account.id,chat);store.designate(account.id,chat.id,true);
  const source=`import {LineDriver} from './server/drivers.mjs';
    let revisions=0,syncs=0;
    LineDriver.prototype.login=async function(){
      this.ready=true;this.client.profile={mid:'synthetic-owner'};
      this.client.request.request=async(...args)=>{
        if(args[1]!=='getLastOpRevision'||args[4]!=='/S4')throw new Error('synthetic network disabled');
        revisions++;return 41n;
      };
      this.client.talk.sync=async options=>{if(options.revision!==41n)throw new Error('unexpected synthetic cursor');syncs++;return {operationResponse:{operations:[]}};};
      return {displayName:'Synthetic Talk',mid:'synthetic-owner'};
    };
    LineDriver.prototype.read=async()=>({revisions,syncs});
    await import('./protocol/worker.mjs');`;
  startSource(t,hub.worker,source);

  // 讓指定的第一筆 monitor.talk ACK 暫停在父程序，模擬尚未完成的基準落盤。
  const originalHandle=hub.worker.handle.bind(hub.worker),originalWrite=hub.worker.write.bind(hub.worker),queued=[],held=new Map(),pendingAcks=[];
  hub.worker.handle=message=>{
    if(message.type==='storage'&&message.operation==='set'&&message.key==='monitor.talk'&&queued.length)held.set(message.id,queued.shift());
    return originalHandle(message);
  };
  hub.worker.write=value=>{
    const pending=value.type==='storage_ack'&&held.get(value.id);
    if(pending){held.delete(value.id);pending.message=value;pending.seen.resolve();return;}
    return originalWrite(value);
  };
  const holdNext=()=>{
    const deferred=Promise.withResolvers(),pending={message:null,seen:deferred};
    pendingAcks.push(pending);queued.push(pending);return {seen:deferred.promise,release(){if(pending.message){const value=pending.message;pending.message=null;originalWrite(value);}}};
  };
  t.after(async()=>{
    for(const pending of pendingAcks)if(pending.message)originalWrite(pending.message);
    try{if(hub.runtime.get(account.id)?.status==='connected')await hub.monitor(account.id,false);}catch{}
    try{await hub.drain();}catch{hub.close();}
    hub.worker.handle=originalHandle;hub.worker.write=originalWrite;store.close();
  });

  await hub.connect(account.id,false);
  const first=holdNext(),start=hub.monitor(account.id,true);
  // monitor() 必須先返回；它不能等待 Talk 的長輪詢或基準 ACK。
  await within(Promise.all([start,first.seen]),'Hub.monitor blocked before the baseline ACK');
  let monitor=hub.view(account).monitor;
  assert.equal(monitor.coverageSince,null);
  assert.notEqual(monitor.health,'healthy','未完成第一次 sync 前不得宣稱 healthy');
  assert.deepEqual(await hub.driver(account.id).read(chat,1),{revisions:1,syncs:0});
  first.release();
  await waitFor(()=>{
    const coverage=hub.view(account).monitor.coverageSince;
    return typeof coverage==='string'&&Date.parse(coverage)>0&&new Date(coverage).toISOString()===coverage;
  },'coverageSince was not published after the baseline ACK');
  const counts=await hub.driver(account.id).read(chat,1);
  assert.equal(counts.revisions,1);assert.ok(counts.syncs>=1);

  await hub.monitor(account.id,false);
  assert.equal(hub.view(account).monitor.coverageSince,null);

  // 第二輪故意在 ACK 前停用，舊 revision 的成功回報不得重新寫入涵蓋起點。
  const stale=holdNext(),restart=hub.monitor(account.id,true);
  await within(Promise.all([restart,stale.seen]),'restarted monitor did not reach its held baseline ACK');
  const stopped=hub.monitor(account.id,false);let stoppedEarly=false;
  stopped.then(()=>{stoppedEarly=true;},()=>{});
  await wait(30);assert.equal(stoppedEarly,false,'stop must retain the in-flight private pipe until ACK handling');
  stale.release();await within(stopped,'stale monitor stop did not drain');
  monitor=hub.view(account).monitor;assert.equal(monitor.coverageSince,null);
});
