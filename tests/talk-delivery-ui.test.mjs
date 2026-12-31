import test from 'node:test';
import assert from 'node:assert/strict';
import {deliveryMarkup,acceptanceMarkup,targetHint} from '../public/talk-delivery.js';

const t=Date.parse('2026-12-31T03:00:00.000Z');
const record={sequence:4,messageAt:new Date(t).toISOString(),archiveAt:new Date(t+104694).toISOString(),lagMs:104694,stages:null};
test('舊封存只有時間差，不冒認當時有 Worker 或 ACK 量測',()=>{
  const html=deliveryMarkup(record);
  assert.match(html,/104,694/);assert.match(html,/無分段紀錄/);assert.doesNotMatch(html,/IPC|游標確認/);
  assert.match(deliveryMarkup({...record,lagMs:-10}),/時鐘/);
  assert.match(deliveryMarkup({...record,lagMs:null}),/未知/);
});
test('新樣本完整列出階段，負時間不顯示為零延遲，不渲染夾帶的訊息',()=>{
  const row={...record,text:'<img src=x onerror=secret>',stages:{pollStartedAt:t-3000,receivedAt:t+1000,decryptStartedAt:t+1009,decryptMs:8,ipcMs:2,storeMs:5,storedAt:t+1026,checkpointMs:20,ackedAt:t+1050}};
  const html=deliveryMarkup(row);
  for(const label of ['上游回應','解密','IPC','寫入','游標確認','1,000','20 ms','8 ms','5 ms'])assert.ok(html.includes(label),label);
  assert.doesNotMatch(html,/img|secret/);
});
test('由伺服器時間推算目標，結果區分未達時點、重複與順序',()=>{
  const s={state:'waiting',codes:['<script>bad</script>'],serverNow:new Date(t+7000).toISOString(),pollStartedAt:new Date(t).toISOString(),targetSeconds:30,results:[]};
  assert.match(targetHint(s,1000),/22 秒/);
  assert.match(targetHint({...s,pollStartedAt:null}),/等待/);
  assert.match(targetHint(s,35000),/下一輪/);
  assert.doesNotMatch(acceptanceMarkup(s),/<script>/);
  const result=acceptanceMarkup({...s,state:'complete',duplicates:1,inOrder:false,results:[{index:1,offsetMs:12345,lagMs:456,withinTarget:false}]});
  for(const label of ['未達目標','重複 1','順序不符','456'])assert.ok(result.includes(label));
  assert.doesNotMatch(result,/script/);
});

test('驗收代碼可逐則複製且只有等待中的工作顯示代碼',()=>{
  const s={state:'waiting',codes:['test-1','test-2','test-3']};
  const html=acceptanceMarkup(s);
  assert.equal((html.match(/data-copy-code/g)??[]).length,3);
  assert.doesNotMatch(acceptanceMarkup({...s,state:'expired'}),/test-1|data-copy-code/);
});

test('跨輪到達的訊息保留負偏移並說明是在輪詢開始前建立',()=>{
  const display=acceptanceMarkup({state:'complete',duplicates:0,inOrder:true,results:[{index:1,offsetMs:-104000,lagMs:104410,withinTarget:false}]});
  assert.match(display,/輪詢開始前 104,000 ms/);
  assert.match(display,/未達目標/);
});

test('切房與離頁會取消等待中的驗收，遲到的開始回應也會取消原場',async t=>{
  const {createDelivery}=await import('../public/talk-delivery.js');
  const doc=globalThis.document;t.after(()=>{if(doc)globalThis.document=doc;else delete globalThis.document;});
  globalThis.document=new EventTarget();
  const nodes=new Map(),calls=[],pending=Promise.withResolvers();
  const root={replaceChildren(){nodes.clear();},closest(){return null;},querySelector(name){
    if(!nodes.has(name))nodes.set(name,{value:5,checked:false,open:false});
    return nodes.get(name);
  }};
  const api=async(path,options)=>{
    const input=JSON.parse(options.body);calls.push([path,input]);
    return input.action==='start'?pending.promise:{state:'inactive'};
  };
  const view=createDelivery({root,api,action:job=>job()});
  const start=()=>{root.querySelector('#talk-accept-confirm').checked=true;return root.querySelector('#talk-accept-start').onclick();};
  view.select('id','a');
  const first=start();view.select('id','b');
  pending.resolve({state:'waiting',trialId:'abcdefghijklmnop',codes:['code']});
  await first;
  assert.deepEqual(calls.at(-1),['/accounts/id/chats/a/talk-acceptance',{action:'cancel',trialId:'abcdefghijklmnop'}]);
  await start();view.deactivate();
  assert.deepEqual(calls.at(-1),['/accounts/id/chats/b/talk-acceptance',{action:'cancel',trialId:'abcdefghijklmnop'}]);
});
