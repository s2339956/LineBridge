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

function state(hub,id,chatId,changed=false,method='recentTalk'){
  const {store}=hub,account=store.account(id),chat=store.chat(id,chatId),runtime=hub.runtime?.get(id);
  const coverage=store.setting(`monitorRoomsSince:${id}`,null),coverageSince=coverage&&typeof coverage==='object'&&!Array.isArray(coverage)?coverage[chatId]:null;
  const coverageTime=typeof coverageSince==='string'?Date.parse(coverageSince):NaN;
  const monitorRevision=store.setting(`monitorRevision:${id}`,0),scopeRevision=store.setting(`chatScopeRevision:${id}`,0);
  const storedRetention=store.setting(`archiveRetentionDays:${id}`,0),driver=runtime?.driver,mid=runtime?.profile?.mid;
  if(hub.stopping||!account||!['line','demo'].includes(account.kind)||!chat||chat.enabled!==1||!['direct','group'].includes(chat.kind)||
    store.setting(`monitor:${id}`,false)!==true||!Number.isFinite(coverageTime)||new Date(coverageTime).toISOString()!==coverageSince||coverageTime>Date.now()||
    !Number.isSafeInteger(monitorRevision)||monitorRevision<0||!Number.isSafeInteger(scopeRevision)||scopeRevision<0||
    !Number.isInteger(storedRetention)||storedRetention<0||storedRetention>MAX_RETENTION_DAYS||runtime?.status!=='connected'||
    !driver?.ready||typeof driver[method]!=='function'||runtime.monitorRevision!==monitorRevision||typeof mid!=='string'||!mid||mid.length>150)unavailable(changed);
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

function inspectInput(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype)fail(400,'invalid_input','Invalid Talk reconciliation request.');
  const keys=Object.keys(value).sort();
  if(value.action==='inspect'&&value.confirmed===true&&(keys.join(',')==='action,confirmed'||keys.join(',')==='action,confirmed,limit')&&
    (value.limit===undefined||Number.isInteger(value.limit)&&value.limit>=1&&value.limit<=100))return {limit:value.limit??100};
  fail(400,'invalid_input','Invalid Talk reconciliation request.');
}

function inspectOptions(value){
  if(value===undefined)return {automatic:false,active:null};
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype||
    Object.keys(value).sort().join(',')!=='active,automatic'||value.automatic!==true||typeof value.active!=='function')
    fail(400,'invalid_input','Invalid Talk reconciliation request.');
  return value;
}

function active(options){try{return options.automatic!==true||options.active()===true;}catch{return false;}}
function strictTime(value){
  if(typeof value!=='string')return null;
  const ms=Date.parse(value);return Number.isFinite(ms)&&new Date(ms).toISOString()===value?ms:null;
}
function inspectPage(messages,limit){
  if(!Array.isArray(messages)||messages.length>limit)failed();
  for(const message of messages){
    if(!message||Object.getPrototypeOf(message)!==Object.prototype)failed();
    const keys=Object.keys(message).sort().join(',');
    if(!['id,timestamp','encrypted,id,timestamp'].includes(keys)||typeof message.id!=='string'||!message.id||message.id.length>150||
      message.timestamp!==null&&strictTime(message.timestamp)===null||Object.hasOwn(message,'encrypted')&&typeof message.encrypted!=='boolean')failed();
  }
  return messages;
}
function percentile(values,rank){return values.length?values[Math.ceil(values.length*rank)-1]:null;}
function median(values){
  if(!values.length)return null;
  const middle=Math.floor(values.length/2);return values.length%2?values[middle]:(values[middle-1]+values[middle])/2;
}
function inspectAnalysis(store,id,chatId,messages,limit,policy,now){
  const unique=new Map();let duplicates=0;
  for(const message of messages){if(unique.has(message.id))duplicates++;else unique.set(message.id,message);}
  const find=store.db.prepare('SELECT at,message_time FROM messages WHERE account_id=? AND chat_id=? AND message_id=?');
  const tombstone=store.db.prepare('SELECT 1 AS found FROM archive_tombstones WHERE account_id=? AND chat_id=? AND message_id=?');
  const coverage=Date.parse(policy.coverageSince),cutoff=policy.cutoff?Date.parse(policy.cutoff):null,times=[],delays=[];
  let matched=0,matchedInRange=0,missing=0,beforeStart=0,deleted=0,expired=0,invalidTime=0,eligibleBackfill=0,blockedBackfill=0,negative=0;
  for(const [messageId,message] of unique){
    const time=strictTime(message.timestamp),valid=time!==null&&time<=now;
    if(valid)times.push(time);else invalidTime++;
    const before=valid&&time<coverage,isExpired=valid&&cutoff!==null&&time<cutoff,isDeleted=!!tombstone.get(id,chatId,messageId),local=find.get(id,chatId,messageId);
    if(before)beforeStart++;if(isExpired)expired++;if(isDeleted)deleted++;
    if(local){
      matched++;
      const archived=strictTime(local.at);
      if(valid&&archived!==null){const delay=archived-time;if(delay<0)negative++;else delays.push(delay);}
    }else{
      missing++;
      if(valid&&!before&&!isExpired&&!isDeleted)eligibleBackfill++;else blockedBackfill++;
    }
  }
  times.sort((a,b)=>a-b);delays.sort((a,b)=>a-b);
  let localTotal=null,localOnly=null,localDuplicates=0;
  if(times.length){
    for(const messageId of unique.keys()){
      const local=find.get(id,chatId,messageId);
      if(local&&Number.isSafeInteger(local.message_time)&&local.message_time>=times[0]&&local.message_time<=times.at(-1))matchedInRange++;
    }
    const counts=store.db.prepare(`SELECT COUNT(*) AS total,COUNT(DISTINCT message_id) AS unique_ids FROM messages
      WHERE account_id=? AND chat_id=? AND message_time>=? AND message_time<=?`).get(id,chatId,times[0],times.at(-1));
    localTotal=counts.total;localDuplicates=counts.total-counts.unique_ids;localOnly=counts.unique_ids-matchedInRange;
  }
  return {action:'inspect',partial:true,limit,upstreamTotal:messages.length,uniqueUpstream:unique.size,localTotal,matched,missing,localOnly,
    duplicates,localDuplicates,beforeStart,deleted,expired,invalidTime,eligibleBackfill,blockedBackfill,
    from:times.length?new Date(times[0]).toISOString():null,to:times.length?new Date(times.at(-1)).toISOString():null,checkedAt:new Date(now).toISOString(),
    latency:{count:delays.length,minMs:delays[0]??null,medianMs:median(delays),p95Ms:percentile(delays,.95),maxMs:delays.at(-1)??null,negative,
      over5s:delays.filter(value=>value>5000).length,over30s:delays.filter(value=>value>30000).length,over75s:delays.filter(value=>value>75000).length}};
}

async function inspect(hub,id,chatId,limit,options){
  const before=state(hub,id,chatId,false,'recentTalkIds');
  if(!active(options))unavailable(true);
  let messages;try{messages=inspectPage(await before.driver.recentTalkIds(before.chat,limit),limit);}catch{failed();}
  if(!active(options))unavailable(true);
  let current,result;
  hub.store.withoutWaiting(()=>{
    hub.store.db.exec('BEGIN');
    try{
      current=state(hub,id,chatId,true,'recentTalkIds');if(!sameBinding(current,binding(before)))unavailable(true);
      result=inspectAnalysis(hub.store,id,chatId,messages,limit,current,Date.now());
    }finally{hub.store.db.exec('ROLLBACK');}
  });
  return result;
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

export async function inspectTalk(hub,actor,id,chatId,value,automatic){
  if(!actor||Object.hasOwn(actor,'admin')!==true||actor.admin!==true)fail(403,'scope_denied','Only the local administrator may inspect Talk history.');
  if(typeof id!=='string'||!id||id.length>150||typeof chatId!=='string'||!chatId||chatId.length>150)fail(400,'invalid_input','Invalid Talk reconciliation request.');
  const {limit}=inspectInput(value),options=inspectOptions(automatic);
  try{return await hub.serialized(id,()=>inspect(hub,id,chatId,limit,options));}
  catch(error){if(error instanceof HubError&&fixed.has(error.code))throw error;failed();}
}
