import {createIntegrity} from './talk-integrity.js';
import {createDelivery} from './talk-delivery.js';
import {chatName} from './names.js';
import {errorText} from './locale.js';

const number=n=>Number.isFinite(n)&&n>=0?n.toLocaleString('zh-TW',{maximumFractionDigits:1}):'—';
const time=iso=>Number.isFinite(Date.parse(iso))?new Date(iso).toLocaleString('zh-TW'):'—';
const latencies={totalMs:'輪詢總耗時',upstreamMs:'等待上游',oldestLagMs:'最舊訊息延遲',captureMs:'封存',checkpointMs:'確認游標'};
const reasons={duplicate:'重複',deleted:'已刪除',beforeStart:'監控前',expired:'超過保留期限',unreadable:'無法解密',invalidTime:'時間無效'};
const errors=['talk_reconcile_unavailable','talk_reconcile_changed','talk_reconcile_failed','invalid_input','scope_denied'];

const columns={count:'樣本數',avg:'平均',p50:'P50',p95:'P95',p99:'P99'};
function qualityMarkup(q){
  const rows=Object.entries(latencies).map(([key,label])=>`<tr><th scope="row">${label}</th>${Object.keys(columns).map(k=>`<td data-column="${columns[k]}">${number(q[key]?.[k])}</td>`).join('')}</tr>`).join('');
  return `<p>完成 ${number(q.success)} 輪 · 閒置 ${number(q.idle)} 輪 · 失敗 ${number(q.failed)} 輪 · 逾時 ${number(q.timeouts)} 次 · 完整同步 ${number(q.fullSyncs)} 次 · 可能漏收 ${number(q.gaps)} 次</p>
    <p>本次連線連續失敗 ${number(q.consecutiveFailures)} 輪 · 已結束的未知區間共 ${Number.isFinite(q.unconfirmedMs)?number(q.unconfirmedMs/1000)+' 秒':'無法計算'}（指定聊天室重疊不重計）</p>
    <p>人工對帳 ${number(q.checks)} 次 · 預覽累計缺件 ${number(q.missing)} 則（可重複） · 已補存 ${number(q.inserted)} 則</p>
    <div class="talk-table" tabindex="0" role="region" aria-label="Talk 耗時統計"><table>
    <caption>耗時單位為毫秒，P50、P95、P99 為分桶上限。— 表示無資料。</caption>
    <thead><tr><th scope="col">階段</th>${Object.values(columns).map(name=>'<th scope="col">'+name+'</th>').join('')}</tr></thead>
    <tbody>${rows}</tbody></table></div>`;
}

function resultMarkup(data,apply){
  const excluded=Object.entries(reasons).map(([key,label])=>`${label} ${number(data.excluded?.[key])}`).join(' · ');
  return `<p><strong>${apply?`已補存 ${number(data.inserted)} 則`:`可補存 ${number(data.missing)} 則`}</strong> · 核對 ${number(data.checked)} 則 · 已封存 ${number(data.matched)} 則</p>
    <p>核對起點 ${time(data.since)} · 排除項目（則）${excluded}</p>`;
}

export function createTalkReview({root,api,action,escape}){
  let scope,session,expiry,integrity,delivery;
  function deactivate(){
    integrity?.deactivate();delivery?.deactivate();
    clearTimeout(expiry);scope=session=null;root.innerHTML='';
  }
  function render(account){
    if(!account)return deactivate();
    const m=account.monitor,rooms=(m?.rooms??[]).map(r=>[r.chatId,r.coverageSince]).sort();
    // 收訊時間與輪詢狀態會持續更新，只有監控範圍或連線變更時才作廢確認。
    const key=JSON.stringify([account.id,account.kind,account.status,m?.enabled,m?.retention,!!m?.streams?.talk,rooms]);
    if(key===scope)return;
    deactivate();scope=key;
    const current=session={},base='/accounts/'+encodeURIComponent(account.id);
    const online=account.status==='connected'&&m?.enabled===true;
    root.innerHTML=`<details><summary>Talk 收訊品質與人工對帳 <span id="talk-summary"></span></summary>
      <div class="talk-body">
        <div class="talk-row"><strong>近 30 天收訊品質（UTC 日曆日）</strong><button type="button" class="btn sm" id="talk-refresh">更新統計</button></div>
        <div id="talk-quality" role="status">正在讀取本機統計…</div>
        <details id="talk-recovery-panel" hidden>
          <summary>Talk 主動延遲恢復</summary>
          <div class="talk-body">
            <div class="talk-row"><strong role="status" id="talk-recovery-status"></strong>
              <button type="button" class="btn sm" id="talk-recovery-refresh">重新讀取模式</button></div>
            <p>此設定套用到這個帳號正在監聽的 Talk 聊天室，停止監聽或重新連線後自動關閉。建議先用「僅觀察」查看上游進度。</p>
            <p>啟用後，系統會在長輪詢等待 30、60、90 秒時查詢進度。已送出但仍未封存的訊息也可能在約 4 秒後觸發探查。這會增加 LINE 查詢次數。帳號進度前進不代表指定聊天室一定有新訊息。</p>
            <p>「主動恢復」可在確認進度前進時提早結束等待，沿用已保存的游標重新同步。不會重送、補存或標記已讀。</p>
            <div class="talk-row"><label>恢復模式 <select id="talk-recovery-mode" disabled><option value="off">關閉</option><option value="observe">僅觀察</option><option value="active">主動恢復</option></select></label>
              <label><input id="talk-recovery-confirm" type="checkbox" autocomplete="off" disabled>同意以所選模式查詢進度及處理長輪詢</label>
              <button type="button" class="btn sm" id="talk-recovery-save" disabled>套用模式</button></div>
          </div>
        </details>
        <strong>選擇一對一或群組聊天室</strong>
        <p id="talk-hint">下方「預覽對帳」僅計算可補存範圍。歷史 ID 比對請先選房，再使用獨立選項。${account.kind==='demo'?'只使用沙盒資料。':'預覽與補存時會各向 LINE 讀取一次。'}每次只核對最近一頁，最多 100 則。結果無法證明沒有漏收。補存只寫入本機封存，不會解除漏收警示。</p>
        <div class="talk-row"><select id="talk-room" aria-label="選擇 Talk 聊天室" aria-describedby="talk-hint" disabled><option value="">${online?'正在載入聊天室…':'請先連線並開啟監聽'}</option></select>
          <button type="button" class="btn sm" id="talk-preview" disabled>預覽對帳</button></div>
        <div id="talk-result" role="status"></div>
        <div class="talk-row" id="talk-confirmation" hidden><label><input type="checkbox" id="talk-confirm">我已核對聊天室與筆數，同意重新讀取並補存</label>
          <button type="button" id="talk-apply" class="btn sm primary" disabled>確認補存</button></div>
        <div id="talk-integrity" hidden></div>
        <div id="talk-delivery"></div>
      </div></details>`;
    const el=name=>root.querySelector('#talk-'+name);
    integrity=el('integrity')&&createIntegrity({root:el('integrity'),api,action,escape});
    delivery=el('delivery')&&createDelivery({root:el('delivery'),api,action});
    const room=el('room'),preview=el('preview'),confirm=el('confirm'),apply=el('apply'),result=el('result'),confirmation=el('confirmation');
    const quality=el('quality'),refresh=el('refresh'),summary=el('summary');
    const panel=el('recovery-panel');
    async function loadRecovery(){
      if(!panel||!online||account.kind!=='line'||!m.streams?.talk)return;
      panel.hidden=false;
      const mode=el('recovery-mode'),agree=el('recovery-confirm'),save=el('recovery-save'),reload=el('recovery-refresh'),status=el('recovery-status');
      const modes={off:'關閉',observe:'僅觀察',active:'主動恢復'};
      let state,busy=false;
      function controls(){
        const changed=state&&(state.uncertain?mode.value==='off':Object.hasOwn(modes,mode.value)&&mode.value!==state.mode);
        mode.disabled=busy||!state||state.uncertain===true;
        save.textContent=state?.uncertain?'重新關閉':'套用模式';
        agree.disabled=busy||!changed||mode.value==='off';
        save.disabled=busy||!changed||mode.value!=='off'&&!agree.checked;
        reload.disabled=busy;
      }
      async function request(write=false){
        if(session!==current||busy)return;
        controls();if(write&&save.disabled)return;
        const options=write?{method:'PUT',body:JSON.stringify({mode:mode.value,revision:state.revision,confirmed:true})}:undefined;
        busy=true;agree.checked=false;controls();
        status.textContent=write?'正在套用…':'正在讀取…';
        try{
          const value=await api(base+'/monitor/talk-recovery',options);
          if(session!==current)return;
          if(!Object.hasOwn(modes,value?.mode)||!Number.isSafeInteger(value.revision)||value.revision<0)throw new Error();
          state=value;mode.value=value.uncertain?'off':value.mode;
          status.textContent=value.uncertain?'無法確認上次設定，請重新關閉再選擇模式。':'目前模式 · '+modes[value.mode];
        }catch(error){
          if(session!==current)return;
          state=null;status.textContent=error?.code==='talk_recovery_unavailable'?'請等 Talk 收訊就緒後重新讀取模式。':'無法確認目前模式，請重新讀取。';
        }finally{if(session===current){busy=false;controls();}}
      }
      mode.addEventListener('change',()=>{agree.checked=false;controls();});
      agree.addEventListener('change',controls);
      save.addEventListener('click',()=>request(true));
      reload.addEventListener('click',()=>request());
      panel.addEventListener('toggle',()=>{
        agree.checked=false;controls();
        if(panel.open)return request();
      });
      return request();
    }
    let eligible=[],revision=0,pending,qualityRequest=0;
    async function loadQuality(){
      const request=++qualityRequest;refresh.disabled=true;
      try{
        const q=await api(base+'/talk-quality');
        if(session!==current||request!==qualityRequest)return;
        quality.innerHTML=qualityMarkup(q);
        summary.textContent=`近 30 天 · ${number(q.rounds)} 輪 · 逾時 ${number(q.timeouts)} 次`;
      }catch{
        if(session===current&&request===qualityRequest){summary.textContent='';quality.textContent='無法讀取本機統計，請再試一次。';}
      }finally{if(request===qualityRequest)refresh.disabled=false;}
    }
    async function loadRooms(){
      if(!m?.enabled)return;
      try{
        const chats=await api(base+'/chats');
        if(session!==current)return;
        const covered=new Map(rooms);
        eligible=chats.filter(c=>(c.enabled===1||c.enabled===true)&&['group','direct'].includes(c.kind)&&Number.isFinite(Date.parse(covered.get(c.id))));
        room.innerHTML=`<option value="">${eligible.length?'請選擇聊天室':'尚無已確認監控起點的 Talk 聊天室'}</option>`+eligible.map(c=>`<option value="${escape(c.id)}">${escape(chatName(c))} · ${escape(c.id)}</option>`).join('');
        room.value='';room.disabled=!eligible.length;
      }catch{if(session===current)room.innerHTML='<option value="">名單載入失敗，請重新開啟監控頁</option>';}
    }
    function clearConfirmation(){
      clearTimeout(expiry);pending=null;confirmation.hidden=true;confirm.checked=false;apply.disabled=true;
    }
    function expire(){
      clearConfirmation();result.textContent='預覽已失效，請重新對帳。';
    }
    function selected(){return eligible.some(c=>c.id===room.value);}
    function reconcile(write){
      if(session!==current||!online||!selected()||preview.disabled)return;
      if(write&&(!pending||!confirm.checked||pending.chat!==room.value))return;
      if(write&&pending.until<=Date.now())return expire();
      const chat=room.value,attempt=++revision;
      const body=write?{action:'apply',previewId:pending.id,confirmed:true}:{action:'preview',limit:100};
      // 送出前立即消耗本頁確認；切房後即使再切回，同一房的舊回應也不得套用。
      clearConfirmation();preview.disabled=true;room.disabled=write;
      result.textContent=write?'正在重新核對並補存…':'正在核對最近一頁…';
      const active=()=>session===current&&attempt===revision&&room.value===chat;
      return action(async()=>{
        try{
          const data=await api(`${base}/chats/${encodeURIComponent(chat)}/talk-reconcile`,{method:'POST',body:JSON.stringify(body)});
          if(!active())return;
          if(data.action!==body.action)throw new Error();
          result.innerHTML=resultMarkup(data,write);
          if(write)void loadQuality();
          if(!write&&Number.isInteger(data.missing)&&data.missing>0&&data.missing<=100){
            const until=Date.parse(data.expiresAt);
            if(!(until>Date.now())||typeof data.previewId!=='string'||!data.previewId)return expire();
            pending={id:data.previewId,chat,until};
            result.innerHTML+=`<p>請在 ${time(data.expiresAt)} 前確認，逾時須重新預覽。</p>`;
            confirmation.hidden=false;
            expiry=setTimeout(expire,Math.min(until-Date.now(),120000));
          }
        }catch(error){
          if(!active())return;
          result.textContent=write?'無法確認補存結果，請重新預覽。':'對帳未完成，請重新預覽。';
          throw new Error(errors.includes(error?.code)?errorText(error.code):result.textContent);
        }finally{if(active()){room.disabled=false;preview.disabled=false;}}
      });
    }
    refresh.addEventListener('click',loadQuality);
    room.addEventListener('change',()=>{
      revision++;clearConfirmation();result.innerHTML='';preview.disabled=!online||!selected();
      const chatId=selected()?room.value:'';
      delivery?.select(account.id,chatId,online);
      if(integrity)void action(()=>integrity.select(account.id,chatId,online));
    });
    preview.addEventListener('click',()=>reconcile(false));
    confirm.addEventListener('change',()=>{apply.disabled=!pending||!confirm.checked;});
    apply.addEventListener('click',()=>reconcile(true));
    clearConfirmation();preview.disabled=true;
    return Promise.all([loadQuality(),loadRooms(),loadRecovery()]);
  }
  return {render,deactivate};
}
