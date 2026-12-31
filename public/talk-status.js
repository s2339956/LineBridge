const phaseLabels={initialize:'初始化',baseline:'建立基準',waiting_upstream:'等待 LINE 回應',received:'已收到回應',decrypt:'解密中',capture:'封存中',checkpoint:'確認游標',idle_confirm:'確認閒置',idle:'閒置輪詢',retrying:'重試中'};
const outcomeLabels={success:'完成',idle:'閒置',failed:'失敗'};
const revisionLabels={ahead:'上游有新進度',unchanged:'游標未變',behind:'上游進度倒退',unavailable:'無法確認'};
const probeLabels={...revisionLabels,checking:'查詢中',timeout:'探查逾時'};
const finite=value=>Number.isFinite(value)&&value>=0?Math.floor(value):null;
const duration=value=>{const ms=finite(value);if(ms===null)return '';return ms<1000?`${ms} 毫秒`:`${(ms/1000).toFixed(ms<10000?1:0)} 秒`;};
const text=(escape,value)=>escape(String(value ?? ''));
const healthLabels={healthy:'正常',sandbox:'沙盒',stale:'',waiting:'等待首次成功',initializing:'建立接收中',retrying:'重試中',gap:'可能有漏訊息',disconnected:'帳號未連線',off:'已停止',no_chats:'尚未開放聊天室'};

export function talkActivityText(stream){
  return {long_polling:'長輪詢等待中',unconfirmed:'近期收訊未確認',timeout:'長輪詢已逾時',gap:'可能有漏訊息'}[stream?.activity];
}

export function monitorHealthText(monitor={}){
  const health=monitor.health;
  if(health==='stale'){
    const threshold=finite(monitor.staleAfterMs);
    const {talk,...others}=monitor.streams??{};
    // 只有 Talk 是唯一非健康狀態時才用它解釋帳號警示，避免掩蓋 OpenChat 的錯誤。
    const label=talkActivityText(talk);
    if(label&&Object.values(others).every(s=>s.health==='healthy')){
      return talk.activity==='long_polling'?label+' · '+(threshold===null?'近期':threshold/1000+' 秒內')+'未確認新進度':label;
    }
    return threshold===null?'超過接收健康門檻未成功接收':`超過 ${threshold/1000} 秒未成功接收`;
  }
  return healthLabels[health]??String(monitor.status??health??'等待中');
}

export function monitorHealthTone(monitor={}){
  return monitor.health==='healthy'||monitor.health==='sandbox'?'good':monitor.enabled?'warn':'';
}

// 診斷只顯示階段與有限耗時，避免把上游游標、聊天室或內容帶到管理介面。
export function talkDiagnosticMarkup(diagnostic,escape=String,stream={},checkedAt){
  if(!diagnostic||typeof diagnostic!=='object'||!phaseLabels[diagnostic.phase])return '';
  // 與回報的時間戳使用同一台主機的時鐘，避免瀏覽器時間差造成假逾時。
  const now=Number.isFinite(Date.parse(checkedAt))?Date.parse(checkedAt):Date.now();
  const phase=talkPhaseLabel(diagnostic.phase,stream,checkedAt),elapsed=duration(diagnostic.elapsedMs);
  const deadlineAt=Date.parse(stream.pollDeadlineAt),hasDeadline=stream.status==='polling'&&Number.isFinite(deadlineAt);
  const deadline=hasDeadline&&deadlineAt>now&&stream.activity!=='timeout';
  const age=now-Date.parse(stream.lastSuccessAt);
  const timing=diagnostic.phase==='waiting_upstream'&&hasDeadline?[
    elapsed?'已等待 '+elapsed:'',age>=0?'距上次確認 '+duration(age):'',deadline?'期限剩餘 '+duration(deadlineAt-now):''
  ].filter(Boolean).join(' · '):'';
  const waiting=diagnostic.phase==='waiting_upstream'?(hasDeadline?(deadline?'長輪詢仍在本次請求期限內，尚未收到上游回應。':'已超過本次請求期限，等待狀態不視為成功。'):'尚無期限資料，等待狀態不視為成功。'):'';
  const recent=Array.isArray(diagnostic.recent)?diagnostic.recent.slice(0,8):[];
  const rows=recent.map(item=>{
    if(!item||typeof item!=='object')return '';
    const outcome=outcomeLabels[item.outcome]??'未分類',total=duration(item.totalMs);
    const stages=[['初始化',item.initializeMs],['基準',item.baselineMs],['上游',item.upstreamMs],['解密',item.decryptMs],['封存',item.captureMs],['游標',item.checkpointMs],['閒置確認',item.idleConfirmMs]].filter(([,value])=>finite(value)!==null).map(([name,value])=>`${name} ${duration(value)}`);
    const facts=[total,...stages];
    if(finite(item.oldestLagMs)!==null)facts.push(`最舊訊息延遲 ${duration(item.oldestLagMs)}`);
    if(item.durable===true)facts.push('已確認落盤');else if(item.durable===false)facts.push('尚未確認落盤');
    if(item.advanced===true)facts.push('游標已前進');
    if(revisionLabels[item.revisionCheck])facts.push(revisionLabels[item.revisionCheck]);
    if(probeLabels[item.probe?.outcome])facts.push('探查結果 '+probeLabels[item.probe.outcome]);
    if(item.empty===true)facts.push('空回應');
    return `<li><span>${text(escape,outcome)}</span><small>${text(escape,facts.join(' · '))}</small></li>`;
  }).filter(Boolean).join('');
  const warm=diagnostic.warming===true?'背景補名稱進行中':diagnostic.nameLookupMs!==undefined?`名稱查詢 ${duration(diagnostic.nameLookupMs)}`:'';
  const probe=diagnostic.probe,canCheck=diagnostic.probeAvailable&&deadline&&stream.health==='stale'&&diagnostic.phase==='waiting_upstream';
  const action=probeLabels[probe?.outcome]?`<span role="status">本輪探查 · ${escape(probeLabels[probe.outcome])} ${duration(probe.durationMs)}</span>`:
    canCheck?`<button class="btn sm" type="button" id="talk-probe" data-attempt="${escape(stream.lastAttemptAt)}">查詢上游進度</button>`:'';
  const check=action?`<p>${action} <small>每輪最多一次，限時 5 秒。帳號進度可能來自其他聊天室或控制事件，無法證明已收訊。</small></p>`:'';
  return `<details class="talk-diagnostics" data-talk-diagnostics><summary>Talk 收訊診斷 · <span data-talk-phase>${text(escape,phase)}</span></summary><div class="talk-diagnostics-body"><p>${text(escape,waiting||`目前階段 ${phase}${elapsed?`，已經過 ${elapsed}`:''}`)}</p>${timing?'<p>'+timing+'</p>':''}${check}${warm?`<small>${text(escape,warm)}</small>`:''}${rows?`<ol>${rows}</ol>`:''}</div></details>`;
}

export function talkPhaseLabel(phase,stream={},checkedAt){
  if(phase==='waiting_upstream'&&stream.status==='polling'){
    const deadline=Date.parse(stream.pollDeadlineAt);
    const now=Number.isFinite(Date.parse(checkedAt))?Date.parse(checkedAt):Date.now();
    if(deadline<=now||stream.activity==='timeout')return '長輪詢已逾時';
    if(stream.activity==='unconfirmed'||stream.activity==='gap')return talkActivityText(stream);
    if(stream.health==='stale'&&Number.isFinite(deadline))return '近期未確認，長輪詢仍進行中';
  }
  return phaseLabels[phase]??'';
}
