import {randomBytes} from 'node:crypto';
import {instantMillis} from '../public/search-time.js';
import {fail} from './errors.mjs';
import {validTalkRecovery} from './talk-latency.mjs';

const TTL_MS=600000,TARGETS=new Set([5,30,75,95,105]);
const sampleFields=['sequence','pollStartedAt','receivedAt','decryptStartedAt','decryptMs','ipcMs','storeMs','storedAt','checkpointMs','ackedAt'];
// 驗收代碼只存在目前程序記憶體；服務重啟不承接舊代碼或舊 ACK。
const sessions=new WeakMap();
const safe=n=>Number.isSafeInteger(n)&&n>=0,positive=n=>Number.isSafeInteger(n)&&n>0;
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const iso=ms=>new Date(ms).toISOString();

function validateInput(input){
  if(!plain(input)||typeof input.action!=='string')fail(400,'invalid_input','Invalid Talk acceptance request.');
  const keys=Object.keys(input).sort();
  if(input.action==='cancel'&&keys.join(',')==='action,trialId'&&typeof input.trialId==='string'&&/^[A-Za-z0-9_-]{16}$/.test(input.trialId))return input;
  if(input.action==='status'||input.action==='cancel'){
    if(keys.length!==1||keys[0]!=='action')fail(400,'invalid_input','Invalid Talk acceptance request.');
    return input;
  }
  if(input.action!=='start'||keys.join(',')!=='action,burst,confirmed,targetSeconds'||input.confirmed!==true||
    typeof input.burst!=='boolean'||!TARGETS.has(input.targetSeconds))fail(400,'invalid_input','Invalid Talk acceptance request.');
  return input;
}

function mapFor(hub){
  let map=sessions.get(hub);if(!map){map=new Map();sessions.set(hub,map);}return map;
}

function base(hub,id,chatId){
  if(typeof id!=='string'||!id||id.length>150||typeof chatId!=='string'||!chatId||chatId.length>150)
    fail(400,'invalid_input','Invalid Talk acceptance request.');
  const account=hub.record?.(id)??hub.store?.account(id);
  if(!account)fail(404,'account_not_found','Account not found.');
  const chat=hub.store?.chat(id,chatId);
  if(!chat)fail(404,'chat_not_found','Refresh the chat list and try again.');
  return {account,chat};
}

function clearTimer(session){if(session.timer!==null){clearTimeout(session.timer);session.timer=null;}}

function release(session,state){
  clearTimer(session);session.state=state;session.codes=[];session.seen?.clear();session.seen=null;
  session.results=[];session.duplicates=0;session.inOrder=true;session.pollStartedAt=null;
  session.hub=null;session.runtime=null;session.driver=null;session.mid=null;
}

function complete(session){
  session.state='complete';session.codes=[];session.seen.clear();session.seen=null;
}

function streamReady(account,runtime){
  if(account.kind==='demo')return true;
  const stream=runtime.monitorStreams?.talk;
  return account.kind==='line'&&stream?.ready===true&&['running','polling'].includes(stream.status);
}

function binding(hub,id,chatId){
  const {account,chat}=base(hub,id,chatId),runtime=hub.runtime?.get(id),store=hub.store;
  if(!chat.enabled||!['direct','group'].includes(chat.kind)||!['line','demo'].includes(account.kind))
    fail(403,'scope_denied','Talk acceptance requires a designated Talk chat.');
  if(store.setting(`monitor:${id}`,false)!==true)fail(409,'talk_acceptance_unavailable','Talk monitoring is not active.');
  if(hub.stopping||runtime?.status!=='connected'||runtime.driver?.ready!==true)
    fail(409,'account_disconnected','This account is not connected.');
  const mid=runtime.profile?.mid,revision=runtime.monitorRevision,scope=store.setting(`chatScopeRevision:${id}`,0);
  if(typeof mid!=='string'||!mid||mid.length>150||!safe(revision)||store.setting(`monitorRevision:${id}`,0)!==revision||!safe(scope)||!streamReady(account,runtime))
    fail(409,'talk_acceptance_unavailable','The current Talk receiver is not ready.');
  const baseline=Number(store.db.prepare('SELECT COALESCE(MAX(seq),0) AS sequence FROM messages WHERE account_id=? AND chat_id=?').get(id,chatId).sequence);
  return {accountKind:account.kind,runtime,driver:runtime.driver,mid,revision,scope,baseline};
}

function stillBound(session){
  const {hub,id,chatId}=session,store=hub.store,account=store.account(id),chat=store.chat(id,chatId),runtime=hub.runtime?.get(id);
  return !hub.stopping&&account?.kind===session.accountKind&&chat?.enabled===1&&['direct','group'].includes(chat.kind)&&
    store.setting(`monitor:${id}`,false)===true&&store.setting(`monitorRevision:${id}`,0)===session.revision&&
    store.setting(`chatScopeRevision:${id}`,0)===session.scope&&runtime===session.runtime&&runtime?.status==='connected'&&
    runtime.driver===session.driver&&runtime.driver?.ready===true&&runtime.profile?.mid===session.mid&&
    runtime.monitorRevision===session.revision&&streamReady(account,runtime);
}

function refresh(session){
  if(!['waiting','complete'].includes(session.state))return;
  // 到期採單調時鐘，避免系統時間回撥延長授權窗口。
  if(performance.now()>=session.deadline){release(session,'expired');return;}
  if(!stillBound(session))release(session,'invalidated');
}

function currentPoll(session){
  // talkPoll 只提供操作提示；結果一律採已完成 checkpoint 的 sample 時間。
  const poll=session.runtime?.talkPoll;
  if(!poll?.clean||poll.revision!==session.revision||poll.mid!==session.mid||poll.scope!==session.scope)return session.pollStartedAt;
  const started=instantMillis(poll.startedAt);return started===null?session.pollStartedAt:started;
}

function output(session){
  refresh(session);
  const waiting=session.state==='waiting',poll=waiting?currentPoll(session):session.pollStartedAt;
  return {state:session.state,...(waiting?{trialId:session.trialId}:{}),targetSeconds:session.targetSeconds,burst:session.burst,codes:waiting?[...session.codes]:[],expiresAt:session.expiresAt,
    pollStartedAt:poll===null?null:iso(poll),serverNow:iso(Date.now()),results:session.results.map(row=>({...row})),duplicates:session.duplicates,inOrder:session.inOrder};
}

function inactive(){
  return {state:'inactive',targetSeconds:null,burst:false,codes:[],expiresAt:null,pollStartedAt:null,serverNow:iso(Date.now()),results:[],duplicates:0,inOrder:true};
}

function makeCodes(count){
  const result=[];while(result.length<count){const code='LB-'+randomBytes(9).toString('base64url');if(!result.includes(code))result.push(code);}return result;
}

export function talkAcceptance(hub,id,chatId,input){
  validateInput(input);base(hub,id,chatId);
  const map=mapFor(hub),existing=map.get(id);
  if(input.action==='cancel'){
    if(existing?.chatId===chatId&&(!input.trialId||existing.trialId===input.trialId)){release(existing,'inactive');map.delete(id);}
    return inactive();
  }
  if(input.action==='status')return existing?.chatId===chatId?output(existing):inactive();
  const bound=binding(hub,id,chatId),now=Date.now(),generated=makeCodes(input.burst?3:1),session={hub,id,chatId,...bound,state:'waiting',trialId:randomBytes(12).toString('base64url'),
    targetSeconds:input.targetSeconds,burst:input.burst,codes:generated,expiresAt:iso(now+TTL_MS),deadline:performance.now()+TTL_MS,
    startedAt:now,pollStartedAt:null,results:[],duplicates:0,inOrder:true,seen:new Set(),timer:null};
  session.pollStartedAt=currentPoll(session);
  if(existing)release(existing,'inactive');
  map.set(id,session);session.timer=setTimeout(()=>release(session,'expired'),TTL_MS);session.timer.unref?.();return output(session);
}

function validSample(row,session){
  const hasRecovery=plain(row)&&Object.hasOwn(row,'recovery'),keys=hasRecovery?[...sampleFields,'recovery']:sampleFields;
  if(!plain(row)||Object.keys(row).sort().join(',')!==[...keys].sort().join(',')||!positive(row.sequence)||row.sequence<=session.baseline||
    !sampleFields.slice(1).every(key=>safe(row[key])))return false;
  return row.pollStartedAt<=row.receivedAt&&row.receivedAt<=row.decryptStartedAt&&row.decryptStartedAt<=row.storedAt&&
    row.storedAt<=row.ackedAt&&row.storedAt>=session.startedAt&&row.ackedAt>=session.startedAt&&row.ackedAt<=Date.now()+3000&&
    row.decryptMs+row.ipcMs+row.storeMs+row.checkpointMs<=row.ackedAt-row.decryptStartedAt+1000;
}

function inspect(session,row,lookup){
  if(!validSample(row,session)||session.seen.has(row.sequence))return;
  const archived=lookup.get(row.sequence,session.id,session.chatId);
  if(!archived||archived.unreadable!==0)return;
  const archiveAt=instantMillis(archived.at);
  if(archiveAt===null||archiveAt>row.storedAt)return;
  if(Object.hasOwn(row,'recovery')&&!validTalkRecovery(row.recovery,row.pollStartedAt,archived.message_time))return;
  session.seen.add(row.sequence);
  let message;try{message=session.hub.vault.unseal(archived.cipher,`message:${archived.event_id}`);}catch{return;}
  if(!plain(message)||typeof message.senderId!=='string'||!message.senderId||message.senderId.length>150||message.senderId===session.mid||
    typeof message.text!=='string'||message.text.length>200||typeof message.unavailableReason==='string')return;
  const messageAt=instantMillis(message.timestamp);
  if(messageAt===null||archived.message_time!==messageAt||messageAt<session.startedAt||messageAt>row.receivedAt+3000)return;
  const index=session.codes.indexOf(message.text);
  if(index<0)return;
  if(session.results.some(result=>result.index===index+1)){session.duplicates++;return;}
  const offsetMs=messageAt-row.pollStartedAt,expected=session.results.length+1;
  session.results.push({index:index+1,offsetMs,lagMs:archiveAt-messageAt,withinTarget:Math.abs(offsetMs-session.targetSeconds*1000)<=3000});
  if(index+1!==expected)session.inOrder=false;
  session.pollStartedAt=row.pollStartedAt;
  if(session.results.length===session.codes.length)complete(session);
}

export function observeAcceptance(hub,id,rows){
  const session=sessions.get(hub)?.get(id);
  if(!session)return undefined;
  refresh(session);if(session.state!=='waiting')return output(session);
  if(!Array.isArray(rows)||rows.length>100)return output(session);
  try{
    // 先用帳號、房間與新序號限縮，再解封單筆比對；正文不會寫入驗收狀態或回應。
    const lookup=hub.store.db.prepare(`SELECT event_id,cipher,at,message_time,unreadable FROM messages
      WHERE seq=? AND account_id=? AND chat_id=?`);
    for(const row of rows){inspect(session,row,lookup);if(session.state!=='waiting')break;}
  }catch{release(session,'invalidated');}
  return output(session);
}
