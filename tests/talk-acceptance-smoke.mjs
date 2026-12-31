// 獨立慢速驗收。六個合成帳號共用真正的私有 Worker；沒有網路或 LINE 傳送。
import test from 'node:test';
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';
import {Hub} from '../server/hub.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {startWithChild} from './worker-test-utils.mjs';

const source=`
import {LineDriver} from './server/drivers.mjs';
globalThis.fetch=async()=>{throw Error('network disabled')};
const receivers=new Map();
process.on('message',({id,codes,targetSeconds})=>receivers.get(id)(codes,targetSeconds));
process.channel.unref();
LineDriver.prototype.login=async function(){
  const id=this.account.id;
  this.ready=true;this.client.profile={mid:'self',displayName:'Demo'};
  this.client.request.request=async(_,name)=>{if(name==='getLastOpRevision')return 5;throw Error('unexpected RPC')};
  this.decryptMessage=async raw=>raw;this.warmTalk=async()=>{};
  let calls=0;
  this.client.talk.sync=async()=>{
    if(++calls===1)return {operationResponse:{operations:[]}};
    const signal=this.requestSignal.getStore(),start=Date.now();
    return new Promise((resolve,reject)=>{
      let timer;
      if(calls===2)receivers.set(id,(codes,target)=>{
        timer=setTimeout(()=>{
          const time=Date.now();
          const operations=codes.map((text,i)=>({type:26,revision:6+i,message:{
            id:String(100+i),to:'target',from:'peer',createdTime:time,text
          }}));
          resolve({operationResponse:{operations}});
        },Math.max(0,target*1000-(Date.now()-start)));
      });
      signal.addEventListener('abort',()=>{clearTimeout(timer);reject(signal.reason)},{once:true});
    });
  };
  return this.client.profile;
};
await import('./protocol/worker.mjs');`;

test('真實時鐘涵蓋 5、30、75、95、105 秒與三則連發，隔離測試不連 LINE',{timeout:145000},async t=>{
  const store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'));
  const spawn=childProcess.spawn;
  // 額外 IPC 僅在測試子程序把合成代碼交給上游替身，產品沒有注入入口。
  const child=startWithChild(t,hub.worker,(file,_args,options)=>spawn(file,['--input-type=module','-e',source],{...options,stdio:['pipe','pipe','ignore','ipc']}));
  t.after(async()=>{await hub.drain();store.close();});
  async function until(check,budget){
    const deadline=performance.now()+budget;
    while(!check()){if(performance.now()>deadline)throw Error('驗收逾時');await sleep(100);}
  }
  await Promise.all([5,30,75,95,105,5].map(async(targetSeconds,n)=>{
    const {id}=store.addAccount('Synthetic '+n,'line','IOSIPAD'),burst=n===5;
    store.putChat(id,{id:'target',name:'Test',kind:'group'});store.designate(id,'target',true);
    await hub.connect(id);await hub.monitor(id,true);
    const stream=()=>hub.runtime.get(id).monitorStreams?.talk;
    await until(()=>stream()?.status==='polling'&&stream().lastSuccessAt,12000);
    const request=body=>hub.talkAcceptance(id,'target',body);
    const run=request({action:'start',targetSeconds,burst,confirmed:true});
    assert.equal(run.state,'waiting');assert.equal(run.codes.length,burst?3:1);
    child.send({id,codes:run.codes,targetSeconds});
    const status=()=>request({action:'status'});
    await until(()=>status().state==='complete',targetSeconds*1000+12000);
    const result=status(),page=hub.talkLatency(id,'target');
    assert.equal(result.results.length,burst?3:1);
    assert.ok(result.inOrder&&result.duplicates===0&&result.results.every(row=>row.withinTarget));
    assert.ok(page.items.length===result.results.length&&page.items.every(row=>row.stages?.ackedAt>=row.stages?.storedAt));
    assert.equal(hub.worker.child,child);
    console.log(JSON.stringify({targetSeconds,burst,offsetMs:result.results.map(r=>r.offsetMs),received:page.items.length}));
  }));
  assert.equal(store.db.prepare('SELECT count(*) n FROM sends').get().n,0);
});
