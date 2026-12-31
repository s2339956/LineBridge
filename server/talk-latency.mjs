import {instantMillis} from '../public/search-time.js';
import {fail,HubError} from './errors.mjs';

const DAY=86400000,RETENTION=30*DAY;
const fields=['pollStartedAt','receivedAt','decryptStartedAt','decryptMs','ipcMs','storeMs','storedAt','checkpointMs','ackedAt'];
const positive=n=>Number.isSafeInteger(n)&&n>0;
const identifier=id=>typeof id==='string'&&id.length>0&&id.length<=150;
const iso=ms=>Number.isSafeInteger(ms)&&Math.abs(ms)<=8640000000000000?new Date(ms).toISOString():null;

function expire(db,now){
  db.prepare('DELETE FROM talk_latency WHERE sequence IN (SELECT sequence FROM talk_latency WHERE storedAt<=? ORDER BY storedAt LIMIT 100)').run(now-RETENTION);
}

export function initializeTalkLatency(db){
  try{
    db.exec(`CREATE TABLE IF NOT EXISTS talk_latency(
      sequence INTEGER PRIMARY KEY REFERENCES messages(seq) ON DELETE CASCADE,
      ${fields.map(key=>key+' INTEGER NOT NULL').join(',')}) STRICT;
      CREATE INDEX IF NOT EXISTS talk_latency_expiry ON talk_latency(storedAt)`);
    expire(db,Date.now());
  }catch{} // 診斷表無法使用時仍須允許收訊。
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
      const now=Date.now(),lookup=db.prepare(`SELECT m.at FROM messages m JOIN chats c ON c.account_id=m.account_id AND c.id=m.chat_id
        WHERE m.seq=? AND m.account_id=? AND c.enabled=1 AND c.kind IN ('direct','group')`);
      const insert=db.prepare(`INSERT INTO talk_latency(sequence,${fields.join(',')}) VALUES(?,${fields.map(()=>'?').join(',')}) ON CONFLICT(sequence) DO NOTHING`);
      let added=0;
      for(const row of rows){
        if(!row||Object.getPrototypeOf(row)!==Object.prototype||Object.keys(row).length!==fields.length+1||!positive(row.sequence))continue;
        if(!valid(row,instantMillis(lookup.get(row.sequence,accountId)?.at),now))continue;
        added+=insert.run(row.sequence,...fields.map(key=>row[key])).changes;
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
      const rows=store.db.prepare(`SELECT m.seq AS sequence,m.at,m.message_time,${fields.map(key=>'l.'+key).join(',')}
        FROM chats c JOIN accounts a ON a.id=c.account_id
        LEFT JOIN messages m ON m.account_id=c.account_id AND m.chat_id=c.id AND m.seq<?
        LEFT JOIN talk_latency l ON l.sequence=m.seq
        WHERE c.account_id=? AND c.id=? AND c.enabled=1 AND c.kind IN ('direct','group') AND a.kind IN ('line','demo')
        ORDER BY m.seq DESC LIMIT ?`).all(before??BigInt(Number.MAX_SAFE_INTEGER)+1n,accountId,chatId,limit+1);
      if(!rows.length)fail(403,'scope_denied','Talk latency requires a designated Talk chat.');
      if(rows[0].sequence===null)rows.pop();
      const hasMore=rows.length>limit;
      if(hasMore)rows.pop();
      const items=rows.map(row=>{
        const {sequence,message_time,at,...stages}=row,archived=instantMillis(at),messageAt=iso(message_time);
        return {sequence,messageAt,archiveAt:iso(archived),lagMs:archived!==null&&messageAt!==null?archived-message_time:null,
          stages:valid(row,archived,now)?stages:null};
      });
      return {items,hasMore,nextBefore:hasMore?items.at(-1).sequence:null};
    });
  }catch(error){
    if(error instanceof HubError)throw error;
    fail(503,'talk_latency_unavailable','Talk latency is unavailable.');
  }
}
