import {randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {indexMessage} from './search.mjs';
import {MONITOR_STALE_AFTER_MS,refreshIntervalSeconds,retentionDays} from './monitor-policy.mjs';

function validateMessage(message){
  if(!message||typeof message.id!=='string'||!message.id||message.id.length>150||JSON.stringify(message).length>100000)fail(502,'invalid_message','Invalid incoming message.');
}
function captureValidated(store,vault,account,chat,message){
  if(!store.setting(`monitor:${account}`,false)||!store.chat(account,chat)?.enabled)return null;
  const eventId=randomUUID(),cipher=vault.seal(message,`message:${eventId}`);
  const inserted=store.db.prepare('INSERT OR IGNORE INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?)').run(eventId,account,chat,message.id,cipher,new Date().toISOString());
  if(!inserted.changes)return null;
  indexMessage(store,vault,Number(inserted.lastInsertRowid),message);
  return Number(inserted.lastInsertRowid);
}
// 對帳批次已持有交易時共用同一套加密、去重、tombstone 與索引流程，避免巢狀交易。
export function captureInTransaction(store,vault,account,chat,message){
  if(!store.db.isTransaction)fail(500,'transaction_required','Capture requires an active database transaction.');
  validateMessage(message);return captureValidated(store,vault,account,chat,message);
}
export function capture(store,vault,account,chat,message){
  validateMessage(message);return store.transaction(()=>captureValidated(store,vault,account,chat,message));
}
export function cachedNames(store,vault,account){
  const cipher=store.secret(account,'bridge.aliases.v1');
  try{return new Map((cipher?vault.unseal(cipher,`${account}:bridge.aliases.v1`):[]).slice(0,1000).filter(([,entry])=>entry.expires>Date.now()&&entry.name));}catch{return new Map();}
}
export function enrich(message,kind,names){
  const entry=names.get(`${kind==='openchat'?'square':'talk'}:${message.senderId}`);
  if(entry){message.senderName=entry.name;message.senderNameSource=entry.source;if(entry.profileName)message.senderProfileName=entry.profileName;}
  message.senderNameStatus=message.senderName?.trim()?'resolved':message.senderId?'unavailable':'system';return message;
}
export function inboxMessages(store,vault,account,chat,limit){
  const names=cachedNames(store,vault,account),kind=store.chat(account,chat)?.kind;
  return store.db.prepare('SELECT event_id,cipher FROM messages WHERE account_id=? AND chat_id=? ORDER BY seq DESC LIMIT ?').all(account,chat,limit).reverse().map(row=>enrich(vault.unseal(row.cipher,`message:${row.event_id}`),kind,names));
}
export function monitorStatus(store,account,streams={},connectionStatus='connected',chatIds){
  const enabled=store.setting(`monitor:${account}`,false),retention=retentionDays(store,account)||null,now=Date.now(),intervalSeconds=refreshIntervalSeconds(store),staleAfterMs=intervalSeconds*1000+MONITOR_STALE_AFTER_MS;
  const demo=store.account(account)?.kind==='demo',chats=store.chats(account).filter(c=>c.enabled&&(!chatIds||chatIds.includes(c.id)));
  // Include every designated stream, even before its first event, so one active
  // room cannot hide another room that never started or stopped responding.
  const channels=demo?['demo']:[...new Set(chats.map(c=>c.kind==='openchat'?c.id:'talk'))];
  const gapAt=store.setting(`talkGap:${account}`,null);
  streams=Object.fromEntries(channels.map(channel=>{
    const stream=streams[channel]??{channel,status:'waiting'},lastSuccessAt=stream.lastSuccessAt??null;
    const age=lastSuccessAt?now-Date.parse(lastSuccessAt):null;
    const overdue=stream.status==='polling'&&stream.pollDeadlineAt&&now>=Date.parse(stream.pollDeadlineAt);
    const health=!enabled?'off':connectionStatus!=='connected'?'disconnected':demo?'sandbox':stream.status==='retrying'||stream.error?'retrying':age===null||!Number.isFinite(age)||age<0||!['running','polling','initializing'].includes(stream.status)?'waiting':age>staleAfterMs||overdue?'stale':stream.ready===false||stream.status==='initializing'?'initializing':gapAt&&channel==='talk'?'gap':'healthy';
    return [channel,{...stream,channel,lastAttemptAt:stream.lastAttemptAt??null,lastSuccessAt,health,...(gapAt&&channel==='talk'?{gapAt}:{})}];
  }));
  const values=Object.values(streams);
  const health=!enabled?'off':connectionStatus!=='connected'?'disconnected':demo?'sandbox':!values.length?'no_chats':
    ['retrying','stale','waiting','initializing','gap'].find(status=>values.some(s=>s.health===status))??'healthy';
  // Counts come from a covering index; the latest time is the capture time of the newest
  // sequence (one row lookup), never a read of every archived row.
  const scope=chatIds===undefined?'':chatIds.length?`AND chat_id IN (${chatIds.map(()=>'?').join(',')})`:'AND 0',scopeArgs=[account,...(chatIds??[])];
  const counts=store.db.prepare(`SELECT t.n AS storedMessages,t.s AS lastSequence,(SELECT at FROM messages WHERE seq=t.s) AS lastMessage FROM (SELECT COUNT(*) AS n,COALESCE(MAX(seq),0) AS s FROM messages WHERE account_id=? ${scope}) t`).get(...scopeArgs);
  // Per chat: one index seek for MAX(seq), then one row lookup for its capture time.
  const last=store.db.prepare('SELECT (SELECT at FROM messages WHERE seq=(SELECT MAX(seq) FROM messages WHERE account_id=? AND chat_id=?)) AS at');
  const coverage=store.setting(`monitorRoomsSince:${account}`,{});
  const rooms=chats.map(c=>{const since=coverage&&typeof coverage==='object'&&!Array.isArray(coverage)?coverage[c.id]:null;return {chatId:c.id,lastCapturedAt:last.get(account,c.id).at??null,coverageSince:enabled&&typeof since==='string'&&Number.isFinite(Date.parse(since))?since:null};});
  // 僅掃描部分索引中的 1；NULL 代表尚未完成舊資料校正，不能當成可讀或不可讀。
  const unreadable=store.db.prepare(`SELECT COUNT(*) AS n FROM messages WHERE account_id=? AND unreadable=1 ${scope}`).get(...scopeArgs).n;
  return {enabled,status:!enabled?'off':connectionStatus!=='connected'?'disconnected':values.some(v=>v.health==='retrying')?'retrying':values.some(v=>['running','polling'].includes(v.status))?'running':'waiting',health,coverageSince:enabled?store.setting(`monitorSince:${account}`,null)||null:null,checkedAt:new Date(now).toISOString(),intervalSeconds,staleAfterMs,streams,rooms,...counts,unreadableMessages:unreadable,retention,retentionPolicy:retention?'days_since_archived':'until_account_removed',searchable:true};
}
