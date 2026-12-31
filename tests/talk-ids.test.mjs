import test from 'node:test';
import assert from 'node:assert/strict';
import {LineDriver,DemoDriver} from '../server/drivers.mjs';

function nativeDriver(page,{owner='u-self'}={}){
  const calls=[],renamed=[];
  const driver=Object.create(LineDriver.prototype);
  driver.abort=new AbortController();
  driver.client={
    profile:{mid:owner},
    request:{request:async(...args)=>{calls.push(args);return page;}},
    thrift:{rename_thrift:(_name,item)=>{renamed.push(item);return item;}}
  };
  driver.monitorRequest=(signal,operation)=>{assert.equal(signal.aborted,false);return operation();};
  driver.decryptMessage=()=>assert.fail('識別資料入口不得解密訊息');
  driver.resolveMessageNames=()=>assert.fail('識別資料入口不得查詢名稱');
  return {driver,calls,renamed};
}

test('recent Talk IDs 僅接受 direct/group 與 1..100 的整數上限',async()=>{
  const {driver,calls}=nativeDriver([]);
  for(const chat of [{id:'u-peer',kind:'openchat'},{id:'',kind:'direct'}])await assert.rejects(driver.recentTalkIds(chat,10),{code:'invalid_input'});
  for(const limit of [0,101,1.5,'10',null])await assert.rejects(driver.recentTalkIds({id:'u-peer',kind:'direct'},limit),{code:'invalid_input'});
  assert.equal(calls.length,0,'不合法輸入不得碰觸上游');
  const missingOwner=nativeDriver([],{owner:''});
  await assert.rejects(missingOwner.driver.recentTalkIds({id:'u-peer',kind:'direct'},1),{code:'protocol_mismatch'});
  assert.equal(missingOwner.calls.length,0,'缺少目前帳號 MID 時不得碰觸上游');
});

test('recent Talk IDs 單次讀取整頁後只回傳識別碼與正規化時間',async()=>{
  const hidden={
    id:'message-2',from:'u-self',to:'u-peer',toType:0,timestamp:'invalid',
    get text(){assert.fail('識別資料入口不得讀取正文');},
    get chunks(){assert.fail('識別資料入口不得讀取密文');}
  };
  const page=[{id:'message-1',from:'u-peer',to:'u-self',toType:'USER',createdTime:1760000000000},hidden];
  const {driver,calls,renamed}=nativeDriver(page);
  const result=await driver.recentTalkIds({id:'u-peer',kind:'direct'},2);
  assert.deepEqual(result,[
    {id:'message-1',timestamp:'2025-10-09T08:53:20.000Z'},
    {id:'message-2',timestamp:null}
  ]);
  assert.deepEqual(Object.keys(result[0]),['id','timestamp']);
  assert.deepEqual(calls[0].slice(0,5),[[[11,2,'u-peer'],[8,3,2]],'getRecentMessagesV2',4,false,'/S4']);
  assert.deepEqual(renamed,page);
});

test('recent Talk IDs 在輸出前拒絕超長頁、不合法訊息 ID 與錯房資料',async()=>{
  const chat={id:'u-peer',kind:'direct'};
  const invalidPages=[
    {page:[{id:'one',from:'u-peer',to:'u-self'},{id:'two',from:'u-peer',to:'u-self'}],limit:1},
    {page:Array.from({length:101},(_,i)=>({id:String(i),from:'u-peer',to:'u-self'})),limit:100},
    {page:[{id:'bad/id',from:'u-peer',to:'u-self'}],limit:1},
    {page:[{id:'x'.repeat(151),from:'u-peer',to:'u-self'}],limit:1},
    {page:[{id:'foreign',from:'u-other',to:'u-self'}],limit:1},
    {page:[{id:'wrong-type',from:'u-peer',to:'u-self',toType:'GROUP'}],limit:1}
  ];
  for(const {page,limit} of invalidPages){
    const {driver}=nativeDriver(page);
    await assert.rejects(driver.recentTalkIds(chat,limit),{code:'protocol_mismatch'});
  }
  const nonArray=nativeDriver({messages:[]});
  await assert.rejects(nonArray.driver.recentTalkIds(chat,1),{code:'protocol_mismatch'});
});

test('recent Talk IDs 群組頁只接受寄往指定群組的有效信封',async()=>{
  const accepted=nativeDriver([{id:'group-message',from:'u-member',to:'c-room',toType:2,createdTime:1}]);
  assert.deepEqual(await accepted.driver.recentTalkIds({id:'c-room',kind:'group'},1),[{id:'group-message',timestamp:'1970-01-01T00:00:00.001Z'}]);
  for(const raw of [
    {id:'self-room',from:'c-room',to:'c-room',toType:2},
    {id:'foreign-room',from:'u-member',to:'c-other',toType:2},
    {id:'direct-type',from:'u-member',to:'c-room',toType:'USER'}
  ]){
    const {driver}=nativeDriver([raw]);
    await assert.rejects(driver.recentTalkIds({id:'c-room',kind:'group'},1),{code:'protocol_mismatch'});
  }
});

test('recent Talk IDs 取消或逾時時不得回傳部分結果',async()=>{
  const {driver}=nativeDriver(null);
  driver.client.request.request=()=>new Promise(()=>{});
  const pending=driver.recentTalkIds({id:'u-peer',kind:'direct'},1);
  setTimeout(()=>driver.abort.abort(),5);
  await assert.rejects(pending,error=>error.name==='AbortError');
});

test('Demo recent Talk IDs 使用相同受限介面且不暴露訊息內容',async()=>{
  const driver=new DemoDriver();
  const result=await driver.recentTalkIds({id:'demo-group',kind:'group'},1);
  assert.deepEqual(result,[{id:'sample-0-2',timestamp:'2026-09-30T08:01:00.000Z'}]);
  assert.doesNotMatch(JSON.stringify(result),/text|sender|content/i);
  await assert.rejects(driver.recentTalkIds({id:'demo-openchat',kind:'openchat'},1),{code:'invalid_input'});
});
