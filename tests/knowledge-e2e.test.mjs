import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {mkdtemp,readFile,realpath,stat} from 'node:fs/promises';
import {startSmokeService,freePorts} from './smoke-service.mjs';
import {seedSyntheticMonitor} from './synthetic-monitor-fixture.mjs';
import {removeClientFixture} from './client-test-utils.mjs';
import {shutdownDesktop} from '../server/maintenance.mjs';
import {createBackup,verifyBackup,restoreBackup} from '../server/backup.mjs';
import {startService} from '../server/main.mjs';
import {adminActor} from '../server/hub.mjs';

const exec=promisify(execFile);
test('隔離 CLI 與外部宿主草稿可續跑；封存、引用、授權、進度和人工修訂經備份還原後仍一致',async t=>{
  const service=await startSmokeService({prefix:'linebridge-knowledge-flow-'});t.after(()=>service.close());
  const temp=await mkdtemp(join(tmpdir(),'linebridge-knowledge-recover-'));t.after(()=>removeClientFixture(temp));
  const dir=await realpath(temp),dataDir=await realpath(service.data),call=service.call;
  const {instance}=JSON.parse(await readFile(join(dataDir,'service.json'),'utf8'));
  const {id:accountId}=await call('/accounts','POST',{label:'收件測試',kind:'demo'}),chatId='demo-group',room={accountId,chatId};
  seedSyntheticMonitor(service.data,accountId);await call('/accounts/'+accountId+'/monitor','POST',{enabled:true});
  const issued=await call('/tokens','POST',{name:'隔離讀取者',grants:[{accountId,read:true,send:false,chatIds:[chatId]}]});
  const admin=(action,fields={})=>call('/knowledge','POST',{...room,action,...fields});
  const configure=async writers=>admin('configure',{autoDay:false,autoWeek:false,offset:'+00:00',writerIds:writers,confirmed:true,revision:(await admin('settings')).revision});
  const cli=async body=>{
    const env={...process.env,LINE_BRIDGE_TOKEN:issued.token,LINE_BRIDGE_URL:service.gateway,LINE_BRIDGE_CLIENT_CONFIG:join(dir,'profile')};
    delete env.CF_ACCESS_CLIENT_ID;delete env.CF_ACCESS_CLIENT_SECRET;
    const child=exec(process.execPath,['bin/linebridge.mjs','knowledge','--request-stdin'],{env,timeout:15000,windowsHide:true});
    child.child.stdin.end(JSON.stringify({...room,...body}));
    try{const {stdout}=await child;return {code:0,data:JSON.parse(stdout)};}catch(error){return {code:error.code,data:JSON.parse(error.stdout)};}
  };
  const sent=await call('/accounts/'+accountId+'/chats/'+chatId+'/messages','POST',{text:'採購品項 A 的報價 TWD 3,680，請在週五確認。',idempotencyKey:'knowledge-e2e-once'});
  assert.equal(sent.delivery,'sandbox_only');
  const win={date:sent.timestamp.slice(0,10),offset:'+00:00',period:'day'};
  assert.equal((await cli({action:'prepare',...win})).code,4);
  await configure([issued.id]);
  const batch=(await cli({action:'prepare',...win})).data;
  assert.equal(batch.messages.length,1);assert.equal(batch.cursor,0);
  const title='外部草稿僅限此身分-76251',detail='管理端人工修改-11595';
  const save={action:'commit',...win,batchId:batch.batchId,through:batch.through,items:[{kind:'digest',title,sources:[batch.through]}]};
  assert.equal((await cli(save)).data.saved,1);assert.equal((await cli(save)).data.replayed,true);
  assert.equal((await cli({action:'prepare',...win})).data.cursor,batch.through);
  const draft=(await cli({action:'list'})).data.items[0];assert.equal(draft.title,title);
  assert.equal((await cli({action:'source',id:draft.id,sequence:batch.through})).data.results[0].message.id,sent.messageId);
  await admin('update',{id:draft.id,version:1,changes:{status:'confirmed',detail}});
  assert.equal((await cli({action:'list'})).data.items.length,0);
  const result=await admin('run',win);assert.equal(result.processed,1);
  const before=await admin('list');assert.ok(before.items.some(i=>i.kind==='quote'&&i.amount==='3680'));
  // 逐檔檢查原始資料庫及 WAL，不讓衍生內容出現在標題、錯誤或明文索引。
  for(const suffix of ['','-wal']){
    const file=join(dataDir,'bridge.sqlite'+suffix);assert.ok((await stat(file)).isFile());
    const bytes=await readFile(file);for(const value of [title,detail])assert.equal(bytes.includes(Buffer.from(value)),false);
  }
  assert.equal((await shutdownDesktop({dataDir,instance})).status,'stopped');
  const input=join(dir,'backup'),output=join(dir,'restored');
  await createBackup({dataDir,output:input});assert.equal((await verifyBackup({input})).knowledgeItems,before.items.length);
  await restoreBackup({input,output});
  const copy=await startService({dataDir:output,...await freePorts(),defaultProvider:'local'});
  try{
    const {hub}=copy,reader=hub.authenticate(issued.token);
    const restored=hub.knowledge(adminActor,{action:'list',...room});assert.deepEqual(restored.items,before.items);
    assert.equal(hub.knowledge(reader,{action:'prepare',...room,...win}).cursor,batch.through);
    assert.equal(hub.knowledge(adminActor,{action:'run',...room,...win}).processed,0);
    assert.equal(hub.events(reader,accountId,0,10,chatId).events.length,1);
    hub.purgeArchive(accountId,chatId,{sequence:batch.through,confirmed:true});
    assert.equal(hub.knowledge(adminActor,{action:'list',...room}).items.length,0);
  }finally{await copy.shutdown();}
});
