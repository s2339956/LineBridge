import {copyText} from './ui.js';
import {knowledgeEscape as escape} from './knowledge.js';
import {talkOutcomeLabel,talkRecoveryLabel} from './talk-status.js';

const number=n=>Number.isFinite(n)?n.toLocaleString('zh-TW',{maximumFractionDigits:1}):'—';
const ms=n=>Number.isFinite(n)?number(n)+' ms':'未知';
const stamp=value=>{
  if(value==null||!Number.isFinite(new Date(value).getTime()))return '未知';
  return new Date(value).toLocaleString('zh-TW',{hour12:false,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',fractionalSecondDigits:3});
};

export function deliveryMarkup(row){
  const s=row.stages,lag=row.lagMs,offset=s?s.receivedAt-Date.parse(row.messageAt):null;
  const fields=[['LINE 訊息',stamp(row.messageAt)],['本機封存',stamp(row.archiveAt)]];
  if(s?.recovery){
    const {previousPollStartedAt:start,previousPollEndedAt:end,previousPollOutcome,revisionAdvancedAt:ahead,retryWaitMs,recoveryReason,crossPollDelayMs}=s.recovery;
    const outcome=talkOutcomeLabel(previousPollOutcome),reason=talkRecoveryLabel(recoveryReason);
    // 410 結束後才可能查到新進度，觀察時間的上限是下一輪開始。
    if(outcome&&reason&&[start,end,s.pollStartedAt,retryWaitMs,crossPollDelayMs].every(n=>Number.isSafeInteger(n)&&n>=0)&&
      start<=end&&end<=s.pollStartedAt&&s.pollStartedAt<=8640000000000000&&retryWaitMs<=s.pollStartedAt-end+1000&&
      (ahead===null||Number.isSafeInteger(ahead)&&ahead>=start&&ahead<=s.pollStartedAt)&&
      crossPollDelayMs>0&&crossPollDelayMs===s.pollStartedAt-Date.parse(row.messageAt)){
      fields.push(['前輪開始',stamp(start)],['前輪結束',stamp(end)],['前輪結果',outcome],
        ['首次觀察到上游進度',ahead===null?'未觀察到':stamp(ahead)],['換輪原因',reason],['實際重試等待',ms(retryWaitMs)],
        ['跨輪時間差',ms(crossPollDelayMs)+'（訊息至本輪開始，可能包含時鐘差異，無法判定漏訊）']);
    }
  }
  if(s)fields.push(['輪詢開始',stamp(s.pollStartedAt)],['上游回應',stamp(s.receivedAt)],
    ['訊息至回應',offset<0?'時鐘差異':ms(offset)],['開始解密',stamp(s.decryptStartedAt)],
    ['解密耗時',ms(s.decryptMs)],['IPC 估計',ms(s.ipcMs)],['資料庫寫入',ms(s.storeMs)],
    ['提交完成',stamp(s.storedAt)],['游標確認',ms(s.checkpointMs)],['確認完成',stamp(s.ackedAt)]);
  return `<details class="delivery-record"><summary>#${number(row.sequence)} · ${stamp(row.messageAt)} <strong>${lag<0?'時鐘差異':ms(lag)}</strong> ${s?'':' · 無分段紀錄'}</summary>
    <dl>${fields.map(([name,value])=>`<div><dt>${name}</dt><dd>${escape(value)}</dd></div>`).join('')}</dl></details>`;
}

// 以回應的伺服器時間為基準。換輪或網頁背景暫停時重新讀取，不靠本機時區猜測。
export function targetHint(s,elapsedMs){
  const age=Date.parse(s.serverNow)-Date.parse(s.pollStartedAt)+elapsedMs;
  if(!Number.isFinite(age)||age<0)return '等待下一輪 Talk 輪詢';
  const due=s.targetSeconds*1000-age;
  if(due < -3000)return '已錯過目標，請等下一輪再傳送。';
  return due>0?'距目標還有 '+Math.ceil(due/1000)+' 秒':'已到目標時間，請由另一端手動傳送。';
}

export function acceptanceMarkup(s){
  const label={waiting:'等待測試訊息',complete:'已收到測試訊息',expired:'驗收已到期',invalidated:'監控範圍或連線已變更，驗收失效',inactive:'尚未開始驗收'}[s.state]??'無法確認狀態';
  const waiting=s.state==='waiting';
  const codes=waiting?(s.codes??[]).map(c=>'<span><code>'+escape(c)+'</code><button class="btn sm" type="button" data-copy-code>複製</button></span>').join(''):'';
  const results=(s.results??[]).map(r=>`<li>第 ${number(r.index)} 則 · ${r.offsetMs<0?'輪詢開始前 '+ms(-r.offsetMs):'輪詢開始後 '+ms(r.offsetMs)} · 封存延遲 ${ms(r.lagMs)} · ${r.withinTarget?'符合時點':'未達目標'}</li>`).join('');
  return `<strong>${label}</strong>${waiting?`<p id="talk-target-hint"></p><div class="accept-codes">${codes}</div><p>目標 ${number(s.targetSeconds)} 秒（±3 秒），有效至 ${stamp(s.expiresAt)}。請從另一個 LINE 帳號依序傳送上方每個代碼，每則只傳一個代碼。</p>`:''}
    ${results?`<ol>${results}</ol><p>重複 ${number(s.duplicates)} 則 · ${s.inOrder?'順序符合':'順序不符'}</p>`:''}`;
}

export function createDelivery({root,api,action}){
  let active,timer,visibility;
  function deactivate(){active?.leave?.();active=null;clearTimeout(timer);visibility?.abort();root.replaceChildren();}
  function select(id,chatId,online=true){
    deactivate();if(!id||!chatId)return;
    const owner=active={},current=()=>owner===active;
    const base='/accounts/'+encodeURIComponent(id)+'/chats/'+encodeURIComponent(chatId);
    root.innerHTML=`<details id="talk-latency-panel"><summary>逐筆收訊延遲</summary>
      <p>依封存序號排列。時間差包含兩端時鐘差異，不代表純網路延遲。IPC 為往返時間扣除寫入耗時的估算，游標確認由同批共用。舊資料及未取得完整回執者不推算分段。</p>
      <button class="btn sm" id="talk-latency-load">查詢本機紀錄</button>
      <div id="talk-latency-list"></div><button class="btn sm" id="talk-latency-more" hidden>較早紀錄</button></details>
    <details id="talk-accept-panel"><summary>受控收訊驗收</summary>
      <p>由另一端手動傳送測試代碼。LineBridge 不會代發。收訊會照常封存，僅在收到正常游標確認後列入驗收。每個帳號同時限一場，新驗收會取代上一場，10 分鐘到期。切換聊天室或離開監控頁會要求取消等待中的驗收。</p>
      <div class="talk-row"><label>輪詢開始後 <select id="talk-target">${[5,30,75,95,105].map(n=>`<option value="${n}">${n} 秒</option>`).join('')}</select></label>
      <label><input type="checkbox" id="talk-burst"> 連續三則</label></div>
      <div class="talk-row"><label><input type="checkbox" id="talk-accept-confirm"> 我已確認聊天室並同意觀察測試代碼</label>
      <button class="btn sm" id="talk-accept-start" disabled>開始驗收</button>
      <button class="btn sm" id="talk-accept-check">查詢進度</button><button class="btn sm" id="talk-accept-cancel" hidden>取消驗收</button></div>
      <div id="talk-accept-state" role="status"></div></details>`;
    const el=name=>root.querySelector('#talk-'+name);
    const load=el('latency-load'),more=el('latency-more'),list=el('latency-list');
    let before;
    async function read(reset){
      load.disabled=more.disabled=true;
      try{
        const result=await api(base+'/talk-latency?limit=30'+(reset?'':'&before='+before));
        if(!current())return;
        if(reset)list.replaceChildren();
        for(const item of result.items)list.insertAdjacentHTML('beforeend',deliveryMarkup(item));
        if(!list.childElementCount)list.textContent='沒有可顯示的封存。';
        before=result.nextBefore;more.hidden=!result.hasMore;
      }finally{if(current())load.disabled=more.disabled=false;}
    }
    load.onclick=()=>action(()=>read(true));more.onclick=()=>action(()=>read(false));
    const start=el('accept-start'),check=el('accept-check'),cancel=el('accept-cancel'),agree=el('accept-confirm'),out=el('accept-state');
    const panel=el('accept-panel');
    if(!online){panel.hidden=true;return;}
    const parent=root.closest('details'),visible=()=>panel.open&&(!parent||parent.open)&&!document.hidden;
    let revision=0,watching=false,rendered='';
    // 連同驗收識別碼取消，避免切回同房後被較慢的上一個請求誤停。
    const cancelTrial=trialId=>{if(trialId)void api(base+'/talk-acceptance',{method:'POST',keepalive:true,body:JSON.stringify({action:'cancel',trialId})}).catch(()=>{});};
    owner.leave=()=>cancelTrial(owner.trialId);
    out.onclick=event=>{
      const button=event.target.closest('[data-copy-code]');
      if(button&&watching&&current())void action(()=>copyText(button.previousElementSibling.textContent,button));
    };
    function update(){
      start.disabled=watching||!agree.checked;
      agree.disabled=el('target').disabled=el('burst').disabled=watching;
      cancel.hidden=!watching;
    }
    async function request(operation){
      if(!current()||operation==='start'&&(watching||!agree.checked))return;
      const rev=++revision;
      clearTimeout(timer);start.disabled=check.disabled=true;
      const body={action:operation};
      if(operation==='cancel'&&owner.trialId)body.trialId=owner.trialId;
      if(operation==='start')Object.assign(body,{targetSeconds:Number(el('target').value),burst:el('burst').checked,confirmed:true});
      agree.checked=false;
      try{
        const s=await api(base+'/talk-acceptance',{method:'POST',body:JSON.stringify(body)});
        if(!current()||rev!==revision){if(operation==='start')cancelTrial(s.trialId);return;}
        owner.trialId=s.state==='waiting'?s.trialId:null;
        // 輪詢進度時保留已選取的代碼與按鈕焦點，避免每兩秒重建相同內容。
        const html=acceptanceMarkup(s);
        if(rendered!==html){out.innerHTML=html;rendered=html;}
        watching=s.state==='waiting';
        if(watching){
          const hint=el('target-hint'),since=performance.now();
          const tick=()=>{
            if(!current()||rev!==revision||!visible())return;
            const age=performance.now()-since;
            hint.textContent=targetHint(s,age);
            if(age>=2000)void action(()=>request('status'));
            else timer=setTimeout(tick,500);
          };
          tick();
        }
      }catch(error){
        if(!current()||rev!==revision)return;
        rendered='';out.textContent='無法確認驗收狀態，請重新查詢。';throw error;
      }finally{if(current()&&rev===revision){check.disabled=false;update();}}
    }
    agree.onchange=update;
    start.onclick=()=>action(()=>request('start'));check.onclick=()=>action(()=>request('status'));
    cancel.onclick=()=>action(()=>request('cancel'));
    // 切到背景或收起外層面板時暫停查詢，回來先確認最新輪詢與有效期限。
    visibility=new AbortController();
    const resume=()=>{if(!visible())clearTimeout(timer);else if(watching&&!check.disabled)void action(()=>request('status'));};
    panel.ontoggle=resume;
    document.defaultView?.addEventListener('pagehide',owner.leave,{signal:visibility.signal});
    parent?.addEventListener('toggle',resume,{signal:visibility.signal});
    document.addEventListener('visibilitychange',resume,{signal:visibility.signal});
  }
  return {select,deactivate};
}
