import {z} from 'zod';

// 此資料是帳號層級，只能附在管理員畫面，不能混入共用的 monitorStreams。
const ms=z.number().int().nonnegative().safe();
export const probeResult=z.object({outcome:z.enum(['ahead','unchanged','behind','timeout','unavailable']),durationMs:ms});
const round=z.object({
  probe:probeResult.optional(),
  outcome:z.enum(['success','idle','failed']),totalMs:ms,durable:z.boolean(),advanced:z.boolean(),empty:z.boolean().optional(),
  revisionCheck:z.enum(['ahead','unchanged','behind','unavailable']).optional(),
  ...Object.fromEntries(['initializeMs','baselineMs','upstreamMs','decryptMs','captureMs','checkpointMs','idleConfirmMs','oldestLagMs'].map(key=>[key,ms.optional()]))
});
const progress=z.object({
  phase:z.enum(['initialize','baseline','waiting_upstream','received','decrypt','capture','checkpoint','idle_confirm','idle','retrying']),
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
  const d=runtime.talkDiagnostics??={recent:[]};
  delete d.probe;
  d.phase=phase;d.since=performance.now()-elapsedMs;
  if(round){d.recent.unshift(round);d.recent.length=Math.min(8,d.recent.length);}
}

export function talkDiagnostics({since,...details},stream){
  const elapsedMs=Math.max(0,Math.floor(performance.now()-since));
  const probeAvailable=details.phase==='waiting_upstream'&&!details.probe&&stream.status==='polling'&&stream.health==='stale'&&
    !!stream.ready&&!stream.error&&Date.parse(stream.pollDeadlineAt)>Date.now()&&elapsedMs<stream.pollTimeoutMs;
  return {...details,elapsedMs,probeAvailable};
}
