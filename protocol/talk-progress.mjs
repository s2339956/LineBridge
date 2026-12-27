// 時間只用於管理端觀測，不能當成收訊成功、更新游標或觸發重試。
const timings={initialize:'initializeMs',baseline:'baselineMs',waiting_upstream:'upstreamMs',decrypt:'decryptMs',capture:'captureMs',checkpoint:'checkpointMs',idle_confirm:'idleConfirmMs'};

export class TalkRound{
  constructor(report){
    this.report=report;this.start=performance.now();this.stats={};this.phase('initialize');
  }
  phase(next){
    const now=performance.now(),key=timings[this.current];
    if(key)this.stats[key]=(this.stats[key]??0)+(now-this.since);
    this.current=next;this.since=now;
    clearTimeout(this.timer);
    if(!next)return;
    // 同一批可有百則訊息。短暫的解密、封存仍累計耗時，持續等待才另送階段通知。
    if(next==='decrypt'||next==='capture')this.timer=setTimeout(()=>this.report({phase:next,elapsedMs:Math.floor(performance.now()-now)}),100);
    else this.report({phase:next});
  }
  captured(timestamp){
    const lag=Date.now()-Date.parse(timestamp);
    if(lag>=0)this.stats.oldestLagMs=Math.max(lag,this.stats.oldestLagMs??0);
  }
  finish(outcome,advanced=false){
    this.phase(null);
    const stats=this.stats;
    stats.totalMs=performance.now()-this.start;
    for(const key in stats)if(typeof stats[key]==='number')stats[key]=Math.max(0,Math.round(stats[key]));
    this.report({phase:outcome==='failed'?'retrying':'idle',round:{...stats,outcome,durable:outcome!=='failed',advanced}});
  }
}
