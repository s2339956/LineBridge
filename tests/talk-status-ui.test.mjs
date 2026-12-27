import test from 'node:test';
import assert from 'node:assert/strict';
import {talkDiagnosticMarkup,talkPhaseLabel,monitorHealthText,monitorHealthTone} from '../public/talk-status.js';

const escape=value=>String(value).replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

test('Talk 診斷只呈現有限階段與耗時，等待上游不會顯示成功',()=>{
  const html=talkDiagnosticMarkup({phase:'waiting_upstream',elapsedMs:81000,recent:[{outcome:'success',totalMs:1200,durable:true,advanced:true},{outcome:'failed',totalMs:3,revisionCheck:'ahead',chatId:'secret-chat',body:'secret-body'}],nameLookupMs:8,warming:true},escape,{status:'polling',pollDeadlineAt:new Date(Date.now()+10000).toISOString()});
  assert.match(html,/data-talk-diagnostics/);
  assert.match(html,/等待 LINE 回應/);
  assert.match(html,/長輪詢仍在本次請求期限內/);
  assert.match(html,/已確認落盤/);
  assert.doesNotMatch(html,/secret-chat|secret-body|revision/);
  assert.doesNotMatch(html,/正常|健康|成功接收/);
});

test('Talk 診斷在請求過期及各階段都能安全降級',()=>{
  const html=talkDiagnosticMarkup({phase:'checkpoint',elapsedMs:120001,recent:[{outcome:'idle',totalMs:110000,empty:true,durable:false,revisionCheck:'unchanged',oldestLagMs:2300}]},escape,{status:'polling',pollDeadlineAt:new Date(Date.now()-1).toISOString()});
  assert.match(html,/確認游標/);
  assert.match(html,/尚未確認落盤/);
  assert.match(html,/空回應/);
  assert.equal(talkDiagnosticMarkup({phase:'unknown',elapsedMs:1},escape), '');
  assert.equal(talkPhaseLabel('retrying'),'重試中');
  assert.equal(talkDiagnosticMarkup({phase:'waiting_upstream',elapsedMs:10},escape,{status:'polling'}).includes('尚無期限資料'),true);
});

test('健康主標籤保留 stale 門檻，沒有 stale 資料不會假設成功',()=>{
  assert.equal(monitorHealthText({health:'stale',staleAfterMs:75000}),'超過 75 秒未成功接收');
  assert.equal(monitorHealthText({health:'stale'}),'超過接收健康門檻未成功接收');
  assert.equal(monitorHealthTone({health:'stale',enabled:true}),'warn');
  assert.equal(monitorHealthTone({health:'healthy',enabled:true}),'good');
});

test('只有仍在等待的過期成功紀錄才顯示手動探查，回應後與超時後都必須收起',()=>{
  const stream={health:'stale',status:'polling',pollDeadlineAt:new Date(Date.now()+90000).toISOString(),lastAttemptAt:new Date().toISOString()};
  const diagnostics={phase:'waiting_upstream',probeAvailable:true};
  const render=()=>talkDiagnosticMarkup(diagnostics,escape,stream);
  assert.match(render(),/近期未確認，長輪詢仍進行中/);
  assert.match(render(),/id="talk-probe"/);
  diagnostics.probe={outcome:'ahead',durationMs:27};
  assert.match(render(),/上游有新進度/);assert.doesNotMatch(render(),/id="talk-probe"/);
  delete diagnostics.probe;stream.pollDeadlineAt=new Date(Date.now()-1).toISOString();
  assert.match(render(),/長輪詢已逾時/);assert.doesNotMatch(render(),/id="talk-probe"/);
  diagnostics.phase='capture';assert.match(render(),/封存中/);assert.doesNotMatch(render(),/逾時|id="talk-probe"/);
});
