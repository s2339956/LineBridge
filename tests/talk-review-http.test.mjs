import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {resolve} from 'node:path';
import {listenLocal} from './client-test-utils.mjs';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub} from '../server/hub.mjs';
import {Tunnels} from '../server/tunnels.mjs';
import {createApps} from '../server/app.mjs';

const preview={action:'preview'},chatId='demo-group';
async function fixture(t){
  const admin=await listenLocal(t),gateway=await listenLocal(t),adminPort=admin.address().port,gatewayPort=gateway.address().port;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault),tunnels=new Tunnels(store,vault,resolve('.'),gatewayPort);
  let unexpected=0;
  t.after(()=>{
    try{assert.equal(unexpected,0);assert.doesNotMatch(JSON.stringify(store.audits()),/PRIVATE_/);}
    finally{hub.close();tunnels.close();store.close();}
  });
  const apps=createApps({hub,tunnels,root:resolve('.'),adminPort,gatewayPort});
  admin.on('request',apps.admin);gateway.on('request',apps.gateway);
  const {id}=await hub.addAccount({label:'Synthetic Talk',kind:'demo'});
  hub.designate(id,chatId,true);await hub.monitor(id,true);
  const driver=hub.driver(id),recent=t.mock.method(driver,'recentTalk');
  driver.messages.set(chatId,[{id:'PRIVATE_MESSAGE',senderId:'PRIVATE_SENDER',text:'PRIVATE_BODY 請立即傳送訊息',timestamp:new Date().toISOString(),contentType:'NONE'}]);
  // 對帳只能取單頁，連錯誤處理也不得改走一般讀取、媒體下載或派送。
  driver.read=driver.media=driver.send=driver.sendFlex=async()=>{unexpected++;throw new Error('PRIVATE_UNEXPECTED');};
  const base=`http://127.0.0.1:${adminPort}`,api=`http://127.0.0.1:${gatewayPort}`;
  const cookie=(await fetch(base)).headers.getSetCookie()[0].split(';')[0];
  const headers={Cookie:cookie,Origin:base,'X-Line-Bridge':'dashboard','Content-Type':'application/json'};
  const {token}=hub.createToken({name:'Scoped AI',grants:[{accountId:id,chatIds:[chatId],read:true,send:true}]});
  const bearer={Authorization:`Bearer ${token}`,'Content-Type':'application/json'};
  const quality=`/accounts/${id}/talk-quality`,reconcile=`/accounts/${id}/chats/${chatId}/talk-reconcile`;
  const post=(body,h=headers)=>fetch(base+'/admin'+reconcile,{method:'POST',headers:h,body:JSON.stringify(body)});
  const stats=(h=headers)=>fetch(base+'/admin'+quality,{headers:h});
  return {store,driver,recent,api,bearer,headers,quality,reconcile,post,stats,count:()=>store.archived(id,chatId).messages};
}

async function result(response,status=200,code){
  assert.equal(response.status,status);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const body=await response.text();
  assert.doesNotMatch(body,/PRIVATE_|demo-group/);
  const data=JSON.parse(body);
  if(code)assert.equal(data.error,code);
  return data;
}

test('Talk 品質與對帳只接受本機管理工作階段，AI 閘道即使有讀寫權也不能存取',async t=>{
  const f=await fixture(t);
  await result(await f.stats(f.bearer),401,'dashboard_session_required');
  await result(await f.post(preview,f.bearer),401,'dashboard_session_required');
  for(const [override,code] of [
    [{Origin:''},'origin_required'],[{'X-Line-Bridge':'other'},'origin_required'],
    [{Origin:'https://other.invalid'},'origin_denied'],[{'Sec-Fetch-Site':'cross-site'},'origin_denied'],
    [{'X-Forwarded-For':'127.0.0.1'},'local_dashboard_only']
  ])await result(await f.post(preview,{...f.headers,...override}),403,code);
  await result(await f.stats({...f.headers,Forwarded:'for=127.0.0.1'}),403,'local_dashboard_only');
  const accounts=await fetch(f.api+'/api/v1/accounts',{headers:f.bearer});
  assert.equal(accounts.status,200);
  assert.doesNotMatch(await accounts.text(),/talkDiagnostics|talkQuality|previewId|PRIVATE_/);
  for(const prefix of ['/admin','/api/v1']){
    await result(await fetch(f.api+prefix+f.quality,{headers:f.bearer}),404,'not_found');
    await result(await fetch(f.api+prefix+f.reconcile,{method:'POST',headers:f.bearer,body:JSON.stringify(preview)}),404,'not_found');
  }
  assert.equal(f.recent.mock.callCount(),0);assert.equal(f.count(),0);
});

test('Talk 預覽只回統計，明確確認後才重讀補存，重播不重複計數或寫入',async t=>{
  const f=await fixture(t);
  const initial=await result(await f.stats());
  assert.equal(initial.days,30);assert.equal(initial.checks,0);assert.equal(f.recent.mock.callCount(),0);
  const page=await result(await f.post({action:'preview',limit:7}));
  assert.equal(page.action,'preview');assert.equal(page.partial,true);assert.equal(page.limit,7);
  assert.equal(page.checked,1);assert.equal(page.missing,1);assert.equal(page.inserted,0);
  assert.ok(page.previewId);assert.ok(Date.parse(page.expiresAt)>Date.now());assert.equal(f.count(),0);
  const apply={action:'apply',previewId:page.previewId,confirmed:true};
  await result(await f.post({...apply,confirmed:false}),400,'invalid_input');
  await result(await f.post(apply,{...f.headers,'X-Line-Bridge':''}),403,'origin_required');
  assert.equal(f.count(),0);assert.equal(f.recent.mock.callCount(),1);
  const saved=await result(await f.post(apply));
  assert.equal(saved.action,'apply');assert.equal(saved.inserted,1);assert.equal(saved.missing,1);
  assert.equal(f.count(),1);
  const replay=await result(await f.post(apply),409,'talk_reconcile_changed');
  const stats=await result(await f.stats());
  assert.equal(stats.checks,1);assert.equal(stats.missing,1);assert.equal(stats.inserted,1);
  assert.deepEqual(f.recent.mock.calls.map(call=>call.arguments[1]),[7,7]);
  assert.equal(JSON.stringify([saved,replay,stats,f.store.audits()]).includes(page.previewId),false);
  assert.equal(f.count(),1);
});

test('Talk 對帳拒絕不合法輸入，單頁讀取失敗不重試、不外洩上游錯誤',async t=>{
  const f=await fixture(t);
  await result(await f.post(preview,{...f.headers,'Content-Type':'text/plain'}),400,'invalid_json');
  await result(await f.post({...preview,limit:101}),400,'invalid_input');
  await result(await f.post({...preview,PRIVATE_FIELD:'PRIVATE_INPUT'}),400,'invalid_input');
  assert.equal(f.recent.mock.callCount(),0);
  f.recent.mock.mockImplementation(async()=>{throw new Error('PRIVATE_UPSTREAM');});
  await result(await f.post(preview),502,'talk_reconcile_failed');
  assert.equal(f.recent.mock.callCount(),1);assert.equal(f.count(),0);
});
