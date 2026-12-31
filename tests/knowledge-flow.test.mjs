import test from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {Hub,adminActor} from '../server/hub.mjs';
import {verifyKnowledge} from '../server/knowledge-store.mjs';

const day={period:'day',date:'2026-12-31',offset:'+08:00'};

async function fixture(t,{persistent=false}={}){
  const directory=persistent?await mkdtemp(join(tmpdir(),'linebridge-knowledge-flow-')):null;
  const path=directory?join(directory,'bridge.sqlite'):':memory:',key=randomBytes(32);
  const state={store:new Store(path),vault:new Vault(key,'synthetic'),hub:null};
  state.hub=new Hub(state.store,state.vault);
  const close=async()=>{
    const {hub,store}=state;
    state.hub=null;state.store=null;
    if(hub)await hub.drain();
    if(store)store.close();
  };
  t.after(async()=>{await close();if(directory)await rm(directory,{recursive:true,force:true});});
  const addAccount=async(label,chatIds)=>{
    const account=await state.hub.addAccount({label,kind:'demo'});
    for(const chatId of chatIds){
      state.hub.addChat(account.id,{id:chatId,name:chatId,kind:'group'});
      state.hub.designate(account.id,chatId,true);
    }
    await state.hub.monitor(account.id,true);
    return account.id;
  };
  const writer=(rooms)=>{
    const issued=state.hub.createToken({name:'knowledge-flow-writer',grants:rooms.map(({accountId,chatIds})=>({accountId,read:true,send:false,chatIds}))});
    const actor=state.hub.authenticate(issued.token);
    const configure=({accountId,chatId})=>{
      const current=state.hub.knowledge(adminActor,{action:'settings',accountId,chatId});
      return state.hub.knowledge(adminActor,{action:'configure',accountId,chatId,autoDay:false,autoWeek:false,offset:'+08:00',writerIds:[issued.id],revision:current.revision,confirmed:true});
    };
    return {issued,actor,configure};
  };
  return {state,path,key,addAccount,writer,close};
}

function commit(hub,actor,room,window,batch,title){
  return hub.knowledge(actor,{action:'commit',...room,...window,batchId:batch.batchId,through:batch.through,
    items:[{kind:'digest',title,sources:[batch.messages[0].sequence]}]});
}

test('跨批次超過 40 筆可重播且重開 SQLite 後進度、來源與帳號聊天室範圍完整',async t=>{
  const f=await fixture(t,{persistent:true}),roomA={accountId:await f.addAccount('帳號甲',['flow-room','noise-room']),chatId:'flow-room'},
    roomB={accountId:await f.addAccount('帳號乙',['other-room']),chatId:'other-room'};
  const writer=f.writer([{accountId:roomA.accountId,chatIds:['flow-room','noise-room']},{accountId:roomB.accountId,chatIds:['other-room']}]);
  writer.configure(roomA);writer.configure(roomB);
  const flowSequences=[],capture=(room,id,timestamp,text)=>f.state.hub.capture(room.accountId,room.chatId,{id,senderId:'peer',senderName:'來源者',timestamp,text,contentType:'NONE'});
  // 其他聊天室穿插寫入，讓目標聊天室的封存序號刻意不連續。
  for(let i=0;i<83;i++){
    flowSequences.push(capture(roomA,`flow-${i}`,new Date(Date.parse('2026-12-31T00:00:00Z')+i*1000).toISOString(),`第 ${i} 筆主要訊息`));
    if(i%2===0)capture({accountId:roomA.accountId,chatId:'noise-room'},`noise-${i}`,'2026-12-31T00:00:00Z','其他聊天室訊息');
  }
  const otherSequence=capture(roomB,'other-1','2026-12-31T00:00:00Z','另一個帳號的訊息');
  const prepared=()=>f.state.hub.knowledge(writer.actor,{action:'prepare',...roomA,...day});
  const first=prepared();
  assert.deepEqual(first.messages.map(message=>message.sequence),flowSequences.slice(0,40));
  assert.equal(first.processed,40);assert.equal(first.hasMore,true);
  const firstSave=commit(f.state.hub,writer.actor,roomA,day,first,'跨批次摘要一');
  assert.equal(firstSave.saved,1);assert.equal(commit(f.state.hub,writer.actor,roomA,day,first,'跨批次摘要一').replayed,true);
  const second=prepared();assert.equal(second.cursor,first.through);assert.deepEqual(second.messages.map(message=>message.sequence),flowSequences.slice(40,80));
  const secondSave=commit(f.state.hub,writer.actor,roomA,day,second,'跨批次摘要二');
  assert.equal(secondSave.saved,1);assert.equal(commit(f.state.hub,writer.actor,roomA,day,second,'跨批次摘要二').replayed,true);
  const third=prepared();assert.deepEqual(third.messages.map(message=>message.sequence),flowSequences.slice(80));assert.equal(third.hasMore,false);
  const thirdSave=commit(f.state.hub,writer.actor,roomA,day,third,'跨批次摘要三');
  assert.equal(thirdSave.saved,1);assert.equal(commit(f.state.hub,writer.actor,roomA,day,third,'跨批次摘要三').replayed,true);
  const finished=prepared();assert.equal(finished.processed,0);assert.equal(finished.cursor,third.through);
  const otherBatch=f.state.hub.knowledge(writer.actor,{action:'prepare',...roomB,...day});
  assert.deepEqual(otherBatch.messages.map(message=>message.sequence),[otherSequence]);
  assert.equal(commit(f.state.hub,writer.actor,roomB,day,otherBatch,'另一帳號摘要').saved,1);
  const listA=f.state.hub.knowledge(adminActor,{action:'list',...roomA}).items,listB=f.state.hub.knowledge(adminActor,{action:'list',...roomB}).items;
  assert.deepEqual(listA.map(item=>item.title).sort(),['跨批次摘要一','跨批次摘要三','跨批次摘要二'].sort());
  assert.deepEqual(listB.map(item=>item.title),['另一帳號摘要']);
  assert.equal(f.state.hub.knowledge(adminActor,{action:'list',accountId:roomA.accountId,chatId:'noise-room'}).items.length,0);
  assert.deepEqual(f.state.store.db.prepare(`SELECT COUNT(*) AS n FROM knowledge_sources s JOIN knowledge_items i ON i.id=s.item_id
    WHERE i.account_id=? AND i.chat_id=? GROUP BY i.id ORDER BY i.row_no`).all(roomA.accountId,roomA.chatId).map(row=>row.n),[40,40,3]);
  assert.equal(f.state.store.db.prepare('SELECT cursor FROM knowledge_progress WHERE account_id=? AND chat_id=? AND owner=? AND period=? AND day=? AND offset=?')
    .get(roomA.accountId,roomA.chatId,writer.actor.id,day.period,day.date,day.offset).cursor,third.through);

  // 關閉並以同一把 Vault 金鑰重新開啟，確認不是只在程序記憶體中看似可續跑。
  await f.close();
  f.state.store=new Store(f.path);f.state.vault=new Vault(f.key,'synthetic');f.state.hub=new Hub(f.state.store,f.state.vault);
  const reopenedActor=f.state.hub.authenticate(writer.issued.token),reopened=f.state.hub.knowledge(reopenedActor,{action:'prepare',...roomA,...day});
  assert.equal(reopened.processed,0);assert.equal(reopened.cursor,third.through);
  assert.deepEqual(f.state.hub.knowledge(adminActor,{action:'list',...roomB}).items.map(item=>item.title),['另一帳號摘要']);
  assert.equal(verifyKnowledge(f.state.store.db,f.state.vault),4);
});

test('日報、週報與不同固定時差依訊息時間窗分批讀取且不互相污染游標',async t=>{
  const f=await fixture(t),accountId=await f.addAccount('曆法測試',['calendar-room']),room={accountId,chatId:'calendar-room'},writer=f.writer([{accountId,chatIds:['calendar-room']}]);writer.configure(room);
  const capture=(id,timestamp)=>f.state.hub.capture(accountId,room.chatId,{id,senderId:'peer',text:id,timestamp,contentType:'NONE'});
  const pre=capture('before-plus08','2026-12-30T15:59:59Z');
  const minusStart=capture('minus03-start','2026-12-30T03:00:00Z');
  const plusStart=capture('plus08-start','2026-12-30T16:00:00Z');
  const minusEnd=capture('minus03-end','2026-12-31T02:59:59Z');
  const plusEnd=capture('plus08-end','2026-12-31T15:59:59Z');
  const next=capture('next-plus08','2026-12-31T16:00:00Z');
  const plus08=f.state.hub.knowledge(writer.actor,{action:'prepare',...room,...day});
  assert.deepEqual(plus08.messages.map(message=>message.sequence),[plusStart,minusEnd,plusEnd]);
  assert.equal(commit(f.state.hub,writer.actor,room,day,plus08,'固定時差日報').saved,1);
  const minus03=f.state.hub.knowledge(writer.actor,{action:'prepare',...room,period:'day',date:'2026-12-30',offset:'-03:00'});
  assert.deepEqual(minus03.messages.map(message=>message.sequence),[pre,minusStart,plusStart,minusEnd]);
  const nextDay=f.state.hub.knowledge(writer.actor,{action:'prepare',...room,period:'day',date:'2027-01-01',offset:'+08:00'});
  assert.deepEqual(nextDay.messages.map(message=>message.sequence),[next]);
  const week=f.state.hub.knowledge(writer.actor,{action:'prepare',...room,period:'week',date:'2027-01-03',offset:'+08:00'});
  assert.deepEqual(week.messages.map(message=>message.sequence),[pre,minusStart,plusStart,minusEnd,plusEnd,next]);
  assert.equal(commit(f.state.hub,writer.actor,room,{period:'week',date:'2027-01-03',offset:'+08:00'},week,'跨年週報').saved,1);
  assert.equal(f.state.hub.knowledge(writer.actor,{action:'prepare',...room,...day}).processed,0);
  const dayItems=f.state.hub.knowledge(adminActor,{action:'list',...room,...day}).items;
  const weekItems=f.state.hub.knowledge(adminActor,{action:'list',...room,period:'week',date:'2027-01-03',offset:'+08:00'}).items;
  assert.deepEqual(dayItems.map(item=>[item.period,item.date,item.offset]),[['day','2026-12-31','+08:00']]);
  assert.deepEqual(weekItems.map(item=>[item.period,item.date,item.offset]),[['week','2026-12-28','+08:00']]);
});

test('時間型 retention 會刪除同房衍生草稿，跨房 clear 不會刪除其他聊天室資料',async t=>{
  const f=await fixture(t),accountId=await f.addAccount('清理測試',['room-a','room-b']),roomA={accountId,chatId:'room-a'},roomB={accountId,chatId:'room-b'},writer=f.writer([{accountId,chatIds:['room-a','room-b']}]);
  writer.configure(roomA);writer.configure(roomB);
  const capture=(room,id)=>f.state.hub.capture(accountId,room.chatId,{id,senderId:'peer',text:id,timestamp:'2026-12-31T00:00:00Z',contentType:'NONE'});
  const oldSequence=capture(roomA,'retention-source'),keptSequence=capture(roomB,'kept-source'),save=(room,batch,title)=>commit(f.state.hub,writer.actor,room,day,batch,title);
  const oldBatch=f.state.hub.knowledge(writer.actor,{action:'prepare',...roomA,...day}),keptBatch=f.state.hub.knowledge(writer.actor,{action:'prepare',...roomB,...day});
  assert.equal(save(roomA,oldBatch,'即將過期草稿').saved,1);assert.equal(save(roomB,keptBatch,'其他聊天室草稿').saved,1);
  // 只回溯封存時間，保留訊息時間窗；這樣可驗證 retention 觸發的來源刪除會連帶移除衍生資料。
  f.state.store.db.prepare('UPDATE messages SET at=? WHERE seq=?').run(new Date(Date.now()-31*86400000).toISOString(),oldSequence);
  const preview=f.state.hub.retentionPreview(accountId,30);assert.equal(preview.messages,1);
  const {currentDays,before,messages,sequence}=preview;
  const cleaned=await f.state.hub.setRetention(accountId,{retentionDays:30,confirmed:true,preview:{currentDays,before,messages,sequence}});assert.equal(cleaned.deleted,1);assert.equal(cleaned.complete,true);
  assert.equal(f.state.hub.knowledge(adminActor,{action:'list',...roomA}).items.length,0);
  assert.equal(f.state.hub.knowledge(adminActor,{action:'list',...roomB}).items.length,1);
  for(const table of ['knowledge_sources','knowledge_progress','knowledge_receipts']){
    const scoped=table==='knowledge_sources'
      ? `SELECT COUNT(*) AS n FROM knowledge_sources s JOIN knowledge_items i ON i.id=s.item_id WHERE i.account_id=? AND i.chat_id=?`
      : `SELECT COUNT(*) AS n FROM ${table} WHERE account_id=? AND chat_id=?`;
    assert.equal(f.state.store.db.prepare(scoped).get(accountId,'room-a').n,0,table);
    assert.equal(f.state.store.db.prepare(scoped).get(accountId,'room-b').n,1,table);
  }
  const newSequence=capture(roomA,'clear-source'),newBatch=f.state.hub.knowledge(writer.actor,{action:'prepare',...roomA,...day});
  assert.deepEqual(newBatch.messages.map(message=>message.sequence),[newSequence]);assert.equal(save(roomA,newBatch,'只清除本房草稿').saved,1);
  const countsBefore=f.state.store.archived(accountId,'room-a'),previewClear=f.state.hub.knowledge(adminActor,{action:'clearPreview',...roomA});
  const cleared=f.state.hub.knowledge(adminActor,{action:'clear',...roomA,revision:previewClear.revision,confirmed:true});
  assert.equal(cleared.deleted,1);assert.deepEqual(f.state.store.archived(accountId,'room-a'),countsBefore);
  assert.equal(f.state.hub.knowledge(adminActor,{action:'list',...roomA}).items.length,0);
  assert.equal(f.state.hub.knowledge(adminActor,{action:'list',...roomB}).items.length,1);
});

test('候選超過 200 筆時首頁可為空並以 nextBefore 續查完整命中項目',async t=>{
  const f=await fixture(t),accountId=await f.addAccount('候選分頁',['candidate-room']),room={accountId,chatId:'candidate-room'},writer=f.writer([{accountId,chatIds:['candidate-room']}]);writer.configure(room);
  for(let i=0;i<340;i++)f.state.hub.capture(accountId,room.chatId,{id:`candidate-source-${i}`,senderId:'peer',text:`候選來源 ${i}`,timestamp:'2026-12-31T00:00:00Z',contentType:'NONE'});
  let saved=0;
  for(let batchNo=0;batchNo<9;batchNo++){
    const batch=f.state.hub.knowledge(writer.actor,{action:'prepare',...room,...day});
    const items=batch.messages.slice(0,batchNo===8?20:25).map((message,index)=>({kind:'digest',title:batchNo===0&&index<20?`續查命中-${String(index).padStart(2,'0')}`:`一般候選-${batchNo}-${String(index).padStart(2,'0')}`,sources:[message.sequence]}));
    const result=f.state.hub.knowledge(writer.actor,{action:'commit',...room,...day,batchId:batch.batchId,through:batch.through,items});
    saved+=result.saved;assert.equal(result.saved,items.length);assert.equal(batch.messages.length,batchNo===8?20:40);
  }
  assert.equal(saved,220);
  // 只有最舊的 20 筆命中，首輪掃描最新 200 筆時應回傳空頁但保留續查錨點。
  const blank=f.state.hub.knowledge(adminActor,{action:'list',...room,query:'續查命中',limit:50});
  assert.deepEqual(blank.items,[]);assert.equal(blank.scanned,200);assert.equal(blank.hasMore,true);assert.ok(Number.isInteger(blank.nextBefore));
  const continued=f.state.hub.knowledge(adminActor,{action:'list',...room,query:'續查命中',limit:50,before:blank.nextBefore});
  assert.equal(continued.items.length,20);assert.equal(continued.scanned,20);assert.equal(continued.hasMore,false);assert.equal(continued.nextBefore,null);
  assert.deepEqual(continued.items.map(item=>item.title).sort(),Array.from({length:20},(_,i)=>`續查命中-${String(i).padStart(2,'0')}`).sort());
});
