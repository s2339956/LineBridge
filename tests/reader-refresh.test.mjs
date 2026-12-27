import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import vm from 'node:vm';
import {prepareSendIntent} from '../public/send-intent.js';

const source=await readFile(new URL('../public/app.js',import.meta.url),'utf8');
const readerStart=source.indexOf('async function readMessages(){');
const readerEnd=source.indexOf("\n$('#add-account')",readerStart);
const monitorStart=source.indexOf('async function refreshMonitorFeed(force=false){');
const monitorEnd=source.indexOf("\n$('#monitor-account')",monitorStart);
assert.ok(readerStart>=0&&readerEnd>readerStart,'readMessages handler is present');
assert.ok(monitorStart>=0&&monitorEnd>monitorStart,'refreshMonitorFeed handler is present');

const tick=()=>new Promise(resolve=>setImmediate(resolve));

function formNode(text=''){
  const listeners={};
  const textarea={value:text,addEventListener(type,handler){listeners[type]=handler;}};
  const button={disabled:false,classList:{add(){},remove(){}}};
  const feedback={hidden:true,textContent:''};
  const form={elements:{text:textarea},listeners,feedback,querySelector(){return button;},addEventListener(type,handler){listeners[type]=handler;},requestSubmit(){listeners.submit({preventDefault(){},currentTarget:form});}};
  return {form,textarea,button,feedback,listeners};
}

function readerFixture({text='舊草稿',api}={}){
  let active=formNode(text),messageList={innerHTML:'',scrollTop:0,scrollHeight:0};
  const reader={_innerHTML:'<form id="send-form"><textarea></textarea></form>',get innerHTML(){return this._innerHTML;},set innerHTML(value){
    this._innerHTML=value;
    if(value.includes('id="send-form"')){active=formNode('');messageList={innerHTML:'',scrollTop:0,scrollHeight:0};}else active=null;
  }};
  const nodes=new Map([
    ['#reader',reader],['#send-feedback',active.feedback],['#toggle-chat-monitor',{addEventListener(){}}],
    ['#search-chat-messages',{addEventListener(){}}],['#refresh-messages',{addEventListener(){}}],
    ['#chat-info',{addEventListener(){},setAttribute(){}}],['#chat-info-panel',{hidden:false}],
    ['.message-list',messageList]
  ]);
  const account={id:'account-a',kind:'demo',profile:{mid:'self'},monitor:{lastSequence:1,storedMessages:1},designatedChats:1,status:'connected'};
  const chats=[{id:'chat-a',name:'聊天室 A',kind:'group',enabled:false},{id:'chat-b',name:'聊天室 B',kind:'group',enabled:false}];
  const jobs=[],errors=[];
  const context={
    state:{accounts:[account]},selectedAccount:account.id,selectedChat:'chat-a',chats,reading:false,sending:false,sendAttempt:null,
    archiveEpoch:0,readerChat:null,chatInfoOpen:false,seenMessages:new Set(),monitorAccount:account.id,
    action:job=>{const promise=Promise.resolve().then(job).catch(error=>{errors.push(error);});jobs.push(promise);return promise;},
    api:api??(async()=>({messages:[]})),renderChatMonitoring(){},flushDiscoveredChats(){},refresh:async()=>{},
    switchTab(){},archive:{open:async()=>{}},toast(){},
    prepareSendIntent:(previous,accountId,chatId,message,options)=>prepareSendIntent(previous,accountId,chatId,message,{...options,newKey:()=>`key-${jobs.length+1}`}),
    senderName:()=>'測試使用者',chatName:chat=>chat?.name??'未知聊天室',avatar:()=>'',escape:String,nice:String,coverage:()=>'',icon:()=>'',
    zone:'Asia/Taipei',when:String,short:String,window:{confirm:()=>true},
    $:selector=>{
      if(selector==='#send-form')return active?.form??null;
      if(selector==='#send-form textarea')return active?.textarea??null;
      if(selector==='#send-feedback')return active?.feedback??null;
      if(selector==='.message-list')return messageList;
      return nodes.get(selector)??{addEventListener(){},setAttribute(){},classList:{toggle(){}}};
    }
  };
  const install=(chatId,value,html=`<form id="send-form"><textarea></textarea></form>`)=>{
    context.selectedChat=chatId;active=formNode(value);reader._innerHTML=html;messageList={innerHTML:'',scrollTop:0,scrollHeight:0};nodes.set('.message-list',messageList);
  };
  vm.runInNewContext(source.slice(readerStart,readerEnd),context);
  return {context,reader,jobs,errors,active:()=>active,install,account,chats};
}

test('readMessages keeps the live draft during a delayed GET and blocks stale concurrent refreshes',async()=>{
  const pending=Promise.withResolvers();
  const f=readerFixture({api:async()=>pending.promise});
  const first=f.context.readMessages(),second=f.context.readMessages();
  f.active().textarea.value='使用者後來輸入';
  await second;
  pending.resolve({messages:[]});
  await first;
  assert.equal(f.active().textarea.value,'使用者後來輸入');
  assert.equal(f.context.reading,false);
});

test('a failed GET preserves the compose form and its draft',async()=>{
  const f=readerFixture({text:'不要丟失的草稿',api:async()=>{throw new Error('synthetic read failure');}});
  const form=f.active().form;
  await f.context.readMessages();
  assert.equal(f.active().form,form);
  assert.equal(f.active().textarea.value,'不要丟失的草稿');
  assert.match(f.reader.innerHTML,/send-form/);
});

test('a response for another chat cannot replace the current reader',async()=>{
  const pending=Promise.withResolvers(),f=readerFixture({api:async()=>pending.promise});
  const read=f.context.readMessages();
  f.install('chat-b','聊天室 B 草稿','目前是 B 聊天室');
  pending.resolve({messages:[{id:'stale',senderId:'other',text:'A 的舊訊息'}]});
  await read;
  assert.equal(f.reader.innerHTML,'目前是 B 聊天室');
  assert.equal(f.active().textarea.value,'聊天室 B 草稿');
});

test('a delayed POST clears only the unchanged draft for the same chat',async()=>{
  const samePost=Promise.withResolvers(),samePosts=[];
  const same=readerFixture({text:'訊息 A',api:async(path,options)=>{
    if(options?.method==='POST'){samePosts.push(JSON.parse(options.body));return samePost.promise;}
    return {messages:[]};
  }});
  await same.context.readMessages();
  same.active().form.listeners.submit({preventDefault(){},currentTarget:same.active().form});
  await tick();
  assert.equal(samePosts.length,1,'同聊天室送出已實際進入 POST');
  samePost.resolve({delivery:'sandbox_only'});
  await Promise.all(same.jobs);
  assert.equal(same.active().textarea.value,'','同聊天室只清空已送出的原文');

  const failedPost=Promise.withResolvers();
  const failed=readerFixture({text:'失敗後仍要保留',api:async(path,options)=>options?.method==='POST'?failedPost.promise:{messages:[]}});
  await failed.context.readMessages();
  failed.active().form.listeners.submit({preventDefault(){},currentTarget:failed.active().form});
  await tick();
  failedPost.reject(Object.assign(new Error('synthetic send failure'),{code:'delivery_unknown'}));
  await Promise.all(failed.jobs);
  assert.equal(failed.active().textarea.value,'失敗後仍要保留','POST 失敗不清除尚未重送的草稿');

  const post=Promise.withResolvers(),posts=[];
  const f=readerFixture({text:'訊息 A',api:async(path,options)=>{
    if(options?.method==='POST'){posts.push(JSON.parse(options.body));return post.promise;}
    return {messages:[]};
  }});
  await f.context.readMessages();
  const form=f.active().form;
  form.listeners.submit({preventDefault(){},currentTarget:form});
  await tick();
  assert.equal(posts.length,1,`送出 handler 已實際進入 POST: ${f.errors.map(error=>error.message).join(', ')}`);
  form.elements.text.value='訊息 B';
  form.listeners.submit({preventDefault(){},currentTarget:form});
  post.resolve({delivery:'sandbox_only'});
  await Promise.all(f.jobs);
  assert.equal(posts.length,1);
  assert.equal(f.active().textarea.value,'訊息 B');

  const otherPost=Promise.withResolvers();let otherPostStarted=false;
  const other=readerFixture({text:'訊息 A',api:async(path,options)=>{
    if(options?.method==='POST'){otherPostStarted=true;return otherPost.promise;}
    return {messages:[]};
  }});
  await other.context.readMessages();
  const otherForm=other.active().form;
  otherForm.listeners.submit({preventDefault(){},currentTarget:otherForm});
  await tick();
  assert.equal(otherPostStarted,true,'跨聊天室案例已進入 POST');
  other.context.selectedAccount='account-b';other.context.selectedChat='chat-b';otherForm.elements.text.value='另一個聊天室的草稿';
  other.context.sendAttempt={key:'new-chat-intent',accountId:'account-b',chatId:'chat-b',text:'另一個聊天室的草稿'};
  otherPost.resolve({delivery:'sandbox_only'});
  await Promise.all(other.jobs);
  assert.equal(otherForm.elements.text.value,'另一個聊天室的草稿');
  assert.equal(other.context.sendAttempt.key,'new-chat-intent','舊 POST 不覆蓋新聊天室的送出意圖');
});

test('a forced monitor refresh failure leaves the version retryable',async()=>{
  const failure=Promise.withResolvers(),success=Promise.withResolvers(),calls=[];
  const feed={innerHTML:'',classList:{toggle(){}},querySelectorAll(){return [];}};
  const account={id:'account-a',status:'connected',designatedChats:1,monitor:{lastSequence:1,storedMessages:0}};
  const context={
    state:{accounts:[account]},monitorAccount:account.id,monitorReading:false,
    monitorVersion:JSON.stringify(['account-a',1,0,1,'connected']),archiveEpoch:0,feedAccount:null,seenEvents:new Set(),
    api:async path=>{calls.push(path);if(calls.length<=2)return failure.promise;return success.promise;},
    $:selector=>selector==='#monitor-feed'?feed:{},senderName:()=>'',chatName:()=>'',avatar:()=>'',escape:String,icon:()=>'',nice:String,when:String,short:String
  };
  vm.runInNewContext(source.slice(monitorStart,monitorEnd),context);
  const failed=context.refreshMonitorFeed(true);
  failure.reject(new Error('synthetic monitor failure'));
  await failed;
  assert.equal(context.monitorVersion,'');
  const retry=context.refreshMonitorFeed();
  success.resolve({events:[]});
  await retry;
  assert.equal(calls.length,4);
  assert.equal(context.monitorVersion,JSON.stringify(['account-a',1,0,1,'connected']));
});

test('a full account refresh keeps the editor only for the same account and chat',async()=>{
  const start=source.indexOf('async function loadChats()'),end=source.indexOf('function renderAccountPane()',start);
  assert.ok(start>=0&&end>start);
  const original={draft:'待送草稿'};let reader=original;
  const context={state:{accounts:[{id:'a'},{id:'b'}]},selectedAccount:'a',selectedChat:'c',readerChat:'a\nc',
    observedDiscoveries:new Map(),api:async()=>[{id:'c'},{id:'other'}],
    $:selector=>selector==='#reader'?reader:null,readMessages:async()=>{},
    renderAccountPane(){reader={replaceWith(node){reader=node;}};}};
  vm.runInNewContext(source.slice(start,end),context);
  await context.loadChats();assert.equal(reader,original);
  context.selectedChat='other';await context.loadChats();assert.notEqual(reader,original);
  reader=original;context.selectedChat='c';context.selectedAccount='b';await context.loadChats();assert.notEqual(reader,original);
});
