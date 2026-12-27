import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {startSource} from './worker-test-utils.mjs';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitFor(check,message,timeout=5000){
  const deadline=Date.now()+timeout;
  while(Date.now()<deadline){if(check())return;await wait(10);}
  assert.fail(message);
}

test('real private Talk pipe permits one bounded admin probe while the current poll remains pending',async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  const account=store.addAccount('Synthetic Talk','line','IOSIPAD'),chat={id:'talk-room',name:'Talk room',kind:'group'};
  store.putChat(account.id,chat);store.designate(account.id,chat.id,true);
  store.setSetting('monitor:'+account.id,true);
  await new VaultStorage(store,vault,account.id).set('monitor.talk',{revision:5n,globalRev:0n,individualRev:0n});
  const source=[
    "import {LineDriver} from './server/drivers.mjs';",
    'const realNow=Date.now;let offset=0,syncs=0,latest=0;',
    'LineDriver.prototype.login=async function(){',
    "  this.ready=true;this.client.profile={mid:'synthetic-owner'};",
    "  this.client.request.request=async(...args)=>{if(args[1]!=='getLastOpRevision'||args[4]!=='/S4')throw new Error('synthetic network disabled');latest++;return 6n;};",
    "  this.client.talk.sync=async()=>{syncs++;if(syncs===1)return {operationResponse:{operations:[]}};offset=80000;Date.now=()=>realNow()+offset;const signal=this.requestSignal.getStore();await new Promise(resolve=>signal?.addEventListener('abort',resolve,{once:true}));return {operationResponse:{operations:[]}};};",
    "  return {displayName:'Synthetic Talk',mid:'synthetic-owner'};",
    '};',
    'LineDriver.prototype.read=async()=>({syncs,latest});',
    "await import('./protocol/worker.mjs');"
  ].join('\n');
  startSource(t,hub.worker,source);
  t.after(async()=>{
    try{if(hub.runtime.get(account.id)?.status==='connected')await hub.monitor(account.id,false);}catch{}
    try{await hub.drain();}catch{hub.close();}
    store.close();
  });

  const write=hub.worker.write.bind(hub.worker);
  let session;
  hub.worker.write=msg=>{if(msg.method==='connect')session=msg.params.session;return write(msg);};
  await hub.connect(account.id,false);
  await waitFor(()=>{const stream=hub.view(account).monitor.streams.talk;return stream?.status==='polling'&&stream.lastSuccessAt;},'Talk did not enter its second pending poll');
  const stream=hub.view(account).monitor.streams.talk,lastAttemptAt=stream.lastAttemptAt;
  // 以舊成功時間重現 stale，保留目前輪詢的真實 attempt，避免等待 60 秒。
  hub.runtime.get(account.id).monitorStreams.talk.lastSuccessAt=new Date(Date.now()-120000).toISOString();
  const before=await hub.driver(account.id).read(chat,1);
  assert.deepEqual(before,{syncs:2,latest:0});
  const revision=hub.runtime.get(account.id).monitorRevision;
  const wrong=await hub.worker.call('monitor_talk_probe',{accountId:account.id,session:'wrong-session',monitorRevision:revision,lastAttemptAt});
  assert.equal(wrong,null);assert.ok(session);
  assert.equal(await hub.worker.call('monitor_talk_probe',{accountId:account.id,session,monitorRevision:revision-1,lastAttemptAt}),null);
  const beforeAdmin=hub.accounts(adminActor)[0],beforeDiagnostics=beforeAdmin.monitor.talkDiagnostics;
  assert.equal(beforeDiagnostics.probeAvailable,true);
  const result=await hub.probeTalk(account.id,{lastAttemptAt});
  assert.equal(result.outcome,'ahead');
  assert.ok(Number.isInteger(result.durationMs)&&result.durationMs>=0);
  const after=await hub.driver(account.id).read(chat,1);
  assert.equal((await new VaultStorage(store,vault,account.id).get('monitor.talk')).revision,5n);
  assert.equal(after.syncs,before.syncs,'探查不得啟動第二條同步');
  assert.equal(after.latest,before.latest+1,'探查只執行一次受限的進度查詢');
  const admin=hub.accounts(adminActor)[0],diagnostics=admin.monitor.talkDiagnostics;
  assert.equal(diagnostics.probeAvailable,false);
  assert.doesNotMatch(JSON.stringify(diagnostics),/synthetic-owner|talk-room|\"revision\"\s*:\s*6/);
  assert.equal(hub.view(account).monitor.streams.talk.status,'polling','探查不得把 pending 輪詢算成成功');
  await assert.rejects(hub.probeTalk(account.id,{lastAttemptAt}),{code:'talk_probe_unavailable'});
  await assert.rejects(hub.probeTalk(account.id,{lastAttemptAt:'2000-01-01T00:00:00.000Z'}),{code:'talk_probe_unavailable'});
});
