import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,rm,stat,realpath,mkdir,symlink,readdir,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve,sep} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Vault} from '../server/vault.mjs';
import {Store} from '../server/store.mjs';
import {sealItem} from '../server/knowledge-store.mjs';
import {tryLease,writeRecord} from '../server/maintenance.mjs';
import {createBackup,verifyBackup,restoreBackup} from '../server/backup.mjs';

const exec=promisify(execFile),cli=resolve('bin/linebridge.mjs');
async function digest(path){return createHash('sha256').update(await readFile(path)).digest('hex');}
async function fixture(t){
  const root=await realpath(await mkdtemp(join(tmpdir(),'linebridge-backup-test-'))),data=join(root,'data'),backup=join(root,'backup'),restored=join(root,'restored');
  await mkdir(data,{mode:0o700});
  const vault=await Vault.open(data),store=new Store(join(data,'bridge.sqlite'));
  store.db.exec('PRAGMA wal_autocheckpoint=0');
  const account=store.addAccount('Synthetic backup','demo','IOSIPAD'),event='synthetic-event';
  store.putSecret(account.id,'synthetic.secret',vault.seal({token:'not-output'},`${account.id}:synthetic.secret`));
  store.db.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?)').run(event,account.id,'demo-group','message-1',vault.seal({id:'message-1',text:'committed in WAL'},`message:${event}`),'2026-12-30T00:00:00.000Z');
  store.db.prepare('INSERT INTO message_search(rowid,terms) VALUES((SELECT seq FROM messages WHERE event_id=?),?)').run(event,'committed wal');
  for(const name of ['lifecycle','service','tray'])tryLease(data,name).close();
  await writeRecord(data,'maintenance.json',{version:1,id:'synthetic-maintenance',dataDir:data,service:null,tray:null,serviceDrained:true});
  await writeFile(join(data,'service.stderr.log'),'runtime log must be excluded');
  await mkdir(join(data,'connectors'),{mode:0o700});await writeFile(join(data,'connectors','persistent.json'),'persistent connector data');
  t.after(async()=>{store.close();const path=resolve(root),base=(await realpath(tmpdir()))+sep;if(!path.startsWith(base)||!path.slice(base.length).startsWith('linebridge-backup-test-'))throw new Error('Unsafe cleanup');await rm(root,{recursive:true,force:true});});
  return {root,data,backup,restored,store,vault,account};
}
async function refreshManifest(backup){
  const manifestPath=join(backup,'manifest.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8')),root=join(backup,'data'),directories=[],files=[];
  async function walk(parts=[]){for(const entry of (await readdir(join(root,...parts))).sort()){const next=[...parts,entry],path=next.join('/'),info=await lstat(join(root,...next));if(info.isDirectory()){directories.push(path);await walk(next);}else files.push({path,size:info.size,mode:info.mode&0o100?0o700:0o600,sha256:await digest(join(root,...next))});}}
  await walk();manifest.directories=directories.sort();manifest.files=files.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);await writeFile(manifestPath,JSON.stringify(manifest));
}

function addKnowledge(f){
  f.store.putChat(f.account.id,{id:'demo-group',name:'Synthetic room',kind:'group'});
  const sequence=Number(f.store.db.prepare('SELECT seq FROM messages WHERE event_id=?').get('synthetic-event').seq),record={id:'synthetic-item',account_id:f.account.id,chat_id:'demo-group',owner:'local-admin',kind:'task',status:'open',period:'day',day:'2026-12-30',offset:'+08:00',version:1,created_at:'2026-12-30T00:00:00.000Z',updated_at:'2026-12-30T00:00:00.000Z',dedup:'1'.repeat(64),topic:'2'.repeat(64)};
  const cipher=sealItem(f.vault,record,{entry:{kind:'task',title:'synthetic private knowledge',sources:[sequence]},history:[]});
  f.store.db.prepare(`INSERT INTO knowledge_items(id,account_id,chat_id,owner,kind,status,period,day,offset,version,created_at,updated_at,dedup,topic,cipher) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.id,record.account_id,record.chat_id,record.owner,record.kind,record.status,record.period,record.day,record.offset,record.version,record.created_at,record.updated_at,record.dedup,record.topic,cipher);
  f.store.db.prepare('INSERT INTO knowledge_sources VALUES(?,?,1)').run(record.id,sequence);return record;
}

test('create, verify and restore preserve committed WAL data and exclude runtime files',async t=>{
  const f=await fixture(t);addKnowledge(f);const created=await createBackup({dataDir:f.data,output:f.backup});
  assert.equal(created.status,'created');assert.equal(created.ciphertext,'present');assert.equal(created.knowledgeItems,1);assert.ok(created.files>=4);assert.equal(created.output,f.backup);
  await assert.rejects(stat(join(f.backup,'data','maintenance.json')),{code:'ENOENT'});
  await assert.rejects(stat(join(f.backup,'data','service.stderr.log')),{code:'ENOENT'});
  assert.equal(await readFile(join(f.backup,'data','connectors','persistent.json'),'utf8'),'persistent connector data');
  const verified=await verifyBackup({input:f.backup});assert.equal(verified.status,'verified');assert.equal(verified.messages,1);assert.equal(verified.secrets,1);assert.equal(verified.knowledgeItems,1);assert.equal(verified.ciphertext,'present');
  const restored=await restoreBackup({input:f.backup,output:f.restored});assert.equal(restored.status,'restored');assert.equal(restored.knowledgeItems,1);assert.equal(restored.output,f.restored);
  const vault=await Vault.open(f.restored),db=new DatabaseSync(join(f.restored,'bridge.sqlite'),{readOnly:true});
  try{const message=db.prepare('SELECT event_id,cipher FROM messages').get(),secret=db.prepare('SELECT account_id,key,value FROM secrets').get();assert.equal(vault.unseal(message.cipher,`message:${message.event_id}`).text,'committed in WAL');assert.equal(vault.unseal(secret.value,`${secret.account_id}:${secret.key}`).token,'not-output');}finally{db.close();}
  if(process.platform!=='win32'){assert.equal((await stat(f.backup)).mode&0o777,0o700);assert.equal((await stat(join(f.backup,'manifest.json'))).mode&0o777,0o600);assert.equal((await stat(f.restored)).mode&0o777,0o700);}
  assert.doesNotMatch(JSON.stringify({created,verified,restored}),/not-output|committed in WAL/);
});

test('verify rejects recomputed knowledge AAD corruption and an incomplete knowledge schema without exposing content',async t=>{
  const f=await fixture(t),record=addKnowledge(f),database=join(f.backup,'data','bridge.sqlite');await createBackup({dataDir:f.data,output:f.backup});
  let db=new DatabaseSync(database);db.prepare('UPDATE knowledge_items SET topic=? WHERE id=?').run('f'.repeat(64),record.id);db.close();await refreshManifest(f.backup);
  await assert.rejects(verifyBackup({input:f.backup}),error=>error.code==='knowledge_mismatch'&&!error.message.includes('synthetic private knowledge'));
  await rm(f.backup,{recursive:true});await createBackup({dataDir:f.data,output:f.backup});db=new DatabaseSync(database);db.exec('DROP TABLE knowledge_sources');db.close();await refreshManifest(f.backup);
  await assert.rejects(verifyBackup({input:f.backup}),{code:'knowledge_mismatch'});
});

test('create refuses every held lease, an unconfirmed drain, nesting, links and existing output',async t=>{
  const f=await fixture(t);
  for(const name of ['lifecycle','service','tray']){const lease=tryLease(f.data,name);try{await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'backup_busy'});}finally{lease.close();}}
  await writeRecord(f.data,'maintenance.json',{version:1,id:'synthetic-maintenance',dataDir:f.data,service:null,tray:null,serviceDrained:false});
  await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'drain_unconfirmed'});
  await writeRecord(f.data,'maintenance.json',{version:1,id:'synthetic-maintenance',dataDir:f.data,service:null,tray:null,serviceDrained:true});
  await assert.rejects(createBackup({dataDir:f.data,output:join(f.data,'nested')}),{code:'nested_path'});
  await symlink(join(f.data,'connectors'),join(f.data,'linked'),process.platform==='win32'?'junction':'dir');await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'unsupported_file'});await rm(join(f.data,'linked'));
  if(process.platform!=='win32'){const pipe=join(f.data,'special-pipe');await exec('mkfifo',[pipe]);await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'unsupported_file'});await rm(pipe);}
  await mkdir(f.backup);await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'output_exists'});
});

test('verify rejects hash corruption, a recomputed wrong vault key and a recomputed FTS mismatch',async t=>{
  const f=await fixture(t);await createBackup({dataDir:f.data,output:f.backup});
  const database=join(f.backup,'data','bridge.sqlite');await writeFile(database,Buffer.from('broken'));
  await assert.rejects(verifyBackup({input:f.backup}),{code:'hash_mismatch'});
  await rm(f.backup,{recursive:true});await createBackup({dataDir:f.data,output:f.backup});
  await writeFile(join(f.backup,'data',process.platform==='win32'?'vault-key.dpapi':'vault-key.bin'),Buffer.alloc(32,7));await refreshManifest(f.backup);
  await assert.rejects(verifyBackup({input:f.backup}),{code:'vault_mismatch'});
  await rm(f.backup,{recursive:true});await createBackup({dataDir:f.data,output:f.backup});
  const db=new DatabaseSync(database);db.exec('DELETE FROM message_search');db.close();await refreshManifest(f.backup);
  await assert.rejects(verifyBackup({input:f.backup}),{code:'fts_mismatch'});
});

test('verify rejects recomputed SQLite corruption, foreign-key damage and a linked data root',async t=>{
  const f=await fixture(t),database=join(f.backup,'data','bridge.sqlite');await createBackup({dataDir:f.data,output:f.backup});
  await writeFile(database,'not a SQLite database');for(const suffix of ['-wal','-shm'])await rm(database+suffix,{force:true});await refreshManifest(f.backup);
  await assert.rejects(verifyBackup({input:f.backup}),{code:'sqlite_invalid'});
  await rm(f.backup,{recursive:true});await createBackup({dataDir:f.data,output:f.backup});
  const db=new DatabaseSync(database);db.exec("PRAGMA foreign_keys=OFF; INSERT INTO secrets VALUES('missing-account','synthetic','not-ciphertext')");db.close();await refreshManifest(f.backup);
  await assert.rejects(verifyBackup({input:f.backup}),{code:'foreign_key_mismatch'});
  await rm(f.backup,{recursive:true});await createBackup({dataDir:f.data,output:f.backup});const held=join(f.root,'held-backup-data');await rm(join(f.backup,'data'),{recursive:true});await mkdir(held);await symlink(held,join(f.backup,'data'),process.platform==='win32'?'junction':'dir');
  await assert.rejects(verifyBackup({input:f.backup}),{code:'invalid_backup'});
});

test('verify reports an empty encrypted store explicitly and restore never overwrites or leaves a failed target',async t=>{
  const f=await fixture(t);f.store.db.exec('DELETE FROM message_search; DELETE FROM messages; DELETE FROM secrets');await createBackup({dataDir:f.data,output:f.backup});
  const verified=await verifyBackup({input:f.backup});assert.equal(verified.ciphertext,'none');assert.equal(verified.messages,0);assert.equal(verified.secrets,0);
  await assert.rejects(restoreBackup({input:f.backup,output:join(f.backup,'nested')}),{code:'nested_path'});
  await mkdir(f.restored);await writeFile(join(f.restored,'sentinel'),'keep');await assert.rejects(restoreBackup({input:f.backup,output:f.restored}),{code:'output_exists'});assert.equal(await readFile(join(f.restored,'sentinel'),'utf8'),'keep');
  await rm(f.restored,{recursive:true});await writeFile(join(f.backup,'data','bridge.sqlite'),'broken');
  await assert.rejects(restoreBackup({input:f.backup,output:f.restored}),{code:'hash_mismatch'});await assert.rejects(stat(f.restored),{code:'ENOENT'});
});

test('CLI requires explicit backup paths and emits one sanitized JSON value',async t=>{
  const f=await fixture(t),created=JSON.parse((await exec(process.execPath,[cli,'backup','create','--data-dir',f.data,'--output',f.backup],{timeout:15000,windowsHide:true})).stdout);
  assert.equal(created.status,'created');assert.equal(created.output,f.backup);assert.doesNotMatch(JSON.stringify(created),/not-output/);
  const verified=JSON.parse((await exec(process.execPath,[cli,'backup','verify','--input',f.backup],{timeout:15000,windowsHide:true})).stdout);assert.equal(verified.status,'verified');
  await assert.rejects(exec(process.execPath,[cli,'backup','restore','--input',f.backup],{timeout:15000,windowsHide:true}),error=>{const result=JSON.parse(error.stdout);return result.status==='error'&&result.error==='invalid_input';});
});

test('備份清單可驗證同前綴的目錄與檔案，讀回不改寫內容及時間',async t=>{
  const f=await fixture(t);await writeFile(join(f.data,'connectors.json'),'{}');
  await createBackup({dataDir:f.data,output:f.backup});
  const snapshot=async()=>Promise.all(['manifest.json','data/bridge.sqlite','data/bridge.sqlite-wal','data/bridge.sqlite-shm','data/connectors.json'].map(async file=>{
    const path=join(f.backup,file);return [file,(await stat(path)).mtimeMs,await digest(path)];
  }));
  const before=await snapshot();assert.equal((await verifyBackup({input:f.backup})).messages,1);
  await restoreBackup({input:f.backup,output:f.restored});assert.deepEqual(await snapshot(),before);
});

test('非預期執行期檔案及越界清單路徑不得用於還原',async t=>{
  const f=await fixture(t);await createBackup({dataDir:f.data,output:f.backup});
  const file=join(f.backup,'manifest.json'),manifest=JSON.parse(await readFile(file,'utf8'));
  manifest.files[0].path='../outside';await writeFile(file,JSON.stringify(manifest));
  await assert.rejects(restoreBackup({input:f.backup,output:f.restored}),{code:'invalid_manifest'});
  await writeFile(join(f.backup,'data','maintenance.json'),'{}');await refreshManifest(f.backup);
  await assert.rejects(restoreBackup({input:f.backup,output:f.restored}),{code:'invalid_manifest'});
  await assert.rejects(stat(f.restored),{code:'ENOENT'});
});

test('已清除的通道權杖維持 null，現有加密設定要能由配套金鑰驗證',async t=>{
  const f=await fixture(t);
  f.store.setSetting('cloudflareOAuthToken',null);f.store.setSetting('ngrokAuthtoken',null);
  const vault=await Vault.open(f.data);f.store.setSetting('cloudflareConnector',vault.seal('synthetic-connector','cloudflare.connector'));
  const report=await createBackup({dataDir:f.data,output:f.backup});assert.equal(report.encryptedSettings,1);
  assert.doesNotMatch(JSON.stringify(report),/synthetic-connector/);
});

test('備份限定同作業系統，不能以相同的金鑰檔名推定可跨平台還原',async t=>{
  const f=await fixture(t);await createBackup({dataDir:f.data,output:f.backup});
  const path=join(f.backup,'manifest.json'),manifest=JSON.parse(await readFile(path,'utf8'));
  assert.equal(manifest.platform,process.platform);
  for(const platform of [undefined,process.platform==='linux'?'darwin':'linux']){
    await writeFile(path,JSON.stringify({...manifest,platform}));
    await assert.rejects(verifyBackup({input:f.backup}),{code:'platform_mismatch'});
    await assert.rejects(restoreBackup({input:f.backup,output:f.restored}),{code:'platform_mismatch'});
    await assert.rejects(stat(f.restored),{code:'ENOENT'});
  }
});

test('備份失敗保留未完成標記，不把外部指定的輸出路徑遞迴移除',async t=>{
  const f=await fixture(t);f.store.db.exec('DELETE FROM message_search');
  await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'fts_mismatch'});
  assert.equal(await readFile(join(f.backup,'.linebridge-incomplete'),'utf8'),'incomplete');
  await assert.rejects(verifyBackup({input:f.backup}),{code:'invalid_backup'});
  await assert.rejects(createBackup({dataDir:f.data,output:f.backup}),{code:'output_exists'});
});
