const frequencies=new Map([['off','已關閉'],['daily','日報'],['weekly','週報']]);
const statuses=new Map([['ok','完成'],['failed','失敗'],['running','執行中'],['interrupted','已中斷']]);
const clock=new Intl.DateTimeFormat('zh-TW',{timeZone:'Asia/Taipei',dateStyle:'medium',timeStyle:'medium',hourCycle:'h23'});
const time=value=>typeof value==='string'&&Number.isFinite(Date.parse(value))?clock.format(new Date(value)):'—';
const number=value=>Number.isFinite(value)&&value>=0?value.toLocaleString('zh-TW',{maximumFractionDigits:1}):'—';

function inspection(d){
  const lag=d.latency??{};
  return `<p><strong>相符 ${number(d.matched)} · 缺件 ${number(d.missing)} · 僅本機 ${number(d.localOnly)}</strong></p>
    <p>比對時間 ${time(d.checkedAt)}（UTC+8）</p>
    <p>本頁 ${number(d.upstreamTotal)} 則 · 不重複 ${number(d.uniqueUpstream)} · 重複 ${number(d.duplicates)} · 監控前 ${number(d.beforeStart)}</p>
    <p>本機 ${number(d.localTotal)} 則 · 本機重複 ${number(d.localDuplicates)} · 統計區間 ${time(d.from)} 至 ${time(d.to)}</p>
    <p>本機筆數與僅本機筆數只計本頁有效時間區間，包含兩端。分頁邊界可能截斷相同時間的訊息，僅本機不代表上游遺失。— 表示無資料。</p>
    <p><strong>缺件中可進一步預覽 ${number(d.eligibleBackfill)} 則 · 不可補存 ${number(d.blockedBackfill)} 則</strong></p>
    <p>已刪除 ${number(d.deleted)} · 超過保留期限 ${number(d.expired)} · 時間無效 ${number(d.invalidTime)}。補存須另行預覽，確認可解密後再手動同意。</p>
    <p>從 LINE 訊息時間到本機封存（毫秒）· 樣本 ${number(lag.count)} · 最短 ${number(lag.minMs)} · 中位數 ${number(lag.medianMs)} · P95 ${number(lag.p95Ms)} · 最長 ${number(lag.maxMs)}</p>
    <p>超過 5 秒 ${number(lag.over5s)} · 超過 30 秒 ${number(lag.over30s)} · 超過 75 秒 ${number(lag.over75s)} · 未列入統計的負值 ${number(lag.negative)}</p>`;
}

function report(row){
  const lag=row?.latency??{},ok=row?.status==='ok';
  const label=frequencies.get(row?.frequency)??'—',status=statuses.get(row?.status)??'狀態不明';
  return `<li><details><summary>${label} · ${time(row?.at)} · ${status}${ok?` · 核對 ${number(row.checked)} · 缺件 ${number(row.missing)}`:''}</summary>
    ${ok?`<p>相符 ${number(row.matched)} · 僅本機 ${number(row.localOnly)} · 重複 ${number(row.duplicates)} · 可進一步預覽 ${number(row.eligibleBackfill)}</p>
    <p>封存延遲（毫秒）· 樣本 ${number(lag.count)} · 中位數 ${number(lag.medianMs)} · 最長 ${number(lag.maxMs)} · 超過 30 秒 ${number(lag.over30s)} 則</p>
    <p>${row.frequency==='weekly'?'近 7 天':'近 24 小時'}可能漏收 ${number(row.gaps)} 段 · 狀態未確認 ${number(row.stale)} 段 · 重試 ${number(row.retries)} 段。區間數不代表漏訊筆數。</p>`:'<p>尚無完整比對結果。</p>'}</details></li>`;
}

export function createIntegrity({root,api,action}){
  // 即使切回同一房，也不能讓先前的回應或同意重新生效。
  let session;
  function deactivate(){session=null;root.hidden=true;root.innerHTML='';}
  function select(accountId,chatId,online=true){
    deactivate();
    if(!accountId||!chatId)return;
    const current=session={},active=()=>current===session;
    const base=`/accounts/${encodeURIComponent(accountId)}/chats/${encodeURIComponent(chatId)}/talk-`;
    const post=(path,body)=>api(base+path,{method:'POST',body:JSON.stringify(body)});
    root.hidden=false;
    root.innerHTML=`<details class="talk-integrity" id="talk-inspect-panel"><summary>歷史訊息比對</summary>
      <div class="talk-body">
        <p>依訊息 ID 比對最近一頁，最多 100 則。只核對此聊天室，不解密、不補存、不傳送，也不標為已讀。單頁結果無法證明沒有漏收。</p>
        <div class="talk-row"><label><input id="talk-inspect-consent" type="checkbox" autocomplete="off">我同意本次向 LINE 讀取最近一頁，包含監控前的訊息</label>
          <button id="talk-inspect" type="button" class="btn sm" disabled>比對歷史訊息</button></div>
        <div id="talk-inspect-result" role="status"></div>
      </div></details>
      <details class="talk-integrity" id="talk-reports-panel"><summary>日報與週報</summary>
      <div class="talk-body">
        <div class="talk-row"><strong id="talk-report-state" role="status"></strong>
          <button id="talk-report-refresh" type="button" class="btn sm">更新本機報告</button></div>
        <p>本期尚未執行時，啟用後先比對一次，之後在每日或每週一零時（UTC+8）比對。離線時暫停，恢復後只處理當期。取消指定或停止監控會關閉排程。</p>
        <p>每次只比對最近一頁的訊息 ID，最多 100 則。不解密、不補存、不傳送，也不標為已讀。單頁無法證明沒有漏收，補存須另行預覽與確認。</p>
        <div class="talk-row">
          <select id="talk-report-frequency" aria-label="本聊天室報告週期" disabled><option value="off">關閉排程</option><option value="daily">每日</option><option value="weekly">每週一</option></select>
          <label id="talk-report-agreement" hidden><input id="talk-report-consent" type="checkbox" autocomplete="off">我同意按所選週期向 LINE 讀取本聊天室的最近一頁，包含監控前的訊息</label>
          <button id="talk-report-save" type="button" class="btn sm" disabled>儲存排程</button>
        </div>
        <p>最近 30 筆本機報告（UTC+8）。僅本機筆數受本頁有效時間與分頁邊界限制。— 表示無資料。</p>
        <div id="talk-report-list"></div>
      </div></details>`;
    const el=name=>root.querySelector('#talk-'+name);
    const agree=el('inspect-consent'),inspect=el('inspect'),result=el('inspect-result');
    const frequency=el('report-frequency'),consent=el('report-consent'),save=el('report-save'),refresh=el('report-refresh');
    const state=el('report-state'),list=el('report-list'),agreement=el('report-agreement');
    agree.checked=false;agree.disabled=!online;
    if(!online)result.textContent='目前離線，可查看本機紀錄或關閉排程。';
    agree.addEventListener('change',()=>{inspect.disabled=agree.disabled||!agree.checked;});
    inspect.addEventListener('click',()=>{
      if(!active()||!online||!agree.checked||agree.disabled)return;
      agree.checked=false;agree.disabled=inspect.disabled=true;result.textContent='正在比對最近一頁…';
      return action(async()=>{
        try{
          const data=await post('reconcile',{action:'inspect',limit:100,confirmed:true});
          if(!active())return;
          if(data?.action!=='inspect'||data.partial!==true)throw new Error();
          result.innerHTML=inspection(data);
        }catch{
          if(active())result.textContent='比對未完成。請確認連線與監控範圍後重新勾選。';
        }finally{if(active())agree.disabled=false;}
      });
    });

    let settings;
    function controls(){
      const changed=settings&&frequencies.has(frequency.value)&&settings.frequency!==frequency.value;
      const enable=changed&&frequency.value!=='off';
      frequency.disabled=!settings;consent.disabled=agreement.hidden=!enable;
      save.disabled=!changed||(enable&&(!online||!consent.checked));
      if(!online)consent.disabled=true;
      save.textContent=changed&&!enable?'關閉排程':'儲存排程';
    }
    async function reports(body){
      if(!active()||refresh.disabled)return;
      const writing=body.action==='configure';
      settings=null;refresh.disabled=true;consent.checked=false;controls();
      state.textContent=writing?'正在儲存排程…':'正在讀取本機報告…';list.innerHTML='';
      try{
        const data=await post('reports',body);
        if(!active())return;
        if(!frequencies.has(data?.frequency)||!Number.isSafeInteger(data.revision)||data.revision<0||!Array.isArray(data.reports))throw new Error();
        settings=data;frequency.value=data.frequency;
        state.textContent=`目前排程 · ${frequencies.get(data.frequency)}`+(data.frequency==='off'?'':` · 下次執行 ${time(data.nextAt)}（UTC+8）`);
        // 只組入固定標籤、格式化後的時間與數值，捨棄所有未知欄位及上游文字。
        list.innerHTML=data.reports.length?`<ol>${data.reports.slice(0,30).map(report).join('')}</ol>`:'尚無本機報告。';
      }catch(error){
        if(active())state.textContent=error?.code==='talk_report_changed'?'排程設定已變更，請更新本機報告後再確認。':
          writing?'無法確認排程是否已儲存，請更新本機報告。':'無法讀取本機報告，請稍後再試。';
      }finally{if(active()){refresh.disabled=false;controls();}}
    }
    frequency.addEventListener('change',()=>{consent.checked=false;controls();});
    consent.addEventListener('change',controls);
    save.addEventListener('click',()=>{
      controls();
      if(!active()||save.disabled)return;
      const body={action:'configure',frequency:frequency.value,revision:settings.revision,confirmed:true};
      return action(()=>reports(body));
    });
    refresh.addEventListener('click',()=>reports({action:'list'}));
    return reports({action:'list'});
  }
  deactivate();
  return {select,deactivate};
}
