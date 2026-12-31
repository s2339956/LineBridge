import {createHmac,randomBytes} from 'node:crypto';
import {fail,HubError} from './errors.mjs';

const DAY=86400000,OFFSET=8*3600000,MAX_DELAY=2147483647;
const frequencies=new Set(['off','daily','weekly']),statuses=new Set(['ok','failed','running','interrupted']);
const identifier=value=>typeof value==='string'&&value.length>0&&value.length<=150;
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.getPrototypeOf(value)===Object.prototype;
const unavailable=()=>fail(409,'talk_report_unavailable','Talk reports are unavailable for this chat.');
const changed=()=>fail(409,'talk_report_changed','The Talk report setting changed. Refresh it before trying again.');

export function initializeTalkReports(db){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.exec(`CREATE TABLE IF NOT EXISTS talk_report_settings(
      account_id TEXT NOT NULL,chat_id TEXT NOT NULL,frequency TEXT NOT NULL DEFAULT 'off' CHECK(frequency IN ('off','daily','weekly')),
      revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),identity_tag TEXT,next_at TEXT,last_period TEXT,running_token TEXT,
      PRIMARY KEY(account_id,chat_id),FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE,
      CHECK(identity_tag IS NULL OR length(identity_tag)=64 AND identity_tag NOT GLOB '*[^0-9a-f]*'),
      CHECK(frequency<>'off' OR identity_tag IS NULL AND next_at IS NULL AND running_token IS NULL)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS talk_report_runs(
      id INTEGER PRIMARY KEY AUTOINCREMENT,account_id TEXT NOT NULL,chat_id TEXT NOT NULL,at TEXT NOT NULL,
      frequency TEXT NOT NULL CHECK(frequency IN ('daily','weekly')),period TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('ok','failed','running','interrupted')),
      checked INTEGER NOT NULL DEFAULT 0 CHECK(checked>=0),matched INTEGER NOT NULL DEFAULT 0 CHECK(matched>=0),
      missing INTEGER NOT NULL DEFAULT 0 CHECK(missing>=0),local_only INTEGER CHECK(local_only IS NULL OR local_only>=0),
      duplicates INTEGER NOT NULL DEFAULT 0 CHECK(duplicates>=0),eligible_backfill INTEGER NOT NULL DEFAULT 0 CHECK(eligible_backfill>=0),
      gaps INTEGER NOT NULL DEFAULT 0 CHECK(gaps>=0),stale INTEGER NOT NULL DEFAULT 0 CHECK(stale>=0),retries INTEGER NOT NULL DEFAULT 0 CHECK(retries>=0),
      latency_count INTEGER NOT NULL DEFAULT 0 CHECK(latency_count>=0),latency_median REAL,latency_max REAL,latency_over30s INTEGER NOT NULL DEFAULT 0 CHECK(latency_over30s>=0),
      FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS talk_report_due ON talk_report_settings(next_at,account_id,chat_id) WHERE frequency<>'off';
    CREATE INDEX IF NOT EXISTS talk_report_room ON talk_report_runs(account_id,chat_id,id DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS talk_report_once ON talk_report_runs(account_id,chat_id,frequency,period);
    CREATE TRIGGER IF NOT EXISTS talk_report_chat_disabled AFTER UPDATE OF enabled ON chats
    WHEN old.enabled IS NOT new.enabled AND new.enabled=0 BEGIN
      UPDATE talk_report_settings SET frequency='off',revision=revision+1,identity_tag=NULL,next_at=NULL,running_token=NULL
      WHERE account_id=new.account_id AND chat_id=new.id AND frequency<>'off';
    END;
    CREATE TRIGGER IF NOT EXISTS talk_report_monitor_inserted AFTER INSERT ON settings
    WHEN new.key LIKE 'monitor:%' AND new.value='false' BEGIN
      UPDATE talk_report_settings SET frequency='off',revision=revision+1,identity_tag=NULL,next_at=NULL,running_token=NULL
      WHERE account_id=substr(new.key,9) AND frequency<>'off';
    END;
    CREATE TRIGGER IF NOT EXISTS talk_report_monitor_stopped AFTER UPDATE OF value ON settings
    WHEN new.key LIKE 'monitor:%' AND new.value='false' AND old.value IS NOT new.value BEGIN
      UPDATE talk_report_settings SET frequency='off',revision=revision+1,identity_tag=NULL,next_at=NULL,running_token=NULL
      WHERE account_id=substr(new.key,9) AND frequency<>'off';
    END;`);
    // 已開始但未完成的程序不能在重啟後重跑同一期。
    db.prepare("UPDATE talk_report_runs SET status='interrupted' WHERE status='running'").run();
    db.prepare('UPDATE talk_report_settings SET running_token=NULL').run();
    db.exec(`DELETE FROM talk_report_runs WHERE id IN (
      SELECT id FROM (SELECT id,row_number() OVER(PARTITION BY account_id,chat_id ORDER BY id DESC) AS position FROM talk_report_runs)
      WHERE position>30)`);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
}

function requestInput(value){
  if(!plain(value))fail(400,'invalid_input','Invalid Talk report request.');
  const keys=Object.keys(value).sort().join(',');
  if(value.action==='list'&&keys==='action')return value;
  if(value.action==='configure'&&keys==='action,confirmed,frequency,revision'&&frequencies.has(value.frequency)&&
    integer(value.revision)&&value.confirmed===true)return value;
  fail(400,'invalid_input','Invalid Talk report request.');
}

function period(frequency,now=Date.now()){
  const local=new Date(now+OFFSET),year=local.getUTCFullYear(),month=local.getUTCMonth(),date=local.getUTCDate();
  let start=Date.UTC(year,month,date)-OFFSET;
  if(frequency==='weekly')start-=((local.getUTCDay()+6)%7)*DAY;
  const next=start+(frequency==='weekly'?7*DAY:DAY),day=new Date(start+OFFSET).toISOString().slice(0,10);
  return {key:`${frequency}:${day}`,start,next};
}

function tag(vault,id,mid){
  if(!Buffer.isBuffer(vault?.key)||vault.key.length!==32||!identifier(mid))return null;
  return createHmac('sha256',vault.key).update(JSON.stringify(['LineBridge.talk-report-owner.v1',id,mid])).digest('hex');
}

function row(store,id,chatId){
  return store.db.prepare('SELECT * FROM talk_report_settings WHERE account_id=? AND chat_id=?').get(id,chatId);
}

function room(store,id,chatId){
  return store.db.prepare(`SELECT a.kind AS account_kind,a.connected,c.kind AS chat_kind,c.enabled
    FROM accounts a JOIN chats c ON c.account_id=a.id WHERE a.id=? AND c.id=?`).get(id,chatId);
}

function coverage(store,id,chatId){
  const value=store.setting(`monitorRoomsSince:${id}`,null),stamp=plain(value)?value[chatId]:null,time=typeof stamp==='string'?Date.parse(stamp):NaN;
  return Number.isFinite(time)&&new Date(time).toISOString()===stamp&&time<=Date.now()?stamp:null;
}

function live(hub,id,chatId,expectedTag){
  const {store}=hub,base=room(store,id,chatId),runtime=hub.runtime?.get(id),driver=runtime?.driver;
  const monitorRevision=store.setting(`monitorRevision:${id}`,0),scopeRevision=store.setting(`chatScopeRevision:${id}`,0);
  const ownerTag=tag(hub.vault,id,runtime?.profile?.mid);
  if(!base||!['line','demo'].includes(base.account_kind)||!['direct','group'].includes(base.chat_kind)||base.enabled!==1||
    store.setting(`monitor:${id}`,false)!==true||!integer(monitorRevision)||!integer(scopeRevision))return {kind:'revoke'};
  // 啟動或斷線時尚未取得 MID 只能暫停；只有已取得的新 MID 不符才撤銷原核准。
  if(!runtime||!ownerTag)return {kind:'offline'};
  if(expectedTag&&ownerTag!==expectedTag)return {kind:'revoke'};
  if(hub.stopping||base.connected!==1||runtime.status!=='connected'||!driver?.ready||runtime.monitorRevision!==monitorRevision||!coverage(store,id,chatId))return {kind:'offline'};
  return {kind:'ready',runtime,driver,ownerTag,monitorRevision,scopeRevision,coverageSince:coverage(store,id,chatId)};
}

function report(row){
  return {at:row.at,frequency:row.frequency,status:statuses.has(row.status)?row.status:'failed',checked:row.checked,matched:row.matched,
    missing:row.missing,localOnly:row.local_only,duplicates:row.duplicates,eligibleBackfill:row.eligible_backfill,gaps:row.gaps,stale:row.stale,retries:row.retries,
    latency:{count:row.latency_count,medianMs:row.latency_median,maxMs:row.latency_max,over30s:row.latency_over30s}};
}

function snapshot(store,id,chatId){
  const setting=row(store,id,chatId),runs=store.db.prepare(`SELECT at,frequency,status,checked,matched,missing,local_only,duplicates,
    eligible_backfill,gaps,stale,retries,latency_count,latency_median,latency_max,latency_over30s FROM talk_report_runs
    WHERE account_id=? AND chat_id=? ORDER BY id DESC LIMIT 30`).all(id,chatId);
  return {frequency:setting?.frequency??'off',revision:setting?.revision??0,nextAt:setting?.frequency&&setting.frequency!=='off'?setting.next_at:null,reports:runs.map(report)};
}

function metric(value){return typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=Number.MAX_SAFE_INTEGER?value:null;}
function summary(value){
  if(!plain(value))return null;
  const checked=integer(value.upstreamTotal)?value.upstreamTotal:value.checked;
  const latency=value.latency,count=latency?.count,median=latency?.medianMs,max=latency?.maxMs,over=latency?.over30s;
  if(![checked,value.matched,value.missing,value.duplicates,value.eligibleBackfill].every(integer)||value.localOnly!==null&&!integer(value.localOnly)||
    !integer(count)||!integer(over)||metric(median)===null&&median!==null||metric(max)===null&&max!==null||
    (count===0)!==(median===null&&max===null)||value.matched>checked||value.missing>checked||value.duplicates>checked||
    value.eligibleBackfill>value.missing||count>value.matched||over>count||count>0&&median>max)return null;
  return {checked,matched:value.matched,missing:value.missing,localOnly:value.localOnly,duplicates:value.duplicates,
    eligibleBackfill:value.eligibleBackfill,latency:{count,median,max,over}};
}

export class TalkReports{
  constructor(hub,admin){this.hub=hub;this.admin=admin;this.running=false;this.generation=0;this.pending=null;this.closed=false;}
  clearTimer(){clearTimeout(this.timer);this.timer=null;}
  close(){this.clearTimer();this.closed=true;this.generation++;}
  schedule(ms){
    if(this.closed||this.hub.stopping)return;
    clearTimeout(this.timer);this.timer=setTimeout(()=>{this.timer=null;void this.tick();},Math.max(0,Math.min(ms,MAX_DELAY)));this.timer.unref?.();
  }
  wake(){this.clearTimer();this.closed=false;if(!this.hub.stopping)this.scheduleNext();}
  scheduleNext(fallback){
    if(this.closed||this.hub.stopping)return;
    try{
      const next=this.hub.store.withoutWaiting(()=>this.hub.store.db.prepare("SELECT MIN(next_at) AS at FROM talk_report_settings WHERE frequency<>'off'").get().at);
      if(!next&&!this.pending)return;
      const delay=Date.parse(next)-Date.now();this.schedule(fallback??(Number.isFinite(delay)?Math.max(0,delay):60000));
    }catch{this.schedule(fallback??60000);}
  }
  request(id,chatId,value){
    if(!this.admin||this.admin.admin!==true||!identifier(this.admin.id))fail(403,'scope_denied','Only the local administrator may configure Talk reports.');
    if(!identifier(id)||!identifier(chatId))fail(400,'invalid_input','Invalid Talk report request.');
    const input=requestInput(value),{store}=this.hub;
    try{
      if(!room(store,id,chatId))unavailable();
      if(input.action==='list')return store.withoutWaiting(()=>snapshot(store,id,chatId));
      const output=store.withoutWaiting(()=>store.transaction(()=>{
        const current=row(store,id,chatId),revision=current?.revision??0;
        if(!integer(revision))unavailable();if(revision!==input.revision)changed();
        const nextRevision=revision+1;if(!Number.isSafeInteger(nextRevision))unavailable();
        if(input.frequency==='off'){
          store.db.prepare(`INSERT INTO talk_report_settings(account_id,chat_id,frequency,revision)
            VALUES(?,?,'off',?) ON CONFLICT(account_id,chat_id) DO UPDATE SET frequency='off',revision=excluded.revision,identity_tag=NULL,next_at=NULL,running_token=NULL`)
            .run(id,chatId,nextRevision);
        }else{
          const active=live(this.hub,id,chatId,current?.identity_tag);if(active.kind!=='ready')unavailable();
          const window=period(input.frequency),done=store.db.prepare(`SELECT 1 FROM talk_report_runs
            WHERE account_id=? AND chat_id=? AND frequency=? AND period=?`).get(id,chatId,input.frequency,window.key);
          const nextAt=done?window.next:Date.now();
          store.db.prepare(`INSERT INTO talk_report_settings(account_id,chat_id,frequency,revision,identity_tag,next_at,last_period,running_token)
            VALUES(?,?,?,?,?,?,?,NULL) ON CONFLICT(account_id,chat_id) DO UPDATE SET frequency=excluded.frequency,revision=excluded.revision,
            identity_tag=excluded.identity_tag,next_at=excluded.next_at,running_token=NULL`).run(id,chatId,input.frequency,nextRevision,active.ownerTag,new Date(nextAt).toISOString(),current?.last_period??null);
        }
        store.audit(this.admin.id,'talk.report-configure',id,chatId,'ok',{frequency:input.frequency,revision:nextRevision});
        return snapshot(store,id,chatId);
      }));
      this.wake();return output;
    }catch(error){
      if(error instanceof HubError)throw error;unavailable();
    }
  }
  disable(id,chatId,revision){
    const {store}=this.hub;
    return store.db.prepare(`UPDATE talk_report_settings SET frequency='off',revision=revision+1,identity_tag=NULL,next_at=NULL,running_token=NULL
      WHERE account_id=? AND chat_id=? AND revision=? AND frequency<>'off'`).run(id,chatId,revision).changes===1;
  }
  claim(){
    const {store}=this.hub,now=Date.now(),candidates=store.db.prepare("SELECT * FROM talk_report_settings WHERE frequency<>'off' AND next_at<=? ORDER BY next_at,account_id,chat_id LIMIT 32").all(new Date(now).toISOString());
    this.deferred=candidates.length>0;
    for(const candidate of candidates){
      const before=live(this.hub,candidate.account_id,candidate.chat_id,candidate.identity_tag);
      if(before.kind==='revoke'){this.disable(candidate.account_id,candidate.chat_id,candidate.revision);continue;}
      if(before.kind!=='ready'){
        // 離線房短暫退避，避免它長期卡住同一佇列後方的在線房。
        store.db.prepare(`UPDATE talk_report_settings SET next_at=? WHERE account_id=? AND chat_id=? AND revision=? AND frequency=?`)
          .run(new Date(now+60000).toISOString(),candidate.account_id,candidate.chat_id,candidate.revision,candidate.frequency);
        continue;
      }
      const claimed=store.transaction(()=>{
      const current=row(store,candidate.account_id,candidate.chat_id);
      if(!current||current.revision!==candidate.revision||current.frequency!==candidate.frequency||current.running_token)return null;
      const state=live(this.hub,candidate.account_id,candidate.chat_id,current.identity_tag);
      if(state.kind!=='ready')return null;
      const window=period(current.frequency,now);
      const done=store.db.prepare(`SELECT 1 FROM talk_report_runs WHERE account_id=? AND chat_id=? AND frequency=? AND period=?`).get(
        candidate.account_id,candidate.chat_id,current.frequency,window.key);
      if(done){store.db.prepare('UPDATE talk_report_settings SET last_period=?,next_at=? WHERE account_id=? AND chat_id=? AND revision=?')
        .run(window.key,new Date(window.next).toISOString(),candidate.account_id,candidate.chat_id,current.revision);return null;}
      const token=randomBytes(24).toString('base64url'),at=new Date(now).toISOString();
      const reportId=store.db.prepare(`INSERT INTO talk_report_runs(account_id,chat_id,at,frequency,period,status)
        VALUES(?,?,?,?,?,'running')`).run(candidate.account_id,candidate.chat_id,at,current.frequency,window.key).lastInsertRowid;
      const changed=store.db.prepare(`UPDATE talk_report_settings SET last_period=?,next_at=?,running_token=?
        WHERE account_id=? AND chat_id=? AND revision=? AND frequency=? AND running_token IS NULL`).run(window.key,new Date(window.next).toISOString(),token,
          candidate.account_id,candidate.chat_id,current.revision,current.frequency).changes;
      if(changed!==1)throw new Error('talk_report_claim_changed');
      return {id:candidate.account_id,chatId:candidate.chat_id,frequency:current.frequency,revision:current.revision,token,reportId,window,atMs:now,state,generation:this.generation};
      });
      if(claimed)return claimed;
    }
    return null;
  }
  active(claim){
    if(this.closed||this.hub.stopping||claim.generation!==this.generation)return false;
    try{
      const current=row(this.hub.store,claim.id,claim.chatId),state=live(this.hub,claim.id,claim.chatId,current?.identity_tag);
      return current?.revision===claim.revision&&current.frequency===claim.frequency&&current.running_token===claim.token&&state.kind==='ready'&&
        state.runtime===claim.state.runtime&&state.driver===claim.state.driver&&state.monitorRevision===claim.state.monitorRevision&&
        state.scopeRevision===claim.state.scopeRevision&&state.coverageSince===claim.state.coverageSince;
    }catch{return false;}
  }
  anomalies(claim){
    const end=new Date(claim.atMs).toISOString(),start=new Date(claim.atMs-(claim.frequency==='weekly'?7*DAY:DAY)).toISOString();
    const {gaps,stale,retries}=this.hub.store.db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN state='gap' THEN 1 ELSE 0 END),0) gaps,
      COALESCE(SUM(CASE WHEN reason='receiver_stale' THEN 1 ELSE 0 END),0) stale,
      COALESCE(SUM(CASE WHEN reason='receiver_retry' THEN 1 ELSE 0 END),0) retries
      FROM coverage_history WHERE account_id=? AND chat_id=? AND start_time<? AND COALESCE(end_time,?)>?`).get(
        claim.id,claim.chatId,end,end,start);
    return {gaps,stale,retries};
  }
  finish(claim,status,data){
    const {store}=this.hub;
    store.transaction(()=>{
      // 取得寫鎖後再確認一次，撤權或換帳只能留下中斷狀態。
      if(!this.active(claim))status='interrupted';
      if(status!=='ok')data=null;
      const {gaps,stale,retries}=data?this.anomalies(claim):{gaps:0,stale:0,retries:0};
      store.db.prepare(`UPDATE talk_report_runs SET status=?,checked=?,matched=?,missing=?,local_only=?,duplicates=?,eligible_backfill=?,gaps=?,stale=?,retries=?,
        latency_count=?,latency_median=?,latency_max=?,latency_over30s=? WHERE id=? AND account_id=? AND chat_id=? AND status='running'`).run(status,
          data?.checked??0,data?.matched??0,data?.missing??0,data?data.localOnly:null,data?.duplicates??0,data?.eligibleBackfill??0,gaps,stale,retries,
          data?.latency.count??0,data?.latency.median??null,data?.latency.max??null,data?.latency.over??0,claim.reportId,claim.id,claim.chatId);
      store.db.prepare('UPDATE talk_report_settings SET running_token=NULL WHERE account_id=? AND chat_id=? AND revision=? AND running_token=?')
        .run(claim.id,claim.chatId,claim.revision,claim.token);
      const state=live(this.hub,claim.id,claim.chatId,row(store,claim.id,claim.chatId)?.identity_tag);
      if(state.kind==='revoke')this.disable(claim.id,claim.chatId,claim.revision);
      store.db.prepare(`DELETE FROM talk_report_runs WHERE id IN (SELECT id FROM talk_report_runs WHERE account_id=? AND chat_id=?
        ORDER BY id DESC LIMIT -1 OFFSET 30)`).run(claim.id,claim.chatId);
    });
  }
  flush(){
    if(!this.pending)return true;
    const [claim,status,data]=this.pending;
    try{this.hub.store.withoutWaiting(()=>this.finish(claim,status,data));this.pending=null;return true;}catch{return false;}
  }
  async tick(){
    if(this.closed||this.running||this.hub.stopping)return false;
    this.running=true;let claim,processed=false;
    try{
      if(!this.flush())return false;
      claim=this.hub.store.withoutWaiting(()=>this.claim());if(!claim)return false;processed=true;
      const active=()=>this.active(claim);let data,status;
      try{data=summary(await this.hub.inspectScheduled(claim.id,claim.chatId,active));status=data?'ok':'failed';}
      catch{status='failed';}
      try{this.hub.store.withoutWaiting(()=>this.finish(claim,status,data));}
      catch{this.pending=[claim,status,data];}
      return true;
    }catch{return processed;}
    finally{this.running=false;this.scheduleNext(this.pending?1000:claim||this.deferred?50:60000);this.deferred=false;}
  }
}
