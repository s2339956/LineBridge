import {constants as fsConstants,createReadStream} from 'node:fs';
import {open,mkdir,readdir,lstat,realpath,readFile,writeFile,rm,statfs,chmod} from 'node:fs/promises';
import {resolve,dirname,basename,join,relative,sep} from 'node:path';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {tryLease,maintenance,INCOMPLETE_RESTORE as INCOMPLETE} from './maintenance.mjs';
import {Vault} from './vault.mjs';
import {verifyKnowledge} from './knowledge-store.mjs';
import {privateDirectory,privateTemporary} from './backup-permissions.mjs';

const FORMAT='linebridge-backup',FORMAT_VERSION=1,MANIFEST='manifest.json';
const RUNTIME=new Set(['maintenance.json','service.json','tray.json','server.pid','service.stdout.log','service.stderr.log','lifecycle-lock.sqlite','lifecycle-lock.sqlite-wal','lifecycle-lock.sqlite-shm','service-lock.sqlite','service-lock.sqlite-wal','service-lock.sqlite-shm','tray-lock.sqlite','tray-lock.sqlite-wal','tray-lock.sqlite-shm']);
const SETTING_CONTEXTS=new Map([['ngrokAuthtoken','ngrok.authtoken'],['cloudflareConnector','cloudflare.connector'],['cloudflareOAuthToken','cloudflare.oauth'],['cloudflareServiceToken','cloudflare.service']]);
const fail=(code,message)=>{throw Object.assign(new Error(message),{code});};
const lexical=(a,b)=>a<b?-1:a>b?1:0;
const portable=parts=>parts.join('/');
const native=(root,path)=>join(root,...path.split('/'));
const inside=(parent,child)=>{const path=relative(parent,child);return path===''||path!=='..'&&!path.startsWith(`..${sep}`);};

async function existingDirectory(value,code='invalid_path'){
  if(typeof value!=='string'||!value.trim())fail('invalid_input','An explicit path is required.');
  const requested=resolve(value);let canonical,info;
  try{[canonical,info]=await Promise.all([realpath(requested),lstat(requested)]);}catch{fail(code,'The directory cannot be verified.');}
  if(canonical!==requested||!info.isDirectory()||info.isSymbolicLink())fail(code,'The directory must be a real directory, not a link.');
  return canonical;
}
async function newDirectoryPath(value){
  if(typeof value!=='string'||!value.trim())fail('invalid_input','An explicit output path is required.');
  const requested=resolve(value),parentRequested=dirname(requested);if(basename(requested)==='.'||requested===parentRequested)fail('invalid_path','Choose a new directory below an existing parent.');
  let parent;try{parent=await realpath(parentRequested);}catch{fail('invalid_path','The output parent must already exist.');}
  if(parent!==parentRequested)fail('invalid_path','The output parent must not be a link.');
  try{await lstat(requested);fail('output_exists','The output path already exists.');}catch(error){if(error.code!=='ENOENT')throw error;}
  return requested;
}
function rejectNested(a,b){if(inside(a,b)||inside(b,a))fail('nested_path','Source and destination must be separate, non-nested directories.');}
async function availableBytes(path){
  let fs;try{fs=await statfs(path,{bigint:true});}catch{fail('space_check_failed','Free space could not be verified.');}
  return fs.bavail*fs.bsize;
}
async function requireSpace(parent,bytes){if(await availableBytes(parent)<bytes+1024n*1024n)fail('insufficient_space','The destination does not have enough verified free space.');}

async function walk(root,{excludeRuntime=false}={}){
  const files=[],directories=[];
  async function visit(parts){
    const path=join(root,...parts),entries=await readdir(path,{withFileTypes:true});
    for(const entry of entries.sort((a,b)=>lexical(a.name,b.name))){
      const next=[...parts,entry.name],rel=portable(next),full=join(root,...next),info=await lstat(full);
      if(info.isSymbolicLink()||!info.isDirectory()&&!info.isFile()||info.isFile()&&info.nlink!==1)fail('unsupported_file','Links and special files are not allowed in a backup.');
      if(excludeRuntime&&parts.length===0&&RUNTIME.has(entry.name))continue;
      if(info.isDirectory()){directories.push(rel);await visit(next);}
      else files.push({path:rel,size:info.size,mode:info.mode&0o100?0o700:0o600,dev:info.dev,ino:info.ino,mtimeMs:info.mtimeMs,ctimeMs:info.ctimeMs});
    }
  }
  // 目錄深度優先的列舉順序未必等於完整相對路徑排序，例如 a/ 與 a.json。
  await visit([]);
  files.sort((a,b)=>lexical(a.path,b.path));directories.sort(lexical);
  return {files,directories};
}
async function copyAndHash(source,destination,record){
  await mkdir(dirname(destination),{recursive:true,mode:0o700});
  const flags=fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0),input=await open(source,flags);let output;const hash=createHash('sha256'),buffer=Buffer.allocUnsafe(1024*1024);let bytes=0;
  try{
    output=await open(destination,'wx',record.mode);
    const before=await input.stat();if(!before.isFile()||before.nlink!==1||before.dev!==record.dev||before.ino!==record.ino||before.size!==record.size)fail('source_changed','A source file changed during backup.');
    for(;;){const {bytesRead}=await input.read(buffer,0,buffer.length,null);if(!bytesRead)break;const chunk=buffer.subarray(0,bytesRead);hash.update(chunk);let offset=0;while(offset<bytesRead)offset+=(await output.write(chunk,offset,bytesRead-offset)).bytesWritten;bytes+=bytesRead;}
    await output.sync();const after=await input.stat();if(after.size!==before.size||after.mtimeMs!==before.mtimeMs||after.ctimeMs!==before.ctimeMs)fail('source_changed','A source file changed during backup.');
  }finally{await Promise.allSettled([input.close(),output?.close()]);}
  await chmod(destination,record.mode);return {path:record.path,size:bytes,mode:record.mode,sha256:hash.digest('hex')};
}
async function hashFile(path){
  const hash=createHash('sha256');await new Promise((ok,bad)=>{const stream=createReadStream(path,{flags:fsConstants.O_RDONLY|(fsConstants.O_NOFOLLOW??0)});stream.on('data',chunk=>hash.update(chunk));stream.on('error',bad);stream.on('end',ok);});return hash.digest('hex');
}
async function copyPlan(source,destination,plan){
  for(const directory of plan.directories){await mkdir(native(destination,directory),{recursive:true,mode:0o700});await chmod(native(destination,directory),0o700);}
  const files=[];for(const record of plan.files)files.push(await copyAndHash(native(source,record.path),native(destination,record.path),record));return files;
}
function manifestShape(value){
  if(!value||typeof value!=='object'||Array.isArray(value)||value.format!==FORMAT||value.version!==FORMAT_VERSION||!Array.isArray(value.files)||!Array.isArray(value.directories)||typeof value.createdAt!=='string'||Number.isNaN(Date.parse(value.createdAt)))fail('invalid_manifest','The backup manifest is invalid.');
  // macOS 與 Linux 共用檔名，必須另核對備份平臺，不能靠金鑰檔名推定相容。
  if(value.platform!==process.platform)fail('platform_mismatch','The backup platform does not match this system.');
  const paths=new Set(),validPath=path=>typeof path==='string'&&path.length>0&&path.length<=4096&&!RUNTIME.has(path.split('/')[0].toLowerCase())&&path!==INCOMPLETE&&!path.includes(':')&&!/[\\\0-\x1f]/.test(path)&&!path.startsWith('/')&&path.split('/').every(part=>part&&part!=='.'&&part!=='..');
  let previous='';for(const directory of value.directories){if(!validPath(directory)||paths.has(directory)||previous&&lexical(previous,directory)>=0)fail('invalid_manifest','The backup directory list is invalid.');paths.add(directory);previous=directory;}
  previous='';for(const file of value.files){if(!file||!validPath(file.path)||paths.has(file.path)||previous&&lexical(previous,file.path)>=0||!Number.isSafeInteger(file.size)||file.size<0||![0o600,0o700].includes(file.mode)||!/^[a-f0-9]{64}$/.test(file.sha256))fail('invalid_manifest','The backup file list is invalid.');paths.add(file.path);previous=file.path;}
  if(new Set([...paths].map(path=>path.normalize('NFC').toLowerCase())).size!==paths.size)fail('invalid_manifest','Ambiguous file paths.');
  for(const path of paths){const parts=path.split('/');for(let i=1;i<parts.length;i++)if(!paths.has(parts.slice(0,i).join('/')))fail('invalid_manifest','The backup hierarchy is incomplete.');}
  return value;
}
async function readManifest(input){
  const rootEntries=await readdir(input);if(rootEntries.sort(lexical).join('\0')!==['data',MANIFEST].sort(lexical).join('\0'))fail('invalid_backup','The backup root contains unexpected or incomplete files.');
  const dataPath=join(input,'data'),dataInfo=await lstat(dataPath);if(!dataInfo.isDirectory()||dataInfo.isSymbolicLink()||await realpath(dataPath)!==dataPath)fail('invalid_backup','The backup data root must be a real directory, not a link.');
  const manifestPath=join(input,MANIFEST),info=await lstat(manifestPath);if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||info.size>4*1024*1024)fail('invalid_manifest','The backup manifest is invalid.');
  let value;try{value=JSON.parse(await readFile(manifestPath,'utf8'));}catch{fail('invalid_manifest','The backup manifest is invalid.');}return manifestShape(value);
}
async function validateManifestFiles(input,manifest){
  const actual=await walk(join(input,'data')),expectedDirectories=manifest.directories,actualDirectories=actual.directories;
  if(JSON.stringify(actualDirectories)!==JSON.stringify(expectedDirectories)||JSON.stringify(actual.files.map(file=>file.path))!==JSON.stringify(manifest.files.map(file=>file.path)))fail('manifest_mismatch','The backup contents do not match the manifest.');
  for(let i=0;i<actual.files.length;i++){
    const actualFile=actual.files[i],expected=manifest.files[i];if(actualFile.size!==expected.size||await hashFile(native(join(input,'data'),expected.path))!==expected.sha256)fail('hash_mismatch','A backup file does not match its SHA-256 manifest.');
    actualFile.mode=expected.mode;
  }
  return actual;
}
function requiredData(plan){
  const paths=new Set(plan.files.map(file=>file.path));if(!paths.has('bridge.sqlite'))fail('missing_database','The backup has no LineBridge database.');
  const keys=['vault-key.bin','vault-key.dpapi'].filter(path=>paths.has(path));if(keys.length!==1)fail('missing_vault','The backup must contain exactly one vault key.');
}
async function inspectData(data){
  let db,vault;try{db=new DatabaseSync(join(data,'bridge.sqlite'));}catch{fail('sqlite_invalid','The backup database cannot be opened.');}
  try{
    const integrity=db.prepare('PRAGMA integrity_check').all();if(integrity.length!==1||integrity[0].integrity_check!=='ok')fail('sqlite_invalid','SQLite integrity validation failed.');
    if(db.prepare('PRAGMA foreign_key_check').all().length)fail('foreign_key_mismatch','SQLite foreign-key validation failed.');
    const tables=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type IN ('table','view')").all().map(row=>row.name));for(const name of ['accounts','secrets','messages','message_search'])if(!tables.has(name))fail('sqlite_invalid','The LineBridge database structure is incomplete.');
    const missing=db.prepare('SELECT COUNT(*) AS n FROM messages m LEFT JOIN message_search s ON s.rowid=m.seq WHERE s.rowid IS NULL').get().n,orphan=db.prepare('SELECT COUNT(*) AS n FROM message_search s LEFT JOIN messages m ON m.seq=s.rowid WHERE m.seq IS NULL').get().n;if(missing||orphan)fail('fts_mismatch','The message search index does not match the archive.');
    try{vault=await Vault.open(data);}catch{fail('vault_mismatch','The vault key cannot unlock this backup.');}
    let messages=0,secrets=0,encryptedSettings=0;
    try{
      for(const row of db.prepare('SELECT event_id,cipher FROM messages').iterate()){vault.unseal(row.cipher,`message:${row.event_id}`);messages++;}
      for(const row of db.prepare('SELECT account_id,key,value FROM secrets').iterate()){vault.unseal(row.value,`${row.account_id}:${row.key}`);secrets++;}
      for(const row of db.prepare(`SELECT key,value FROM settings WHERE key IN (${[...SETTING_CONTEXTS].map(()=>'?').join(',')})`).iterate(...SETTING_CONTEXTS.keys())){
        // 使用者解除連接後，原設定鍵仍會保留 JSON null。
        const cipher=JSON.parse(row.value);if(cipher===null)continue;
        vault.unseal(cipher,SETTING_CONTEXTS.get(row.key));encryptedSettings++;
      }
    }catch{fail('vault_mismatch','Encrypted records do not match the vault key.');}
    const knowledgeItems=verifyKnowledge(db,vault);
    return {messages,secrets,encryptedSettings,knowledgeItems,ciphertext:messages+secrets+encryptedSettings+knowledgeItems?'present':'none'};
  }catch(error){if(['sqlite_invalid','foreign_key_mismatch','fts_mismatch','vault_mismatch','knowledge_mismatch'].includes(error?.code))throw error;fail('sqlite_invalid','SQLite validation could not complete.');}
  finally{db.close();}
}
async function inspectIndependent(data){
  // SQLite 只在獨立副本開啟，避免 recovery/checkpoint 改寫來源、備份或原始 WAL 組合。
  const temporary=await privateTemporary(),copy=join(temporary,'data');
  try{const plan=await walk(data);await requireSpace(temporary,BigInt(plan.files.reduce((sum,file)=>sum+file.size,0)));await mkdir(copy,{mode:0o700});await copyPlan(data,copy,plan);return await inspectData(copy);}finally{await rm(temporary,{recursive:true,force:true});}
}
async function verifiedSnapshot(input){
  const source=await existingDirectory(input,'invalid_backup'),manifest=await readManifest(source);requiredData(manifest);
  const plan=await validateManifestFiles(source,manifest),temporary=await privateTemporary(),data=join(temporary,'data');
  try{await requireSpace(temporary,BigInt(manifest.files.reduce((sum,file)=>sum+file.size,0)));await mkdir(data,{mode:0o700});const copied=await copyPlan(join(source,'data'),data,plan);for(let i=0;i<copied.length;i++)if(copied[i].sha256!==manifest.files[i].sha256)fail('hash_mismatch','A backup file changed during verification.');const inspection=await inspectIndependent(data);return {source,temporary,data,manifest,inspection};}
  catch(error){await rm(temporary,{recursive:true,force:true});throw error;}
}
function result(status,path,manifest,inspection){return {status,format:FORMAT,version:FORMAT_VERSION,[status==='verified'?'input':'output']:path,files:manifest.files.length,bytes:manifest.files.reduce((sum,file)=>sum+file.size,0),...inspection};}

// 外部指定的目錄可能被其他程序替換。失敗時保留未完成標記，絕不遞迴刪除該路徑。
async function beginOutput(target){
  await privateDirectory(target);
  await writeFile(join(target,INCOMPLETE),'incomplete',{flag:'wx',mode:0o600});
}

export async function createBackup({dataDir,output}={}){
  const data=await existingDirectory(dataDir),target=await newDirectoryPath(output);rejectNested(data,target);
  for(const name of ['lifecycle-lock.sqlite','service-lock.sqlite','tray-lock.sqlite','maintenance.json']){const info=await lstat(join(data,name)).catch(()=>null);if(!info?.isFile()||info.isSymbolicLink()||info.nlink!==1)fail('drain_unconfirmed','Run a confirmed LineBridge shutdown before backup.');}
  const leases=[];
  try{
    // 固定順序與啟停流程一致，避免備份和 lifecycle/service/tray 狀態轉換交錯。
    for(const name of ['lifecycle','service','tray']){const lease=tryLease(data,name);if(!lease)fail('backup_busy','LineBridge lifecycle, service or tray work is still active.');leases.push(lease);}
    const marker=await maintenance(data);if(!marker||marker.serviceDrained!==true)fail('drain_unconfirmed','Run a confirmed LineBridge shutdown before backup.');
    const plan=await walk(data,{excludeRuntime:true});requiredData(plan);const bytes=BigInt(plan.files.reduce((sum,file)=>sum+file.size,0));await requireSpace(dirname(target),bytes);
    await beginOutput(target);const destination=join(target,'data');await mkdir(destination,{mode:0o700});
    const files=await copyPlan(data,destination,plan),manifest={format:FORMAT,version:FORMAT_VERSION,platform:process.platform,createdAt:new Date().toISOString(),directories:plan.directories,files};const serialized=JSON.stringify(manifestShape(manifest),null,2)+'\n';
    if(Buffer.byteLength(serialized)>4*1024*1024)fail('invalid_manifest','The backup manifest exceeds the verification limit.');
    const inspection=await inspectIndependent(destination);
    await writeFile(join(target,MANIFEST),serialized,{flag:'wx',mode:0o600});await rm(join(target,INCOMPLETE));return result('created',target,manifest,inspection);
  }finally{for(const lease of leases.reverse())lease.close();}
}

export async function verifyBackup({input}={}){
  const snapshot=await verifiedSnapshot(input);try{return result('verified',snapshot.source,snapshot.manifest,snapshot.inspection);}finally{await rm(snapshot.temporary,{recursive:true,force:true});}
}

export async function restoreBackup({input,output}={}){
  const source=await existingDirectory(input,'invalid_backup'),target=await newDirectoryPath(output);rejectNested(source,target);const snapshot=await verifiedSnapshot(source);
  try{
    const bytes=BigInt(snapshot.manifest.files.reduce((sum,file)=>sum+file.size,0));await requireSpace(dirname(target),bytes);await beginOutput(target);
    const plan=await walk(snapshot.data),files=await copyPlan(snapshot.data,target,plan);for(let i=0;i<files.length;i++)if(files[i].sha256!==snapshot.manifest.files[i].sha256)fail('hash_mismatch','A restored file does not match the backup manifest.');const inspection=await inspectIndependent(target);await rm(join(target,INCOMPLETE));return result('restored',target,snapshot.manifest,inspection);
  }finally{await rm(snapshot.temporary,{recursive:true,force:true});}
}
