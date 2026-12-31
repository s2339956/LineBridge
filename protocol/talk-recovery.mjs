import {TALK_POLL_TIMEOUT_MS} from '../server/monitor-policy.mjs';

const MODES=new Set(['off','observe','active']);
const TIMER_DELAYS=[30000,60000,90000];
const PROBE_TIMEOUT_MS=5000,PROBE_COOLDOWN_MS=10000,RATE_LIMIT_COOLDOWN_MS=60000;
const RESPONSE_GRACE_MS=150,SEND_DELAY_MS=4000,HINT_TTL_MS=30000,CAPTURE_TTL_MS=60000;
const MAX_EVIDENCE=100,MAX_ID_LENGTH=150,MAX_TIMER_LATENESS_MS=1000;

const validId=value=>typeof value==='string'&&value.length>0&&value.length<=MAX_ID_LENGTH&&value.trim()===value&&!/[\u0000-\u001f\u007f]/u.test(value);
const evidenceKey=(chatId,messageId)=>JSON.stringify([chatId,messageId]);
const manualProbing=(monitor,poll)=>Boolean(monitor.talkProbeInFlight||poll.probe&&!poll.round?.stats?.probe);

export class TalkRecovery{
  constructor(monitor,mode='off'){
    if(!MODES.has(mode))throw new TypeError('invalid_recovery_mode');
    this.monitor=monitor;this._mode=mode;this.scope=Symbol();this.hints=new Map();this.captures=new Map();
    this.current=null;this.inFlight=null;this.lastProbeAt=-Infinity;this.blockedUntil=0;
  }
  get mode(){return this._mode;}
  // 忽略取消的 SDK 探查仍算在途，讓手動探查與 410 重新確認維持單一請求。
  get probing(){return this.inFlight!==null;}
  setMode(mode){
    if(!MODES.has(mode))throw new TypeError('invalid_recovery_mode');
    if(mode===this._mode)return mode;
    const poll=this.monitor.waitingTalk;
    this._invalidate();this._mode=mode;
    if(mode!=='off'&&poll&&!poll.controller?.signal.aborted)this.start(poll);
    return mode;
  }
  reset(){this._invalidate();}
  _invalidate(){
    this._clearCurrent(true);this.inFlight?.control.abort(new DOMException('Recovery scope changed','AbortError'));
    this.scope=Symbol();this.hints.clear();this.captures.clear();
  }
  _mid(){const value=this.monitor.driver?.client?.profile?.mid;return validId(value)?value:null;}
  _pollValid(poll,scope,mid){
    return this._mode!=='off'&&this.monitor.active&&this.monitor.waitingTalk===poll&&this.current?.poll===poll&&
      this.current.scope===scope&&scope===this.scope&&mid!==null&&mid===this._mid()&&!poll.controller?.signal.aborted&&
      Number.isFinite(poll.startedAt)&&performance.now()-poll.startedAt<TALK_POLL_TIMEOUT_MS;
  }
  start(poll){
    if(!poll||typeof poll!=='object'||typeof poll.revision!=='bigint'||!poll.round?.stats||!Number.isFinite(poll.startedAt)||!poll.controller)throw new TypeError('invalid_recovery_poll');
    if(this.current?.poll===poll)return poll;
    this._clearCurrent(false);
    const record={poll,scope:this.scope,mid:this._mid(),timers:new Set(),sendTimer:null};this.current=record;
    if(this.inFlight){
      const previous=this.inFlight.marked;if(previous?.autoProbe===this.inFlight.control)delete previous.autoProbe;
      poll.autoProbe=this.inFlight.control;this.inFlight.marked=poll;
    }
    if(this._mode!=='off'&&record.mid){
      const elapsed=Math.max(0,performance.now()-poll.startedAt);
      for(const delay of TIMER_DELAYS)if(elapsed<delay)this._timer(record,delay-elapsed,()=>{
        if(performance.now()-(poll.startedAt+delay)<=MAX_TIMER_LATENESS_MS)void this._probe(record,'timer');
      });
      this._scheduleSend(record);
    }
    return poll;
  }
  finish(poll){if(this.current?.poll===poll)this._clearCurrent(true);}
  _clearCurrent(abortProbe){
    const record=this.current;if(!record)return;
    for(const timer of record.timers)clearTimeout(timer);record.timers.clear();this.current=null;
    if(this.inFlight&&record.poll.autoProbe===this.inFlight.control){delete record.poll.autoProbe;if(abortProbe)this.inFlight.control.abort(new DOMException('Talk poll finished','AbortError'));}
  }
  _timer(record,delay,callback){
    const timer=setTimeout(()=>{record.timers.delete(timer);if(this.current===record)callback();},Math.max(0,Math.ceil(delay)));
    record.timers.add(timer);return timer;
  }
  _prune(now=performance.now()){
    for(const [key,value] of this.hints)if(value.scope!==this.scope||now-value.at>=HINT_TTL_MS)this.hints.delete(key);
    for(const [key,value] of this.captures)if(value.scope!==this.scope||now-value.at>=CAPTURE_TTL_MS)this.captures.delete(key);
  }
  _bounded(map,key,value){if(map.has(key))map.delete(key);map.set(key,value);while(map.size>MAX_EVIDENCE)map.delete(map.keys().next().value);}
  // 冷卻、TTL 和查詢間隔一律採單調時鐘。只有對外呈現的事件時間使用系統時鐘。
  limitProgress(error){
    let diagnostic={};try{diagnostic=this.monitor.diagnostic?.(error,'probe',0,PROBE_TIMEOUT_MS,0)??{};}catch{}
    const limited=[429,503].includes(diagnostic.httpStatus),retry=diagnostic.retryAfterMs;
    const ms=Number.isSafeInteger(retry)&&retry>=0?retry:limited?RATE_LIMIT_COOLDOWN_MS:0;
    if(ms)this.blockedUntil=Math.max(this.blockedUntil,performance.now()+ms);
    return ms;
  }
  hint(chatId,messageId){
    if(this._mode==='off'||!this.monitor.active||!validId(chatId)||!validId(messageId))return false;
    const chat=this.monitor.allowed?.get(chatId);if(!['direct','group'].includes(chat?.kind))return false;
    const now=performance.now(),key=evidenceKey(chatId,messageId);this._prune(now);
    if(this.captures.has(key)||this.hints.has(key))return false;
    this._bounded(this.hints,key,{chatId,at:now,scope:this.scope});this._scheduleSend();return true;
  }
  captured(chatId,messageId){
    if(this._mode==='off'||!this.monitor.active||!validId(chatId)||!validId(messageId))return false;
    const chat=this.monitor.allowed?.get(chatId);if(!['direct','group'].includes(chat?.kind))return false;
    const now=performance.now(),key=evidenceKey(chatId,messageId);this._prune(now);
    this._bounded(this.captures,key,{at:now,scope:this.scope});this.hints.delete(key);this._scheduleSend();return true;
  }
  _scheduleSend(record=this.current){
    if(!record||this.current!==record||!this._pollValid(record.poll,record.scope,record.mid))return;
    if(record.sendTimer){clearTimeout(record.sendTimer);record.timers.delete(record.sendTimer);record.sendTimer=null;}
    const now=performance.now();this._prune(now);
    const candidates=[...this.hints].filter(([key,value])=>value.scope===record.scope&&!this.captures.has(key)&&
      ['direct','group'].includes(this.monitor.allowed?.get(value.chatId)?.kind));
    if(!candidates.length)return;
    let due=Math.min(...candidates.map(([,value])=>value.at+SEND_DELAY_MS));
    // 前一輪正在處理回應時也可能收到提示。新輪開始時接手尚未到期的提示。
    due=Math.max(now,due,this.lastProbeAt+PROBE_COOLDOWN_MS,this.blockedUntil);
    if(this.probing||manualProbing(this.monitor,record.poll))due=Math.max(due,now+1000);
    if(!candidates.some(([,value])=>due<=value.at+HINT_TTL_MS))return;
    record.sendTimer=this._timer(record,due-now,()=>{
      record.sendTimer=null;
      if(performance.now()-due>MAX_TIMER_LATENESS_MS)return;
      const current=performance.now();this._prune(current);
      const eligible=[...this.hints].filter(([key,value])=>value.scope===record.scope&&current>=value.at+SEND_DELAY_MS&&
        !this.captures.has(key)&&['direct','group'].includes(this.monitor.allowed?.get(value.chatId)?.kind));
      if(!eligible.length)return;
      void this._probe(record,'send',eligible.map(([key])=>key)).then(started=>{
        if(started)for(const [key] of eligible)this.hints.delete(key);else this._scheduleSend(record);
      });
    });
  }
  async _probe(record,trigger,evidence=[]){
    const {poll,scope,mid}=record,now=performance.now();
    if(!this._pollValid(poll,scope,mid)||this.probing||manualProbing(this.monitor,poll)||poll.autoProbe||now<this.blockedUntil||now-this.lastProbeAt<PROBE_COOLDOWN_MS)return false;
    this.lastProbeAt=now;
    const control=new AbortController(),probe={control,marked:poll};
    this.inFlight=probe;poll.autoProbe=control;
    let timeout;
    const expired=new Promise((_,reject)=>{timeout=setTimeout(()=>{
      const error=new DOMException('Recovery probe expired','TimeoutError');control.abort(error);reject(error);
    },PROBE_TIMEOUT_MS);});
    const base=Promise.resolve().then(()=>this.monitor.latestRevision(control.signal));
    const release=()=>{
      if(this.inFlight!==probe)return;
      this.inFlight=null;
      if(probe.marked?.autoProbe===control)delete probe.marked.autoProbe;
      this._scheduleSend();
    };
    base.then(release,failure=>{this.limitProgress(failure);release();});
    const started=performance.now();let outcome='unavailable',latest;
    try{
      latest=await Promise.race([base,expired]);
      if(!(typeof latest==='bigint'||Number.isSafeInteger(latest))||latest<0)throw new TypeError('invalid_recovery_revision');
      latest=BigInt(latest);outcome=latest===poll.revision?'unchanged':latest>poll.revision?'ahead':'behind';
    }catch{
      outcome=control.signal.reason?.name==='TimeoutError'?'timeout':'unavailable';
    }finally{clearTimeout(timeout);}
    if(!this._pollValid(poll,scope,mid))return true;
    const durationMs=Math.max(0,Math.round(performance.now()-started)),count=(poll.round.stats.autoProbe?.count??0)+1;
    poll.round.stats.autoProbe={outcome,durationMs,trigger,count};
    if(outcome==='ahead'){
      poll.revisionAdvancedAt??=Date.now();
      if(this._mode==='active')this._timer(record,RESPONSE_GRACE_MS,()=>{
        if(!this._pollValid(poll,scope,mid)||poll.controller.signal.aborted)return;
        if(trigger==='send'&&evidence.every(key=>this.captures.has(key)))return;
        poll.recoveryReason=trigger==='send'?'send_ahead':'progress_ahead';
        poll.controller.abort(new DOMException('Talk recovery requested','AbortError'));
      });
    }
    return true;
  }
}
