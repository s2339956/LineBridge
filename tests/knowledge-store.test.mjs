import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {initializeKnowledge,openItem,sealItem,verifyKnowledge} from '../server/knowledge-store.mjs';

function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic');initializeKnowledge(store.db);t.after(()=>store.close());
  const account=store.addAccount('Synthetic knowledge','demo','IOSIPAD');
  for(const id of ['room-a','room-b'])store.putChat(account.id,{id,name:id,kind:'group'});
  const token=store.addToken('Synthetic reader','hash-'+randomBytes(8).toString('hex'),[{accountId:account.id,read:true,send:false,chatIds:['room-a']}],1);
  return {store,vault,account,token};
}

function row(account,overrides={}){
  return {id:'item-1',account_id:account.id,chat_id:'room-a',owner:'local-admin',kind:'task',status:'open',period:'day',day:'2026-12-30',offset:'+08:00',version:1,created_at:'2026-12-30T00:00:00.000Z',updated_at:'2026-12-30T00:00:00.000Z',dedup:'a'.repeat(64),topic:'b'.repeat(64),...overrides};
}

function insertItem(db,vault,record,value={entry:{kind:record.kind,title:'合成待辦',sources:[]},history:[]}){
  const cipher=sealItem(vault,record,value);
  db.prepare(`INSERT INTO knowledge_items(id,account_id,chat_id,owner,kind,status,period,day,offset,version,created_at,updated_at,dedup,topic,cipher)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(record.id,record.account_id,record.chat_id,record.owner,record.kind,record.status,record.period,record.day,record.offset,record.version,record.created_at,record.updated_at,record.dedup,record.topic,cipher);
  return cipher;
}

function insertMessage(db,account,chat,id){
  return Number(db.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?) RETURNING seq').get('event-'+id,account.id,chat,id,'synthetic-message-cipher','2026-12-30T00:00:00.000Z').seq);
}

test('schema 可安全重入並遷移自動整理起點與游標欄位',t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE accounts(id TEXT PRIMARY KEY);
    CREATE TABLE chats(account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,id TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,id));
    CREATE TABLE tokens(id TEXT PRIMARY KEY,grants TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE messages(seq INTEGER PRIMARY KEY,account_id TEXT NOT NULL,chat_id TEXT NOT NULL);
    INSERT INTO accounts VALUES('legacy-account');INSERT INTO chats VALUES('legacy-account','room-a',0);
    CREATE TABLE knowledge_settings(account_id TEXT NOT NULL,chat_id TEXT NOT NULL,auto_day INTEGER NOT NULL,auto_week INTEGER NOT NULL,offset TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(account_id,chat_id),FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE);
    INSERT INTO knowledge_settings VALUES('legacy-account','room-a',0,0,'+08:00',1);`);
  initializeKnowledge(db);const schemaVersion=db.prepare('PRAGMA schema_version').get().schema_version;initializeKnowledge(db);assert.equal(db.prepare('PRAGMA schema_version').get().schema_version,schemaVersion);
  const columns=Object.fromEntries(db.prepare('PRAGMA table_info(knowledge_settings)').all().map(column=>[column.name,column]));
  assert.deepEqual(['day_start','week_start','day_cursor','week_cursor'].map(name=>columns[name]?.name),['day_start','week_start','day_cursor','week_cursor']);
  assert.deepEqual({...db.prepare('SELECT day_start,week_start,day_cursor,week_cursor FROM knowledge_settings').get()},{day_start:null,week_start:null,day_cursor:0,week_cursor:0});
  assert.deepEqual(new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'knowledge_%'").all().map(({name})=>name)),new Set(['knowledge_settings','knowledge_writers','knowledge_progress','knowledge_receipts','knowledge_items','knowledge_sources']));
  const current=fixture(t);assert.throws(()=>current.store.db.prepare("INSERT INTO knowledge_settings(account_id,chat_id,auto_day,auto_week,offset,revision) VALUES(?,? ,2,0,'+08:00',1)").run(current.account.id,'room-a'));
  assert.throws(()=>current.store.db.prepare("INSERT INTO knowledge_settings(account_id,chat_id,auto_day,auto_week,offset,revision,day_start) VALUES(?,?,0,0,'+08:00',1,-1)").run(current.account.id,'room-a'));
});

test('AAD 綁定項目身分、範圍、版本、狀態、索引雜湊與更新時間',t=>{
  const {vault,account}=fixture(t),record=row(account),cipher=sealItem(vault,record,{entry:{kind:'task',title:'私密合成資料',sources:[7]},history:[]});
  assert.equal(openItem(vault,{...record,cipher}).entry.title,'私密合成資料');
  const mutations={id:'item-2',account_id:'other',chat_id:'room-b',owner:'token-other',kind:'reply',status:'done',period:'week',day:'2026-12-29',offset:'+09:00',version:2,created_at:'2026-12-29T00:00:00.000Z',updated_at:'2026-12-31T00:00:00.000Z',dedup:'c'.repeat(64),topic:'d'.repeat(64)};
  for(const [field,value] of Object.entries(mutations))assert.throws(()=>openItem(vault,{...record,cipher,[field]:value}),error=>error.code==='knowledge_mismatch',field);
  assert.throws(()=>sealItem(vault,{...record,topic:undefined},{}),error=>error.code==='knowledge_invalid'&&!error.message.includes('私密'));
});

test('撤權與取消指定立即清除 writer，重設自動追趕狀態且 revision 單調遞增',t=>{
  const {store,vault,account,token}=fixture(t),db=store.db;
  db.prepare('INSERT INTO knowledge_settings(account_id,chat_id,auto_day,auto_week,offset,revision,day_start,week_start,day_cursor,week_cursor) VALUES(?,?,1,1,?,1,?,?,?,?)').run(account.id,'room-a','+09:00',100,200,3,4);
  db.prepare('INSERT INTO knowledge_writers VALUES(?,?,?)').run(account.id,'room-a',token.id);
  store.setTokenGrants(token.id,[{accountId:account.id,read:true,send:false,chatIds:['room-b']}]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_writers').get().n,0);assert.equal(db.prepare('SELECT revision FROM knowledge_settings').get().revision,2);
  db.prepare('INSERT INTO knowledge_writers VALUES(?,?,?)').run(account.id,'room-a',token.id);store.designate(account.id,'room-a',true);
  const saved=row(account);insertItem(db,vault,saved);store.designate(account.id,'room-a',false);
  const settings=db.prepare('SELECT * FROM knowledge_settings').get();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_writers').get().n,0);assert.deepEqual([settings.auto_day,settings.auto_week,settings.offset,settings.day_start,settings.week_start,settings.day_cursor,settings.week_cursor],[0,0,'+08:00',null,null,0,0]);
  assert.ok(settings.revision>2);assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_items').get().n,1,'取消指定不得刪除本機知識');
});

test('來源只可連結同房訊息，來源刪除會清項目、進度與回執但不掃除別房資料',t=>{
  const {store,vault,account}=fixture(t),db=store.db,seqA=insertMessage(db,account,'room-a','a'),seqB=insertMessage(db,account,'room-b','b');
  const item=row(account);insertItem(db,vault,item,{entry:{kind:'task',title:'合成待辦',sources:[seqA]},history:[]});
  assert.throws(()=>db.prepare('INSERT INTO knowledge_sources VALUES(?,?,1)').run(item.id,seqB),/knowledge_source_scope/);
  db.prepare('INSERT INTO knowledge_sources VALUES(?,?,1)').run(item.id,seqA);
  for(const chat of ['room-a','room-b']){
    db.prepare("INSERT INTO knowledge_progress VALUES(?,?,?,'day','2026-12-30','+08:00',1,'revision')").run(account.id,chat,'local-admin');
    db.prepare('INSERT INTO knowledge_receipts VALUES(?,?,?,?,?,?,1)').run((chat==='room-a'?'1':'2').repeat(64),account.id,chat,'local-admin',1,'e'.repeat(64));
  }
  db.prepare('DELETE FROM messages WHERE seq=?').run(seqA);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_items').get().n,0);assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge_progress WHERE chat_id='room-a'").get().n,0);assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge_receipts WHERE chat_id='room-a'").get().n,0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge_progress WHERE chat_id='room-b'").get().n,1);assert.equal(db.prepare("SELECT COUNT(*) AS n FROM knowledge_receipts WHERE chat_id='room-b'").get().n,1);
});

test('完整性檢查相容舊庫，拒絕部分 schema、孤兒、AAD 置換與來源不一致',t=>{
  const old=new DatabaseSync(':memory:');t.after(()=>old.close());assert.equal(verifyKnowledge(old,new Vault(randomBytes(32),'synthetic')),0);
  const partial=new DatabaseSync(':memory:');t.after(()=>partial.close());partial.exec('CREATE TABLE knowledge_items(id TEXT)');assert.throws(()=>verifyKnowledge(partial,new Vault(randomBytes(32),'synthetic')),{code:'knowledge_mismatch'});
  const {store,vault,account}=fixture(t),db=store.db,seq=insertMessage(db,account,'room-a','verified'),item=row(account);
  insertItem(db,vault,item,{entry:{kind:'task',title:'不可出現在錯誤中',sources:[seq]},history:[]});db.prepare('INSERT INTO knowledge_sources VALUES(?,?,1)').run(item.id,seq);
  assert.equal(verifyKnowledge(db,vault),1);
  db.prepare("UPDATE knowledge_items SET topic=? WHERE id=?").run('f'.repeat(64),item.id);
  assert.throws(()=>verifyKnowledge(db,vault),error=>error.code==='knowledge_mismatch'&&!error.message.includes('不可出現在錯誤中'));
  db.prepare('UPDATE knowledge_items SET topic=?,cipher=? WHERE id=?').run(item.topic,sealItem(vault,item,{entry:{kind:'task',title:'不可出現在錯誤中',sources:[seq+1]},history:[]}),item.id);
  assert.throws(()=>verifyKnowledge(db,vault),{code:'knowledge_mismatch'});
});

test('完整性檢查允許一批 40 筆相依來源，刪除任一相依訊息即淘汰項目',t=>{
  const {store,vault,account}=fixture(t),db=store.db,sequences=[];
  for(let i=0;i<40;i++)sequences.push(insertMessage(db,account,'room-a','dependency-'+i));
  const item=row(account,{id:'item-many',dedup:'3'.repeat(64),topic:'4'.repeat(64)});insertItem(db,vault,item,{entry:{kind:'task',title:'合成多來源',sources:[sequences[0]]},history:[]});
  const add=db.prepare('INSERT INTO knowledge_sources VALUES(?,?,?)');for(const [index,sequence] of sequences.entries())add.run(item.id,sequence,index===0?1:0);
  assert.equal(verifyKnowledge(db,vault),1);db.prepare('DELETE FROM messages WHERE seq=?').run(sequences.at(-1));assert.equal(db.prepare('SELECT COUNT(*) AS n FROM knowledge_items').get().n,0);
});

test('刪除帳號會連帶清除全部知識衍生資料',t=>{
  const {store,vault,account}=fixture(t),db=store.db,seq=insertMessage(db,account,'room-a','cascade'),item=row(account);db.prepare("INSERT INTO knowledge_settings(account_id,chat_id,auto_day,auto_week,offset,revision) VALUES(?,?,0,0,'+08:00',1)").run(account.id,'room-a');insertItem(db,vault,item,{entry:{kind:'task',title:'合成',sources:[seq]},history:[]});db.prepare('INSERT INTO knowledge_sources VALUES(?,?,1)').run(item.id,seq);
  db.prepare('DELETE FROM accounts WHERE id=?').run(account.id);
  for(const table of ['knowledge_settings','knowledge_writers','knowledge_progress','knowledge_receipts','knowledge_items','knowledge_sources'])assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n,0,table);
});
