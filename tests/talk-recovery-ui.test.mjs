import test from 'node:test';
import assert from 'node:assert/strict';
import {createTalkReview} from '../public/talk-review.js';

function setup(respond){
  // 只有管理頁的操作按鈕可發出設定請求；自動刷新不代替使用者表態。
  const nodes=new Map(),calls=[];
  const root={innerHTML:'',querySelector:selector=>nodes.get(selector)};
  for(const name of ['quality','summary','room','preview','result','confirmation','confirm','apply','refresh','recovery-panel','recovery-status','recovery-mode','recovery-confirm','recovery-save','recovery-refresh']){
    nodes.set('#talk-'+name,{innerHTML:'',textContent:'',value:'',checked:false,addEventListener(type,fn){this[type]=fn;}});
  }
  const api=async(path,options)=>{
    if(path.endsWith('/chats'))return [{id:'r',enabled:1,kind:'direct'}];
    if(path.endsWith('/talk-quality'))return {};
    assert.match(path,/^\/accounts\/a%2Fb\/monitor\/talk-recovery$/);
    const body=options?.body&&JSON.parse(options.body);calls.push([options?.method??'GET',body]);
    return respond(body);
  };
  const view=createTalkReview({root,api,action:job=>job(),escape:String});
  const render=(kind='line')=>view.render({id:'a/b',kind,status:'connected',monitor:{enabled:true,streams:{talk:{}},rooms:[{chatId:'r',coverageSince:'2026-12-31T01:00:00Z'}]}});
  const get=name=>nodes.get('#talk-recovery-'+name);
  const choose=mode=>{get('mode').value=mode;get('mode').change();};
  const agree=()=>{get('confirm').checked=true;get('confirm').change();};
  return {render,calls,get,choose,agree,view};
}

test('本機管理員切換恢復模式須針對所選模式同意，重按不重送，關閉可以直接執行',async()=>{
  let revision=1,mode='off';
  const f=setup(async body=>{if(body){mode=body.mode;revision++;}return {mode,revision};});
  await f.render();
  assert.deepEqual(f.calls,[['GET',undefined]]);
  f.choose('observe');assert.equal(f.get('save').disabled,true);
  f.agree();assert.equal(f.get('save').disabled,false);
  f.choose('active');assert.equal(f.get('confirm').checked,false);
  f.agree();await Promise.all([f.get('save').click(),f.get('save').click()]);
  assert.deepEqual(f.calls.slice(1),[['PUT',{mode:'active',revision:1,confirmed:true}]]);
  assert.match(f.get('status').textContent,/主動恢復/);
  f.choose('off');await f.get('save').click();
  assert.deepEqual(f.calls[2],['PUT',{mode:'off',revision:2,confirmed:true}]);
});

test('舊設定回應不得覆寫新工作階段或回顯上游錯誤',async()=>{
  const late=Promise.withResolvers();let n=0;
  const f=setup(async()=>{if(++n===1)return late.promise;throw Error('UPSTREAM_SECRET');});
  const old=f.render();f.view.deactivate();await f.render();
  late.resolve({mode:'active',revision:0});await old;
  assert.doesNotMatch(f.get('status').textContent,/UPSTREAM_SECRET|主動恢復/);
  assert.ok(f.get('save').disabled);
  const demo=setup(()=>assert.fail('不得對沙盒帳號啟用'));
  await demo.render('demo');assert.equal(demo.calls.length,0);
});

test('收合面板清掉同意，再次展開重新讀取服務端模式',async()=>{
  let mode='off';
  const f=setup(async()=>({mode,revision:3}));
  await f.render();
  f.choose('active');f.agree();f.get('panel').open=false;
  await f.get('panel').toggle();
  assert.equal(f.get('confirm').checked,false);
  mode='observe';f.get('panel').open=true;
  await f.get('panel').toggle();
  assert.equal(f.get('mode').value,'observe');assert.equal(f.get('save').disabled,true);
  assert.equal(f.calls.filter(([method])=>method==='PUT').length,0);
});

test('未確認上次模式時只允許要求關閉，不把保守值當成真實狀態',async()=>{
  const f=setup(body=>body?{mode:'off',revision:5}:{mode:'active',revision:4,uncertain:true});
  await f.render();assert.match(f.get('status').textContent,/無法確認/);
  assert.doesNotMatch(f.get('status').textContent,/目前模式/);
  assert.equal(f.get('mode').value,'off');assert.equal(f.get('mode').disabled,true);
  assert.equal(f.get('save').disabled,false);
  await f.get('save').click();
  assert.deepEqual(f.calls[1],['PUT',{mode:'off',confirmed:true,revision:4}]);
  assert.match(f.get('status').textContent,/目前模式 · 關閉/);
  assert.equal(f.get('mode').disabled,false);
});
