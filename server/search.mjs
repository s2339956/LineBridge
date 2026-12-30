import {createHmac} from 'node:crypto';
import {z} from 'zod';
import {fail} from './errors.mjs';
import {instantMillis} from '../public/search-time.js';

export const searchTime=z.string().refine(value=>instantMillis(value)!==null,{message:'Use YYYY-MM-DDTHH:mm:ss[.SSS] with Z or an explicit UTC offset (maximum ±14:00).'});
const sequence=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
export const searchFields={
  query:z.string().trim().min(1).max(200).optional().describe('Unicode substring. Omit for a time, sender or type filter.'),
  mode:z.enum(['all','phrase']).optional(),accountId:z.string().min(1).optional(),chatId:z.string().min(1).optional().describe('Requires accountId.'),
  startTime:searchTime.optional().describe('Inclusive message timestamp with Z or an explicit UTC offset.'),
  endTime:searchTime.optional().describe('Exclusive message timestamp with Z or an explicit UTC offset.'),
  senderId:z.string().min(1).max(150).regex(/^[^\x00-\x1f\x7f]+$/).refine(v=>!!v.trim()).optional().describe('Exact sender ID.'),
  contentType:z.string().regex(/^[A-Za-z0-9_]{1,48}$/).optional().describe('LINE type name or number, e.g. IMAGE or 1.'),
  before:sequence.optional().describe('Use nextBefore while hasMore, even after an empty page. Keep filters unchanged.'),
  limit:z.number().int().min(1).max(100).optional(),around:sequence.optional().describe('Anchor sequence in this account and chat.'),
  radius:z.number().int().min(1).max(25).optional().describe('Neighbours per side of around, default 5.')
};
export const searchInput=z.object(searchFields).strict()
  .refine(v=>!v.chatId||v.accountId,{message:'chatId requires accountId.',path:['chatId']})
  .refine(v=>v.startTime===undefined||v.endTime===undefined||instantMillis(v.startTime)<instantMillis(v.endTime),{message:'startTime must be earlier than endTime (start inclusive, end exclusive).',path:['endTime']})
  .refine(v=>v.around===undefined||v.accountId&&v.chatId&&['query','mode','startTime','endTime','senderId','contentType','before','limit'].every(k=>v[k]===undefined),{message:'Context needs accountId and chatId and accepts only around and radius.',path:['around']})
  .refine(v=>v.radius===undefined||v.around!==undefined,{message:'radius requires around.',path:['radius']})
  .refine(v=>!!(v.query||v.startTime||v.endTime||v.senderId||v.contentType||v.around),{message:'Provide text, time, sender, content type or context.',path:['query']})
  .transform(v=>v.around?{...v,radius:v.radius??5}:{...v,mode:v.mode??'all',limit:v.limit??30});
export const normalizeText=text=>String(text??'').normalize('NFKC').toLowerCase().replace(/\s+/gu,' ').trim();
const hash=(vault,gram)=>'h'+createHmac('sha256',vault.key).update('LineBridge.search.v1\0').update(gram).digest('hex').slice(0,32);
function grams(text,size){const chars=Array.from(text),values=new Set();for(let i=0;i+size<=chars.length;i++)values.add(chars.slice(i,i+size).join(''));return values;}
export function indexMessage(store,vault,sequence,message){
  const text=normalizeText(message.text),tokens=new Set();
  for(const size of [1,2,3])for(const gram of grams(text,size))tokens.add(hash(vault,gram));
  store.db.prepare('INSERT OR REPLACE INTO message_search(rowid,terms) VALUES(?,?)').run(sequence,[...tokens].join(' '));
  store.db.prepare('UPDATE messages SET message_time=?,unreadable=? WHERE seq=?').run(instantMillis(message.timestamp),Number(typeof message.unavailableReason==='string'),sequence);
}
export function initializeSearch(store,vault){
  store.transaction(()=>{
    if(store.setting('messageSearchVersion',0)!==2)store.db.exec('DELETE FROM message_search');
    // 啟動時共用一次掃描。舊計數按原始密文校正，只有缺索引的列才需重建 FTS。
    const missing=store.db.prepare('SELECT m.seq,m.event_id,m.cipher,s.rowid AS indexed FROM messages m LEFT JOIN message_search s ON s.rowid=m.seq WHERE m.seq>? AND (s.rowid IS NULL OR m.unreadable IS NULL) ORDER BY m.seq LIMIT 200');
    const mark=store.db.prepare('UPDATE messages SET unreadable=? WHERE seq=?');
    let after=0;
    for(;;){
      const rows=missing.all(after);if(!rows.length)break;
      for(const row of rows){
        const message=vault.unseal(row.cipher,`message:${row.event_id}`);
        if(row.indexed===null)indexMessage(store,vault,row.seq,message);
        else mark.run(Number(typeof message.unavailableReason==='string'),row.seq);
      }
      after=rows.at(-1).seq;
    }
    store.db.exec("DELETE FROM settings WHERE key GLOB 'unreadable:*'");
    store.setSetting('messageSearchVersion',2);
  });
}
// LineJS 可能回傳名稱或數字。陌生類型僅按原值比對，不推斷附件內容。
const types=new Map(Object.entries({'0':'NONE','1':'IMAGE','2':'VIDEO','3':'AUDIO','7':'STICKER','14':'FILE','17':'RICH','22':'FLEX'}));
const messageType=value=>types.get(String(value))??String(value??'NONE').toUpperCase();
function item(row,message){
  return {sequence:row.seq,accountId:row.account_id,chatId:row.chat_id,chatName:row.name,chatKind:row.kind,receivedAt:row.at,message};
}
export function searchArchive(store,vault,input,accountIds,admin=false,grants=[]){
  const normalized=normalizeText(input.query),terms=normalized?(input.mode==='phrase'?[normalized]:normalized.split(' ')):[];
  const empty={results:[],hasMore:false,nextBefore:null,scanned:0};
  if(!accountIds.length||input.query!==undefined&&!terms.length)return empty;
  const filters=[`m.account_id IN (${accountIds.map(()=>'?').join(',')})`],args=[...accountIds];
  if(!admin)filters.push('c.enabled=1');
  if(!admin&&grants.some(g=>g.chatIds)){
    filters.push(`(${accountIds.map(id=>{const scope=grants.find(g=>g.accountId===id)?.chatIds;args.push(id,...(scope??[]));return `(m.account_id=?${scope?` AND m.chat_id IN (${scope.map(()=>'?').join(',')})`:''})`;}).join(' OR ')})`);
  }
  if(input.chatId){filters.push('m.chat_id=?');args.push(input.chatId);}
  if(input.startTime!==undefined){filters.push('m.message_time>=?');args.push(instantMillis(input.startTime));}
  if(input.endTime!==undefined){filters.push('m.message_time<?');args.push(instantMillis(input.endTime));}
  // 錨點與兩側一律重用同一組授權條件。序號不連續，不能直接加減半徑。
  const join='messages m CROSS JOIN chats c ON c.account_id=m.account_id AND c.id=m.chat_id';
  const select='SELECT m.*,c.name,c.kind FROM ';
  if(input.around){
    const sql=select+join+' WHERE '+filters.join(' AND '),anchor=store.db.prepare(sql+' AND m.seq=?').get(...args,input.around);
    if(!anchor)fail(404,'message_not_found','The anchor is not in this chat archive.');
    const side=direction=>store.db.prepare(sql+(direction==='older'?' AND m.seq<? ORDER BY m.seq DESC':' AND m.seq>? ORDER BY m.seq')+' LIMIT ?').all(...args,input.around,input.radius);
    const rows=[...side('older').reverse(),anchor,...side('newer')];
    return {...empty,around:input.around,scanned:rows.length,results:rows.map(row=>item(row,vault.unseal(row.cipher,`message:${row.event_id}`)))};
  }
  let from=join,order='m.seq';
  if(terms.length){
    const tokens=new Set();for(const term of terms)for(const gram of grams(term,Math.min(3,Array.from(term).length)))tokens.add(hash(vault,gram));
    filters.push('message_search MATCH ?');args.push([...tokens].join(' AND '));
    // 由 FTS5 倒序串流，避免排序所有命中列。先找聊天室兩端，跳過整段其他聊天室的命中。
    from='message_search CROSS JOIN '+join;order='message_search.rowid';filters.push('m.seq=message_search.rowid');
    const scope=accountIds.length===1&&!admin?grants.find(g=>g.accountId===accountIds[0])?.chatIds:null;
    const room=input.chatId??(scope?.length===1?scope[0]:null);
    if(room&&accountIds.length===1){
      const edge='SELECT seq FROM messages WHERE account_id=? AND chat_id=?';
      const first=store.db.prepare(edge+' ORDER BY seq LIMIT 1').get(accountIds[0],room);
      if(!first)return empty;
      const last=store.db.prepare(edge+(input.before?' AND seq<?':'')+' ORDER BY seq DESC LIMIT 1').get(accountIds[0],room,...(input.before?[input.before]:[]));
      if(!last)return empty;
      // node:sqlite 將 Number 綁為 REAL，FTS5 會逐列排除。BigInt 讓虛擬表直接採用整數邊界。
      filters.push('message_search.rowid BETWEEN ? AND ?');args.push(BigInt(first.seq),BigInt(last.seq));
    }
  }
  if(input.before){filters.push(order+'<=?');args.push(BigInt(input.before-1));}
  const candidates=store.db.prepare(select+from+' WHERE '+filters.join(' AND ')+' ORDER BY '+order+' DESC LIMIT 501').iterate(...args);
  const results=[];let scanned=0,last;
  for(const row of candidates){
    // 多讀的一筆只判斷分頁，不解密也不推進游標。發送者與類型留在密文中。
    if(results.length===input.limit||scanned===500)return {results,hasMore:true,nextBefore:last,scanned};
    scanned++;last=row.seq;const message=vault.unseal(row.cipher,`message:${row.event_id}`);
    if(input.senderId&&message.senderId!==input.senderId||input.contentType&&messageType(message.contentType)!==messageType(input.contentType))continue;
    const text=terms.length?normalizeText(message.text):'';
    if(terms.every(term=>text.includes(term)))results.push(item(row,message));
  }
  return {results,hasMore:false,nextBefore:null,scanned};
}
