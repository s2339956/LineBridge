import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {monitorStatus} from '../server/inbox.mjs';

async function fixture(t){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  const {id}=await hub.addAccount({label:'A',kind:'demo'});for(const chat of ['demo-group','demo-openchat'])hub.designate(id,chat,true);await hub.monitor(id,true);
  return {store,hub,id};
}
const lost=(id,text='')=>({id,senderId:'p',text,timestamp:new Date().toISOString(),unavailableReason:'E2EE decryption failed; this message was not exposed.'});

test('decryption-failure placeholders are counted once, per scope, and only when really inserted',async t=>{
  const {store,hub,id}=await fixture(t);
  hub.capture(id,'demo-group',lost('u1'));hub.capture(id,'demo-group',lost('u1'));hub.capture(id,'demo-openchat',lost('u2'));
  hub.capture(id,'demo-group',{id:'ok',senderId:'p',text:'E2EE decryption failed; this message was not exposed.'});
  hub.capture(id,'demo-group',{id:'card',senderId:'p',text:'',card:{unavailableReason:'x'}});
  hub.capture(id,'demo-group',{id:'imitate',senderId:'p',text:'unavailableReason',unavailableReason:undefined});
  const m=monitorStatus(store,id);assert.equal(m.unreadableMessages,2);assert.equal(m.storedMessages,5);
  assert.deepEqual(store.db.prepare('SELECT unreadable FROM messages ORDER BY seq').all().map(row=>row.unreadable),[1,1,0,0,0]);
  assert.equal(monitorStatus(store,id,{},'connected',['demo-group']).unreadableMessages,1);
  assert.equal(monitorStatus(store,id,{},'connected',[]).unreadableMessages,0);
  assert.throws(()=>hub.capture(id,'demo-group',{...lost('big'),text:'x'.repeat(100001)}));
  store.db.exec("CREATE TRIGGER fail_index BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'synthetic'); END");
  assert.throws(()=>hub.capture(id,'demo-group',lost('rolled-back')));store.db.exec('DROP TRIGGER fail_index');
  assert.equal(monitorStatus(store,id).unreadableMessages,2);
});

test('the count is withheld with the other archive counts and dropped with the account',async t=>{
  const {store,hub,id}=await fixture(t);
  hub.capture(id,'demo-group',lost('u1'));
  assert.equal(hub.accounts(adminActor)[0].monitor.unreadableMessages,1);
  const sender=hub.authenticate(hub.createToken({name:'s',grants:[{accountId:id,read:false,send:true,chatIds:['demo-group']}]}).token);
  assert.equal(hub.accounts(sender)[0].monitor.unreadableMessages,undefined);
  hub.remove(id);assert.equal(store.db.prepare("SELECT COUNT(*) n FROM settings WHERE key LIKE 'unreadable:%'").get().n,0);
});

test('legacy unreadable settings are ignored after nullable rows are backfilled on startup',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'linebridge-unreadable-')),path=join(directory,'bridge.sqlite');
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const store=new Store(path),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Legacy','demo','IOSIPAD');
  store.putChat(account.id,{id:'demo-group',name:'Group',kind:'group'});store.designate(account.id,'demo-group',true);store.setSetting(`monitor:${account.id}`,true);
  const event='legacy-event',lostMessage=lost('legacy-lost'),okMessage={id:'legacy-ok',senderId:'p',text:'ok',timestamp:new Date().toISOString()};
  store.db.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?)').run(event,account.id,'demo-group',lostMessage.id,vault.seal(lostMessage,`message:${event}`),new Date().toISOString());
  const okEvent='legacy-ok-event';store.db.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?)').run(okEvent,account.id,'demo-group',okMessage.id,vault.seal(okMessage,`message:${okEvent}`),new Date().toISOString());
  store.setSetting(`unreadable:${account.id}:demo-group`,99);store.close();
  const reopened=new Store(path),hub=new Hub(reopened,vault);t.after(()=>{hub.close();reopened.close();});
  assert.deepEqual(reopened.db.prepare('SELECT unreadable FROM messages ORDER BY seq').all().map(row=>row.unreadable),[1,0]);
  assert.equal(monitorStatus(reopened,account.id).unreadableMessages,1);
  assert.equal(reopened.setting(`unreadable:${account.id}:demo-group`,null),null);
});

test('opening an old schema adds nullable unreadable before startup correction',async t=>{
  const directory=mkdtempSync(join(tmpdir(),'linebridge-unreadable-migration-')),path=join(directory,'bridge.sqlite'),vault=new Vault(randomBytes(32),'synthetic'),accountId='legacy-account',eventId='legacy-event';
  t.after(()=>rmSync(directory,{recursive:true,force:true}));
  const old=new DatabaseSync(path);
  old.exec(`CREATE TABLE accounts(id TEXT PRIMARY KEY,label TEXT NOT NULL,kind TEXT NOT NULL,device TEXT NOT NULL,connected INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE chats(account_id TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,kind TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(account_id,id));
    CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    CREATE TABLE messages(seq INTEGER PRIMARY KEY AUTOINCREMENT,event_id TEXT NOT NULL UNIQUE,account_id TEXT NOT NULL,chat_id TEXT NOT NULL,message_id TEXT NOT NULL,cipher TEXT NOT NULL,at TEXT NOT NULL,UNIQUE(account_id,chat_id,message_id));`);
  old.prepare('INSERT INTO accounts(id,label,kind,device,connected,created_at) VALUES(?,?,?,?,?,?)').run(accountId,'Legacy','demo','IOSIPAD',0,new Date().toISOString());
  old.prepare('INSERT INTO chats(account_id,id,name,kind,enabled) VALUES(?,?,?,?,?)').run(accountId,'demo-group','Group','group',1);
  const message=lost('old-schema');old.prepare('INSERT INTO messages(event_id,account_id,chat_id,message_id,cipher,at) VALUES(?,?,?,?,?,?)').run(eventId,accountId,'demo-group',message.id,vault.seal(message,`message:${eventId}`),new Date().toISOString());
  old.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(`monitor:${accountId}`,'true');old.close();
  const store=new Store(path);assert.ok(store.db.prepare('PRAGMA table_info(messages)').all().some(column=>column.name==='unreadable'));const hub=new Hub(store,vault);t.after(()=>{hub.close();store.close();});
  assert.equal(store.db.prepare('SELECT unreadable FROM messages').get().unreadable,1);assert.equal(monitorStatus(store,accountId).unreadableMessages,1);
});

test('unreadable count uses the partial index instead of scanning readable archive rows',async t=>{
  const {store,hub,id}=await fixture(t);
  for(let i=0;i<100;i++)hub.capture(id,'demo-group',{id:`ok-${i}`,senderId:'p',text:'ok',timestamp:new Date().toISOString()});
  hub.capture(id,'demo-group',lost('bad'));
  const details=store.db.prepare('EXPLAIN QUERY PLAN SELECT COUNT(*) FROM messages WHERE account_id=? AND unreadable=1').all(id).map(row=>row.detail).join('\n');
  assert.match(details,/messages_unreadable/);
});
