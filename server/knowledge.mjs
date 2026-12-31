import {createHmac,randomUUID} from 'node:crypto';
import {fail} from './errors.mjs';
import {maskCodes} from './mask-codes.mjs';
import {normalizeText} from './search.mjs';
import {cachedNames,enrich} from './inbox.mjs';
import {coverageHistory} from './coverage-history.mjs';
import {adminInput,queryInput,commitInput,entryInput,knowledgeWindow} from './knowledge-input.mjs';
import {sealItem,openItem} from './knowledge-store.mjs';
import {analyzeKnowledge} from './knowledge-analysis.mjs';

const BATCH=40,SCAN=200;
const roomKey=d=>[d.accountId,d.chatId];
const stamp=()=>new Date().toISOString();
const denied=()=>fail(403,'knowledge_denied','Knowledge access is not enabled for this client and chat.');
const conflict=()=>fail(409,'knowledge_changed','The result, permissions or source batch changed. Refresh before continuing.');
const missing=()=>fail(404,'knowledge_not_found','No matching knowledge item or source in this room.');
const invalid=()=>fail(400,'invalid_input','Check the knowledge request and source references.');
const writeActions=new Set(['run','commit','update','configure','clear']);
const tag=(vault,purpose,...fields)=>createHmac('sha256',vault.key).update(JSON.stringify(['LineBridge.knowledge.v1',purpose,...fields])).digest('hex');
const job=(actor,d,w)=>[...roomKey(d),actor.id,w.period,w.date,w.offset];
const presentWindow=(store,d,w)=>coverageHistory(store,d.accountId,d.chatId,w.startTime,w.endTime);
const setting=(db,d)=>db.prepare('SELECT * FROM knowledge_settings WHERE account_id=? AND chat_id=?').get(...roomKey(d));
const activeWriter=(db,d,id)=>!!db.prepare('SELECT 1 FROM knowledge_writers WHERE account_id=? AND chat_id=? AND token_id=?').get(...roomKey(d),id);

// 不接受客戶端傳入 owner；寫入的交易開始後也要用最新權限重查。
function authorize(hub,actor,d){
  if(hub.stopping)fail(503,'service_stopping','The service is stopping.');
  const chat=hub.authorize(actor,d.accountId,'read',d.chatId);
  if(!chat.enabled&&!(actor.admin&&['clearPreview','clear','coverage'].includes(d.action)))denied();
  if(!actor.admin&&d.action!=='coverage'&&(actor.local||!activeWriter(hub.store.db,d,actor.id)))denied();
  return chat;
}
function settings(hub,d){
  const {store}=hub,config=setting(store.db,d);
  const writers=store.tokens().filter(t=>!t.revoked&&Date.parse(t.expires_at)>Date.now()&&hub.chatAllowed(t,d.accountId,d.chatId,'read'))
    .map(t=>({id:t.id,name:t.name,expiresAt:t.expires_at}));
  const writerIds=store.db.prepare('SELECT token_id FROM knowledge_writers WHERE account_id=? AND chat_id=? ORDER BY token_id').all(...roomKey(d))
    .map(r=>r.token_id).filter(id=>writers.some(t=>t.id===id));
  return {autoDay:!!config?.auto_day,autoWeek:!!config?.auto_week,offset:config?.offset??'+08:00',revision:config?.revision??0,writerIds,writers};
}
export function localDate(when,offset){
  const shift=Date.parse('2000-01-01T00:00:00Z')-Date.parse('2000-01-01T00:00:00'+offset);
  return new Date(when+shift).toISOString().slice(0,10);
}
function configure(hub,d){
  const db=hub.store.db,current=settings(hub,d);
  if(d.revision!==current.revision)conflict();
  if(d.writerIds.some(id=>!current.writers.some(w=>w.id===id)))denied();
  const previous=setting(db,d),date=localDate(Date.now(),d.offset);
  const position=(k,enabled)=>{
    if(!enabled)return [null,0];
    if(previous?.['auto_'+k]&&previous.offset===d.offset)return [previous[k+'_start'],previous[k+'_cursor']];
    return [Date.parse(knowledgeWindow({date,period:k,offset:d.offset}).startTime),0];
  };
  // 既有啟用中的週期保留排程進度，時差改變才按新曆日建立起點。
  db.prepare(`INSERT INTO knowledge_settings(account_id,chat_id,auto_day,auto_week,offset,revision,day_start,day_cursor,week_start,week_cursor)
    VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,chat_id) DO UPDATE SET auto_day=excluded.auto_day,auto_week=excluded.auto_week,
    offset=excluded.offset,revision=excluded.revision,day_start=excluded.day_start,day_cursor=excluded.day_cursor,week_start=excluded.week_start,week_cursor=excluded.week_cursor`)
    .run(...roomKey(d),+d.autoDay,+d.autoWeek,d.offset,current.revision+1,...position('day',d.autoDay),...position('week',d.autoWeek));
  db.prepare('DELETE FROM knowledge_writers WHERE account_id=? AND chat_id=?').run(...roomKey(d));
  const add=db.prepare('INSERT INTO knowledge_writers(account_id,chat_id,token_id) VALUES(?,?,?)');
  for(const id of d.writerIds)add.run(...roomKey(d),id);
  return settings(hub,d);
}

function clearPreview(hub,d){
  const db=hub.store.db;
  const stats=db.prepare('SELECT COUNT(*) AS items,MAX(row_no) AS latest,SUM(version) AS versions FROM knowledge_items WHERE account_id=? AND chat_id=?').get(...roomKey(d));
  return {items:stats.items,revision:tag(hub.vault,'clear',roomKey(d),stats,setting(db,d)?.revision??0)};
}
function clear(hub,d){
  if(clearPreview(hub,d).revision!==d.revision)conflict();
  const db=hub.store.db;
  const deleted=db.prepare('DELETE FROM knowledge_items WHERE account_id=? AND chat_id=?').run(...roomKey(d)).changes;
  for(const table of ['knowledge_receipts','knowledge_progress','knowledge_writers'])db.prepare('DELETE FROM '+table+' WHERE account_id=? AND chat_id=?').run(...roomKey(d));
  db.prepare(`INSERT INTO knowledge_settings(account_id,chat_id,auto_day,auto_week,offset,revision) VALUES(?,?,0,0,'+08:00',1)
    ON CONFLICT(account_id,chat_id) DO UPDATE SET auto_day=0,auto_week=0,day_start=NULL,week_start=NULL,day_cursor=0,week_cursor=0,offset='+08:00',revision=revision+1`).run(...roomKey(d));
  return {deleted};
}

function batch(hub,actor,d,w,chat,until=Number.MAX_SAFE_INTEGER){
  const {store,vault}=hub;
  const progress=store.db.prepare('SELECT cursor,revision FROM knowledge_progress WHERE account_id=? AND chat_id=? AND owner=? AND period=? AND day=? AND offset=?').get(...job(actor,d,w));
  const cursor=progress?.cursor??0;
  const start=Date.parse(w.startTime),end=Date.parse(w.endTime);
  // 連續批次直接沿用聊天室序號。若時間稀疏，切換到既有時間索引，只排序序號，不排序密文。
  const probe=store.db.prepare('SELECT seq,message_time FROM messages WHERE account_id=? AND chat_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT ?')
    .all(...roomKey(d),cursor,until,BATCH*2);
  let ids=probe.filter(r=>r.message_time!==null&&r.message_time>=start&&r.message_time<end);
  if(ids.length<=BATCH&&probe.length===BATCH*2){
    const older=store.db.prepare(`SELECT seq FROM messages INDEXED BY messages_time WHERE account_id=? AND chat_id=? AND seq>? AND seq<=?
      AND message_time>=? AND message_time<? ORDER BY seq LIMIT ?`).all(...roomKey(d),probe.at(-1).seq,until,start,end,BATCH+1-ids.length);
    ids=ids.concat(older);
  }
  const hasMore=ids.length>BATCH;ids=ids.slice(0,BATCH);
  const rows=ids.length?store.db.prepare(`SELECT seq,event_id,cipher FROM messages WHERE account_id=? AND chat_id=? AND seq IN (${ids.map(()=>'?').join(',')}) ORDER BY seq`)
    .all(...roomKey(d),...ids.map(r=>r.seq)):[];
  if(rows.length!==ids.length)conflict();
  const through=rows.at(-1)?.seq??cursor;
  const self=hub.runtime.get(d.accountId)?.profile?.mid;
  const names=cachedNames(store,vault,d.accountId);
  const messages=rows.map(row=>{
    const raw=vault.unseal(row.cipher,'message:'+row.event_id);
    const m=hub.present(actor,d.accountId,enrich(raw,chat.kind,names));
    const text=!m.unavailableReason&&typeof m.text==='string'?m.text:'';
    // OpenChat 的匿名成員 ID 不能直接當成 Talk 的個人 MID 判斷。
    const mine=chat.kind==='openchat'||!self||!m.senderId?null:m.senderId===self;
    return {sequence:row.seq,messageId:m.id,senderId:m.senderId??null,senderName:m.senderName??null,timestamp:m.timestamp,text:text.slice(0,4000),
      contentType:m.contentType??'NONE',unreadable:!!m.unavailableReason,mine,...(text.length>4000?{truncated:true}:{}),...(m.codesMasked?{codesMasked:true}:{})};
  });
  // 將伺服器選取的整批來源與核准、遮罩和游標版本綁在一起，不能以自報序號跳過未讀取的來源。
  const batchId=rows.length?tag(vault,'batch',job(actor,d,w),cursor,progress?.revision,setting(store.db,d)?.revision??0,
    store.setting('chatScopeRevision:'+d.accountId,0),store.setting('tokenGrantRevision:'+actor.id,0),hub.maskCodes(d.accountId),
    // 名稱快取、本人識別可能在兩次呼叫之間變更，必須核對實際展示的來源。
    chat.kind,messages,rows.map(r=>[r.seq,r.event_id,r.cipher])):null;
  return {cursor,through,batchId,hasMore,processed:rows.length,messages};
}

function topicKey(vault,d,entry){
  return tag(vault,'topic',roomKey(d),entry.kind,normalizeText(entry.customer),normalizeText(entry.subject||entry.title),entry.currency);
}
function createItem(hub,actor,d,w,entry,rows){
  const {store,vault}=hub,db=store.db;
  const refs=new Set(entry.sources);
  if(entry.sources.some(seq=>!rows.some(m=>m.sequence===seq)))invalid();
  // 任務與報價可同時在日報、週報出現，同一來源的同一項內容只存一次。
  const dedup=tag(vault,'entry',roomKey(d),actor.id,entry.kind,entry.kind==='digest'?[w.period,w.date,w.offset]:null,
    [...refs].sort((a,b)=>a-b),entry.kind==='quote'?[entry.subject,entry.currency,entry.amount]:entry.title);
  const now=stamp();
  const row={id:randomUUID(),account_id:d.accountId,chat_id:d.chatId,owner:actor.id,kind:entry.kind,status:'open',
    period:w.period,day:w.date,offset:w.offset,version:1,created_at:now,updated_at:now,dedup,topic:topicKey(vault,d,entry)};
  const cipher=sealItem(vault,row,{entry,history:[]});
  const {changes}=db.prepare(`INSERT INTO knowledge_items(id,account_id,chat_id,owner,kind,status,period,day,offset,version,created_at,updated_at,dedup,topic,cipher)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,chat_id,owner,dedup) DO NOTHING`)
    .run(row.id,row.account_id,row.chat_id,row.owner,row.kind,row.status,row.period,row.day,row.offset,row.version,now,now,dedup,row.topic,cipher);
  if(!changes)return 0;
  const link=db.prepare('INSERT INTO knowledge_sources(item_id,seq,cited) VALUES(?,?,?)');
  // 外部產生的文字可能也依賴同批未引用訊息，任一輸入刪除時一併失效。
  for(const seq of actor.admin?refs:rows.map(m=>m.sequence))link.run(row.id,seq,+refs.has(seq));
  return 1;
}

function commitBatch(hub,actor,d,w,chat,local){
  const {store,vault}=hub,db=store.db;
  const receiptHash=local?null:tag(vault,'receipt',job(actor,d,w),d.through,d.items);
  if(!local){
    const prior=db.prepare('SELECT result_hash,saved FROM knowledge_receipts WHERE batch_id=? AND account_id=? AND chat_id=? AND owner=?').get(d.batchId,...roomKey(d),actor.id);
    if(prior){
      if(prior.result_hash!==receiptHash)conflict();
      return {through:d.through,saved:prior.saved,replayed:true};
    }
  }
  const current=local?.batch??batch(hub,actor,d,w,chat,d.through);
  if(!current.processed||current.through!==d.through||current.batchId!==d.batchId)conflict();
  let saved=0;
  for(const entry of d.items)saved+=createItem(hub,actor,d,w,entry,current.messages);
  db.prepare(`INSERT INTO knowledge_progress(account_id,chat_id,owner,period,day,offset,cursor,revision) VALUES(?,?,?,?,?,?,?,?)
    ON CONFLICT(account_id,chat_id,owner,period,day,offset) DO UPDATE SET cursor=excluded.cursor,revision=excluded.revision`)
    .run(...job(actor,d,w),current.through,randomUUID());
  if(!local)db.prepare('INSERT INTO knowledge_receipts(batch_id,account_id,chat_id,owner,through_seq,result_hash,saved) VALUES(?,?,?,?,?,?,?)')
    .run(d.batchId,...roomKey(d),actor.id,d.through,receiptHash,saved);
  return {through:current.through,saved,replayed:false};
}

function findItem(hub,actor,d){
  const row=hub.store.db.prepare('SELECT * FROM knowledge_items WHERE id=? AND account_id=? AND chat_id=?').get(d.id,...roomKey(d));
  // 管理員一旦修訂，原外部作者也不能看到私人的修訂欄位或履歷。
  if(!row||!actor.admin&&(row.owner!==actor.id||row.version!==1))missing();
  return row;
}
function visibleEntry(hub,actor,row,value){
  if(actor.admin||!hub.maskCodes(row.account_id))return value;
  // 驗證碼和提示可能分散在不同欄位，同一次遮罩處理後再拆回欄位。
  const keys=Object.keys(value).filter(k=>typeof value[k]==='string'&&k!=='kind');
  const combined=keys.map(k=>value[k]).join('\u0000');
  const masked=maskCodes({text:combined});if(!masked.codesMasked)return value;
  const parts=masked.text.split('\u0000');
  return {...value,...Object.fromEntries(keys.map((k,i)=>[k,parts[i]])),codesMasked:true};
}
function citations(hub,actor,row,entry){
  const {store,vault}=hub;
  const refs=store.db.prepare(`SELECT m.seq,m.event_id,m.at,m.cipher FROM knowledge_sources s JOIN messages m ON m.seq=s.seq
    WHERE s.item_id=? AND s.cited=1 AND m.account_id=? AND m.chat_id=? ORDER BY m.seq`).all(row.id,row.account_id,row.chat_id);
  if(refs.length!==entry.sources.length||refs.some(m=>!entry.sources.includes(m.seq)))missing();
  return refs.map(r=>{
    const m=hub.present(actor,row.account_id,vault.unseal(r.cipher,'message:'+r.event_id));
    return {accountId:row.account_id,chatId:row.chat_id,sequence:r.seq,messageId:m.id,timestamp:m.timestamp??null,receivedAt:r.at,
      senderId:m.senderId??null,senderName:m.senderName??null};
  });
}
function replyEvidence(hub,row,entry){
  if(row.kind!=='reply'||row.status!=='open')return {};
  const self=hub.runtime.get(row.account_id)?.profile?.mid;
  if(!self||hub.store.chat(row.account_id,row.chat_id)?.kind==='openchat')return {};
  // 跨批次只提示近期有本人發言，不把其他話題的發言當成這個問題已解決。
  const candidates=hub.store.db.prepare('SELECT event_id,cipher,at FROM messages WHERE account_id=? AND chat_id=? AND seq>? ORDER BY seq LIMIT 10');
  for(const msg of candidates.iterate(row.account_id,row.chat_id,Math.max(...entry.sources))){
    const m=hub.vault.unseal(msg.cipher,'message:'+msg.event_id);
    if(m.senderId===self&&!m.unavailableReason)return {laterReplyAt:m.timestamp??msg.at};
  }
  return {};
}
function view(hub,actor,row,value,entry=visibleEntry(hub,actor,row,value.entry)){
  return {...entry,id:row.id,version:row.version,origin:row.owner==='local-admin'?'local':'assistant',status:row.status,
    period:row.period,date:row.day,offset:row.offset,createdAt:row.created_at,updatedAt:row.updated_at,
    citations:citations(hub,actor,row,entry),...(actor.admin?{history:value.history,...replyEvidence(hub,row,entry)}:{})};
}
function list(hub,actor,d){
  const filters=['account_id=?','chat_id=?'],args=roomKey(d),limit=d.limit??30;
  if(!actor.admin){filters.push('owner=?','version=1');args.push(actor.id);}
  if(d.kind){filters.push('kind=?');args.push(d.kind);}
  if(d.status){filters.push('status=?');args.push(d.status);}
  if(d.period){
    const w=knowledgeWindow(d);
    // 摘要依製作時的日週範圍分開，其他項目依引用時間顯示，日報與週報共用同一份人工修訂。
    filters.push(`((period=? AND day=? AND offset=?) OR (kind<>'digest' AND EXISTS(
      SELECT 1 FROM knowledge_sources s JOIN messages m ON m.seq=s.seq
      WHERE s.item_id=knowledge_items.id AND s.cited=1 AND m.message_time>=? AND m.message_time<?)))`);
    args.push(w.period,w.date,w.offset,Date.parse(w.startTime),Date.parse(w.endTime));
  }
  if(d.before){filters.push('row_no<?');args.push(d.before);}
  const needle=normalizeText(d.query);
  const rows=hub.store.db.prepare('SELECT * FROM knowledge_items WHERE '+filters.join(' AND ')+' ORDER BY row_no DESC LIMIT ?');
  const items=[];let scanned=0,before;
  for(const row of rows.iterate(...args,SCAN+1)){
    if(scanned===SCAN||items.length===limit)return {items,scanned,hasMore:true,nextBefore:before};
    scanned++;before=row.row_no;
    const value=openItem(hub.vault,row),entry=visibleEntry(hub,actor,row,value.entry);
    // 比對同一品項或客戶時，內文提及其名稱的其他紀錄不應混入歷史價格。
    if(d.queryField?normalizeText(entry[d.queryField])!==needle:
      needle&&!Object.values(entry).some(v=>typeof v==='string'&&normalizeText(v).includes(needle)))continue;
    items.push(view(hub,actor,row,value,entry));
  }
  return {items,scanned,hasMore:false,nextBefore:null};
}
function revise(hub,row,changes){
  const value=openItem(hub.vault,row),{status=row.status,...edits}=changes;
  const parsed=entryInput.safeParse({...value.entry,...edits});if(!parsed.success)invalid();
  if(status==='confirmed'&&row.kind==='quote'&&(parsed.data.currency==='UNKNOWN'||parsed.data.subject.startsWith('原文未標示品項')))invalid();
  const entry=parsed.data,updated=stamp(),topic=topicKey(hub.vault,{accountId:row.account_id,chatId:row.chat_id},entry);
  const next={...row,status,topic,version:row.version+1,updated_at:updated};
  // 保留最近 20 筆人工修改明細，不以新金額覆蓋其他來源的原始報價。
  const history=[{...value.entry,status:row.status,version:row.version,updatedAt:row.updated_at},...value.history].slice(0,20);
  const cipher=sealItem(hub.vault,next,{entry,history});
  const result=hub.store.db.prepare('UPDATE knowledge_items SET version=?,updated_at=?,status=?,topic=?,cipher=? WHERE id=? AND version=?')
    .run(next.version,updated,status,topic,cipher,row.id,row.version);
  if(result.changes!==1)conflict();
  return {...next,cipher};
}
function update(hub,actor,d){
  const row=findItem(hub,actor,d);if(d.version!==row.version)conflict();
  const status=d.changes.status;
  if(status==='done'&&!['reply','task'].includes(row.kind)||status==='confirmed'&&!['digest','quote','requirement'].includes(row.kind))invalid();
  if(row.status==='confirmed'&&Object.keys(d.changes).some(k=>k!=='status')&&!status)invalid();
  const changed=revise(hub,row,d.changes);
  if(changed.kind==='quote'&&changed.status==='confirmed'){
    // 一個聊天室中，同客戶、品項及幣別只有一份人工確認的現行報價。
    const prior=hub.store.db.prepare("SELECT * FROM knowledge_items WHERE account_id=? AND chat_id=? AND topic=? AND status='confirmed' AND kind='quote' AND id<>?").all(...roomKey(d),changed.topic,changed.id);
    for(const other of prior)revise(hub,other,{status:'superseded'});
  }
  return {item:view(hub,actor,changed,openItem(hub.vault,changed))};
}
function source(hub,actor,d){
  const row=findItem(hub,actor,d);
  if(!openItem(hub.vault,row).entry.sources.includes(d.sequence))missing();
  if(!hub.store.db.prepare('SELECT 1 FROM knowledge_sources WHERE item_id=? AND seq=? AND cited=1').get(row.id,d.sequence))missing();
  return hub.search({...actor,metered:true},{accountId:d.accountId,chatId:d.chatId,around:d.sequence,radius:d.radius});
}

export function knowledgeRequest(hub,actor,input,{automatic=false}={}){
  const action=input?.action;
  if(!actor.admin&&!['commit','coverage','prepare','list','source'].includes(action))denied();
  const schema=actor.admin?adminInput:action==='commit'?commitInput:queryInput;
  const parsed=schema.safeParse(input);if(!parsed.success)invalid();
  const d=parsed.data,chat=authorize(hub,actor,d);hub.limit(actor);
  const {store}=hub,db=store.db;
  let local;
  if(action==='run'){
    const w=knowledgeWindow(d),current=batch(hub,actor,d,w,chat);
    const {messages,batchId,...page}=current;
    const metadata={...w,...page,coverage:presentWindow(store,d,w)};
    if(!current.processed)return {...metadata,saved:0,untrustedContent:true};
    // 規則解析在交易外執行，僅在待寫入時才取得寫鎖。
    const analyzed=analyzeKnowledge(messages,{...w,chatName:chat.name,chatKind:chat.kind});
    if(!analyzed.length||!analyzed.some(e=>e.kind==='digest'))invalid();
    d.items=analyzed.map(entry=>entryInput.parse(entry));d.batchId=batchId;d.through=current.through;
    local={batch:current,metadata};
  }
  function execute(){
    if(writeActions.has(action))authorize(hub,actor,d);
    switch(action){
      case 'settings':return settings(hub,d);
      case 'configure':return configure(hub,d);
      case 'clearPreview':return clearPreview(hub,d);
      case 'clear':return clear(hub,d);
      case 'coverage':return presentWindow(store,d,d.startTime?d:knowledgeWindow(d));
      case 'list':return list(hub,actor,d);
      case 'source':return source(hub,actor,d);
      case 'update':return update(hub,actor,d);
      case 'prepare':{
        const w=knowledgeWindow(d);
        return {...w,...batch(hub,actor,d,w,chat),coverage:presentWindow(store,d,w)};
      }
      case 'run':
      case 'commit':{
        if(action==='commit'&&actor.admin)denied();
        const w=knowledgeWindow(d);
        return {...local?.metadata,...commitBatch(hub,actor,d,w,chat,local)};
      }
    }
  }
  const result=writeActions.has(action)?store.transaction(()=>{
    const saved=execute();
    authorize(hub,actor,d);
    if(automatic)store.audit('system','knowledge.auto',d.accountId,d.chatId,'ok');
    else store.audit(actor.id,'knowledge.'+action,d.accountId,d.chatId,'ok');
    return saved;
  }):execute();
  if(action==='clear')result.walCleared=store.truncateWal();
  if(!actor.admin)authorize(hub,actor,d);
  return {...result,untrustedContent:true};
}
