import {initializeTalkLatency} from './talk-latency.mjs';
import {initializeTalkQuality,flushTalkQuality,clearTalkQuality} from './talk-quality.mjs';
import {initializeKnowledge} from './knowledge-store.mjs';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { clearCoverage,recordCoverage } from './coverage-history.mjs';

// Expiry goes by archive time. The bounds drop five-digit, negative and epoch-reset years and
// text that is no date: those come from a broken clock and must never delete anything.
const EXPIRED="account_id=? AND at>='2000' AND at<? AND julianday(at) IS NOT NULL AND seq<=?";

export class Store {
  constructor(path) {
    this.db = new DatabaseSync(path,{timeout:5000});
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS accounts(id TEXT PRIMARY KEY,label TEXT NOT NULL,kind TEXT NOT NULL,device TEXT NOT NULL,connected INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS secrets(account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,key TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(account_id,key));
      CREATE TABLE IF NOT EXISTS chats(account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,id TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,id));
      CREATE TABLE IF NOT EXISTS tokens(id TEXT PRIMARY KEY,name TEXT NOT NULL,hash TEXT NOT NULL UNIQUE,grants TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,last_used TEXT);
      CREATE TABLE IF NOT EXISTS audit(id TEXT PRIMARY KEY,at TEXT NOT NULL,actor TEXT NOT NULL,action TEXT NOT NULL,account_id TEXT,chat_id TEXT,outcome TEXT NOT NULL,details TEXT);
      CREATE TABLE IF NOT EXISTS sends(actor TEXT NOT NULL,key TEXT NOT NULL,fingerprint TEXT NOT NULL,state TEXT NOT NULL,result TEXT,at TEXT NOT NULL,PRIMARY KEY(actor,key));
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS audit_at ON audit(at DESC);
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,chat_id TEXT NOT NULL,message_id TEXT NOT NULL,cipher TEXT NOT NULL,at TEXT NOT NULL,unreadable INTEGER,UNIQUE(account_id,chat_id,message_id));
      CREATE INDEX IF NOT EXISTS messages_chat ON messages(account_id,chat_id,seq);
      CREATE TABLE IF NOT EXISTS coverage_history(id INTEGER PRIMARY KEY AUTOINCREMENT,account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,chat_id TEXT NOT NULL,start_time TEXT NOT NULL,end_time TEXT,last_success TEXT,state TEXT NOT NULL CHECK(state IN ('observed','unknown','offline','off','gap')),reason TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS coverage_history_chat ON coverage_history(account_id,chat_id,start_time,id);
      CREATE INDEX IF NOT EXISTS coverage_unknown_end ON coverage_history(account_id,end_time,start_time,chat_id) WHERE state='unknown' AND end_time IS NOT NULL;
      CREATE VIRTUAL TABLE IF NOT EXISTS message_search USING fts5(terms,content='',contentless_delete=1,detail=none,tokenize='ascii');
      CREATE TRIGGER IF NOT EXISTS messages_search_delete AFTER DELETE ON messages BEGIN DELETE FROM message_search WHERE rowid=old.seq; END;
      CREATE TABLE IF NOT EXISTS archive_tombstones(account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,chat_id TEXT NOT NULL,message_id TEXT NOT NULL,PRIMARY KEY(account_id,chat_id,message_id)) WITHOUT ROWID;
      CREATE TRIGGER IF NOT EXISTS messages_tombstone BEFORE INSERT ON messages WHEN EXISTS(SELECT 1 FROM archive_tombstones WHERE account_id=new.account_id AND chat_id=new.chat_id AND message_id=new.message_id) BEGIN SELECT RAISE(IGNORE); END;`);
    if(!this.db.prepare('PRAGMA table_info(audit)').all().some(column=>column.name==='details'))this.db.exec('ALTER TABLE audit ADD COLUMN details TEXT');
    if(!this.db.prepare('PRAGMA table_info(messages)').all().some(column=>column.name==='message_time'))this.db.exec('ALTER TABLE messages ADD COLUMN message_time INTEGER');
    // NULL 代表尚未由搜尋初始化校正；Store 開啟時不解密，交由 initializeSearch 回填。
    if(!this.db.prepare('PRAGMA table_info(messages)').all().some(column=>column.name==='unreadable'))this.db.exec('ALTER TABLE messages ADD COLUMN unreadable INTEGER');
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_time ON messages(account_id,message_time,seq)');
    // Entries are (account_id, rowid=seq): account polls walk in sequence order and status counts stay index-only.
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_account ON messages(account_id)');
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_archived ON messages(account_id,at)');
    this.db.exec('CREATE INDEX IF NOT EXISTS messages_unreadable ON messages(account_id,chat_id) WHERE unreadable=1');
    initializeKnowledge(this.db);
    this.withoutWaiting(()=>{initializeTalkQuality(this.db);initializeTalkLatency(this.db);});
    // A process crash after dispatch leaves an unknown outcome; never resend it automatically.
    this.db.prepare("UPDATE sends SET state='unknown' WHERE state='pending'").run();
  }
  accounts() { return this.db.prepare('SELECT * FROM accounts ORDER BY created_at').all(); }
  account(id) { return this.db.prepare('SELECT * FROM accounts WHERE id=?').get(id); }
  addAccount(label, kind, device) {
    const id = randomUUID();
    return this.transaction(()=>{
      this.db.prepare('INSERT INTO accounts(id,label,kind,device,created_at) VALUES(?,?,?,?,?)').run(id,label,kind,device,new Date().toISOString());
      this.setSetting(`localAccess:${id}`,{read:true,send:false});
      return this.account(id);
    });
  }
  connect(id, value) { this.db.prepare('UPDATE accounts SET connected=? WHERE id=?').run(value ? 1 : 0,id); }
  // The deletion is already committed when the WAL is truncated, so a busy or failed
  // checkpoint returns false (old ciphertext may remain on disk) instead of throwing.
  truncateWal() { try{return this.db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy===0;}catch{return false;} }
  // For synchronous background work: gives up at once instead of blocking the service on another program's lock.
  withoutWaiting(job) { const {timeout}=this.db.prepare('PRAGMA busy_timeout').get();this.db.exec('PRAGMA busy_timeout=0');try{return job();}finally{this.db.exec(`PRAGMA busy_timeout=${timeout}`);} }
  removeAccount(id) { this.db.prepare('DELETE FROM settings WHERE key IN (?,?)').run(`maskCodes:${id}`,`monitorRoomsSince:${id}`);this.db.prepare('DELETE FROM accounts WHERE id=?').run(id);clearCoverage(this,id);clearTalkQuality(this,id);return this.truncateWal(); }
  archived(account,chat) { return {...this.db.prepare('SELECT COUNT(*) AS messages,COALESCE(MAX(seq),0) AS sequence FROM messages WHERE account_id=? AND chat_id=?').get(account,chat)}; }
  expired(account,before,sequence=Number.MAX_SAFE_INTEGER) { return {...this.db.prepare(`SELECT COUNT(*) AS messages,COALESCE(MAX(seq),0) AS sequence FROM messages WHERE ${EXPIRED}`).get(account,before,sequence)}; }
  // Call inside a transaction, with the audit record. The tombstones make the messages_tombstone
  // trigger refuse the same messages on every later insert.
  bury(filter,args) {
    this.db.prepare(`INSERT OR IGNORE INTO archive_tombstones SELECT account_id,chat_id,message_id FROM messages WHERE ${filter}`).run(...args);
    const {changes}=this.db.prepare(`DELETE FROM messages WHERE ${filter}`).run(...args);
    return changes;
  }
  purgeArchive(account,chat,sequence) {
    const deleted=this.transaction(()=>{
      const changes=this.bury('account_id=? AND chat_id=? AND seq<=?',[account,chat,sequence]);
      this.audit('local-admin','chat.archive-purge',account,chat,'ok',{deletedMessages:changes});return changes;
    });
    return {deleted,walCleared:this.truncateWal()};
  }
  // Deletes at most limit expired messages. A run passes its progress back in, so all its
  // batches share one audit record that always matches what was committed.
  purgeExpired(account,before,sequence,limit,actor,{deleted=0,entry}={}) {
    return this.transaction(()=>{
      const changes=this.bury(`seq IN (SELECT seq FROM messages WHERE ${EXPIRED} ORDER BY at,seq LIMIT ${limit})`,[account,before,sequence]);
      deleted+=changes;
      if(changes){if(entry)this.db.prepare('UPDATE audit SET details=? WHERE id=?').run(JSON.stringify({deletedMessages:deleted}),entry);else entry=this.audit(actor,'archive.retention-cleanup',account,null,'ok',{deletedMessages:deleted});}
      return {changes,deleted,entry};
    });
  }
  secret(id,key) { return this.db.prepare('SELECT value FROM secrets WHERE account_id=? AND key=?').get(id,key)?.value; }
  secrets(id) { return this.db.prepare('SELECT key,value FROM secrets WHERE account_id=?').all(id); }
  putSecret(id,key,value) { this.db.prepare('INSERT INTO secrets VALUES(?,?,?) ON CONFLICT(account_id,key) DO UPDATE SET value=excluded.value').run(id,key,value); }
  deleteSecret(id,key) { this.db.prepare('DELETE FROM secrets WHERE account_id=? AND key=?').run(id,key); }
  deleteSecrets(id) { this.db.prepare('DELETE FROM secrets WHERE account_id=?').run(id); }
  chats(id) { return this.db.prepare('SELECT * FROM chats WHERE account_id=? ORDER BY name').all(id); }
  chat(account,id) { return this.db.prepare('SELECT * FROM chats WHERE account_id=? AND id=?').get(account,id); }
  putChat(account,chat) { this.db.prepare('INSERT INTO chats(account_id,id,name,kind) VALUES(?,?,?,?) ON CONFLICT(account_id,id) DO UPDATE SET name=excluded.name,kind=excluded.kind').run(account,chat.id,chat.name,chat.kind); }
  // Undesignating a room drops its checkpoint so a later re-selection, even while
  // disconnected or across a restart, starts from a fresh baseline.
  designate(account,id,enabled) {
    const wasEnabled=this.chat(account,id)?.enabled===1;
    this.db.prepare('UPDATE chats SET enabled=? WHERE account_id=? AND id=?').run(enabled ? 1 : 0,account,id);
    if(!enabled){
      this.deleteSecret(account,`monitor.square:${id}`);
      // 只有取消指定才清除起點，精靈重新儲存原有範圍時仍保留。
      const key=`monitorRoomsSince:${account}`,coverage=this.setting(key,null);
      if(coverage&&typeof coverage==='object'&&!Array.isArray(coverage)&&Object.hasOwn(coverage,id)){delete coverage[id];this.setSetting(key,coverage);}
    }
    // 取消指定後的歷史只能標成 off；不刪除既有區間，讓後續查詢看得出缺口。
    const monitoring=this.setting(`monitor:${account}`,false)===true;
    if(!enabled||!wasEnabled)recordCoverage(this,account,id,new Date().toISOString(),enabled&&monitoring?'unknown':'off',enabled&&monitoring?'chat_designated':'monitor_disabled');
    this.setSetting(`chatScopeRevision:${account}`,this.setting(`chatScopeRevision:${account}`,0)+1);
  }
  addToken(name,hash,grants,days) {
    const id = randomUUID(), at = new Date();
    this.db.prepare('INSERT INTO tokens(id,name,hash,grants,created_at,expires_at) VALUES(?,?,?,?,?,?)').run(id,name,hash,JSON.stringify(grants),at.toISOString(),new Date(+at+days*86400000).toISOString());
    return this.token(id);
  }
  token(id) { const r = this.db.prepare('SELECT * FROM tokens WHERE id=?').get(id); return r && { ...r, grants: JSON.parse(r.grants) }; }
  setTokenGrants(id,grants) { this.db.prepare('UPDATE tokens SET grants=? WHERE id=?').run(JSON.stringify(grants),id);this.setSetting(`tokenGrantRevision:${id}`,this.setting(`tokenGrantRevision:${id}`,0)+1); }
  setTokenExpiry(id,expiresAt) { this.db.prepare('UPDATE tokens SET expires_at=? WHERE id=?').run(expiresAt,id); }
  tokenByHash(hash) { const r = this.db.prepare('SELECT id FROM tokens WHERE hash=?').get(hash); return r && this.token(r.id); }
  tokens() { return this.db.prepare('SELECT id FROM tokens ORDER BY created_at DESC').all().map(r => this.token(r.id)); }
  revoke(id) { this.db.prepare('UPDATE tokens SET revoked=1 WHERE id=?').run(id);this.setSetting(`tokenRevocation:${id}`,this.setting(`tokenRevocation:${id}`,0)+1); }
  touchToken(id) { this.db.prepare('UPDATE tokens SET last_used=? WHERE id=?').run(new Date().toISOString(),id); }
  audit(actor,action,account,chat,outcome,details=null) {
    const id=randomUUID();this.db.prepare('INSERT INTO audit(id,at,actor,action,account_id,chat_id,outcome,details) VALUES(?,?,?,?,?,?,?,?)').run(id,new Date().toISOString(),actor,action,account ?? null,chat ?? null,outcome,details===null?null:JSON.stringify(details));
    // 批次整理、系統除錯與安全紀錄各保留 2,000 筆，避免大量歷史整理擠掉登入和撤權紀錄。
    const debug="(actor='system' AND action LIKE 'debug.%')",batches="action IN ('knowledge.run','knowledge.auto','knowledge.commit')";
    const scope=actor==='system'&&action.startsWith('debug.')?debug:
      ['knowledge.run','knowledge.auto','knowledge.commit'].includes(action)?batches:`NOT (${debug} OR ${batches})`;
    this.db.exec(`DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE ${scope} ORDER BY at DESC,rowid DESC LIMIT -1 OFFSET 2000)`);return id;
  }
  audits(limit=80) { return this.db.prepare('SELECT * FROM audit ORDER BY at DESC,rowid DESC LIMIT ?').all(limit).map(({details,...row})=>({...row,...(details?{details:JSON.parse(details)}:{})})); }
  send(actor,key) { return this.db.prepare('SELECT * FROM sends WHERE actor=? AND key=?').get(actor,key); }
  reserve(actor,key,fingerprint) { this.db.prepare("INSERT INTO sends VALUES(?,?,?,'pending',NULL,?)").run(actor,key,fingerprint,new Date().toISOString()); }
  finishSend(actor,key,state,result) { this.db.prepare('UPDATE sends SET state=?,result=? WHERE actor=? AND key=?').run(state,result ? JSON.stringify(result) : null,actor,key); }
  setting(key,defaultValue) { const r=this.db.prepare('SELECT value FROM settings WHERE key=?').get(key); return r ? JSON.parse(r.value) : defaultValue; }
  setSetting(key,value) { this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key,JSON.stringify(value));if(key.startsWith('localSetup:')){const revision=`localSetupRevision:${key.slice('localSetup:'.length)}`;this.setSetting(revision,this.setting(revision,0)+1);} }
  transaction(job){this.db.exec('BEGIN IMMEDIATE');try{const result=job();this.db.exec('COMMIT');return result;}catch(error){this.db.exec('ROLLBACK');throw error;}}
  close() { flushTalkQuality(this);this.db.close(); }
}
