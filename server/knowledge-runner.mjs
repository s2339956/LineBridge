import {knowledgeRequest,localDate} from './knowledge.mjs';
import {knowledgeWindow} from './knowledge-input.mjs';

// 只處理明確開啟的本機規則。每次至多一個房間的一批，讓出事件迴圈給收訊和關閉程序。
export class KnowledgeRunner {
  constructor(hub,admin){this.hub=hub;this.admin=admin;this.queue=[];}
  close(){clearTimeout(this.timer);this.timer=null;this.queue=[];}
  wake(){
    this.close();
    if(!this.hub.stopping&&this.hub.store.db.prepare('SELECT 1 FROM knowledge_settings WHERE auto_day=1 OR auto_week=1 LIMIT 1').get())this.schedule(1000);
  }
  schedule(ms){
    if(this.hub.stopping)return;
    this.timer=setTimeout(()=>this.tick(),ms);this.timer.unref?.();
  }
  tick(){
    if(this.hub.stopping)return;
    const {store}=this.hub;
    try{
      store.withoutWaiting(()=>{
        if(!this.queue.length){
          const rooms=store.db.prepare('SELECT account_id,chat_id,auto_day,auto_week FROM knowledge_settings WHERE auto_day=1 OR auto_week=1').all();
          for(const room of rooms)for(const period of ['day','week'])if(room['auto_'+period])this.queue.push({accountId:room.account_id,chatId:room.chat_id,period});
        }
        const task=this.queue.shift();
        // 只有全部設定都停用才停止計時；暫時沒有新訊息仍會進入下一輪。
        if(!task)return this.close();
        if(this.advance(task))this.queue.push(task);
      });
    }catch{
      // 鎖競爭或暫時儲存失敗不推進，下一輪重試；診斷中不寫入來源或原始例外。
      try{store.withoutWaiting(()=>store.audit('system','knowledge.auto',null,null,'failed'));}catch{}
    }
    if(this.timer)this.schedule(this.queue.length?50:60000);
  }
  advance(task){
    const {accountId,chatId,period}=task,{store}=this.hub;
    const config=store.db.prepare('SELECT * FROM knowledge_settings WHERE account_id=? AND chat_id=?').get(accountId,chatId);
    if(!config?.['auto_'+period]||!store.chat(accountId,chatId)?.enabled)return false;
    const cursor=config[period+'_cursor'],start=config[period+'_start'],offset=config.offset;
    if(start===null)return false;
    // 首次啟用先用訊息時間索引定位最早的候選，避免舊封存讓今日的訊息排隊數十分鐘。
    const first=cursor===0?store.db.prepare('SELECT MIN(seq) first FROM messages INDEXED BY messages_time WHERE account_id=? AND chat_id=? AND message_time>=?')
      .get(accountId,chatId,start).first:null;
    if(!cursor&&first===null)return false;
    const from=cursor||first-1;
    // 封存序可能跨日交錯。只越過連續且已確認的序號，不能直接跳到某一天的最後一筆。
    const rows=store.db.prepare('SELECT seq,message_time FROM messages INDEXED BY messages_chat WHERE account_id=? AND chat_id=? AND seq>? ORDER BY seq LIMIT 40').all(accountId,chatId,from);
    if(!rows.length)return false;
    let through=cursor,window,complete;
    for(const row of rows){
      if(row.message_time!==null&&row.message_time>=start){
        if(!window){
          const date=localDate(row.message_time,offset);
          window=knowledgeWindow({date,period,offset});
          complete=knowledgeRequest(this.hub,this.admin,{action:'run',accountId,chatId,period,date,offset},{automatic:true}).through;
        }
        if(row.seq>complete||row.message_time<Date.parse(window.startTime)||row.message_time>=Date.parse(window.endTime))break;
      }
      through=row.seq;
    }
    if(through===cursor)return false;
    // 日週摘要已先提交，即使此處中斷，重啟也只會重讀已處理批次的進度。
    store.db.prepare(`UPDATE knowledge_settings SET ${period}_cursor=? WHERE account_id=? AND chat_id=? AND revision=? AND ${period}_cursor=?`)
      .run(through,accountId,chatId,config.revision,cursor);
    return rows.length===40||through<rows.at(-1).seq;
  }
}
