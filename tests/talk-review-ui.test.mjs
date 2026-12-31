import test from 'node:test';
import assert from 'node:assert/strict';
import {createTalkReview} from '../public/talk-review.js';

const since='2026-01-01T00:00:00Z';
const chats=[{id:'a/b',name:'<img src=x>',kind:'group',enabled:1},{id:'b',name:'乙',kind:'direct',enabled:true},
  {id:'m',name:'不列公開群',kind:'openchat',enabled:1},{id:'off',name:'不列停用',kind:'direct',enabled:0}];
const account={id:'a#1',kind:'line',status:'connected',monitor:{enabled:true,rooms:chats.map(c=>({chatId:c.id,coverageSince:since}))}};
const quality={days:30,rounds:3,success:1,idle:1,failed:1,timeouts:1,gaps:0,checks:2,missing:1,inserted:0,
  totalMs:{count:3,avg:8,p50:10,p95:25,p99:25},upstreamMs:null,oldestLagMs:null,captureMs:null,checkpointMs:null};
const preview={action:'preview',limit:100,checked:4,matched:2,missing:1,inserted:0,since,partial:true,
  excluded:{duplicate:0,deleted:1,beforeStart:0,expired:0,unreadable:0,invalidTime:0},previewId:'hidden-key',expiresAt:'2099-01-01T00:00:00Z'};
function fixture(respond=body=>body.action==='preview'?preview:{...preview,action:'apply',inserted:1}){
  // 合成 DOM 僅接收操作事件與顯示結果，真正的狀態變更與請求內容均由元件決定。
  const nodes=new Map(),requests=[],errors=[];
  const root={innerHTML:'',querySelector:selector=>nodes.get(selector)};
  for(const name of ['quality','summary','room','preview','result','confirmation','confirm','apply','refresh']){
    nodes.set('#talk-'+name,{innerHTML:'',textContent:'',value:'',checked:false,addEventListener(type,fn){this[type]=fn;}});
  }
  const api=async(path,options)=>{
    const body=options?.body&&JSON.parse(options.body);requests.push([path,options?.method??'GET',body]);
    if(path.endsWith('/chats'))return chats;
    if(path.endsWith('/talk-quality'))return quality;
    return respond(body);
  };
  const action=async job=>{try{return await job();}catch(error){errors.push(error.message);}};
  const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const review=createTalkReview({root,api,action,escape}),el=name=>root.querySelector('#talk-'+name);
  const pick=value=>{el('room').value=value;el('room').change();};
  const agree=()=>{el('confirm').checked=true;el('confirm').change();};
  return {review,el,requests,errors,pick,agree,root};
}

test('自動更新只讀本機統計與名單，顯示分桶上限，必須先選取已啟用的 Talk 聊天室',async()=>{
  const {review,el,requests,root}=fixture();
  await review.render(account);
  await review.render({...account,monitor:{...account.monitor,lastSequence:12,checkedAt:since}});
  assert.deepEqual(requests.map(([path,method])=>[path,method]).sort(),[['/accounts/a%231/chats','GET'],['/accounts/a%231/talk-quality','GET']]);
  assert.match(el('room').innerHTML,/&lt;img/);assert.doesNotMatch(el('room').innerHTML,/<img|不列/);
  assert.match(el('quality').innerHTML,/25/);assert.match(el('quality').innerHTML+root.innerHTML,/分桶上限/);
  assert.match(root.innerHTML,/100/);assert.match(root.innerHTML,/無法證明|不代表/);
  assert.equal(el('preview').disabled,true);
  await el('preview').click();assert.equal(requests.length,2);
});

test('預覽與補存分開，勾選狀態可跨一般更新，雙擊與過期確認無法重送',async()=>{
  const {review,el,requests,pick,agree}=fixture();
  await review.render(account);pick('a/b');
  assert.equal(el('preview').disabled,false);await el('preview').click();
  const url='/accounts/a%231/chats/a%2Fb/talk-reconcile';
  assert.deepEqual(requests[2],[url,'POST',{action:'preview',limit:100}]);
  assert.match(el('result').innerHTML,/已刪除 1/);assert.doesNotMatch(el('result').innerHTML,/hidden-key/);
  assert.equal(el('confirmation').hidden,false);assert.equal(el('apply').disabled,true);
  await el('apply').click();assert.equal(requests.filter(r=>r[1]==='POST').length,1);
  agree();await review.render({...account,monitor:{...account.monitor,health:'stale'}});
  assert.equal(el('confirm').checked,true);assert.equal(el('apply').disabled,false);
  await Promise.all([el('apply').click(),el('apply').click()]);await el('apply').click();
  assert.deepEqual(requests.filter(r=>r[1]==='POST').slice(1),[[url,'POST',{action:'apply',previewId:'hidden-key',confirmed:true}]]);
  assert.equal(requests.filter(([url])=>url.endsWith('/talk-quality')).length,2);
  assert.match(el('result').innerHTML,/已補存 1/);assert.equal(el('confirmation').hidden,true);
});

test('跨房再切回、切頁或監聽停用時，遲到的預覽不得恢復補存權限',async()=>{
  for(const change of ['room','page','off']){
    const wait=Promise.withResolvers(),{review,el,pick,requests,root}=fixture(()=>wait.promise);
    await review.render(account);pick('a/b');const pending=el('preview').click();
    if(change==='room'){pick('b');pick('a/b');}
    if(change==='page')review.deactivate();
    if(change==='off')await review.render({...account,monitor:{enabled:false}});
    wait.resolve(preview);await pending;
    assert.equal(el('confirmation').hidden,true);assert.doesNotMatch(el('result').innerHTML,/已刪除 1/);
    assert.equal(requests.filter(r=>r[1]==='POST').length,1);
    if(change==='page')assert.equal(root.innerHTML,'');
  }
});

test('零缺件、已過期與失敗均不開放補存，錯誤不得回顯上游文字或代碼',async()=>{
  for(const result of [{...preview,missing:0},{...preview,expiresAt:since},null]){
    const {review,el,pick,errors,requests}=fixture(()=>{if(result)return result;throw Object.assign(new Error('SECRET'),{code:'SECRET'});});
    await review.render(account);pick('b');await el('preview').click();
    assert.equal(el('confirmation').hidden,true);
    assert.doesNotMatch(el('result').innerHTML+errors.join(''),/SECRET/);
    if(!result)assert.ok(errors.length||el('result').textContent);
    assert.equal(requests.filter(r=>r[1]==='POST').length,1);
  }
});

test('房間順序與新封存時間不會撤回使用者確認，變更監控起點會重新選房',async t=>{
  const {review,el,pick,agree,requests}=fixture();t.after(()=>review.deactivate());
  await review.render(account);pick('b');await el('preview').click();agree();
  const rooms=account.monitor.rooms.toReversed().map(r=>({...r,lastCapturedAt:since}));
  await review.render({...account,monitor:{...account.monitor,rooms}});
  assert.equal(el('confirm').checked,true);assert.equal(requests.length,3);
  await el('refresh').click();assert.equal(el('confirm').checked,true);
  rooms.find(r=>r.chatId==='b').coverageSince=null;
  await review.render({...account,monitor:{...account.monitor,rooms}});
  assert.equal(el('room').value,'');assert.doesNotMatch(el('room').innerHTML,/乙/);
  assert.equal(el('confirmation').hidden,true);assert.equal(el('preview').disabled,true);
});

test('連線暫時中斷仍保留已指定聊天室以供查詢本機資料，不允許預覽補存',async()=>{
  const {review,pick,requests,el}=fixture();await review.render({...account,status:'disconnected'});
  assert.equal(el('room').disabled,false);pick('a/b');assert.equal(el('preview').disabled,true);
  await el('preview').click();assert.equal(requests.filter(r=>r[1]==='POST').length,0);
});
