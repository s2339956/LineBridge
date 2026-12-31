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

const chatId='demo-group',inspect={action:'inspect',confirmed:true,limit:7};
const start={action:'start',targetSeconds:105,burst:true,confirmed:true};
const off={action:'configure',frequency:'off',revision:0,confirmed:true};

async function fixture(t){
  const admin=await listenLocal(t),gateway=await listenLocal(t),adminPort=admin.address().port,gatewayPort=gateway.address().port;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault),tunnels=new Tunnels(store,vault,resolve('.'),gatewayPort);
  let unexpected=0;
  t.after(()=>{
    try{assert.equal(unexpected,0);assert.doesNotMatch(JSON.stringify(store.audits()),/PRIVATE_|LB-[\w-]{12}/);}
    finally{hub.close();tunnels.close();store.close();}
  });
  // 報告表在 Hub 啟動時初始化，單獨開啟 Store 不會接管排程。
  await hub.initialize();
  const apps=createApps({hub,tunnels,root:resolve('.'),adminPort,gatewayPort});
  admin.on('request',apps.admin);gateway.on('request',apps.gateway);
  const {id}=await hub.addAccount({label:'Synthetic Talk',kind:'demo'});
  hub.designate(id,chatId,true);await hub.monitor(id,true);
  const driver=hub.driver(id),recent=t.mock.method(driver,'recentTalkIds');
  // 即使服務吞掉錯誤，仍須偵測到任何取得正文、下載媒體或代為發送的嘗試。
  driver.recentTalk=driver.read=driver.media=driver.send=driver.sendFlex=async()=>{unexpected++;throw new Error('PRIVATE_UNEXPECTED');};
  const base=`http://127.0.0.1:${adminPort}`,api=`http://127.0.0.1:${gatewayPort}`;
  const cookie=(await fetch(base)).headers.getSetCookie()[0].split(';')[0];
  const headers={Cookie:cookie,Origin:base,'X-Line-Bridge':'dashboard','Content-Type':'application/json'};
  const {token}=hub.createToken({name:'Scoped AI',grants:[{accountId:id,chatIds:[chatId],read:true,send:true}]});
  const bearer={Authorization:`Bearer ${token}`,'Content-Type':'application/json'};
  const path=`/accounts/${id}/chats/${chatId}/talk-`;
  const request=(route,body,h=headers,root=base+'/admin')=>fetch(root+path+route,
    body===undefined?{headers:h}:{method:'POST',headers:h,body:JSON.stringify(body)});
  return {hub,id,driver,recent,headers,bearer,api,request,count:()=>store.archived(id,chatId).messages};
}

async function result(response,status=200,code){
  assert.equal(response.status,status);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const body=await response.text();
  assert.doesNotMatch(body,/PRIVATE_|demo-group|previewId|identity_tag|running_token/);
  const data=JSON.parse(body);
  if(code)assert.equal(data.error,code);
  return data;
}

test('四項 Talk 管理操作拒絕無工作階段、跨來源及 AI 閘道的讀寫權杖',async t=>{
  const f=await fixture(t);
  assert.equal((await fetch(f.api+'/api/v1/accounts',{headers:f.bearer})).status,200);
  for(const [route,body] of [['reconcile',inspect],['latency'],['acceptance',start],['reports',off]]){
    await result(await f.request(route,body,f.bearer),401,'dashboard_session_required');
    await result(await f.request(route,body,{...f.headers,Origin:'https://other.invalid'}),403,'origin_denied');
    await result(await f.request(route,body,{...f.headers,Forwarded:'for=127.0.0.1'}),403,'local_dashboard_only');
    if(body)await result(await f.request(route,body,{...f.headers,'X-Line-Bridge':''}),403,'origin_required');
    for(const prefix of ['/admin','/api/v1'])await result(await f.request(route,body,f.bearer,f.api+prefix),404,'not_found');
  }
  assert.equal((await result(await f.request('acceptance',{action:'status'}))).state,'inactive');
  assert.equal((await result(await f.request('reports',{action:'list'}))).revision,0);
  assert.equal(f.recent.mock.callCount(),0);assert.equal(f.count(),0);
});

test('歷史核對只取一頁 ID，延遲依本機序號分頁，缺件不自動補存',async t=>{
  const f=await fixture(t),now=Date.now();
  const rows=[104000,5000,0].map((lag,i)=>({id:`PRIVATE_MESSAGE_${i}`,timestamp:new Date(now-lag).toISOString(),
    senderId:'PRIVATE_SENDER',text:'PRIVATE_BODY',contentType:'NONE'}));
  f.driver.messages.set(chatId,rows);
  const [older,newer]=rows.slice(0,2).map(row=>f.hub.capture(f.id,chatId,row));
  const page=await result(await f.request('reconcile',inspect));
  assert.equal(page.action,'inspect');assert.equal(page.partial,true);assert.equal(page.upstreamTotal,3);
  assert.equal(page.matched,2);assert.equal(page.missing,1);assert.equal(page.latency.over75s,1);
  assert.equal('inserted' in page,false);
  const first=await result(await f.request('latency?limit=1'));
  assert.equal(first.hasMore,true);assert.equal(first.nextBefore,newer);assert.equal(first.items.length,1);
  assert.equal(first.items[0].sequence,newer);assert.equal(first.items[0].stages,null);
  const last=await result(await f.request(`latency?limit=1&before=${first.nextBefore}`));
  assert.equal(last.hasMore,false);assert.equal(last.nextBefore,null);assert.equal(last.items.length,1);
  assert.equal(last.items[0].sequence,older);assert.equal(last.items[0].messageAt,rows[0].timestamp);
  assert.equal(last.items[0].lagMs,Date.parse(last.items[0].archiveAt)-Date.parse(rows[0].timestamp));
  assert.deepEqual(f.recent.mock.calls.map(call=>call.arguments[1]),[7]);assert.equal(f.count(),2);
});

test('被動驗收只在等待時顯示代碼，取消後清除，關閉報告拒絕舊版本',async t=>{
  const f=await fixture(t),status={action:'status'},list={action:'list'};
  assert.equal((await result(await f.request('acceptance',status))).state,'inactive');
  const waiting=await result(await f.request('acceptance',start));
  assert.equal(waiting.state,'waiting');assert.equal(waiting.targetSeconds,105);assert.equal(waiting.burst,true);
  assert.equal(waiting.codes.length,3);assert.equal(new Set(waiting.codes).size,3);
  assert.deepEqual((await result(await f.request('acceptance',status))).codes,waiting.codes);
  for(const action of ['cancel','status']){
    const stopped=await result(await f.request('acceptance',{action}));
    assert.equal(stopped.state,'inactive');assert.deepEqual(stopped.codes,[]);
  }
  const initial=await result(await f.request('reports',list));
  assert.deepEqual(initial,{frequency:'off',revision:0,nextAt:null,reports:[]});
  const disabled=await result(await f.request('reports',off));
  assert.deepEqual(disabled,{...initial,revision:1});
  await result(await f.request('reports',off),409,'talk_report_changed');
  assert.deepEqual(await result(await f.request('reports',list)),disabled);
  assert.equal(f.recent.mock.callCount(),0);assert.equal(f.count(),0);
});

test('拒絕未確認、注入內部參數及越界分頁，讀取失敗固定去敏且不重試',async t=>{
  const f=await fixture(t);
  for(const [route,body] of [
    ['reconcile',{action:'inspect'}],['reconcile',{...inspect,automatic:true}],['reconcile',{...inspect,limit:101}],
    ['acceptance',{...start,confirmed:false}],['acceptance',{...start,targetSeconds:10}],['acceptance',{...start,text:'PRIVATE_INPUT'}],
    ['reports',{...off,frequency:'daily',confirmed:false}],['reports',{...off,revision:-1}],['reports',{action:'list',active:true}]
  ])await result(await f.request(route,body),400,'invalid_input');
  for(const query of ['limit=0','limit=101','limit=1&limit=2','before=-1','before=9007199254740992','other=PRIVATE_INPUT'])
    await result(await f.request('latency?'+query),400,'invalid_input');
  assert.equal(f.recent.mock.callCount(),0);
  f.recent.mock.mockImplementation(async()=>{throw new Error('PRIVATE_UPSTREAM');});
  await result(await f.request('reconcile',inspect),502,'talk_reconcile_failed');
  f.hub.designate(f.id,chatId,false);
  await result(await f.request('latency'),403,'scope_denied');
  await result(await f.request('acceptance',start),403,'scope_denied');
  await result(await f.request('reconcile',inspect),409,'talk_reconcile_unavailable');
  await result(await f.request('reports',{...off,frequency:'daily'}),409,'talk_report_unavailable');
  assert.equal(f.recent.mock.callCount(),1);assert.equal(f.count(),0);
});

test('授權日報能完成一頁比對，停用後同一期重開也不重讀或補存',async t=>{
  const f=await fixture(t);
  const report=async body=>result(await f.request('reports',body));
  const daily={...off,frequency:'daily'};
  f.driver.messages.set(chatId,[{id:'PRIVATE_ONE',timestamp:new Date(Date.now()-86400000).toISOString(),text:'PRIVATE_BODY'}]);
  const enabled=await report(daily);
  assert.equal(enabled.frequency,'daily');
  // 走正式 timer，允許 CI 排程誤差。更新本機報告不應額外查詢 LINE。
  const end=performance.now()+4000;
  let state;
  do{
    await new Promise(ok=>setTimeout(ok,25));
    state=await report({action:'list'});
  }while(!['ok','failed','interrupted'].includes(state.reports[0]?.status)&&performance.now()<end);
  const [run]=state.reports;
  assert.equal(run?.status,'ok');assert.equal(run.checked,1);assert.equal(run.missing,1);assert.equal(run.eligibleBackfill,0);
  assert.equal(f.count(),0);assert.equal(f.recent.mock.callCount(),1);
  const stopped=await report({...off,revision:state.revision});
  const resumed=await report({...daily,revision:stopped.revision});
  assert.deepEqual(resumed.reports,state.reports);
  assert.equal(await f.hub.talkReports.tick(),false);
  assert.equal(f.recent.mock.callCount(),1);assert.equal(f.count(),0);
});
