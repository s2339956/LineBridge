import {normalizeMessage} from '../server/drivers.mjs';
import timers from 'node:timers/promises';
import {MONITOR_STALE_AFTER_MS,TALK_POLL_TIMEOUT_MS,DEFAULT_REFRESH_INTERVAL_SECONDS,TALK_REARM_MS,TALK_IDLE_EXPIRY_MIN_MS,talkRearmDelayMs,monitorRetryMs} from '../server/monitor-policy.mjs';
import {rpcDiagnostic} from '../server/rpc-transport.mjs';
import {accountDiagnostic} from '../server/account-health.mjs';
import {TalkRound} from './talk-progress.mjs';
import {SquareSync} from './square-sync.mjs';
export {SQUARE_BASELINE_PAGE_DELAY_MS,SQUARE_BASELINE_MAX_PAGES,SQUARE_BASELINE_BURST_MS} from './square-sync.mjs';

export function talkChatId(message,ownMid){
  return message.to===ownMid ? String(message.from ?? '') : String(message.to ?? '');
}
export function nextTalkCursor(previous,response){
  const result={...previous},op=response.operationResponse;
  if(response.fullSyncResponse?.nextRevision!=null)result.revision=response.fullSyncResponse.nextRevision;
  if(op?.globalEvents?.lastRevision!=null)result.globalRev=op.globalEvents.lastRevision;
  if(op?.individualEvents?.lastRevision!=null)result.individualRev=op.individualEvents.lastRevision;
  for(const event of op?.operations ?? [])if(event.revision!=null)result.revision=event.revision;
  return result;
}
const pause=(ms,signal)=>timers.setTimeout(ms,undefined,{signal}).catch(error=>{if(!signal.aborted)throw error;});
const errorNames=new Set(['Error','TimeoutError','AbortError','TypeError','RequestError','ClientClosed']);
const networkCodes=new Set(['ECONNRESET','ECONNREFUSED','ETIMEDOUT','ENOTFOUND','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_BODY_TIMEOUT','UND_ERR_SOCKET']);
const protocolCodes=new Set(['NOT_AUTHORIZED_DEVICE','AUTHENTICATION_FAILED','NOT_AUTHORIZED','FORBIDDEN','NOT_FOUND','INTERNAL_ERROR','INVALID_PARAMETER','MUST_REFRESH_V3_TOKEN','EXCESSIVE_ACCESS','NOT_IMPLEMENTED','UNKNOWN']);
export function pollDiagnostic(error,stage,elapsedMs,pollTimeoutMs,retryInMs){
  // Never copy messages, stacks, URLs, headers, payloads, or arbitrary codes.
  // In particular, SDK parse failures embed raw response headers and bodies.
  const errorName=errorNames.has(error?.name)?error.name:'UnknownError';
  const candidate=error?.code??error?.cause?.code;
  const upstream=error?.data?.errorCode??error?.data?.code;
  const code=networkCodes.has(candidate)?candidate:protocolCodes.has(upstream)?upstream:undefined;
  const transport=rpcDiagnostic(error);
  const httpFailed=transport.httpStatus!==undefined&&(transport.httpStatus<200||transport.httpStatus>=300);
  const kind=stage==='checkpoint'?'storage':stage==='capture'?'capture':errorName==='TimeoutError'?'timeout':errorName==='AbortError'||errorName==='ClientClosed'?'cancelled':networkCodes.has(code)?'network':transport.httpStatus===429?'rate_limit':httpFailed?'http':transport.responseParse||errorName==='RequestError'?'protocol':'unknown';
  return {kind,stage,errorName,...(code?{code}:{}),elapsedMs,pollTimeoutMs,retryInMs,...transport};
}
const permanentDecrypt=new Set(['NoE2EEKey','No E2EEKey','Not support E2EE']);
const transientCodes=new Set(['EXCESSIVE_ACCESS','SERVER_BUSY','INTERNAL_ERROR','SYSTEM_ERROR','DB_FAILED','MAINTENANCE_ERROR','CONGESTION_CONTROL','SHOULD_RETRY','MUST_REFRESH_V3_TOKEN']);
// Missing or unsupported keys, crypto/authentication-tag failures and SDK type
// errors are permanent. Timeouts, cancellation, network (fetch TypeError with a
// cause), throttling, 5xx, auth refresh and storage-ACK failures may succeed later.
export function transientDecryptError(error){
  if(!error||typeof error!=='object'||permanentDecrypt.has(error.name))return false;
  const meta=rpcDiagnostic(error),code=error.data?.errorCode??error.data?.code;
  return ['TimeoutError','AbortError','ClientClosed','RefreshError'].includes(error.name)||networkCodes.has(error.code??error.cause?.code)||
    error.name==='TypeError'&&error.cause instanceof Error||error.message==='vault_write_failed'||
    meta.httpStatus===429||meta.httpStatus>=500||meta.retryAfterMs!==undefined||
    error.name==='RequestError'&&(transientCodes.has(code)||accountDiagnostic(error).kind==='auth');
}

// Bounded polling avoids the library's unhandled push-loop failures. There are
// no read receipts or send calls in this listener. Cursors advance after durable ACK.
export class LiveMonitor {
  constructor(driver,event,capture,{refreshIntervalMs=DEFAULT_REFRESH_INTERVAL_SECONDS*1000,talkRearmMs=TALK_REARM_MS,diagnostics=false,onTalkProgress=()=>{},onTalkSamples,random=Math.random,pollJitter=Math.random}={}){this.driver=driver;this.event=event;this.onTalkSamples=onTalkSamples;this.reportTalk=value=>{if(this.active)onTalkProgress(value);};this.capture=capture;this.diagnostics=diagnostics;this.random=random;this.pollJitter=pollJitter;this.talkRearmMs=talkRearmMs;this.active=true;this.abort=new AbortController();this.intervalChanged=new AbortController();this.refreshIntervalMs=refreshIntervalMs;this.allowed=new Map();this.rooms=new Map();this.pollStates=new Map();this.square=new SquareSync(this);this.talkTask=this.talkLoop();}
  setRefreshInterval(ms){this.refreshIntervalMs=ms;this.intervalChanged.abort();this.intervalChanged=new AbortController();}
  async waitForNextPoll(signal,{jitter=false}={}){
    const since=Date.now(),factor=jitter?0.8+0.4*this.pollJitter():1;
    while(!signal.aborted){
      // The wall clock can step back mid-wait: a completed pause ends the wait, and
      // only an interval change re-measures it, never beyond the full interval.
      const changed=this.intervalChanged.signal,remaining=Math.round(this.refreshIntervalMs*factor)-Math.max(0,Date.now()-since);if(remaining<=0)return;
      await pause(remaining,AbortSignal.any([signal,changed]));if(!changed.aborted)return;
    }
  }
  update(chats){
    // 自動探索會重送相同清單。只在指定範圍異動時作廢樣本，取消後重新指定也算異動。
    if(this.onTalkSamples&&(chats.length!==this.allowed.size||chats.some(c=>this.allowed.get(c.id)?.kind!==c.kind)))this.sampleScope=Symbol();
    this.allowed=new Map(chats.map(c=>[c.id,c]));
    if(this.waitingTalk?.probe&&!this.hasTalk())this.waitingTalk.probe.abort();
    this.square.update(chats);
  }
  stop(){this.active=false;this.waitingTalk?.probe?.abort();this.pendingNames?.clear();this.abort.abort();for(const room of this.rooms.values())room.stop();}
  async done(){await Promise.all([this.talkTask,this.square.task]);}
  retryDelay(attempt,error){return monitorRetryMs(attempt,rpcDiagnostic(error).retryAfterMs,this.random);}
  diagnostic(...args){return pollDiagnostic(...args);}
  request(signal,operation){signal.throwIfAborted();return this.driver.monitorRequest?this.driver.monitorRequest(signal,operation):operation();}
  status(channel,status,error,success=false,details={}){
    if(!this.active)return;
    const now=new Date().toISOString(),previous=this.pollStates.get(channel);
    const state={channel,status,error:success&&!details.keepError?undefined:error??previous?.error,lastPoll:now,
      source:channel==='talk'?'talk':details.source??previous?.source??'room_events',
      lastAttemptAt:status==='polling'?now:previous?.lastAttemptAt??null,
      lastSuccessAt:success?now:previous?.lastSuccessAt??null,
      ready:success?status==='running':previous?.ready??false,
      pollTimeoutMs:details.pollTimeoutMs??previous?.pollTimeoutMs??null,
      pollDeadlineAt:status==='polling'&&details.pollTimeoutMs?new Date(Date.parse(now)+details.pollTimeoutMs).toISOString():null,
      nextRetryAt:status==='retrying'&&details.diagnostic?new Date(Date.parse(now)+details.diagnostic.retryInMs).toISOString():null,
      lastFailure:details.diagnostic?{at:now,...details.diagnostic}:previous?.lastFailure??null,
      ...(details.idleExpiry||previous?.lastIdleExpiryAt?{lastIdleExpiryAt:details.idleExpiry?now:previous.lastIdleExpiryAt}:{}),
      ...(this.diagnostics&&(details.pagination??previous?.pagination)?{pagination:details.pagination??previous.pagination}:{})};
    this.pollStates.set(channel,state);this.event('monitor_status',state);
  }
  pageDiagnostic(channel,pagination){
    if(!this.active||!this.diagnostics)return;
    const previous=this.pollStates.get(channel);if(!previous)return;
    // Update response metadata without moving attempt/success times or deadlines.
    const state={...previous,pagination};this.pollStates.set(channel,state);this.event('monitor_status',state);
  }
  hasTalk(){return [...this.allowed.values()].some(c=>c.kind!=='openchat');}
  async warmNames(senders){
    if(!this.active||!this.driver.warmTalk||!senders.size)return;
    // 留一批待查的識別碼即可。名稱可於讀取時補上，封存與下一輪同步都不等待查詢。
    const pending=this.pendingNames??=new Map();
    for(const [id,chatId] of senders)if(pending.size<100)pending.set(id,chatId);
    if(this.warming)return;
    this.warming=true;
    try{
      while(this.active&&pending.size){
        const ids=[...pending].filter(([,chat])=>this.allowed.has(chat)).map(([id])=>id);
        pending.clear();if(!ids.length)break;
        const start=performance.now();this.reportTalk({warming:true});
        try{await this.driver.warmTalk(ids,this.abort.signal);}catch{/* 名稱查不到時保留原本的寄件者識別碼。 */}
        this.reportTalk({warming:false,nameLookupMs:Math.max(0,Math.round(performance.now()-start))});
      }
    }finally{this.warming=false;}
  }
  async latestRevision(signal){
    const revision=await this.request(signal,()=>this.driver.client.request.request([],'getLastOpRevision',4,false,'/S4'));
    if(!(typeof revision==='bigint'||Number.isSafeInteger(revision))||revision<0)throw new Error('revision_unavailable');
    return revision;
  }
  async probeTalk(lastAttemptAt){
    const poll=this.waitingTalk,state=this.pollStates.get('talk'),now=Date.now();
    // 僅在本輪仍等待上游時觀測一次。不能替代 410 的重新確認，也不能取消原請求。
    if(!this.active||!poll||poll.probe||state?.status!=='polling'||state.error||!state.ready||
      state.lastAttemptAt!==lastAttemptAt||!this.hasTalk()||
      !(now-Date.parse(state.lastSuccessAt)>this.refreshIntervalMs+MONITOR_STALE_AFTER_MS))return null;
    const start=performance.now(),budget=Math.min(5000,Date.parse(state.pollDeadlineAt)-now,TALK_POLL_TIMEOUT_MS-(start-poll.startedAt));
    if(!(budget>0))return null;
    const control=poll.probe=new AbortController(),{signal}=control;
    const timer=setTimeout(()=>control.abort(new DOMException('Probe expired','TimeoutError')),Math.ceil(budget));
    let outcome;
    try{
      // 換發憑證可能比探查久。即使底層還在等共用工作，這裡仍依自身期限結束。
      const cancelled=new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
      const latest=BigInt(await Promise.race([this.latestRevision(signal),cancelled]));
      outcome=latest===poll.revision?'unchanged':latest>poll.revision?'ahead':'behind';
    }catch{outcome=signal.reason?.name==='TimeoutError'?'timeout':'unavailable';}
    finally{clearTimeout(timer);}
    if(!this.active||this.waitingTalk!==poll||signal.aborted&&outcome!=='timeout')return null;
    const durationMs=Math.max(0,Math.round(performance.now()-start));
    if(performance.now()-start>=budget)outcome='timeout';
    poll.round.stats.probe={outcome,durationMs};
    return poll.round.stats.probe;
  }
  async talkLoop(){
    let cursor,baseline,retries=0,fastEmpty=0;
    const signal=this.abort.signal;
    while(this.active){
      if(!this.hasTalk()){await pause(1000,signal);continue;}
      const round=new TalkRound(this.reportTalk);
      let stage='initialize',startedAt=round.start,timeoutMs=this.driver.client.config?.timeout??30000;
      try{
        // 初始起點也要等父程序持久化。寫入失敗只重試原值，不重查最新進度而跳過中間事件。
        if(!cursor){
          if(!baseline)cursor=await this.driver.storage.get('monitor.talk');
          if(!cursor){
            if(!baseline){
              const revision=await this.latestRevision(signal);
              baseline={revision,globalRev:0,individualRev:0};
            }
            if(!this.active||!this.hasTalk())continue;
            stage='checkpoint';round.phase('baseline');await this.driver.storage.set('monitor.talk',baseline);
            cursor=baseline;baseline=null;
          }
          retries=0;
          if(!this.active||!this.hasTalk())continue;
        }
        stage='poll';startedAt=performance.now();timeoutMs=TALK_POLL_TIMEOUT_MS;
        round.phase('waiting_upstream');
        this.status('talk','polling',undefined,false,{pollTimeoutMs:timeoutMs});
        this.waitingTalk={revision:BigInt(cursor.revision),round,startedAt};
        const pollStartedAt=Date.now(),sampleScope=this.sampleScope;
        let response,receivedAt;
        try{response=await this.request(signal,()=>this.driver.client.talk.sync({...cursor,limit:100,timeout:timeoutMs}));receivedAt=Date.now();}
        finally{this.waitingTalk.probe?.abort();this.waitingTalk=null;}
        round.phase('received');
        if(!response||!response.fullSyncResponse&&!response.operationResponse||response.operationResponse?.operations!=null&&!Array.isArray(response.operationResponse.operations))throw Object.assign(new Error('Invalid Talk sync response'),{name:'RequestError'});
        if(!this.active)break;
        round.stats.empty=!response.fullSyncResponse&&!response.operationResponse?.operations?.length;
        // 樣本只屬於這次回應。重試、完整同步或指定範圍改變時，不能把舊收據當成本輪證據。
        const senders=new Map(),samples=this.onTalkSamples&&!response.fullSyncResponse?new Map():null;
        for(const operation of response.operationResponse?.operations ?? []){
          if(!['SEND_MESSAGE','RECEIVE_MESSAGE',25,26].includes(operation.type)||!operation.message)continue;
          const raw=operation.message,chatId=talkChatId(raw,this.driver.client.profile.mid);
          if(!this.active||!this.allowed.has(chatId))continue;
          let message;
          stage='decrypt';round.phase('decrypt');
          const decryptStartedAt=Date.now(),decryptStart=performance.now();
          let decryptMs;
          try{
            const decoded=await this.request(signal,()=>this.driver.decryptMessage?this.driver.decryptMessage(raw):this.driver.client.e2ee.decryptE2EEMessage(raw));
            decryptMs=Math.max(0,Math.round(performance.now()-decryptStart));
            message=normalizeMessage(decoded);if(this.decryptRetry?.id===String(raw.id))this.decryptRetry=null;
          }
          catch(error){
            // A transient key lookup or storage ACK failure retries this batch from
            // the durable cursor. Only a permanent failure, or the third consecutive
            // transient one for this message, is archived as an unreadable placeholder.
            decryptMs??=Math.max(0,Math.round(performance.now()-decryptStart));
            const attempts=this.decryptRetry?.id===String(raw.id)?this.decryptRetry.attempts+1:1;
            if(transientDecryptError(error)&&attempts<3){this.decryptRetry={id:String(raw.id),attempts};throw error;}
            this.decryptRetry=null;message=normalizeMessage({...raw,text:''},{unavailableReason:'E2EE decryption failed; this message was not exposed.'});
          }
          if(this.active&&this.allowed.has(chatId)&&message.id){
            if(this.driver.cachedTalk)try{message=this.driver.cachedTalk(message);}catch{/* 快取損壞不能阻斷收訊。 */}
            stage='capture';round.phase('capture');
            const captureStart=performance.now();
            const receipt=await this.capture(chatId,message,{pollStartedAt,receivedAt,decryptStartedAt,decryptMs});
            const captureMs=Math.round(performance.now()-captureStart);
            round.captured(message.timestamp);
            if(receipt&&samples&&samples.size<100&&this.allowed.get(chatId)?.kind!=='openchat')try{
              const {sequence,storeMs,storedAt}=receipt;
              if(Number.isSafeInteger(sequence)&&sequence>0&&!samples.has(sequence)&&Number.isSafeInteger(storeMs)&&storeMs>=0&&Number.isSafeInteger(storedAt)&&storedAt>0){
                samples.set(sequence,{sequence,pollStartedAt,receivedAt,decryptStartedAt,decryptMs,ipcMs:Math.max(0,captureMs-storeMs),storeMs,storedAt});
              }
            }catch{/* 診斷收據損壞不能讓已封存的訊息重試。 */}
            if(message.senderId&&!message.senderName&&senders.size<100)senders.set(message.senderId,chatId);
          }
        }
        if(!this.active)break;
        stage='checkpoint';round.phase('checkpoint');const full=response.fullSyncResponse;
        // 只要已確認起點，首輪也可能跳號。缺口必須早於新游標寫入。
        // 回傳完整同步不一定跳號；個別記錄，不能用完整同步代替逐筆接收證據。
        if(full)round.stats.fullSync=true;
        if(full&&!(full.nextRevision!=null&&BigInt(full.nextRevision)<=BigInt(cursor.revision))){
          await this.driver.storage.set('gap.talk',{at:new Date().toISOString()});
          round.stats.gap=true;
        }
        const next=nextTalkCursor(cursor,response),advanced=BigInt(next.revision)>BigInt(cursor.revision);
        const checkpointStart=performance.now();
        await this.driver.storage.set('monitor.talk',next);cursor=next;
        const ackedAt=Date.now(),checkpointMs=Math.max(0,Math.round(performance.now()-checkpointStart));
        round.finish('success',advanced);
        this.status('talk','running',undefined,true);retries=0;
        if(this.active&&this.sampleScope===sampleScope&&samples?.size)try{
          const rows=Array.from(samples.values(),row=>({...row,checkpointMs,ackedAt}));
          void Promise.resolve(this.onTalkSamples(rows)).catch(()=>{});
        }catch{/* 診斷失敗不能改變已確認的游標或阻塞下一輪。 */}
        void this.warmNames(senders);
        fastEmpty=!response.fullSyncResponse&&response.operationResponse?.operations?.length===0&&performance.now()-startedAt<1000?fastEmpty+1:0;
        await pause(Math.max(this.talkRearmMs,talkRearmDelayMs(fastEmpty)),signal);
      }catch(failure){
        if(!this.active)break;fastEmpty=0;let error=failure;
        if(stage==='poll'&&await this.idleExpiry(error,cursor,signal,round)){
          // Same outcome as an empty poll: nothing to capture, cursor durably saved.
          try{
            stage='checkpoint';round.phase('checkpoint');await this.driver.storage.set('monitor.talk',cursor);
            round.finish('idle');
            this.status('talk','running',undefined,true,{idleExpiry:true});retries=0;
            await pause(Math.max(this.talkRearmMs,rpcDiagnostic(failure).retryAfterMs??0),signal);continue;
          }catch(checkpointError){if(!this.active)break;error=checkpointError;}
        }
        const retryInMs=this.retryDelay(retries++,error);
        const diagnostic=pollDiagnostic(error,stage,Math.max(0,Math.floor(performance.now()-startedAt)),timeoutMs,retryInMs);
        if(diagnostic.kind==='timeout'||diagnostic.timeoutOrigin==='receiver_deadline')round.stats.timeout=true;
        round.finish('failed');
        this.status('talk','retrying','monitor_poll_failed',false,{diagnostic});await pause(retryInMs,signal);
      }
    }
  }
  // 只看實際回傳 410 的 RPC。共用權杖刷新耗時、上游倒退或無法確認均不能當作成功。
  async idleExpiry(error,cursor,signal,round){
    const meta=rpcDiagnostic(error);
    if(meta.endpointClass!=='talk_sync'||meta.httpStatus!==410||meta.responseEmpty!==true||meta.responseParse||meta.timeoutOrigin||!(meta.rpcDurationMs>=TALK_IDLE_EXPIRY_MIN_MS)||!this.active||signal.aborted)return false;
    round.phase('idle_confirm');round.stats.empty=true;round.stats.revisionCheck='unavailable';
    try{
      const latest=BigInt(await this.latestRevision(signal)),saved=BigInt(cursor.revision);
      round.stats.revisionCheck=latest===saved?'unchanged':latest>saved?'ahead':'behind';
      return this.active&&!signal.aborted&&latest===saved;
    }catch{return false;}
  }
}
