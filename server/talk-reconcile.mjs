import {createHash,randomBytes,timingSafeEqual} from 'node:crypto';
import {fail,HubError} from './errors.mjs';
import {captureInTransaction} from './inbox.mjs';
import {MAX_RETENTION_DAYS,retentionCutoff} from './monitor-policy.mjs';

const TTL_MS=120000,MAX_PREVIEWS=32,previews=new WeakMap(),identities=new WeakMap();
const fixed=new Set(['invalid_input','scope_denied','talk_reconcile_unavailable','talk_reconcile_changed','talk_reconcile_failed']);
const monotonic=()=>Number(process.hrtime.bigint()/1000000n);
const unavailable=changed=>fail(409,changed?'talk_reconcile_changed':'talk_reconcile_unavailable',changed?'The Talk reconciliation preview changed. Start a new preview.':'Talk reconciliation is unavailable for this chat.');
const failed=()=>fail(502,'talk_reconcile_failed','Talk reconciliation could not be completed. Nothing was retried.');

function input(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype)fail(400,'invalid_input','Invalid Talk reconciliation request.');
  const keys=Object.keys(value).sort();
  if(value.action==='preview'&&(keys.join(',')==='action'||keys.join(',')==='action,limit')&&(value.limit===undefined||Number.isInteger(value.limit)&&value.limit>=1&&value.limit<=100))return {action:'preview',limit:value.limit??100};
  if(value.action==='apply'&&keys.length===3&&keys.join(',')==='action,confirmed,previewId'&&value.confirmed===true&&typeof value.previewId==='string'&&value.previewId.length>=20&&value.previewId.length<=200)return value;
  fail(400,'invalid_input','Invalid Talk reconciliation request.');
}

function state(hub,id,chatId,changed=false){
  const {store}=hub,account=store.account(id),chat=store.chat(id,chatId),runtime=hub.runtime?.get(id);
  const coverage=store.setting(`monitorRoomsSince:${id}`,null),coverageSince=coverage&&typeof coverage==='object'&&!Array.isArray(coverage)?coverage[chatId]:null;
  const coverageTime=typeof coverageSince==='string'?Date.parse(coverageSince):NaN;
  const monitorRevision=store.setting(`monitorRevision:${id}`,0),scopeRevision=store.setting(`chatScopeRevision:${id}`,0);
  const storedRetention=store.setting(`archiveRetentionDays:${id}`,0),driver=runtime?.driver,mid=runtime?.profile?.mid;
  if(hub.stopping||!account||!['line','demo'].includes(account.kind)||!chat||chat.enabled!==1||!['direct','group'].includes(chat.kind)||
    store.setting(`monitor:${id}`,false)!==true||!Number.isFinite(coverageTime)||new Date(coverageTime).toISOString()!==coverageSince||coverageTime>Date.now()||
    !Number.isSafeInteger(monitorRevision)||monitorRevision<0||!Number.isSafeInteger(scopeRevision)||scopeRevision<0||
    !Number.isInteger(storedRetention)||storedRetention<0||storedRetention>MAX_RETENTION_DAYS||runtime?.status!=='connected'||
    !driver?.ready||typeof driver.recentTalk!=='function'||runtime.monitorRevision!==monitorRevision||typeof mid!=='string'||!mid||mid.length>150)unavailable(changed);
  const retention=storedRetention,cutoff=retentionCutoff(retention);
  if(retention>0&&!cutoff)unavailable(changed);
  // 保留天數可能先縮短再改回；舊預覽仍須失效。
  return {account,chat,runtime,driver,mid,monitorRevision,scopeRevision,coverageSince,retention,cutoff,
    retentionRevision:hub.retentionChanges?.get(id)??0,
    since:cutoff&&Date.parse(cutoff)>coverageTime?cutoff:new Date(coverageTime).toISOString()};
}

function identity(value){let id=identities.get(value);if(!id){id=randomBytes(16).toString('base64url');identities.set(value,id);}return id;}
function binding(value){return {runtime:identity(value.runtime),driver:identity(value.driver),mid:value.mid,monitorRevision:value.monitorRevision,scopeRevision:value.scopeRevision,
  coverageSince:value.coverageSince,retention:value.retention,retentionRevision:value.retentionRevision,accountKind:value.account.kind,chatKind:value.chat.kind};}
function sameBinding(current,saved){
  return identity(current.runtime)===saved.runtime&&identity(current.driver)===saved.driver&&current.mid===saved.mid&&current.monitorRevision===saved.monitorRevision&&
    current.scopeRevision===saved.scopeRevision&&current.coverageSince===saved.coverageSince&&current.retention===saved.retention&&current.retentionRevision===saved.retentionRevision&&
    current.account.kind===saved.accountKind&&current.chat.kind===saved.chatKind;
}

function canonical(value,seen=new WeakSet()){
  if(value===null)return 'null';
  if(typeof value==='string'||typeof value==='boolean')return JSON.stringify(value);
  if(typeof value==='number')return Number.isFinite(value)?JSON.stringify(value):undefined;
  if(typeof value!=='object')return undefined;
  if(seen.has(value))return undefined;seen.add(value);
  let result;
  if(Array.isArray(value)){
    const items=[];for(const item of value){const encoded=canonical(item,seen);items.push(encoded??'null');}result=`[${items.join(',')}]`;
  }else if(Object.getPrototypeOf(value)===Object.prototype){
    const fields=[];for(const key of Object.keys(value).sort()){const encoded=canonical(value[key],seen);if(encoded!==undefined)fields.push(`${JSON.stringify(key)}:${encoded}`);}result=`{${fields.join(',')}}`;
  }
  seen.delete(value);return result;
}

function analysis(store,id,chatId,messages,policy,now=Date.now()){
  const excluded={duplicate:0,deleted:0,beforeStart:0,expired:0,unreadable:0,invalidTime:0},seen=new Set(),categories=[],serialized=[],candidates=[];
  const existing=store.db.prepare('SELECT 1 AS found FROM messages WHERE account_id=? AND chat_id=? AND message_id=?');
  const deleted=store.db.prepare('SELECT 1 AS found FROM archive_tombstones WHERE account_id=? AND chat_id=? AND message_id=?');
  let matched=0;
  for(const message of messages){
    let encoded;try{encoded=canonical(message);}catch{}
    serialized.push(encoded);
    const messageId=message?.id,validShape=message&&Object.getPrototypeOf(message)===Object.prototype&&typeof messageId==='string'&&messageId.length>0&&messageId.length<=150&&
      typeof message.senderId==='string'&&message.senderId.length>0&&message.senderId.length<=150&&typeof message.text==='string'&&typeof message.contentType==='string'&&encoded!==undefined&&encoded.length<=100000;
    if(!validShape){excluded.unreadable++;categories.push(['','unreadable']);continue;}
    if(seen.has(messageId)){excluded.duplicate++;categories.push([messageId,'duplicate']);continue;}seen.add(messageId);
    const time=typeof message.timestamp==='string'?Date.parse(message.timestamp):NaN;
    if(!Number.isFinite(time)||new Date(time).toISOString()!==message.timestamp||time>now){excluded.invalidTime++;categories.push([messageId,'invalidTime']);continue;}
    if(typeof message.unavailableReason==='string'){excluded.unreadable++;categories.push([messageId,'unreadable']);continue;}
    if(time<Date.parse(policy.coverageSince)){excluded.beforeStart++;categories.push([messageId,'beforeStart']);continue;}
    if(policy.cutoff&&time<Date.parse(policy.cutoff)){excluded.expired++;categories.push([messageId,'expired']);continue;}
    if(deleted.get(id,chatId,messageId)){excluded.deleted++;categories.push([messageId,'deleted']);continue;}
    if(existing.get(id,chatId,messageId)){matched++;categories.push([messageId,'matched']);continue;}
    candidates.push(message);categories.push([messageId,'missing']);
  }
  const fingerprint=createHash('sha256').update(JSON.stringify([serialized,categories])).digest();
  return {checked:messages.length,matched,missing:candidates.length,excluded,candidates,fingerprint};
}

async function recent(current,limit){
  let messages;try{messages=await current.driver.recentTalk(current.chat,limit);}catch{failed();}
  if(!Array.isArray(messages)||messages.length>limit)failed();return messages;
}
function result(action,limit,checked,policy,inserted=0){
  return {action,limit,checked:checked.checked,matched:checked.matched,missing:checked.missing,excluded:checked.excluded,since:policy.since,partial:true,inserted};
}
function bucket(hub){let map=previews.get(hub);if(!map){map=new Map();previews.set(hub,map);}return map;}
function remember(hub,record){
  const map=bucket(hub),now=monotonic();for(const [key,value] of map)if(value.deadline<=now)map.delete(key);
  while(map.size>=MAX_PREVIEWS)map.delete(map.keys().next().value);
  const id=randomBytes(32).toString('base64url');map.set(id,record);return id;
}
function consume(hub,id){const map=bucket(hub),record=map.get(id);map.delete(id);return record;}

async function preview(hub,actor,id,chatId,limit){
  const before=state(hub,id,chatId),messages=await recent(before,limit);
  let current,checked;
  hub.store.transaction(()=>{
    current=state(hub,id,chatId);if(!sameBinding(current,binding(before)))unavailable(false);
    checked=analysis(hub.store,id,chatId,messages,current);
    hub.store.audit(actor.id,'talk.reconcile-preview',id,chatId,'ok',{checked:checked.checked,missing:checked.missing});
  });
  const response=result('preview',limit,checked,current);
  if(!checked.missing)return response;
  const wall=Date.now(),deadline=monotonic()+TTL_MS,previewId=remember(hub,{id,chatId,limit,deadline,fingerprint:checked.fingerprint,binding:binding(current)});
  return {...response,previewId,expiresAt:new Date(wall+TTL_MS).toISOString()};
}

async function apply(hub,actor,id,chatId,record){
  if(!record||record.id!==id||record.chatId!==chatId||record.deadline<=monotonic())unavailable(true);
  const before=state(hub,id,chatId,true);if(!sameBinding(before,record.binding))unavailable(true);
  const messages=await recent(before,record.limit);
  let current,checked,inserted=0;
  hub.store.transaction(()=>{
    if(record.deadline<=monotonic())unavailable(true);
    current=state(hub,id,chatId,true);if(!sameBinding(current,record.binding))unavailable(true);
    checked=analysis(hub.store,id,chatId,messages,current);
    if(checked.fingerprint.length!==record.fingerprint.length||!timingSafeEqual(checked.fingerprint,record.fingerprint))unavailable(true);
    for(const message of checked.candidates){if(!captureInTransaction(hub.store,hub.vault,id,chatId,message))unavailable(true);inserted++;}
    hub.store.audit(actor.id,'talk.reconcile-apply',id,chatId,'ok',{inserted});
  });
  return result('apply',record.limit,checked,current,inserted);
}

export async function reconcileTalk(hub,actor,id,chatId,value){
  if(!actor||Object.hasOwn(actor,'admin')!==true||actor.admin!==true)fail(403,'scope_denied','Only the local administrator may reconcile Talk history.');
  if(typeof id!=='string'||!id||id.length>150||typeof chatId!=='string'||!chatId||chatId.length>150)fail(400,'invalid_input','Invalid Talk reconciliation request.');
  const request=input(value),record=request.action==='apply'?consume(hub,request.previewId):null;
  try{return await hub.serialized(id,()=>request.action==='preview'?preview(hub,actor,id,chatId,request.limit):apply(hub,actor,id,chatId,record));}
  catch(error){if(error instanceof HubError&&fixed.has(error.code))throw error;failed();}
}
