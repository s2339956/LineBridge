import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {ProtocolWorker} from '../server/worker.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {startSource} from './worker-test-utils.mjs';

const source=`
  import {LineDriver} from './server/drivers.mjs';
  import {LiveMonitor} from './protocol/monitor.mjs';
  const calls=[];let monitorNumber=0;
  LineDriver.prototype.login=async function(){this.ready=true;this.client.profile={mid:'synthetic-owner'};return this.client.profile;};
  LineDriver.prototype.read=async()=>calls;
  LiveMonitor.prototype.talkLoop=async function(){await new Promise(resolve=>this.abort.signal.addEventListener('abort',resolve,{once:true}));};
  const update=LiveMonitor.prototype.update;
  LiveMonitor.prototype.update=function(chats){this.syntheticNumber=++monitorNumber;return update.call(this,chats);};
  const setRecoveryMode=LiveMonitor.prototype.setRecoveryMode;
  LiveMonitor.prototype.setRecoveryMode=function(mode){calls.push(['mode',this.syntheticNumber,mode]);return setRecoveryMode.call(this,mode);};
  const hintTalkSend=LiveMonitor.prototype.hintTalkSend;
  LiveMonitor.prototype.hintTalkSend=function(chatId,messageId){calls.push(['hint',this.syntheticNumber,chatId,messageId]);return hintTalkSend.call(this,chatId,messageId);};
  const done=LiveMonitor.prototype.done;
  LiveMonitor.prototype.done=async function(){await new Promise(resolve=>setTimeout(resolve,30));return done.call(this);};
  await import('./protocol/worker.mjs');`;

async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic');
  const account=store.addAccount('Synthetic','line','IOSIPAD'),worker=new ProtocolWorker(store,vault,()=>{});
  startSource(t,worker,source);t.after(()=>{worker.close();store.close();});
  const driver=worker.driver(account,{});
  await driver.login(false);
  await driver.startMonitor([
    {id:'direct-room',kind:'direct'},
    {id:'group-room',kind:'group'},
    {id:'open-room',kind:'openchat'}
  ],false,15000,7);
  return {worker,driver,account,read:()=>driver.read({id:'group-room'},10)};
}

test('真實私有 pipe 只把同 session、世代及指定 Talk 房的恢復控制交給目前 monitor',async t=>{
  const f=await fixture(t);
  assert.deepEqual(await f.driver.setTalkRecovery(7,'active'),{mode:'active'});
  assert.deepEqual(await f.driver.hintTalkSend(7,'group-room','message-1'),{ok:true});
  assert.deepEqual(await f.read(),[
    ['mode',1,'active'],
    ['hint',1,'group-room','message-1']
  ]);

  const before=await f.read();
  for(const params of [
    {accountId:f.account.id,session:'wrong',monitorRevision:7,mode:'observe'},
    {accountId:f.account.id,monitorRevision:7,mode:'observe'},
    {accountId:f.account.id,monitorRevision:6,mode:'observe'},
    {accountId:f.account.id,monitorRevision:7,mode:'invalid'}
  ])await assert.rejects(f.worker.call('monitor_talk_recovery',params),error=>{
    assert.ok(['invalid_input','talk_monitor_changed'].includes(error.code));
    assert.doesNotMatch(error.message,/wrong|observe|synthetic/i);
    return true;
  });
  for(const params of [
    {monitorRevision:7,chatId:'missing-room',messageId:'message-2'},
    {monitorRevision:7,chatId:'open-room',messageId:'message-2'},
    {monitorRevision:7,chatId:'group-room',messageId:''},
    {monitorRevision:7,chatId:'group-room',messageId:'x'.repeat(151)}
  ])await assert.rejects(f.driver.hintTalkSend(params.monitorRevision,params.chatId,params.messageId),error=>{
    assert.ok(['invalid_input','talk_monitor_changed'].includes(error.code));
    assert.doesNotMatch(error.message,/missing-room|open-room|message-2|synthetic/i);
    return true;
  });
  assert.deepEqual(await f.read(),before,'遭拒控制不得呼叫 monitor 或附帶送出／補存行為');
});

test('恢復控制與 monitor 替換依帳號排序，不會套用到舊世代',async t=>{
  const f=await fixture(t);
  const replacing=f.driver.startMonitor([{id:'group-room',kind:'group'}],false,15000,8);
  const setting=f.driver.setTalkRecovery(8,'observe');
  assert.deepEqual(await setting,{mode:'observe'});await replacing;
  assert.deepEqual(await f.driver.hintTalkSend(8,'group-room','message-8'),{ok:true});
  assert.deepEqual(await f.read(),[
    ['mode',2,'observe'],
    ['hint',2,'group-room','message-8']
  ]);
});
