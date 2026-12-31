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

test('主動恢復只允許本機管理員明確確認，禁止跨來源、API 權杖及過期設定',async t=>{
  const admin=await listenLocal(t),gateway=await listenLocal(t),adminPort=admin.address().port,gatewayPort=gateway.address().port;
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic');
  const changes=[];
  const hub=new Hub(store,vault,(_a,_s,events)=>({
    ready:true,login:async()=>({mid:'owner',displayName:'Synthetic'}),
    startMonitor:async(_rooms,_reset,_ms,revision)=>events.monitor({channel:'talk',ready:true,status:'running',lastSuccessAt:new Date().toISOString()},revision),
    async setTalkRecovery(revision,mode){changes.push(mode);return {mode};},stop(){}
  }));
  const tunnels=new Tunnels(store,vault,resolve('.'),gatewayPort);
  t.after(()=>{hub.close();tunnels.close();store.close();});
  await hub.initialize();
  const apps=createApps({hub,tunnels,root:resolve('.'),adminPort,gatewayPort});
  admin.on('request',apps.admin);gateway.on('request',apps.gateway);
  const {id}=store.addAccount('Test','line','IOSIPAD');
  store.putChat(id,{id:'room',kind:'group',name:'Test'});store.designate(id,'room',true);
  await hub.connect(id);await hub.monitor(id,true);
  const {token}=hub.createToken({name:'Test',grants:[{accountId:id,chatIds:['room'],read:true,send:true}]});
  const base='http://127.0.0.1:'+adminPort,api='http://127.0.0.1:'+gatewayPort;
  const cookie=(await fetch(base)).headers.getSetCookie()[0].split(';')[0];
  const headers={Cookie:cookie,Origin:base,'X-Line-Bridge':'dashboard','Content-Type':'application/json'};
  const path='/accounts/'+id+'/monitor/talk-recovery';
  async function request(body,h=headers,root=base+'/admin'){
    const response=await fetch(root+path,{method:body?'PUT':'GET',headers:h,body:body&&JSON.stringify(body)});
    const raw=await response.text();
    assert.doesNotMatch(raw,/SECRET|owner|room|token-value/);
    return {code:response.status,data:JSON.parse(raw)};
  }
  const initial=await request();assert.equal(initial.code,200);assert.equal(initial.data.mode,'off');
  const approve={confirmed:true,mode:'active',revision:initial.data.revision};
  for(const body of [undefined,approve]){
    assert.equal((await request(body,{Authorization:'Bearer '+token})).code,401);
    assert.equal((await request(body,{...headers,Origin:'https://other.invalid'})).code,403);
    assert.equal((await request(body,{...headers,Forwarded:'for=127.0.0.1'})).code,403);
    for(const prefix of ['/admin','/api/v1'])assert.equal((await request(body,{Authorization:'Bearer '+token,'Content-Type':'application/json'},api+prefix)).code,404);
  }
  for(const bad of [{mode:'SECRET'},{confirmed:false},{revision:-1},{extra:'SECRET'}]){
    assert.equal((await request({...approve,...bad})).code,400);
  }
  assert.deepEqual(changes,[]);
  const active=await request(approve);assert.equal(active.code,200);assert.equal(active.data.mode,'active');
  assert.equal((await request(approve)).code,409);
  assert.equal((await request({...approve,mode:'off',revision:active.data.revision})).data.mode,'off');
  assert.deepEqual(changes,['active','off']);
  // 回覆遺失時，兩次確認都失敗不可把未確認的設定當成已確定狀態。
  const driver=hub.driver(id),apply=driver.setTalkRecovery;
  driver.setTalkRecovery=async()=>{throw Error('SECRET');};
  const last=await request();
  const runtime=hub.runtime.get(id),profile=runtime.profile;
  runtime.profile={};
  assert.equal((await request({...approve,revision:last.data.revision})).code,409);
  runtime.profile=profile;
  const lost=await request({...approve,revision:last.data.revision});
  assert.ok(lost.code>=500);
  const unknown=await request();
  assert.equal(unknown.data.uncertain,true);
  assert.equal((await request({...approve,revision:unknown.data.revision})).code,409);
  driver.setTalkRecovery=apply;
  const reset=await request({mode:'off',confirmed:true,revision:unknown.data.revision});
  assert.equal(reset.data.mode,'off');assert.equal(reset.data.uncertain,undefined);
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM sends').get().n,0);
});
