import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,readFile,readdir,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {startSmokeService,freePorts} from './smoke-service.mjs';
import {removeClientFixture} from './client-test-utils.mjs';
import {seedSyntheticMonitor} from './synthetic-monitor-fixture.mjs';
import {shutdownDesktop} from '../server/maintenance.mjs';
import {createBackup,verifyBackup,restoreBackup} from '../server/backup.mjs';
import {startService} from '../server/main.mjs';
import {adminActor} from '../server/hub.mjs';

test('隔離服務維護關閉後完整還原，保留游標、讀取授權與傳送回執',async t=>{
  const service=await startSmokeService({prefix:'linebridge-backup-e2e-'});
  t.after(()=>service.close());
  const root=await mkdtemp(join(tmpdir(),'linebridge-restore-e2e-'));
  t.after(()=>removeClientFixture(root));
  const parent=await realpath(root),dataDir=await realpath(service.data),input=join(parent,'backup'),output=join(parent,'restored');
  const {instance}=JSON.parse(await readFile(join(dataDir,'service.json'),'utf8'));
  await assert.rejects(createBackup({dataDir,output:input}),e=>['backup_busy','drain_unconfirmed'].includes(e.code));
  const {id}=await service.call('/accounts','POST',{label:'測試帳號',kind:'demo'}),chatId='demo-group';
  seedSyntheticMonitor(service.data,id);await service.call('/accounts/'+id+'/monitor','POST',{enabled:true});
  const {token}=await service.call('/tokens','POST',{name:'synthetic',grants:[{accountId:id,read:true,send:false,chatIds:[chatId]}]});
  const key='recovery-test-1',text='synthetic recovery';
  const sent=await service.call('/accounts/'+id+'/chats/'+chatId+'/messages','POST',{text,idempotencyKey:key});
  assert.equal(sent.delivery,'sandbox_only');
  const current=await service.call('/accounts/'+id+'/events?latest=1');
  assert.equal(current.events.length,1);
  // 只准停止本測試子程序，啟動複本前保留原來源與完整備份。
  assert.equal((await shutdownDesktop({dataDir,instance})).status,'stopped');
  await createBackup({dataDir,output:input});
  const snapshot=await verifyBackup({input});assert.equal(snapshot.messages,1);
  await restoreBackup({input,output});
  assert.ok(!(await readdir(output)).includes('service.json'));
  const restarted=await startService({dataDir:output,...await freePorts(),defaultProvider:'local'});
  try{
    const {hub}=restarted;
    const reader=hub.authenticate(token);
    assert.equal(hub.events(reader,id,0,1,chatId).cursor,current.cursor);
    assert.equal(hub.search(reader,{query:'recovery'}).results[0].message.id,sent.messageId);
    assert.equal(hub.sendReceipt(adminActor,id,chatId,text,key).state,'accepted');
    assert.equal(hub.accounts(reader)[0].permissions.send,false);
  }finally{await restarted.shutdown();}
});

test('意外中斷的還原目錄不得啟動或建立替代資料庫',async t=>{
  const root=await mkdtemp(join(tmpdir(),'linebridge-incomplete-'));
  t.after(()=>removeClientFixture(root));
  await writeFile(join(root,'.linebridge-incomplete'),'incomplete');
  await assert.rejects(async()=>{
    const service=await startService({dataDir:root,...await freePorts(),defaultProvider:'local'});
    await service.shutdown();
  },{code:'restore_incomplete'});
  assert.deepEqual(await readdir(root),['.linebridge-incomplete']);
});
