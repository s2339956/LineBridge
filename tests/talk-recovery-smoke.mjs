// 慢速驗收只替換 Worker 內的 LINE 端，真實時鐘、授權、私有管線及 SQLite ACK 全程保留。
import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {Hub,adminActor} from '../server/hub.mjs';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {startSource} from './worker-test-utils.mjs';

const source=`
import {Socket} from 'node:net';
import {LineDriver} from './server/drivers.mjs';
Socket.prototype.connect=globalThis.fetch=()=>{throw Error('network disabled')};
LineDriver.prototype.login=async function(){
  this.ready=true;this.client.profile={mid:'self',displayName:'Synthetic'};
  this.decryptMessage=async raw=>raw;this.warmTalk=async()=>{};
  const stats={cursors:[],probes:0,aborts:0,sends:0,peak:0};
  let active=0,start,createdTime,sentAt;
  this.read=async()=>stats;
  this.send=async(chat,text,options,beforeDispatch)=>{
    await beforeDispatch();stats.sends++;sentAt=performance.now();createdTime=Date.now();
    return {messageId:'100',timestamp:new Date(createdTime).toISOString(),delivery:'accepted_by_line',protection:'letter_sealing'};
  };
  this.client.request.request=async(_,name)=>{
    if(name!=='getLastOpRevision')throw Error('unexpected RPC');
    if(!stats.cursors.length)return 5;
    stats.probes++;stats.probeMs=Math.round(performance.now()-(sentAt??start));return 6;
  };
  this.client.talk.sync=async({revision,globalRev,individualRev})=>{
    const call=stats.cursors.push([revision,globalRev,individualRev]);
    stats.peak=Math.max(stats.peak,++active);
    try{
      if(call===1)return {operationResponse:{operations:[],globalEvents:{lastRevision:2},individualEvents:{lastRevision:3}}};
      if(call===2){start=performance.now();createdTime=Date.now();}
      if(call===3){
        stats.retryMs=Math.round(performance.now()-(sentAt??start));
        const op={type:sentAt?25:26,revision:6,message:{id:'100',to:'target',from:sentAt?'self':'peer',createdTime,text:'synthetic'}};
        // 上游重複交付同一事件，也只能產生一筆封存及一份時間樣本。
        return {operationResponse:{operations:[op,op]}};
      }
      const signal=this.requestSignal.getStore();
      return await new Promise((_,reject)=>signal.addEventListener('abort',()=>{
        stats.aborts++;reject(signal.reason);
      },{once:true}));
    }finally{active--;}
  };
  return this.client.profile;
};
await import('./protocol/worker.mjs');`;

async function until(check,budget){
  const deadline=performance.now()+budget;
  while(!check()){if(performance.now()>deadline)throw Error('Talk 復原驗收逾時');await sleep(50);}
}

test('真實 Worker 並行驗收 active 30 秒進度探查與送出後 4 秒提示，依原游標重拉且只封存一次',{timeout:55000},async t=>{
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);
  const child=startSource(t,hub.worker,source);
  t.mock.method(hub.worker,'start',()=>assert.equal(hub.worker.child,child,'不得替換為正式 Worker'));
  t.after(async()=>{try{await hub.drain();}finally{store.close();}});
  await Promise.all([30000,4000].map(async targetMs=>{
    const send=targetMs===4000,{id}=store.addAccount('Synthetic '+targetMs,'line','IOSIPAD');
    const room={id:'target',kind:'group',name:'Synthetic'};
    store.putChat(id,room);store.designate(id,room.id,true);
    await hub.connect(id);await hub.monitor(id,true);
    const runtime=hub.runtime.get(id),stream=()=>runtime.monitorStreams?.talk;
    await until(()=>stream()?.status==='polling'&&stream().lastSuccessAt,10000);
    const {mode,revision}=hub.talkRecovery(id),generation=runtime.monitorRevision;
    assert.equal(mode,'off');
    await hub.setTalkRecovery(id,{mode:'active',revision,confirmed:true});
    assert.equal(hub.talkRecovery(id).mode,'active');
    const hint=t.mock.method(runtime.driver,'hintTalkSend');
    const page=()=>hub.talkLatency(id,room.id).items;
    if(send){
      const dispatch=()=>hub.send(adminActor,id,room.id,'synthetic','synthetic-recovery-key');
      const receipt=await dispatch();
      assert.equal(receipt.delivery,'accepted_by_line');assert.equal(receipt.replayed,false);
      assert.equal((await dispatch()).replayed,true);
      assert.equal(page().length,0,'回執不能直接建立訊息');
    }
    await until(()=>page()[0]?.stages&&stream().status==='polling',targetMs+7000);
    const stats=await runtime.driver.read(room,1);
    assert.equal(runtime.monitorRevision,generation);
    assert.equal(hint.mock.callCount(),Number(send));
    if(send)assert.deepEqual(hint.mock.calls[0].arguments,[generation,room.id,'100']);
    assert.deepEqual([stats.peak,stats.probes,stats.aborts,stats.sends],[1,1,1,Number(send)]);
    assert.deepEqual(stats.cursors,[[5,0,0],[5,2,3],[5,2,3],[6,2,3]]);
    assert.deepEqual(await new VaultStorage(store,vault,id).get('monitor.talk'),{revision:6,globalRev:2,individualRev:3});
    assert.ok(stats.probeMs>=targetMs-50&&stats.probeMs<=targetMs+1500);
    assert.ok(stats.retryMs>=stats.probeMs+100&&stats.retryMs<=stats.probeMs+1500);
    const items=page();assert.equal(items.length,1);
    const {messageAt,stages}=items[0],r=stages.recovery;
    assert.equal(r.previousPollOutcome,'interrupted');assert.equal(r.retryWaitMs,0);
    assert.equal(r.recoveryReason,send?'send_ahead':'progress_ahead');
    assert.ok(r.previousPollStartedAt<=r.revisionAdvancedAt&&r.revisionAdvancedAt<=r.previousPollEndedAt);
    assert.ok(r.previousPollEndedAt<=stages.pollStartedAt&&stages.storedAt<=stages.ackedAt);
    assert.equal(r.crossPollDelayMs,stages.pollStartedAt-Date.parse(messageAt));
    console.log(JSON.stringify({targetMs,probeMs:stats.probeMs,retryMs:stats.retryMs,received:items.length,sends:stats.sends}));
  }));
  assert.equal(store.db.prepare('SELECT count(*) n FROM messages').get().n,2);
  assert.equal(store.db.prepare("SELECT count(*) n FROM sends WHERE state='sent'").get().n,1);
});
