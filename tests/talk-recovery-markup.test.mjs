import test from 'node:test';
import assert from 'node:assert/strict';
import {TalkRound} from '../protocol/talk-progress.mjs';
import {recordTalkProgress,talkDiagnostics,talkActivity,observeTalkStatus} from '../server/talk-diagnostics.mjs';
import {talkDiagnosticMarkup,talkPhaseLabel} from '../public/talk-status.js';
import {deliveryMarkup} from '../public/talk-delivery.js';

const autoProbe={outcome:'ahead',durationMs:13,trigger:'send',count:2};
const interrupted={outcome:'interrupted',totalMs:4000,advanced:false,durable:false,recoveryReason:'send_ahead',autoProbe};

test('實際 TalkRound 中斷只記診斷，保留連敗與缺口，也不沿用完成證據',()=>{
  const runtime={},report=value=>recordTalkProgress(runtime,value);
  const failed=new TalkRound(report);
  Object.assign(failed.stats,{recoveryReason:'http_410_ahead',retryWaitMs:375});
  failed.finish('failed');
  const round=new TalkRound(report);round.phase('waiting_upstream');
  const stream={status:'polling',health:'stale',ready:true,gapAt:'2026-01-01T00:00:00Z'};
  observeTalkStatus(runtime,stream,'scope',true,60000);
  Object.assign(round.stats,{autoProbe:{...autoProbe,body:'private'},recoveryReason:'send_ahead',cursor:'private'});
  round.finish('interrupted');
  const d=talkDiagnostics(runtime.talkDiagnostics,stream);
  assert.equal(d.phase,'interrupted');assert.equal(d.consecutiveFailures,1);
  assert.equal(runtime.talkPoll,null);assert.equal(talkActivity(runtime,stream,Date.now(),'scope'),'gap');
  assert.equal(d.recent[0].durable,false);assert.deepEqual(d.recent[0].autoProbe,autoProbe);
  assert.doesNotMatch(JSON.stringify(d),/private|cursor|body/);
  const html=talkDiagnosticMarkup(d);
  for(const label of ['中斷','尚未確認落盤','自動探查','送出提示','2 次','13 毫秒','上游有新進度','無法證明已收訊','410','預計重試等待 375 毫秒'])assert.ok(html.includes(label),label);
  assert.doesNotMatch(html,/已確認落盤|游標已前進|已送達/);
  assert.match(talkPhaseLabel('interrupted'),/中斷/);
  new TalkRound(report).finish('success');assert.equal(d.recent[0].outcome,'success');
  assert.equal(runtime.talkDiagnostics.consecutiveFailures,0);
});

test('不採信矛盾中斷狀態、非白名單探查或不合法數字',()=>{
  for(const change of [{durable:true},{advanced:true},{outcome:'success'},{recoveryReason:'private'},{retryWaitMs:-1},
    ...[{count:0},{count:0.1},{durationMs:1e30},{outcome:'checking'},{trigger:'private'}].map(part=>({autoProbe:{...autoProbe,...part}}))]){
    const r={};recordTalkProgress(r,{phase:'interrupted',round:{...interrupted,...change}});
    assert.equal(r.talkDiagnostics,undefined);
  }
  const r={};recordTalkProgress(r,{phase:'idle',round:interrupted});assert.equal(r.talkDiagnostics,undefined);
  const html=talkDiagnosticMarkup({phase:'interrupted',recent:[{...interrupted,durable:true,advanced:true,
    recoveryReason:'constructor',retryWaitMs:1e30,autoProbe:{...autoProbe,trigger:'private'}}]});
  assert.doesNotMatch(html,/private|已確認落盤|游標已前進|native code|自動探查|預計重試等待/);
});

test('觀察模式可同時呈現手動與定時自動探查，不推論特定房間已收到訊息',()=>{
  const runtime={};
  recordTalkProgress(runtime,{phase:'idle',round:{outcome:'idle',totalMs:110000,durable:true,advanced:false,
    probe:{outcome:'unchanged',durationMs:15},autoProbe:{...autoProbe,trigger:'timer'},recoveryReason:'normal'}});
  const html=talkDiagnosticMarkup(runtime.talkDiagnostics);
  assert.match(html,/探查結果 游標未變/);assert.match(html,/定時/);assert.match(html,/無法證明已收訊/);
});

test('逐筆呈現前一輪與實際等待，不從時鐘差推論漏訊，也不替舊樣本補值',()=>{
  const t=Date.parse('2026-01-01T00:00:00Z'),row={sequence:1,messageAt:new Date(t).toISOString(),archiveAt:new Date(t+11000).toISOString(),lagMs:11000,stages:{pollStartedAt:t+10000,receivedAt:t+11000}};
  const old=deliveryMarkup(row);assert.doesNotMatch(old,/前輪|跨輪/);
  const recovery={previousPollStartedAt:t-1000,previousPollEndedAt:t+9500,previousPollOutcome:'failed',revisionAdvancedAt:t+9550,retryWaitMs:400,recoveryReason:'http_410_ahead',crossPollDelayMs:10000};
  const render=part=>deliveryMarkup({...row,stages:{...row.stages,recovery:{...recovery,...part}}});
  const html=render({chatId:'private',body:'private'});
  for(const label of ['前輪開始','前輪結束','前輪結果','失敗','首次觀察到上游進度','實際重試等待','400 ms','410','跨輪時間差','10,000 ms','時鐘差異','無法判定漏訊'])assert.ok(html.includes(label),label);
  assert.doesNotMatch(html,/private|chatId|body/);
  const neutral=render({previousPollOutcome:'interrupted',revisionAdvancedAt:null,recoveryReason:'progress_ahead',retryWaitMs:0});
  assert.match(neutral,/中斷/);assert.match(neutral,/未觀察到/);
  for(const change of [{previousPollStartedAt:'private'},{recoveryReason:'constructor'},{previousPollOutcome:'private'},{retryWaitMs:-1},{crossPollDelayMs:1e30},{revisionAdvancedAt:t+20000}])assert.equal(render(change),old);
});
