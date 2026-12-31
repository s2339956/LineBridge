import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,realpath,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {captureInTransaction} from '../server/inbox.mjs';
import {initializeSearch,searchArchive} from '../server/search.mjs';
import {coverageHistory,recordMonitorCoverage} from '../server/coverage-history.mjs';
import {recordTalkRound,recordTalkCheck,talkQuality} from '../server/talk-quality.mjs';
import {tryLease,writeRecord} from '../server/maintenance.mjs';
import {createBackup,verifyBackup,restoreBackup} from '../server/backup.mjs';

const id='synthetic-account',chat='synthetic-chat';
const legacyRows=db=>db.prepare('SELECT * FROM coverage_history WHERE id<=4 ORDER BY id').all();

// 固定 6a38d32 的相關資料表，避免直接用新版 Store 建庫而漏測舊版 CHECK 與缺少統計表的情形。
function seedLegacy(path,vault,at){
  const db=new DatabaseSync(path);
  try{
    db.exec(`CREATE TABLE accounts(id TEXT PRIMARY KEY,label TEXT NOT NULL,kind TEXT NOT NULL,device TEXT NOT NULL,connected INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
      CREATE TABLE chats(account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,id TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,id));
      CREATE TABLE coverage_history(id INTEGER PRIMARY KEY AUTOINCREMENT,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,chat_id TEXT NOT NULL,start_time TEXT NOT NULL,end_time TEXT,last_success TEXT,state TEXT NOT NULL CHECK(state IN ('observed','unknown','offline','off','gap')),reason TEXT NOT NULL);
      CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,chat_id TEXT NOT NULL,message_id TEXT NOT NULL,cipher TEXT NOT NULL,at TEXT NOT NULL,unreadable INTEGER,message_time INTEGER,UNIQUE(account_id,chat_id,message_id));`);
    db.prepare("INSERT INTO accounts VALUES(?,'Synthetic','demo','IOSIPAD',0,?)").run(id,at(0));
    db.prepare("INSERT INTO chats VALUES(?,?,'Synthetic chat','group',1)").run(id,chat);
    const insert=db.prepare('INSERT INTO coverage_history(account_id,chat_id,start_time,end_time,last_success,state,reason) VALUES(?,?,?,?,?,?,?)');
    insert.run(id,chat,at(0),at(10),at(10),'observed','talk_baseline');
    insert.run(id,chat,at(10),at(120),null,'unknown','receiver_stale');
    insert.run(id,chat,at(120),at(130),null,'gap','talk_full_sync');
    // 舊版也曾以 talk_recovered 描述一般觀測，必須保留原本的狀態。
    insert.run(id,chat,at(130),at(140),at(140),'observed','talk_recovered');
    const cipher=vault.seal({id:'old',text:'synthetic private archive',timestamp:at(5)},'message:old-event');
    db.prepare("INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES('old-event',?,?,'old',?,?)").run(id,chat,cipher,at(5));
    return {rows:legacyRows(db),cipher};
  }finally{db.close();}
}

test('舊版 Talk 證據、閉合長輪、統計及加密封存可跨重開與備份還原，刪除帳號同步清除',async t=>{
  const root=await realpath(await mkdtemp(join(tmpdir(),'linebridge-talk-upgrade-')));
  const data=join(root,'data'),path=join(data,'bridge.sqlite'),backup=join(root,'backup'),restored=join(root,'restored');
  let store;
  t.after(async()=>{if(store?.db.isOpen)store.close();await rm(root,{recursive:true,force:true});});
  const base=Date.now()-600000,at=seconds=>new Date(base+seconds*1000).toISOString();
  const vault=await Vault.open(data),legacy=seedLegacy(path,vault,at);
  store=new Store(path);
  assert.deepEqual(legacyRows(store.db),legacy.rows);
  initializeSearch(store,vault);
  store.setSetting(`monitor:${id}`,true);
  const observed=(end,evidence)=>recordMonitorCoverage(store,id,'observed','talk_baseline','talk',at(end),evidence);
  observed(140);
  observed(250,{kind:'confirmed_idle',startedAt:at(141),previousSuccessAt:at(140)});
  observed(360,{kind:'recovered',startedAt:at(251),previousSuccessAt:at(250)});
  const history=()=>coverageHistory(store,id,chat,at(0),at(360)).intervals.map(i=>[i.startTime,i.endTime,i.state,i.reason]);
  const expected=[
    [at(0),at(10),'observed','talk_baseline'],[at(10),at(120),'unknown','receiver_stale'],
    [at(120),at(130),'gap','talk_full_sync'],[at(130),at(140),'observed','talk_recovered'],
    [at(140),at(141),'observed','talk_baseline'],[at(141),at(250),'confirmed_idle','talk_confirmed_idle'],
    [at(250),at(251),'observed','talk_baseline'],[at(251),at(360),'recovered','talk_recovered']
  ];
  assert.deepEqual(history(),expected);
  const message={id:'new',text:'synthetic private supplement',timestamp:at(300)};
  assert.ok(store.transaction(()=>captureInTransaction(store,vault,id,chat,message)));
  recordTalkRound(store,id,{outcome:'idle',totalMs:110000});
  recordTalkRound(store,id,{outcome:'success',totalMs:110000,captureMs:7});
  recordTalkCheck(store,id,{action:'preview',missing:1});
  recordTalkCheck(store,id,{action:'apply',inserted:1});
  const quality=talkQuality(store,id);
  assert.deepEqual([quality.rounds,quality.idle,quality.checks,quality.missing,quality.inserted],[2,1,1,1,1]);
  store.close();

  async function checkSnapshot(dir){
    store=new Store(join(dir,'bridge.sqlite'));
    assert.deepEqual(legacyRows(store.db),legacy.rows);
    assert.deepEqual(history(),expected);
    assert.deepEqual(talkQuality(store,id),quality);
    assert.equal(store.db.prepare("SELECT cipher FROM messages WHERE message_id='old'").get().cipher,legacy.cipher);
    const result=searchArchive(store,await Vault.open(dir),{query:'synthetic private',limit:10},[id]);
    assert.deepEqual(result.results.map(row=>row.message.id),['new','old']);
  }
  await checkSnapshot(data);
  store.close();
  // 僅在隔離目錄模擬服務已停止的標記，走正式備份驗證流程。
  for(const name of ['lifecycle','service','tray'])tryLease(data,name).close();
  await writeRecord(data,'maintenance.json',{version:1,id:'synthetic',dataDir:data,service:null,tray:null,serviceDrained:true});
  assert.equal((await createBackup({dataDir:data,output:backup})).status,'created');
  const report=await verifyBackup({input:backup});
  assert.equal(report.status,'verified');assert.equal(report.messages,2);assert.equal(report.ciphertext,'present');
  assert.equal((await restoreBackup({input:backup,output:restored})).status,'restored');
  await checkSnapshot(restored);
  recordTalkRound(store,id,{outcome:'idle',totalMs:9});
  store.removeAccount(id);
  assert.equal(talkQuality(store,id).rounds,0);
  for(const table of ['coverage_history','talk_quality','messages','message_search']){
    assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,0,table);
  }
});
