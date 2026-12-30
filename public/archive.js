import {accountName} from './names.js';
import {icon} from './icons.js';
import {formTimeRange} from './search-time.js';

export function createArchive({api,action,escape,when,short,getState,openChat}){
  const $=s=>document.querySelector(s),form=$('#archive-form');
  let signature,criteria,before=null,busy=false,results=[],generation=0,searchGeneration=0;
  const contextData=new Map(),contextRequests=new Set();
  // Marks every case-insensitive occurrence of the searched terms in escaped text.
  function highlight(text){
    const value=String(text??''),lower=value.toLocaleLowerCase();
    const terms=(criteria?.mode==='phrase'?[criteria.query]:String(criteria?.query??'').split(/\s+/)).map(t=>String(t??'').toLocaleLowerCase()).filter(Boolean);
    if(!terms.length||lower.length!==value.length)return escape(value);
    const ranges=[];
    for(const term of terms)for(let at=lower.indexOf(term);at>=0;at=lower.indexOf(term,at+term.length))ranges.push([at,at+term.length]);
    ranges.sort((a,b)=>a[0]-b[0]);
    let html='',cursor=0;
    for(const [start,end] of ranges){if(start<cursor)continue;html+=`${escape(value.slice(cursor,start))}<mark>${escape(value.slice(start,end))}</mark>`;cursor=end;}
    return html+escape(value.slice(cursor));
  }
  function contentType(message){
    const type=String(message?.contentType??'').trim();return type&&type.toUpperCase()!=='NONE'?type:'';
  }
  function messageText(message){
    if(message?.unavailableReason)return '無法解密此訊息';
    if(typeof message?.text==='string'&&message.text)return message.text;
    const type=contentType(message);return type?`[${type} 訊息]`:'[非文字訊息]';
  }
  function senderMarkup(message){
    const name=String(message?.senderName??'').trim()||'未取得暱稱';
    return `${escape(name)}${message?.senderId?`<code title="發送者 ID">${escape(message.senderId)}</code>`:''}`;
  }
  function contextMarkup(items,around){
    return `<div class="result-context" role="region" aria-label="訊息上下文"><h3>訊息上下文（由舊至新）</h3><ol class="context-list">${items.map(item=>{
      const message=item.message??{},at=message.timestamp||item.receivedAt,anchorItem=item.sequence===around;
      return `<li class="context-message${anchorItem?' anchor':''}"${anchorItem?' data-context-anchor="true"':''}><time title="${escape(when(at))}">${escape(short(at))}</time><p dir="auto">${escape(messageText(message))}</p>${message.senderId?`<code>${escape(message.senderId)}</code>`:''}</li>`;
    }).join('')}</ol></div>`;
  }
  function resultMarkup(result,index,shown){
    const message=result.message??{},type=contentType(message),loading=contextRequests.has(result),context=contextData.get(result);
    return `<article class="result${index>=shown?' fresh':''}"><div class="result-head"><button class="result-chat" data-archive-open="${index}">${escape(result.chatName)}${icon('chevronRight')}</button><span>${escape(accountName(getState().accounts.find(a=>a.id===result.accountId)))}</span>${type?`<span class="result-type">${escape(type)}</span>`:''}<time title="${escape(when(message.timestamp||result.receivedAt))}">${escape(short(message.timestamp||result.receivedAt))}</time></div><p class="result-sender">${senderMarkup(message)}</p><div class="result-text" dir="auto">${highlight(messageText(message))}</div><div class="result-actions"><button class="link-btn" type="button" data-archive-context="${index}" aria-expanded="${!!context}" ${loading?'disabled aria-busy="true"':''}>${loading?'載入上下文…':context?'收合上下文':'查看上下文'}</button></div>${context?contextMarkup(context.results,context.around):''}</article>`;
  }
  function renderResults(shown=0,hasMore=false){
    const target=$('#archive-results');target.innerHTML=results.length?results.map((result,index)=>resultMarkup(result,index,shown)).join(''):hasMore?'':`<div class="empty compact"><span class="empty-icon">${icon('search')}</span><h3>沒有符合的訊息</h3><p>試試其他關鍵字或篩選條件。</p></div>`;
    target.querySelectorAll('[data-archive-open]').forEach(button=>button.addEventListener('click',()=>action(()=>{const result=results[Number(button.dataset.archiveOpen)];if(result)return openChat(result.accountId,result.chatId);})));
    target.querySelectorAll('[data-archive-context]').forEach(button=>button.addEventListener('click',()=>action(()=>showContext(Number(button.dataset.archiveContext)))));
  }
  async function showContext(index){
    const anchor=results[index];if(!anchor)return;
    if(contextRequests.has(anchor))return;
    if(contextData.delete(anchor)){renderResults(results.length);return;}
    // 以當頁的結果物件識別請求，舊頁晚到時不可影響相同序號的新結果。
    contextRequests.add(anchor);renderResults(results.length);
    try{
      const found=await api('/messages/search',{method:'POST',body:JSON.stringify({accountId:anchor.accountId,chatId:anchor.chatId,around:anchor.sequence,radius:5})});
      if(!contextRequests.has(anchor)||results[index]!==anchor)return;
      if(found.around!==anchor.sequence||!Array.isArray(found.results)||!found.results.some(r=>r.sequence===anchor.sequence)||found.results.some(r=>r.accountId!==anchor.accountId||r.chatId!==anchor.chatId))throw new Error('無法確認上下文所屬的聊天室，請重新搜尋。');
      contextData.set(anchor,found);
    }finally{
      if(contextRequests.delete(anchor)&&results[index]===anchor)renderResults(results.length);
    }
  }
  function render(){
    const state=getState();if(!state)return;
    $('#archive-count').textContent=`已封存 ${state.accounts.reduce((n,a)=>n+(a.monitor?.storedMessages||0),0).toLocaleString('zh-TW')} 則`;
    const next=JSON.stringify(state.accounts.map(a=>[a.id,accountName(a)]));if(next===signature)return;signature=next;
    const selected=form.elements.accountId.value;
    form.elements.accountId.innerHTML='<option value="">所有帳號</option>'+state.accounts.map(a=>`<option value="${escape(a.id)}">${escape(accountName(a))}${a.kind==='demo'?' · 沙盒':''}</option>`).join('');
    if(state.accounts.some(a=>a.id===selected))form.elements.accountId.value=selected;
  }
  async function chats(){
    const account=form.elements.accountId.value,version=++generation;
    form.elements.chatId.innerHTML='<option value="">所有聊天室</option>';form.elements.chatId.disabled=!account;
    if(!account)return;
    const rooms=await api(`/accounts/${encodeURIComponent(account)}/chats`);
    if(version!==generation)return;
    form.elements.chatId.innerHTML+=rooms.map(c=>`<option value="${escape(c.id)}">${escape(c.name)}${c.enabled?'':' · 未開放'}</option>`).join('');
  }
  async function search(more=false){
    if(busy)return;
    if(more&&(!criteria||before===null))return;
    if(!more){
      const f=form.elements;
      let timeRange;try{timeRange=formTimeRange(f.startTime.value,f.endTime.value,f.timeOffset.value);}catch(error){$('#archive-status').textContent=error.message;throw error;}
      const query=f.query.value.trim(),senderId=f.senderId.value.trim(),contentTypeValue=f.contentType.value.trim();
      if(senderId.length>150){const message='發送者 ID 最多 150 個字元。';$('#archive-status').textContent=message;throw new RangeError(message);}
      if(contentTypeValue&&!/^[A-Za-z0-9_]{1,48}$/.test(contentTypeValue)){const message='訊息類型只能包含英文字母、數字與底線，長度為 1–48 個字元。';$('#archive-status').textContent=message;throw new RangeError(message);}
      if(!query&&!timeRange.startTime&&!timeRange.endTime&&!senderId&&!contentTypeValue){const message='至少填寫搜尋文字、開始時間、結束時間、發送者 ID 或訊息類型其中一項。';$('#archive-status').textContent=message;throw new RangeError(message);}
      criteria={limit:30,...timeRange,...(query?{query,mode:f.mode.value}:{}),...(senderId?{senderId}:{}),...(contentTypeValue?{contentType:contentTypeValue}:{}),...(f.accountId.value?{accountId:f.accountId.value}:{}),...(f.chatId.value?{chatId:f.chatId.value}:{})};
      before=null;results=[];contextData.clear();contextRequests.clear();$('#archive-results').replaceChildren();$('#archive-more').hidden=true;
    }
    const requestGeneration=++searchGeneration,shown=results.length;
    busy=true;$('#archive-submit').disabled=true;$('#archive-more').disabled=true;$('#archive-status').textContent='搜尋中…';
    try{
      const found=await api('/messages/search',{method:'POST',body:JSON.stringify({...criteria,...(more&&before?{before}:{})})});
      if(requestGeneration!==searchGeneration)return;
      results.push(...(Array.isArray(found.results)?found.results:[]));before=found.nextBefore;$('#archive-more').hidden=!found.hasMore;
      $('#archive-status').textContent=results.length?`找到 ${results.length} 則${found.hasMore?'，還有更早的訊息':''}`:found.hasMore?'這一頁沒有符合的訊息，可載入更早的訊息。':'';
      renderResults(shown,found.hasMore);
    }catch(error){if(requestGeneration!==searchGeneration)return;$('#archive-status').textContent='搜尋未完成，請重試。';throw error;}
    finally{busy=false;$('#archive-submit').disabled=false;$('#archive-more').disabled=false;}
  }
  form.addEventListener('submit',event=>{event.preventDefault();return action(()=>search());});
  form.elements.accountId.addEventListener('change',()=>action(chats));
  function invalidate(){++searchGeneration;criteria=null;before=null;contextData.clear();contextRequests.clear();$('#archive-more').hidden=true;$('#archive-status').textContent='條件已變更，請重新搜尋。';if(results.length)renderResults(results.length);}
  form.addEventListener('input',invalidate);
  form.addEventListener('change',invalidate);
  $('#archive-clear-time').addEventListener('click',()=>{form.elements.startTime.value='';form.elements.endTime.value='';invalidate();$('#archive-status').textContent='已清除時間範圍，請重新搜尋。';});
  $('#archive-more').addEventListener('click',()=>action(()=>search(true)));
  // Shown and in-flight results may hold deleted messages.
  function purged(){invalidate();results=[];$('#archive-results').replaceChildren();$('#archive-status').textContent='';}
  return {render,purged,async open(accountId,chatId){
    ++searchGeneration;
    render();form.elements.accountId.value=accountId;await chats();
    if(form.elements.accountId.value!==accountId)return;
    form.elements.chatId.value=chatId;before=null;criteria=null;results=[];contextData.clear();contextRequests.clear();
    form.elements.startTime.value='';form.elements.endTime.value='';form.elements.senderId.value='';form.elements.contentType.value='';
    $('#archive-results').replaceChildren();$('#archive-more').hidden=true;
    $('#archive-status').textContent='輸入關鍵字或篩選條件，搜尋這個聊天室的封存。';
    form.elements.query.focus();
  }};
}
