const TABLES=['knowledge_settings','knowledge_writers','knowledge_progress','knowledge_receipts','knowledge_items','knowledge_sources'];
const AAD_FIELDS=['id','account_id','chat_id','owner','kind','status','period','day','offset','version','created_at','updated_at','dedup','topic'];
const HEX64=/^[a-f0-9]{64}$/;

function invalid(){throw Object.assign(new Error('Knowledge data is invalid.'),{code:'knowledge_invalid'});}
function mismatch(){throw Object.assign(new Error('Knowledge records failed integrity validation.'),{code:'knowledge_mismatch'});}
function context(row){
  if(!row||typeof row!=='object'||Array.isArray(row))invalid();
  for(const field of AAD_FIELDS){
    const value=row[field];
    if(field==='version'){if(!Number.isSafeInteger(value)||value<1)invalid();continue;}
    if(typeof value!=='string'||!value)invalid();
  }
  if(!HEX64.test(row.dedup)||!HEX64.test(row.topic))invalid();
  // 陣列保留欄位邊界，避免文字分隔符造成兩組 metadata 得到相同 AAD。
  return `knowledge-item:v1:${JSON.stringify(AAD_FIELDS.map(field=>row[field]))}`;
}

export function sealItem(vault,row,value){return vault.seal(value,context(row));}
export function openItem(vault,row){
  if(typeof row?.cipher!=='string'||!row.cipher)invalid();const aad=context(row);
  try{return vault.unseal(row.cipher,aad);}catch{mismatch();}
}

export function initializeKnowledge(db){
  db.exec('BEGIN IMMEDIATE');
  try{
    db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_settings(
        account_id TEXT NOT NULL,chat_id TEXT NOT NULL,auto_day INTEGER NOT NULL CHECK(auto_day IN (0,1)),auto_week INTEGER NOT NULL CHECK(auto_week IN (0,1)),offset TEXT NOT NULL,revision INTEGER NOT NULL CHECK(revision>=0),
        day_start INTEGER CHECK(day_start IS NULL OR day_start>=0),week_start INTEGER CHECK(week_start IS NULL OR week_start>=0),day_cursor INTEGER NOT NULL DEFAULT 0 CHECK(day_cursor>=0),week_cursor INTEGER NOT NULL DEFAULT 0 CHECK(week_cursor>=0),
        PRIMARY KEY(account_id,chat_id),FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS knowledge_writers(
        account_id TEXT NOT NULL,chat_id TEXT NOT NULL,token_id TEXT NOT NULL REFERENCES tokens(id) ON DELETE CASCADE,
        PRIMARY KEY(account_id,chat_id,token_id),FOREIGN KEY(account_id,chat_id) REFERENCES knowledge_settings(account_id,chat_id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS knowledge_progress(
        account_id TEXT NOT NULL,chat_id TEXT NOT NULL,owner TEXT NOT NULL,period TEXT NOT NULL CHECK(period IN ('day','week')),day TEXT NOT NULL,offset TEXT NOT NULL,cursor INTEGER NOT NULL CHECK(cursor>=0),revision TEXT NOT NULL,
        PRIMARY KEY(account_id,chat_id,owner,period,day,offset),FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS knowledge_receipts(
        batch_id TEXT PRIMARY KEY CHECK(length(batch_id)=64 AND batch_id NOT GLOB '*[^0-9a-f]*'),account_id TEXT NOT NULL,chat_id TEXT NOT NULL,owner TEXT NOT NULL,through_seq INTEGER NOT NULL CHECK(through_seq>=0),result_hash TEXT NOT NULL CHECK(length(result_hash)=64 AND result_hash NOT GLOB '*[^0-9a-f]*'),saved INTEGER NOT NULL CHECK(saved>=0),
        FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS knowledge_items(
        row_no INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL UNIQUE,account_id TEXT NOT NULL,chat_id TEXT NOT NULL,owner TEXT NOT NULL,kind TEXT NOT NULL CHECK(kind IN ('digest','task','reply','requirement','quote')),status TEXT NOT NULL CHECK(status IN ('open','done','dismissed','confirmed','superseded')),period TEXT NOT NULL CHECK(period IN ('day','week')),day TEXT NOT NULL,offset TEXT NOT NULL,version INTEGER NOT NULL CHECK(version>=1),created_at TEXT NOT NULL,updated_at TEXT NOT NULL,dedup TEXT NOT NULL CHECK(length(dedup)=64 AND dedup NOT GLOB '*[^0-9a-f]*'),topic TEXT NOT NULL CHECK(length(topic)=64 AND topic NOT GLOB '*[^0-9a-f]*'),cipher TEXT NOT NULL,
        UNIQUE(account_id,chat_id,owner,dedup),FOREIGN KEY(account_id,chat_id) REFERENCES chats(account_id,id) ON DELETE CASCADE
      );
      CREATE TABLE IF NOT EXISTS knowledge_sources(
        item_id TEXT NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,seq INTEGER NOT NULL REFERENCES messages(seq) ON DELETE CASCADE,cited INTEGER NOT NULL CHECK(cited IN (0,1)),PRIMARY KEY(item_id,seq)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS knowledge_receipts_room ON knowledge_receipts(account_id,chat_id);
      CREATE INDEX IF NOT EXISTS knowledge_writers_token ON knowledge_writers(token_id);
      CREATE INDEX IF NOT EXISTS knowledge_items_room ON knowledge_items(account_id,chat_id,row_no);
      CREATE INDEX IF NOT EXISTS knowledge_items_topic ON knowledge_items(account_id,chat_id,topic,status);
      CREATE INDEX IF NOT EXISTS knowledge_sources_message ON knowledge_sources(seq,item_id);
    `);
    const settingsColumns=new Set(db.prepare('PRAGMA table_info(knowledge_settings)').all().map(column=>column.name));
    for(const [name,definition] of [['day_start','INTEGER CHECK(day_start IS NULL OR day_start>=0)'],['week_start','INTEGER CHECK(week_start IS NULL OR week_start>=0)'],['day_cursor','INTEGER NOT NULL DEFAULT 0 CHECK(day_cursor>=0)'],['week_cursor','INTEGER NOT NULL DEFAULT 0 CHECK(week_cursor>=0)']])if(!settingsColumns.has(name))db.exec(`ALTER TABLE knowledge_settings ADD COLUMN ${name} ${definition}`);
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS knowledge_writers_deleted AFTER DELETE ON knowledge_writers BEGIN
        UPDATE knowledge_settings SET revision=revision+1 WHERE account_id=old.account_id AND chat_id=old.chat_id;
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_tokens_changed AFTER UPDATE OF grants,revoked ON tokens
      WHEN old.grants IS NOT new.grants OR old.revoked IS NOT new.revoked BEGIN
        DELETE FROM knowledge_writers WHERE token_id=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_chat_disabled AFTER UPDATE OF enabled ON chats
      WHEN old.enabled IS NOT new.enabled AND new.enabled=0 BEGIN
        DELETE FROM knowledge_writers WHERE account_id=new.account_id AND chat_id=new.id;
        UPDATE knowledge_settings SET auto_day=0,auto_week=0,offset='+08:00',day_start=NULL,week_start=NULL,day_cursor=0,week_cursor=0,revision=revision+1 WHERE account_id=new.account_id AND chat_id=new.id;
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_source_scope_insert BEFORE INSERT ON knowledge_sources
      WHEN NOT EXISTS(
        SELECT 1 FROM knowledge_items i JOIN messages m ON m.seq=new.seq
        WHERE i.id=new.item_id AND i.account_id=m.account_id AND i.chat_id=m.chat_id
      ) BEGIN SELECT RAISE(ABORT,'knowledge_source_scope'); END;
      CREATE TRIGGER IF NOT EXISTS knowledge_source_scope_update BEFORE UPDATE OF item_id,seq ON knowledge_sources
      WHEN NOT EXISTS(
        SELECT 1 FROM knowledge_items i JOIN messages m ON m.seq=new.seq
        WHERE i.id=new.item_id AND i.account_id=m.account_id AND i.chat_id=m.chat_id
      ) BEGIN SELECT RAISE(ABORT,'knowledge_source_scope'); END;
      CREATE TRIGGER IF NOT EXISTS knowledge_message_deleted BEFORE DELETE ON messages
      WHEN EXISTS(SELECT 1 FROM knowledge_sources WHERE seq=old.seq) BEGIN
        DELETE FROM knowledge_items WHERE id IN (SELECT item_id FROM knowledge_sources WHERE seq=old.seq);
        DELETE FROM knowledge_progress WHERE account_id=old.account_id AND chat_id=old.chat_id;
        DELETE FROM knowledge_receipts WHERE account_id=old.account_id AND chat_id=old.chat_id;
        -- 進度失效時同時重設自動處理的掃描位置，保留原啟用日期作下限。
        UPDATE knowledge_settings SET day_cursor=0,week_cursor=0 WHERE account_id=old.account_id AND chat_id=old.chat_id AND (day_cursor<>0 OR week_cursor<>0);
      END;
    `);
    db.exec('COMMIT');
  }catch(error){db.exec('ROLLBACK');throw error;}
}

export function verifyKnowledge(db,vault){
  try{
    const existing=new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name LIKE 'knowledge_%'").all().map(row=>row.name));
    if(existing.size===0)return 0;
    if(existing.size!==TABLES.length||TABLES.some(table=>!existing.has(table)))mismatch();
    for(const table of TABLES)if(db.prepare(`PRAGMA foreign_key_check(${table})`).all().length)mismatch();
    if(db.prepare(`SELECT COUNT(*) AS n FROM knowledge_sources s
      JOIN knowledge_items i ON i.id=s.item_id LEFT JOIN messages m ON m.seq=s.seq
      WHERE m.seq IS NULL OR m.account_id<>i.account_id OR m.chat_id<>i.chat_id`).get().n)mismatch();
    let verified=0;
    const sources=db.prepare('SELECT seq,cited FROM knowledge_sources WHERE item_id=? ORDER BY seq');
    for(const item of db.prepare('SELECT * FROM knowledge_items ORDER BY row_no').iterate()){
      let value;try{value=openItem(vault,item);}catch{mismatch();}
      const linked=sources.all(item.id),cited=linked.filter(source=>source.cited===1).map(source=>Number(source.seq));
      const actual=value?.entry?.sources;
      if(linked.length<1||linked.length>40||!value||typeof value!=='object'||Array.isArray(value)||!value.entry||typeof value.entry!=='object'||Array.isArray(value.entry)||value.entry.kind!==item.kind||!Array.isArray(actual)||!Array.isArray(value.history)||actual.length<1||actual.length>10||actual.some(sequence=>!Number.isSafeInteger(sequence)||sequence<1)||new Set(actual).size!==actual.length||JSON.stringify([...actual].sort((a,b)=>a-b))!==JSON.stringify(cited))mismatch();
      verified++;
    }
    return verified;
  }catch(error){if(error?.code==='knowledge_mismatch')throw error;mismatch();}
}
