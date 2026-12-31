import {MONITOR_STALE_AFTER_MS,refreshIntervalSeconds} from './monitor-policy.mjs';
const STATES=new Set(['observed','unknown','offline','off','gap']);
const REASON=/^[a-z][a-z0-9_]{0,63}$/;
const MAX_ROWS=4096;
const caches=new WeakMap(),ownedBatch=Symbol();

function time(value){
  if(typeof value!=='string')return null;
  const milliseconds=Date.parse(value);
  return Number.isFinite(milliseconds)?{milliseconds,iso:new Date(milliseconds).toISOString()}:null;
}

function cache(store){
  let value=caches.get(store);
  if(!value){value=new Map();caches.set(store,value);}
  return value;
}

function unknown(startTime,endTime,reason='no_history'){
  return {startTime,endTime,intervals:[{startTime,endTime,state:'unknown',reason}],truncated:false};
}

function add(intervals,startTime,endTime,state,reason){
  if(startTime>=endTime)return;
  const previous=intervals.at(-1);
  // 每個經校正的長輪各有完成時間，連續兩輪也要保留分界。
  if(STATES.has(state)&&previous&&previous.endTime===startTime&&previous.state===state&&previous.reason===reason)previous.endTime=endTime;
  else intervals.push({startTime,endTime,state,reason});
}

const threshold=store=>refreshIntervalSeconds(store)*1000+MONITOR_STALE_AFTER_MS;
const heartbeatMs=300000;

// Hub 已核對本輪與 ACK；每間房仍須有同一程序的前輪成功，不能沿用重啟前的落盤紀錄。
function confirmedStart(prev,evidence,point,maxSilence){
  if(!evidence||!prev||prev.reason!=='talk_baseline'||prev.last_success!==evidence.previousSuccessAt||
    (evidence.kind!=='confirmed_idle'&&evidence.kind!=='recovered'))return null;
  const start=time(evidence.startedAt);
  if(!start||start.iso!==evidence.startedAt||start.milliseconds>point.milliseconds)return null;
  const delay=start.milliseconds-Date.parse(prev.last_success);
  return delay>=0&&delay<=maxSilence?start.iso:null;
}

// 僅查本次接收管道實際涵蓋的聊天室。記錄失敗或資料庫忙碌時不阻塞收訊及 worker ACK。
export function recordMonitorCoverage(store,id,state,reason,channel,at=new Date().toISOString(),evidence){
  try{
    if(state!=='off'&&store.setting(`monitor:${id}`,false)!==true)return;
    store.withoutWaiting(()=>{
      const maxSilence=threshold(store);
      if(channel&&channel!=='talk'){
        const chat=store.chat(id,channel);
        if(chat?.enabled&&chat.kind==='openchat')recordCoverage(store,id,channel,at,state,reason,maxSilence);
        return;
      }
      const rooms=store.db.prepare("SELECT id FROM chats WHERE account_id=? AND enabled=1"+(channel?" AND kind<>'openchat'":'')).all(id);
      // 同輪可能校正數十間房，合併成一次落盤。只有這裡持有的同步交易可以暫用快取。
      if(evidence&&channel==='talk'&&rooms.length>1&&!store.db.isTransaction){
        try{
          store.transaction(()=>{
            for(const chat of rooms)if(!recordCoverage(store,id,chat.id,at,state,reason,maxSilence,evidence,ownedBatch))throw new Error('coverage_batch_failed');
          });
        }catch{clearCoverage(store,id);}
      }else for(const chat of rooms)recordCoverage(store,id,chat.id,at,state,reason,maxSilence,channel==='talk'?evidence:null);
    });
  }catch{/* 歷史紀錄不能影響原有的接收與連線流程。 */}
}

// 只在狀態轉換時開新區段。最近確認時間留在記憶體，每五分鐘才落盤；異常重啟寧可少算。
export function recordCoverage(store,accountId,chatId,at,state,reason='unknown',maxSilence,evidence,batch){
  const key=`${accountId}\u0000${chatId}`,entries=cache(store);
  try{
    const point=time(at);if(!point||!STATES.has(state)||!REASON.test(reason)||point.milliseconds>Date.now()+5000)return false;
    const db=store.db,cacheable=batch===ownedBatch||db.isTransaction===false;
    if(!cacheable)entries.delete(key);
    const prev=entries.get(key)??db.prepare('SELECT id,start_time,last_success,state,reason FROM coverage_history WHERE account_id=? AND chat_id=? AND end_time IS NULL ORDER BY id DESC LIMIT 1').get(accountId,chatId);
    if(prev&&point.iso<(prev.last_success??prev.start_time))return false;
    if(prev?.state==='observed')maxSilence??=threshold(store);
    const stale=prev?.state==='observed'&&point.milliseconds-Date.parse(prev.last_success??prev.start_time)>maxSilence;
    if(prev&&!stale&&prev.state===state&&prev.reason===reason){
      if(state==='observed'){
        const saved=prev.saved??prev.last_success??prev.start_time;
        const persist=point.milliseconds-Date.parse(saved)>=heartbeatMs;
        if(persist)db.prepare('UPDATE coverage_history SET last_success=? WHERE id=? AND end_time IS NULL').run(point.iso,prev.id);
        if(cacheable)entries.set(key,{...prev,last_success:point.iso,saved:persist?point.iso:saved});
      }else if(cacheable)entries.set(key,prev);
      return true;
    }
    const chat=store.chat(accountId,chatId);if(!chat)return false;
    const startedAt=stale&&state==='observed'&&reason==='talk_baseline'&&chat.kind!=='openchat'
      ?confirmedStart(entries.get(key),evidence,point,maxSilence):null;
    // 外層可能是精靈的交易；只有真正落盤後才能使用快取，回滾時不可污染下次狀態。
    db.exec('SAVEPOINT coverage_change');
    try{
      const last=prev?.last_success??prev?.start_time;
      const uncertain=prev?.state==='observed'&&(stale||reason==='service_restart');
      if(prev){
        const until=startedAt??(uncertain?last:point.iso);
        const {changes}=db.prepare('UPDATE coverage_history SET end_time=?,last_success=? WHERE id=? AND end_time IS NULL AND state=? AND reason=? AND last_success IS ?')
          .run(until,prev.last_success,prev.id,prev.state,prev.reason,prev.saved??prev.last_success);
        if(changes!==1)throw new Error('前一段收訊紀錄已變更');
      }
      const insert=db.prepare('INSERT INTO coverage_history(account_id,chat_id,start_time,end_time,last_success,state,reason) VALUES(?,?,?,?,?,?,?)');
      // 閉合段不當作下一輪的成功基準，沿用現有 SQLite CHECK，成功時間只寫在新開的 observed。
      if(startedAt)insert.run(accountId,chatId,startedAt,point.iso,null,'observed','talk_'+evidence.kind);
      else if(uncertain&&last<point.iso)insert.run(accountId,chatId,last,point.iso,null,'unknown',reason==='service_restart'?'unconfirmed_restart':'receiver_stale');
      const success=state==='observed'?point.iso:null;
      const {lastInsertRowid}=insert.run(accountId,chatId,point.iso,null,success,state,reason);
      db.exec('RELEASE coverage_change');
      if(cacheable)entries.set(key,{id:lastInsertRowid,start_time:point.iso,last_success:success,state,reason});
      return true;
    }catch(error){db.exec('ROLLBACK TO coverage_change; RELEASE coverage_change');throw error;}
  }catch{entries.delete(key);return false;}
}

export function clearCoverage(store,accountId){
  const entries=caches.get(store);if(!entries)return;
  const prefix=`${accountId}\u0000`;for(const key of entries.keys())if(key.startsWith(prefix))entries.delete(key);
}

export function coverageHistory(store,accountId,chatId,startTime,endTime){
  const start=time(startTime),end=time(endTime);
  if(!start||!end||start.milliseconds>=end.milliseconds)throw new TypeError('coverage history needs an ISO UTC range.');
  const normalizedStart=start.iso,normalizedEnd=end.iso;
  try{
    const now=Date.now(),historicalEnd=Math.min(end.milliseconds,now);
    if(start.milliseconds>=now)return unknown(normalizedStart,normalizedEnd,'future');
    const historicalEndIso=new Date(historicalEnd).toISOString(),rows=store.db.prepare(`
      SELECT id,start_time,end_time,last_success,state,reason FROM coverage_history
      WHERE account_id=? AND chat_id=? AND start_time<? AND (end_time IS NULL OR end_time>=?)
      ORDER BY start_time ASC,id ASC LIMIT ?`).all(accountId,chatId,historicalEndIso,normalizedStart,MAX_ROWS+1);
    const truncated=rows.length>MAX_ROWS;
    const intervals=[],active=cache(store).get(`${accountId}\u0000${chatId}`);let cursor=start.milliseconds;
    for(const row of rows.slice(0,MAX_ROWS)){
      const rowStart=time(row.start_time),rowEnd=row.end_time?time(row.end_time):{milliseconds:historicalEnd};
      // 同一毫秒收到 gap 和下一次成功仍要顯示偵測點，不捏造遺失區間長度。
      if(row.state==='gap'&&row.end_time===row.start_time&&rowStart&&rowStart.milliseconds>=cursor){
        intervals.push({startTime:row.start_time,endTime:row.end_time,state:'gap',reason:'talk_full_sync'});continue;
      }
      if(rowStart&&row.state==='observed'&&!row.end_time){
        const success=time(active?.id===row.id?active.last_success:row.last_success)??rowStart;
        if(now-success.milliseconds>threshold(store)){
          const from=Math.max(cursor,rowStart.milliseconds),until=Math.min(historicalEnd,success.milliseconds);
          if(from>cursor)add(intervals,new Date(cursor).toISOString(),new Date(from).toISOString(),'unknown','no_history');
          if(until>from)add(intervals,new Date(from).toISOString(),new Date(until).toISOString(),'observed',row.reason);
          add(intervals,new Date(Math.max(from,until)).toISOString(),historicalEndIso,'unknown','receiver_stale');
          cursor=historicalEnd;continue;
        }
      }
      if(!rowStart||!rowEnd||!STATES.has(row.state)||rowEnd.milliseconds<=start.milliseconds||rowStart.milliseconds>=historicalEnd)continue;
      const clippedStart=Math.max(cursor,start.milliseconds,rowStart.milliseconds),clippedEnd=Math.min(historicalEnd,rowEnd.milliseconds);
      if(clippedStart>cursor)add(intervals,new Date(cursor).toISOString(),new Date(clippedStart).toISOString(),'unknown','no_history');
      if(clippedStart<clippedEnd){
        // 舊的一般觀察也可能使用 talk_recovered，只有獨立閉合且不帶心跳的區段才轉譯。
        const confirmed=row.state==='observed'&&row.end_time&&row.last_success===null&&
          (row.reason==='talk_confirmed_idle'||row.reason==='talk_recovered');
        add(intervals,new Date(clippedStart).toISOString(),new Date(clippedEnd).toISOString(),confirmed?row.reason.slice(5):row.state,REASON.test(row.reason)?row.reason:'unknown');
        cursor=Math.max(cursor,clippedEnd);
      }
    }
    if(cursor<historicalEnd)add(intervals,new Date(cursor).toISOString(),historicalEndIso,'unknown','no_history');
    if(historicalEnd<end.milliseconds)add(intervals,historicalEndIso,normalizedEnd,'unknown','future');
    if(!intervals.length)return unknown(normalizedStart,normalizedEnd,end.milliseconds>now?'future':'no_history');
    return {startTime:normalizedStart,endTime:normalizedEnd,intervals,truncated};
  }catch{return unknown(normalizedStart,normalizedEnd,end.milliseconds>Date.now()?'future':'no_history');}
}
