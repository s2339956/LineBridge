const DAYS=30,dayNow=()=>Math.floor(Date.now()/86400000);
const counters=['rounds','success','idle','failed','timeouts','fullSyncs','gaps','checks','missing','inserted'];
const metrics=['totalMs','upstreamMs','oldestLagMs','captureMs','checkpointMs'];
// 每個桶記錄含上限的樣本數。落盤後不得改變索引語意，最後一桶以上用實測最大值。
const limits=[0,1,2,5,10,20,50,100,200,500,1000,2000,5000,10000,20000,30000,45000,60000,75000,90000,
  120000,150000,180000,240000,300000,600000,1800000,3600000,21600000,86400000,604800000,2592000000,Infinity];
const pending=new WeakMap(),cleaned=new WeakMap();
const valid=n=>Number.isSafeInteger(n)&&n>=0;

export function initializeTalkQuality(db){
  try{
    db.exec(`CREATE TABLE IF NOT EXISTS talk_quality(
      account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      day INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(account_id,day)) WITHOUT ROWID`);
    const today=dayNow();
    db.prepare('DELETE FROM talk_quality WHERE day<?').run(today-DAYS+1);
    cleaned.set(db,today);
  }catch{} // 診斷資料不可阻擋啟動，下一批再嘗試。
}

function empty(){
  const data=Object.fromEntries(counters.map(key=>[key,0]));
  for(const key of metrics)data[key]={sum:0,max:0,bins:limits.map(()=>0)};
  return data;
}

// 只合併已知數值欄位，不將事件、對帳識別或資料庫中的自由文字帶到回應或下一批。
function merge(target,source){
  if(typeof source==='string')try{source=JSON.parse(source);}catch{return;}
  for(const key of counters)if(valid(source?.[key]))target[key]+=source[key];
  for(const key of metrics){
    const from=source?.[key],to=target[key];
    if(!valid(from?.sum)||!valid(from.max)||!Array.isArray(from.bins)||from.bins.length!==limits.length||!from.bins.every(valid))continue;
    to.sum+=from.sum;to.max=Math.max(to.max,from.max);
    for(let i=0;i<limits.length;i++)to.bins[i]+=from.bins[i];
  }
}

function schedule(store,state){
  state.timer=setTimeout(()=>flushTalkQuality(store),60000);
  state.timer.unref();
}

function batch(store,id){
  let state=pending.get(store);
  if(!state){state={accounts:new Map()};pending.set(store,state);}
  if(!state.timer)schedule(store,state);
  let days=state.accounts.get(id);
  if(!days){days=new Map();state.accounts.set(id,days);}
  const day=dayNow();
  if(!days.has(day))days.set(day,empty());
  return days.get(day);
}

export function recordTalkRound(store,id,round){
  if(!['success','idle','failed'].includes(round?.outcome)||!valid(round.totalMs))return;
  const data=batch(store,id);
  data.rounds++;data[round.outcome]++;
  if(round.timeout===true)data.timeouts++;
  if(round.fullSync===true)data.fullSyncs++;
  if(round.gap===true)data.gaps++;
  for(const key of metrics){
    const ms=round[key];if(!valid(ms))continue;
    const metric=data[key];
    metric.sum+=ms;metric.max=Math.max(metric.max,ms);metric.bins[limits.findIndex(limit=>ms<=limit)]++;
  }
}

export function recordTalkCheck(store,id,result){
  if(result?.action==='preview'&&valid(result.missing)&&result.missing<=100){
    const data=batch(store,id);data.checks++;data.missing+=result.missing;
  }else if(result?.action==='apply'&&valid(result.inserted)&&result.inserted<=100)batch(store,id).inserted+=result.inserted;
}

export function clearTalkQuality(store,id){
  const state=pending.get(store);
  if(state?.accounts.delete(id)&&!state.accounts.size){clearTimeout(state.timer);pending.delete(store);}
}

export function flushTalkQuality(store){
  const state=pending.get(store);
  if(!state)return;
  clearTimeout(state.timer);state.timer=null;
  const today=dayNow(),{db}=store;
  // 即使一直無法取得寫鎖，記憶體也只保留最近 30 個 UTC 日的固定大小彙總。
  for(const [id,days] of state.accounts){
    for(const day of days.keys())if(day<today-DAYS+1||day>today)days.delete(day);
    if(!days.size)state.accounts.delete(id);
  }
  try{
    store.withoutWaiting(()=>{
      if(db.isTransaction)return;
      if(cleaned.get(db)!==today)initializeTalkQuality(db);
      store.transaction(()=>{
        const load=db.prepare('SELECT data FROM talk_quality WHERE account_id=? AND day=?');
        const save=db.prepare('INSERT OR REPLACE INTO talk_quality(account_id,day,data) VALUES(?,?,?)');
        for(const [id,days] of state.accounts){
          if(!store.account(id))continue;
          for(const [day,delta] of days){
            const data=empty();
            merge(data,load.get(id,day)?.data);merge(data,delta);
            save.run(id,day,JSON.stringify(data));
          }
        }
      });
      state.accounts.clear();
    });
  }catch{cleaned.delete(db);} // 寫鎖忙或資料表失效，下批重試，收訊流程不等待也不重送。
  if(!state.accounts.size)pending.delete(store);
  else if(db.isOpen)schedule(store,state);
}

function summarize({sum,max,bins}){
  const count=bins.reduce((n,value)=>n+value,0);
  function rank(percent){
    let left=Math.ceil(count*percent/100);
    if(!left)return null;
    for(let i=0;i<bins.length;i++)if((left-=bins[i])<=0)return limits[i]===Infinity?max:limits[i];
  }
  return {count,avg:count?sum/count:null,p50:rank(50),p95:rank(95),p99:rank(99)};
}

export function talkQuality(store,id){
  const today=dayNow(),first=today-DAYS+1,data=empty();
  try{
    const rows=store.withoutWaiting(()=>store.db.prepare('SELECT data FROM talk_quality WHERE account_id=? AND day BETWEEN ? AND ?').all(id,first,today));
    for(const row of rows)merge(data,row.data);
  }catch{} // 無法讀取時仍可顯示尚未落盤的樣本。
  for(const [day,delta] of pending.get(store)?.accounts.get(id)??[])if(day>=first&&day<=today)merge(data,delta);
  for(const key of metrics)data[key]=summarize(data[key]);
  return {days:DAYS,...data};
}

// 一個 Talk 接收器涵蓋多個房間，只計入至少一間指定房間有「未知」紀錄的聯集。
// 未結束的區間仍可能由原輪 ACK 校正；資料量超過上限時不以部分結果冒充總和。
export function unconfirmedDuration(store,id){
  const now=Date.now(),first=(dayNow()-DAYS+1)*86400000;
  try{
    const rows=store.withoutWaiting(()=>store.db.prepare(`SELECT DISTINCT h.start_time,h.end_time
      FROM coverage_history h JOIN chats c ON c.account_id=h.account_id AND c.id=h.chat_id
      WHERE h.account_id=? AND h.state='unknown' AND h.end_time>? AND h.start_time<?
        AND c.enabled=1 AND c.kind<>'openchat' LIMIT 4097`).all(id,new Date(first).toISOString(),new Date(now).toISOString()));
    if(rows.length>4096)return null;
    let last=first,total=0;
    for(const row of rows.sort((a,b)=>a.start_time<b.start_time?-1:a.start_time>b.start_time?1:0)){
      const start=Date.parse(row.start_time),end=Math.min(now,Date.parse(row.end_time));
      if(!Number.isFinite(start+end)||start>end)return null;
      total+=Math.max(0,end-Math.max(last,start));last=Math.max(last,end);
    }
    return total;
  }catch{return null;}
}
