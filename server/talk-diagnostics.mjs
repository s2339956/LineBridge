import {z} from 'zod';

// 此資料是帳號層級，只能附在管理員畫面，不能混入共用的 monitorStreams。
const ms=z.number().int().nonnegative().safe();
export const probeResult=z.object({outcome:z.enum(['ahead','unchanged','behind','timeout','unavailable']),durationMs:ms});
const round=z.object({
  autoProbe:probeResult.extend({trigger:z.enum(['timer','send']),count:ms.positive()}).optional(),
  recoveryReason:z.enum(['normal','retry','http_410_ahead','progress_ahead','send_ahead']).optional(),retryWaitMs:ms.max(300000).optional(),
  probe:probeResult.optional(),gap:z.boolean().optional(),fullSync:z.boolean().optional(),timeout:z.boolean().optional(),
  outcome:z.enum(['success','idle','failed','interrupted']),totalMs:ms,durable:z.boolean(),advanced:z.boolean(),empty:z.boolean().optional(),
  revisionCheck:z.enum(['ahead','unchanged','behind','unavailable']).optional(),
  ...Object.fromEntries(['initializeMs','baselineMs','upstreamMs','decryptMs','captureMs','checkpointMs','idleConfirmMs','oldestLagMs'].map(key=>[key,ms.optional()]))
});
const progress=z.object({
  phase:z.enum(['initialize','baseline','waiting_upstream','received','decrypt','capture','checkpoint','idle_confirm','idle','retrying','interrupted']),
  elapsedMs:ms.optional(),round:round.optional()
});

export function recordTalkProgress(runtime,value){
  if(typeof value?.warming==='boolean'&&runtime.talkDiagnostics){
    const d=runtime.talkDiagnostics;d.warming=value.warming;
    if(!d.warming&&ms.safeParse(value.nameLookupMs).success)d.nameLookupMs=value.nameLookupMs;
    return;
  }
  const parsed=progress.safeParse(value);if(!parsed.success)return;
  const {phase,elapsedMs=0,round}=parsed.data;
  // 中斷只保留當輪診斷；不能沿用舊回應佐證落盤或解除連續失敗。
  const interrupted=phase==='interrupted';
  if(interrupted!==(round?.outcome==='interrupted')||interrupted&&(round.durable||round.advanced))return;
  if(phase==='initialize'||phase==='waiting_upstream'||interrupted)runtime.talkPoll=null;
  const poll=runtime.talkPoll;
  if(poll){
    if(phase==='received')poll.received=true;
    if(phase==='idle_confirm')poll.idleConfirm=true;
    if(phase==='checkpoint')poll.checkpoint=true;
    if(round)poll.completed=round;
  }
  const d=runtime.talkDiagnostics??={recent:[]};
  delete d.probe;
  d.phase=phase;d.since=performance.now()-elapsedMs;
  if(round){
    if(!interrupted)d.consecutiveFailures=round.outcome==='failed'?(d.consecutiveFailures??0)+1:0;
    d.recent.unshift(round);d.recent.length=Math.min(8,d.recent.length);return round;
  }
}

export function talkDiagnostics({since,...details},stream){
  const elapsedMs=Math.max(0,Math.floor(performance.now()-since));
  const probeAvailable=details.phase==='waiting_upstream'&&!details.probe&&stream.status==='polling'&&stream.health==='stale'&&
    !!stream.ready&&!stream.error&&Date.parse(stream.pollDeadlineAt)>Date.now()&&elapsedMs<stream.pollTimeoutMs;
  return {...details,elapsedMs,probeAvailable};
}

// 只用父程序已收到的當輪證據分類，既有 health 與成功時間仍由持久化回報決定。
export function talkActivity(runtime,stream,now,scope){
  if(['off','disconnected','retrying'].includes(stream.health))return stream.health;
  if(stream.gapAt)return 'gap';
  const poll=runtime?.talkPoll,deadline=Date.parse(stream.pollDeadlineAt),elapsed=performance.now()-poll?.since;
  const same=poll&&poll.startedAt===stream.lastAttemptAt&&poll.revision===runtime.monitorRevision;
  if(stream.status==='polling'&&(deadline<=now||same&&elapsed>=stream.pollTimeoutMs))return 'timeout';
  if(stream.health==='healthy')return 'healthy';
  if(stream.health!=='stale')return 'waiting';
  if(same&&stream.status==='polling'&&stream.ready&&!stream.error&&runtime.status==='connected'&&
    ['healthy','checking'].includes(runtime.accountHealth?.status)&&runtime.talkDiagnostics?.phase==='waiting_upstream'&&
    poll.mid===runtime.profile?.mid&&poll.scope===scope&&poll.previousSuccessAt===stream.lastSuccessAt&&poll.clean&&elapsed>=0&&deadline>now&&
    Math.abs(now-Date.parse(poll.startedAt)-elapsed)<2000)return 'long_polling';
  return 'unconfirmed';
}

// 先收到 waiting_upstream，再收到 polling；完成時則先有 round，最後才是 running 與成功時間。
export function observeTalkStatus(runtime,stream,scope,gap,staleMs){
  const diagnostic=runtime.talkDiagnostics,prior=runtime.talkPoll;
  runtime.talkPoll=null;
  if(stream.status==='polling'){
    if(diagnostic?.phase!=='waiting_upstream')return;
    const start=Date.parse(stream.lastAttemptAt),age=start-Date.parse(stream.lastSuccessAt);
    const clean=!gap&&!stream.error&&stream.ready&&age>=0&&age<=staleMs&&
      Math.abs(Date.now()-start)<2000&&Date.parse(stream.pollDeadlineAt)-start===stream.pollTimeoutMs;
    runtime.talkPoll={startedAt:stream.lastAttemptAt,previousSuccessAt:stream.lastSuccessAt,since:diagnostic.since,
      revision:runtime.monitorRevision,mid:runtime.profile?.mid,scope,clean};
    return;
  }
  const round=prior?.completed;
  if(!prior?.clean||prior.mid!==runtime.profile?.mid||prior.revision!==runtime.monitorRevision||scope!==prior.scope||gap||!round?.durable||
    stream.error||!stream.ready||stream.status!=='running'||stream.lastAttemptAt!==prior.startedAt||
    diagnostic?.phase!=='idle'||!prior.checkpoint||round.checkpointMs===undefined)return;
  const elapsed=Date.parse(stream.lastSuccessAt)-Date.parse(prior.startedAt);
  // 跨時鐘跳動、過期、長時間卡在本機處理或僅有部分證據時，寧可保留未知。
  if(!(elapsed>=0&&elapsed<stream.pollTimeoutMs&&Math.abs(elapsed-(performance.now()-prior.since))<2000&&
    round.upstreamMs>=staleMs-1000&&Math.abs(elapsed-round.upstreamMs)<2000))return;
  const idle=round.outcome==='idle'&&round.revisionCheck==='unchanged'&&round.empty&&!round.advanced&&
    stream.lastIdleExpiryAt===stream.lastSuccessAt&&prior.idleConfirm;
  if(!idle&&!(round.outcome==='success'&&prior.received&&!round.fullSync&&!round.gap))return;
  return {kind:idle?'confirmed_idle':'recovered',startedAt:prior.startedAt,previousSuccessAt:prior.previousSuccessAt};
}
