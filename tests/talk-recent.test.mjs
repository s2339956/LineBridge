import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {LineDriver,DemoDriver} from '../server/drivers.mjs';
import {ProtocolWorker} from '../server/worker.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {startSource} from './worker-test-utils.mjs';

function nativeDriver(page,{owner='u-self',decrypt=async raw=>raw}={}){
  const calls=[],renamed=[];
  const driver=Object.create(LineDriver.prototype);
  driver.abort=new AbortController();
  driver.client={
    profile:{mid:owner},
    request:{request:async(...args)=>{calls.push(args);return page;}},
    thrift:{rename_thrift:(_name,item)=>{renamed.push(item);return item;}}
  };
  driver.monitorRequest=(signal,operation)=>{assert.equal(signal.aborted,false);return operation();};
  driver.decryptMessage=decrypt;
  return {driver,calls,renamed};
}

test('recent Talk 僅接受 direct/group 與 1..100 的整數上限',async()=>{
  const {driver,calls}=nativeDriver([]);
  for(const chat of [{id:'u-peer',kind:'openchat'},{id:'',kind:'direct'}]){
    await assert.rejects(driver.recentTalk(chat,10),{code:'invalid_input'});
  }
  for(const limit of [0,101,1.5,'10',null])await assert.rejects(driver.recentTalk({id:'u-peer',kind:'direct'},limit),{code:'invalid_input'});
  assert.equal(calls.length,0,'不合法輸入不得碰觸上游');
  const missingOwner=nativeDriver([],{owner:''});
  await assert.rejects(missingOwner.driver.recentTalk({id:'u-peer',kind:'direct'},1),{code:'protocol_mismatch'});
  assert.equal(missingOwner.calls.length,0,'缺少目前帳號 MID 時不得碰觸上游');
});

test('recent Talk 先核對整頁房間歸屬，錯房時不得解密任何訊息',async()=>{
  const decrypted=[];
  const page=[
    {id:'valid',from:'u-peer',to:'u-self',createdTime:1,text:'可見'},
    {id:'foreign',from:'u-other',to:'u-self',createdTime:2,text:'不得洩漏'}
  ];
  const {driver}=nativeDriver(page,{decrypt:async raw=>{decrypted.push(raw.id);return raw;}});
  await assert.rejects(driver.recentTalk({id:'u-peer',kind:'direct'},100),{code:'protocol_mismatch'});
  assert.deepEqual(decrypted,[]);
});

test('recent Talk 在解析前拒絕超過要求或 100 筆的原始頁',async()=>{
  for(const [page,limit] of [[[{id:'1'},{id:'2'}],1],[Array.from({length:101},(_,i)=>({id:String(i)})),100]]){
    const decrypted=[];const {driver,renamed}=nativeDriver(page,{decrypt:async raw=>{decrypted.push(raw);return raw;}});
    await assert.rejects(driver.recentTalk({id:'u-peer',kind:'direct'},limit),{code:'protocol_mismatch'});
    assert.deepEqual(renamed,[]);assert.deepEqual(decrypted,[]);
  }
});

test('recent Talk 只回傳已驗房的正規化陣列，不查名稱且保留不可解密標記',async()=>{
  const page=[
    {id:'out',from:'u-self',to:'u-peer',createdTime:2,text:'outgoing',contentType:'NONE'},
    {id:'in',from:'u-peer',to:'u-self',createdTime:1,text:'ciphertext',chunks:['private']}
  ];
  const {driver,calls}=nativeDriver(page,{decrypt:async raw=>{
    if(raw.id==='in')throw new Error('synthetic decrypt detail');
    return {...raw,text:'decrypted outgoing'};
  }});
  driver.resolveMessageNames=()=>assert.fail('專用讀取不得查名稱');
  const result=await driver.recentTalk({id:'u-peer',kind:'direct'},2);
  assert.ok(Array.isArray(result));
  assert.deepEqual(result.map(message=>[message.id,message.senderId,message.text,!!message.unavailableReason]),[
    ['in','u-peer','',true],
    ['out','u-self','decrypted outgoing',false]
  ]);
  assert.equal(JSON.stringify(result).includes('private'),false);
  assert.deepEqual(calls[0].slice(0,5),[[[11,2,'u-peer'],[8,3,2]],'getRecentMessagesV2',4,false,'/S4']);
});

test('recent Talk 群組頁只接受寄往指定群組的訊息',async()=>{
  const accepted=nativeDriver([{id:'group',from:'u-member',to:'c-room',toType:2,createdTime:1,text:'ok'}]);
  assert.deepEqual((await accepted.driver.recentTalk({id:'c-room',kind:'group'},1)).map(message=>message.id),['group']);
  const rejected=nativeDriver([{id:'foreign',from:'u-self',to:'c-other',createdTime:1,text:'no'}]);
  await assert.rejects(rejected.driver.recentTalk({id:'c-room',kind:'group'},1),{code:'protocol_mismatch'});
  const disguised=nativeDriver([{id:'group-as-direct',from:'u-peer',to:'u-self',toType:2,createdTime:1,text:'no'}]);
  await assert.rejects(disguised.driver.recentTalk({id:'u-peer',kind:'direct'},1),{code:'protocol_mismatch'});
});

test('recent Talk deadline 涵蓋解密，逾時不得降級或繼續下一筆',async()=>{
  const decrypted=[],page=[
    {id:'slow',from:'u-peer',to:'u-self',createdTime:1,text:'cipher'},
    {id:'later',from:'u-peer',to:'u-self',createdTime:2,text:'cipher'}
  ];
  const {driver}=nativeDriver(page,{decrypt:async raw=>{decrypted.push(raw.id);await new Promise(resolve=>setTimeout(resolve,30));return raw;}});
  const pending=driver.recentTalk({id:'u-peer',kind:'direct'},2);setTimeout(()=>driver.abort.abort(),5);
  await assert.rejects(pending,error=>error.name==='AbortError');
  await new Promise(resolve=>setTimeout(resolve,40));assert.deepEqual(decrypted,['slow']);
});

test('Demo recent Talk 使用相同受限介面且不接受 OpenChat',async()=>{
  const driver=new DemoDriver();
  const result=await driver.recentTalk({id:'demo-group',kind:'group'},1);
  assert.ok(Array.isArray(result));assert.equal(result.length,1);
  await assert.rejects(driver.recentTalk({id:'demo-openchat',kind:'openchat'},1),{code:'invalid_input'});
});

test('private worker recent Talk 綁定目前 session，且只回傳陣列',async t=>{
  const source=`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(){this.ready=true;return {mid:'synthetic'};};
    LineDriver.prototype.recentTalk=async function(chat,limit){return [{id:this.account.tag,chat:chat.id,limit}];};
    await import('./protocol/worker.mjs');`;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),account=store.addAccount('Synthetic','line','IOSIPAD');
  const worker=new ProtocolWorker(store,vault,null);startSource(t,worker,source);t.after(()=>{worker.close();store.close();});
  const older=worker.driver({...account,tag:'old'},{});await older.login(false);
  const current=worker.driver({...account,tag:'new'},{});await current.login(false);
  await assert.rejects(older.recentTalk({id:'u-peer',kind:'direct'},7),{code:'account_disconnected'});
  assert.deepEqual(await current.recentTalk({id:'u-peer',kind:'direct'},7),[{id:'new',chat:'u-peer',limit:7}]);
});

test('private worker 拒絕讀取期間已被新連線取代的 session 結果',async t=>{
  const source=`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(){this.ready=true;return {mid:'synthetic'};};
    LineDriver.prototype.recentTalk=async function(){await new Promise(resolve=>setTimeout(resolve,40));return [{id:this.account.tag}];};
    await import('./protocol/worker.mjs');`;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),account=store.addAccount('Synthetic','line','IOSIPAD');
  const worker=new ProtocolWorker(store,vault,null);startSource(t,worker,source);t.after(()=>{worker.close();store.close();});
  const older=worker.driver({...account,tag:'old'},{});await older.login(false);
  const pending=older.recentTalk({id:'u-peer',kind:'direct'},1);await new Promise(resolve=>setTimeout(resolve,5));
  const current=worker.driver({...account,tag:'new'},{});await current.login(false);
  await assert.rejects(pending,{code:'account_disconnected'});
});

test('private worker recent Talk 去除未預期上游錯誤細節',async t=>{
  const source=`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(){this.ready=true;return {mid:'synthetic'};};
    LineDriver.prototype.recentTalk=async function(){throw new Error('PRIVATE_UPSTREAM_BODY');};
    await import('./protocol/worker.mjs');`;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),account=store.addAccount('Synthetic','line','IOSIPAD');
  const worker=new ProtocolWorker(store,vault,null);startSource(t,worker,source);t.after(()=>{worker.close();store.close();});
  const driver=worker.driver(account,{});await driver.login(false);
  await assert.rejects(driver.recentTalk({id:'u-peer',kind:'direct'},1),error=>{
    assert.equal(error.code,'upstream_unavailable');assert.equal(error.message.includes('PRIVATE_UPSTREAM_BODY'),false);return true;
  });
});

test('對帳頁面經換行轉義後超過私有管道上限，只拒絕該頁並保持同一個 worker 可用',async t=>{
  const source=`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(){this.ready=true;return {mid:'synthetic'};};
    LineDriver.prototype.recentTalk=async function(chat,limit){
      return limit===1?[]:Array.from({length:100},(_,i)=>({id:String(i),text:String.fromCharCode(0x2028).repeat(3500)}));
    };
    await import('./protocol/worker.mjs');`;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'test'),account=store.addAccount('Synthetic','line','IOSIPAD');
  const worker=new ProtocolWorker(store,vault,null),child=startSource(t,worker,source);
  t.after(()=>{worker.close();store.close();});
  const driver=worker.driver(account,{});await driver.login(false);
  const chat={id:'u-peer',kind:'direct'};
  await assert.rejects(driver.recentTalk(chat,100),{code:'protocol_mismatch'});
  assert.deepEqual(await driver.recentTalk(chat,1),[]);assert.equal(worker.child,child);
});
