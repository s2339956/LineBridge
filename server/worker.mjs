import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {HubError,SendRejectedError} from './errors.mjs';
import {VaultStorage} from './vault.mjs';
import {ACCOUNT_CHECK_TIMEOUT_MS,accountCheckError} from './account-health.mjs';
import {recordMonitorCoverage} from './coverage-history.mjs';

// readline also ends a line at U+2028/U+2029, which JSON.stringify leaves raw.
const separators=new RegExp(`[${String.fromCharCode(0x2028,0x2029)}]`,'g');
const encode=value=>JSON.stringify(value,(_,v)=>typeof v==='bigint'?{$bigint:String(v)}:v).replace(separators,c=>`\\u${c.charCodeAt(0).toString(16)}`);
const decode=value=>JSON.parse(value,(_,v)=>v&&typeof v==='object'&&'$bigint' in v?BigInt(v.$bigint):v);
// LINE runs in a private child with no database or HTTP listener. Storage and
// captured messages are acknowledged only after the parent commits them.
export class ProtocolWorker {
  constructor(store,vault,capture) {Object.assign(this,{store,vault,capture});this.pending=new Map();this.events=new Map();this.receipts=new WeakMap();}
  start() {
    if(this.closing)throw new HubError(503,'service_stopping','The LINE worker is draining.');
    if(this.child){
      if(this.childExited)throw new HubError(502,'upstream_unavailable','The LINE worker stopped.');
      return;
    }
    const child=spawn(process.execPath,[fileURLToPath(new URL('../protocol/worker.mjs',import.meta.url))],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    this.child=child;this.childExited=false;this.drained=false;this.drainIncomplete=false;
    child.stdin.on('error',()=>{});
    const input=createInterface({input:child.stdout,crlfDelay:Infinity});
    input.on('line',line=>{
      if(this.child!==child)return;
      if(line.length>2_000_000){child.kill();return;}
      try{this.handle(decode(line));}catch{child.kill();}
    });
    // exit can precede the final stdout data. Keep the parser, pending RPCs and
    // child identity until close, while refusing new work on the exited child.
    child.on('exit',()=>{if(this.child===child)this.childExited=true;});
    child.on('error',()=>{if(this.child===child){this.childExited=true;this.drainIncomplete=true;}});
    child.on('close',()=>{
      if(this.child!==child)return;
      if(this.pending.size)this.drainIncomplete=true;
      this.child=null;
      for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(new HubError(502,'upstream_unavailable','The LINE worker stopped.'))}
      this.pending.clear();
      if(!this.closing)for(const emit of this.events.values())emit.fault?.('protocol_error');
    });
  }
  write(value){if(this.child&&!this.childExited)this.child.stdin.write(`${encode(value)}\n`);}
  handle(message) {
    if(message.type==='shutdown_complete'){this.drained=true;}
    else if(message.type==='result'){
      const request=this.pending.get(message.id);if(!request)return;
      clearTimeout(request.timer);this.pending.delete(message.id);
      if(message.error){const e=message.error;request.reject(request.method==='check'?accountCheckError(e):new (e.rejected_send?SendRejectedError:HubError)(e.status||502,e.code||'upstream_unavailable',e.message||'LINE operation failed.'));}
      else request.resolve(message.result);
    }else if(message.type==='authorize_send'){
      const request=this.pending.get(message.id);
      let ok=false;
      // Bind authorization to a still-pending send; expired/cancelled operations
      // cannot dispatch later. The callback rechecks current parent-owned scope.
      if(['send','send_flex'].includes(request?.method)&&request.beforeDispatch){try{request.beforeDispatch();ok=true;}catch{}}
      this.write({type:'authorize_send_ack',id:message.id,ok});
    }else if(message.type==='event'){
      const emit=this.events.get(message.accountId);
      if(message.event==='monitor_status')emit?.monitor?.(message.value,message.monitorRevision);
      else if(message.event==='talk_progress'){
        if(message.value?.phase==='initialize')this.receipts.delete(emit);
        emit?.talkProgress?.(message.value,message.monitorRevision);
      }else if(message.event==='talk_samples'){
        // 子程序回報限本次連線、當輪已成功寫入的序號。一次性消耗，不能靠自報序號讀取舊封存。
        const batch=this.receipts.get(emit);
        if(!batch||batch.revision!==message.monitorRevision||!Array.isArray(message.value))return;
        this.receipts.delete(emit);
        const rows=message.value.slice(0,100).filter(row=>row?.pollStartedAt===batch.startedAt&&batch.sequences.delete(row.sequence));
        if(rows.length)emit.talkSamples?.(rows,message.monitorRevision);
      }
      else if(['qr','pin','fault'].includes(message.event))emit?.[message.event]?.(message.value);
    }else if(message.type==='storage'||message.type==='capture'){
      let ok=false,receipt;
      try{
        if(!this.store.account(message.accountId))throw new Error('Unknown account');
        if(message.type==='capture'){
          const start=performance.now(),sequence=this.capture(message.accountId,message.chatId,message.message);
          const listener=this.events.get(message.accountId),startedAt=message.pollStartedAt,revision=message.monitorRevision;
          if(listener&&Number.isSafeInteger(sequence)&&sequence>0&&Number.isSafeInteger(startedAt)&&Number.isSafeInteger(revision)){
            receipt={sequence,storeMs:Math.max(0,Math.round(performance.now()-start)),storedAt:Date.now()};
            let batch=this.receipts.get(listener);
            if(!batch||batch.startedAt!==startedAt||batch.revision!==revision){
              batch={startedAt,revision,sequences:new Set()};this.receipts.set(listener,batch);
            }
            if(batch.sequences.size<100)batch.sequences.add(sequence);
          }
        }
        else {
          if(typeof message.key!=='string'||message.key.length>256)throw new Error('Invalid storage key');
          if(message.key==='gap.talk'&&message.operation==='set'){
            if(typeof message.value?.at!=='string')throw new Error('Invalid gap marker');
            this.store.setSetting(`talkGap:${message.accountId}`,message.value.at);
            // 歷史記錄失敗不得讓已持久化的 gap 反過來阻塞 worker ACK。
            recordMonitorCoverage(this.store,message.accountId,'gap','talk_full_sync','talk',message.value.at);
          }
          else if(message.operation==='delete')this.store.deleteSecret(message.accountId,message.key);
          else if(message.operation==='set')this.store.putSecret(message.accountId,message.key,this.vault.seal(message.value,`${message.accountId}:${message.key}`));
          else throw new Error('Invalid storage operation');
        }
        ok=true;
      }catch{}
      this.write({type:message.type==='capture'?'capture_ack':'storage_ack',id:message.id,ok,...(receipt?{receipt}:{})});
    }
  }
  call(method,params={},timeout=40000,signal,beforeDispatch){
    if(this.closing)return Promise.reject(new HubError(503,'service_stopping','The LINE worker is draining.'));
    if(signal?.aborted)return Promise.reject(signal.reason);
    try{this.start();}catch(error){return Promise.reject(error);}const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const finish=(callback,value)=>{clearTimeout(timer);signal?.removeEventListener('abort',cancel);this.pending.delete(id);callback(value);};
      // A deadline/cancellation still settles promptly; a later shutdown ACK
      // cannot turn an unobserved outcome during drain into a complete drain.
      const abandon=error=>{if(this.closing)this.drainIncomplete=true;finish(reject,error);};
      const cancel=()=>abandon(signal.reason);
      const timer=setTimeout(()=>abandon(method==='check'?accountCheckError({name:'TimeoutError'}):new HubError(502,'upstream_unavailable','The LINE operation timed out.')),timeout);
      this.pending.set(id,{method,beforeDispatch,resolve:value=>finish(resolve,value),reject:error=>finish(reject,error),timer});
      signal?.addEventListener('abort',cancel,{once:true});this.write({id,method,params});
    });
  }
  driver(account,emit){
    // Each stub owns one worker session: a superseded stub must not touch a newer one.
    const worker=this,id=account.id,storage=new VaultStorage(this.store,this.vault,id),session=randomUUID();
    this.events.set(id,emit);
    const call=(method,params)=>worker.call(method,{...params,accountId:id});
    return {
      ready:false,
      async login(mode){const email=mode&&typeof mode==='object'?{email:mode.email,password:mode.password}:undefined;const profile=await worker.call('connect',{accountId:id,account,storage:storage.getAll(),qr:mode===true,...(email?{email}:{}),session},240000);this.ready=true;return profile;},
      check:signal=>worker.call('check',{accountId:id},ACCOUNT_CHECK_TIMEOUT_MS+5000,signal),discover:()=>call('discover'),
      read:(chat,limit,cursor)=>call('read',{chat,limit,cursor}),
      recentTalkIds:(chat,limit)=>worker.call('recent_talk_ids',{accountId:id,chat,limit,session},20000),
      recentTalk:(chat,limit)=>worker.call('recent_talk',{accountId:id,chat,limit,session},20000),
      media:(chat,message)=>call('media',{chat,message}),
      sendFlex:(chat,input,beforeDispatch)=>worker.call('send_flex',{accountId:id,chat,input},40000,undefined,beforeDispatch),
      textCapability:chat=>call('text_capability',{chat}),
      send:(chat,text,options,beforeDispatch)=>worker.call('send',{accountId:id,chat,text,options},40000,undefined,beforeDispatch),
      resolveMessageNames:(chat,messages)=>call('resolve_names',{chat,messages}),
      startMonitor:(chats,reset,refreshIntervalMs,monitorRevision)=>call('monitor_start',{chats,reset,refreshIntervalMs,monitorRevision}),
      probeTalk:(monitorRevision,lastAttemptAt,signal)=>worker.call('monitor_talk_probe',{accountId:id,session,monitorRevision,lastAttemptAt},7000,signal),
      setTalkRecovery:(monitorRevision,mode)=>worker.call('monitor_talk_recovery',{accountId:id,session,monitorRevision,mode}),
      hintTalkSend:(monitorRevision,chatId,messageId)=>worker.call('monitor_talk_send_hint',{accountId:id,session,monitorRevision,chatId,messageId}),
      setRefreshInterval:refreshIntervalMs=>call('monitor_interval',{refreshIntervalMs}),
      updateMonitor:chats=>call('monitor_update',{chats}),
      stopMonitor:()=>call('monitor_stop'),
      stop(){this.ready=false;if(worker.events.get(id)===emit)worker.events.delete(id);if(worker.child&&!worker.closing)void call('disconnect',{session}).catch(()=>{});}
    };
  }
  drain(){
    if(this.drainPromise)return this.drainPromise;
    this.closing=true;const child=this.child;
    if(!child)return Promise.resolve();
    this.drainPromise=new Promise((resolve,reject)=>{
      child.once('close',(code)=>{
        this.events.clear();
        if(code===0&&this.drained&&!this.drainIncomplete)resolve();else reject(new HubError(503,'worker_drain_failed','The LINE worker did not confirm a complete drain.'));
      });
      this.write({type:'shutdown'});
    });
    return this.drainPromise;
  }
  close(){
    this.closing=true;this.drainIncomplete=true;
    for(const request of this.pending.values()){clearTimeout(request.timer);request.reject(new HubError(502,'upstream_unavailable','The LINE worker stopped.'));}
    this.pending.clear();this.events.clear();if(!this.childExited)this.child?.kill();this.child=null;
  }
}
