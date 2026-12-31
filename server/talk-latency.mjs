import {instantMillis} from '../public/search-time.js';
import {fail,HubError} from './errors.mjs';

const DAY=86400000,RETENTION=30*DAY;
const fields=['pollStartedAt','receivedAt','decryptStartedAt','decryptMs','ipcMs','storeMs','storedAt','checkpointMs','ackedAt'];
const recoveryFields=['previousPollStartedAt','previousPollEndedAt','previousPollOutcome','revisionAdvancedAt','retryWaitMs','recoveryReason'];
const pollOutcomes=new Set(['success','idle','failed','interrupted']);
const recoveryReasons=new Set(['normal','retry','http_410_ahead','progress_ahead','send_ahead']);
const positive=n=>Number.isSafeInteger(n)&&n>0;
const safe=n=>Number.isSafeInteger(n)&&n>=0;
const epoch=n=>safe(n)&&n<=8640000000000000;
const identifier=id=>typeof id==='string'&&id.length>0&&id.length<=150;
const iso=ms=>Number.isSafeInteger(ms)&&Math.abs(ms)<=8640000000000000?new Date(ms).toISOString():null;
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;

function expire(db,now){
  db.prepare('DELETE FROM talk_latency WHERE sequence IN (SELECT sequence FROM talk_latency WHERE storedAt<=? ORDER BY storedAt LIMIT 100)').run(now-RETENTION);
}

export function initializeTalkLatency(db){
  try{
    db.exec(`CREATE TABLE IF NOT EXISTS talk_latency(
      sequence INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE,
      ${fields.map(key=>key+' INTEGER NOT NULL').join(',')}) STRICT;
      CREATE TABLE IF NOT EXISTS talk_latency_recovery(
        sequence INTEGER PRIMARY KEY REFERENCES talk_latency(sequence) ON DELETE CASCADE,
        previousPollStartedAt INTEGER NOT NULL,previousPollEndedAt INTEGER NOT NULL,
        previousPollOutcome TEXT NOT NULL CHECK(previousPollOutcome IN ('success','idle','failed','interrupted')),
        revisionAdvancedAt INTEGER,retryWaitMs INTEGER NOT NULL,
        recoveryReason TEXT NOT NULL CHECK(recoveryReason IN ('normal','retry','http_410_ahead','progress_ahead','send_ahead'))) STRICT;
      CREATE INDEX IF NOT EXISTS talk_latency_expiry ON talk_latency(storedAt)`);
    expire(db,Date.now());
  }catch{} // 診斷表無法使用時仍須允許收訊。
}

export function validTalkRecovery(recovery,pollStartedAt,messageAt){
  if(!plain(recovery)||Object.keys(recovery).sort().join(',')!==[...recoveryFields].sort().join(',')||
    !epoch(pollStartedAt)||!epoch(messageAt)||messageAt>=pollStartedAt)return false;
  const {previousPollStartedAt,previousPollEndedAt,previousPollOutcome,revisionAdvancedAt,retryWaitMs,recoveryReason}=recovery;
  // 一秒只容許跨時鐘誤差；這些時間差不能據以推論漏訊或上游狀態。
  return epoch(previousPollStartedAt)&&epoch(previousPollEndedAt)&&previousPollStartedAt<=previousPollEndedAt&&
    previousPollEndedAt<=pollStartedAt&&pollOutcomes.has(previousPollOutcome)&&
    (revisionAdvancedAt===null||epoch(revisionAdvancedAt)&&revisionAdvancedAt>=previousPollStartedAt&&revisionAdvancedAt<=pollStartedAt)&&
    safe(retryWaitMs)&&retryWaitMs<=pollStartedAt-previousPollEndedAt+1000&&recoveryReasons.has(recoveryReason)&&
    Number.isSafeInteger(pollStartedAt-messageAt);
}

function valid(row,at,now){
  if(!positive(row.sequence)||!fields.every(key=>Number.isSafeInteger(row[key])&&row[key]>=0))return false;
  const {pollStartedAt,receivedAt,decryptStartedAt,decryptMs,ipcMs,storeMs,storedAt,checkpointMs,ackedAt}=row;
  // 封存時間在交易內、storedAt 在提交後。單調耗時與系統時鐘容許一秒誤差，逆序時不推算階段。
  return at!==null&&pollStartedAt<=receivedAt&&receivedAt<=decryptStartedAt&&decryptStartedAt<=at&&at<=storedAt&&
    storedAt<=ackedAt&&ackedAt<=now&&storedAt>now-RETENTION&&ackedAt-pollStartedAt<=DAY&&
    storedAt-at<=storeMs+1000&&decryptMs<=at-decryptStartedAt+1000&&
    decryptMs+ipcMs+storeMs+checkpointMs<=ackedAt-decryptStartedAt+1000;
}

export function saveTalkSamples(store,accountId,rows){
  if(!identifier(accountId)||!Array.isArray(rows)||!rows.length||rows.length>100)return;
  try{
    const {db}=store;
    if(db.isTransaction)return;
    store.withoutWaiting(()=>store.transaction(()=>{
      if(!['line','demo'].includes(store.account(accountId)?.kind)||store.setting(`monitor:${accountId}`,false)!==true)return;
      const now=Date.now(),lookup=db.prepare(`SELECT m.at,m.message_time FROM messages m JOIN chats c ON c.account_id=m.account_id AND c.id=m.chat_id
        WHERE m.seq=? AND m.account_id=? AND c.enabled=1 AND c.kind IN ('direct','group')`);
      const insert=db.prepare(`INSERT INTO talk_latency(sequence,${fields.join(',')}) VALUES(?,${fields.map(()=>'?').join(',')}) ON CONFLICT(sequence) DO NOTHING`);
      let insertRecovery;
      let added=0;
      for(const row of rows){
        if(!plain(row)||!positive(row.sequence))continue;
        const hasRecovery=Object.hasOwn(row,'recovery'),expected=fields.length+1+(hasRecovery?1:0);
        if(Object.keys(row).length!==expected)continue;
        const archived=lookup.get(row.sequence,accountId),messageAt=archived?.message_time;
        if(!valid(row,instantMillis(archived?.at),now)||hasRecovery&&!validTalkRecovery(row.recovery,row.pollStartedAt,messageAt))continue;
        const changes=insert.run(row.sequence,...fields.map(key=>row[key])).changes;
        if(changes&&hasRecovery){
          insertRecovery??=db.prepare(`INSERT INTO talk_latency_recovery(sequence,${recoveryFields.join(',')}) VALUES(?,${recoveryFields.map(()=>'?').join(',')})`);
          insertRecovery.run(row.sequence,...recoveryFields.map(key=>row.recovery[key]));
        }
        added+=changes;
      }
      expire(db,now);
      // 只掃診斷表，再用序號查帳號，避免對沒有階段資料的舊封存逐筆查找。
      if(added&&db.prepare('SELECT COUNT(*) AS n FROM talk_latency').get().n>10000){
        db.prepare(`DELETE FROM talk_latency WHERE sequence IN (
          SELECT l.sequence FROM talk_latency l CROSS JOIN messages m ON m.seq=l.sequence
          WHERE m.account_id=? ORDER BY l.sequence DESC LIMIT ? OFFSET 10000)`).run(accountId,added);
      }
    }));
  }catch{} // 鎖忙或異常時放棄整批，不能重試或影響已完成的收訊。
}

export function talkLatency(store,accountId,chatId,{limit=30,before}={}){
  if(!identifier(accountId)||!identifier(chatId)||!positive(limit)||limit>100||before!==undefined&&!positive(before))
    fail(400,'invalid_input','Invalid Talk latency request.');
  try{
    return store.withoutWaiting(()=>{
      const now=Date.now();
      // 授權與訊息共用同一份 SQLite 快照；有權限但尚無訊息時，左連接會留下空列。
      const rows=store.db.prepare(`SELECT m.seq AS sequence,m.at,m.message_time,${fields.map(key=>'l.'+key).join(',')},
        r.sequence AS recoverySequence,${recoveryFields.map(key=>`r.${key} AS recovery_${key}`).join(',')}
        FROM chats c JOIN accounts a ON a.id=c.account_id
        LEFT JOIN messages m ON m.account_id=c.account_id AND m.chat_id=c.id AND m.seq<?
        LEFT JOIN talk_latency l ON l.sequence=m.seq
        LEFT JOIN talk_latency_recovery r ON r.sequence=l.sequence
        WHERE c.account_id=? AND c.id=? AND c.enabled=1 AND c.kind IN ('direct','group') AND a.kind IN ('line','demo')
        ORDER BY m.seq DESC LIMIT ?`).all(before??BigInt(Number.MAX_SAFE_INTEGER)+1n,accountId,chatId,limit+1);
      if(!rows.length)fail(403,'scope_denied','Talk latency requires a designated Talk chat.');
      if(rows[0].sequence===null)rows.pop();
      const hasMore=rows.length>limit;
      if(hasMore)rows.pop();
      const items=rows.map(row=>{
        const {sequence,message_time,at,recoverySequence}=row,archived=instantMillis(at),messageAt=iso(message_time);
        // 大部分封存沒有跨輪證據，僅在關聯列存在時組裝、驗證附加欄位。
        let stages=null;
        if(valid(row,archived,now)){
          stages={};for(const key of fields)stages[key]=row[key];
          if(positive(recoverySequence)){
            const recovery={};for(const key of recoveryFields)recovery[key]=row['recovery_'+key];
            if(validTalkRecovery(recovery,row.pollStartedAt,message_time))
              stages.recovery={...recovery,crossPollDelayMs:row.pollStartedAt-message_time};
          }
        }
        return {sequence,messageAt,archiveAt:iso(archived),lagMs:archived!==null&&messageAt!==null?archived-message_time:null,stages};
      });
      return {items,hasMore,nextBefore:hasMore?items.at(-1).sequence:null};
    });
  }catch(error){
    if(error instanceof HubError)throw error;
    fail(503,'talk_latency_unavailable','Talk latency is unavailable.');
  }
}
