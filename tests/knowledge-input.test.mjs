import test from 'node:test';
import assert from 'node:assert/strict';
import {adminInput,queryInput,commitInput,knowledgeWindow} from '../server/knowledge-input.mjs';
import {openapi} from '../server/openapi.mjs';

const room={accountId:'sandbox',chatId:'room'},window={period:'day',date:'2026-12-31',offset:'+08:00'};
const prepare={action:'prepare',...room,...window},digest={kind:'digest',title:'會議決議',sources:[1,3]};
const commit={...prepare,action:'commit',items:[digest],through:3,batchId:'a'.repeat(64)};
test('知識 API 公開結構正確區分輸入預設值、必要引文與報價限制',()=>{
  const {KnowledgeQuery,KnowledgeCommit}=openapi.components.schemas;
  const action=name=>KnowledgeQuery.oneOf.find(rule=>rule.properties.action.const===name);
  assert.ok(!action('prepare').required.includes('offset'));
  assert.ok(!action('source').required.includes('radius'));
  assert.ok(!KnowledgeCommit.required.includes('offset'));
  assert.deepEqual(action('list').dependentRequired,{period:['date'],date:['period'],offset:['date','period'],queryField:['query']});
  const items=KnowledgeCommit.properties.items;
  assert.equal(items.contains.properties.kind.const,'digest');
  assert.equal(items.items.properties.sources.uniqueItems,true);
  assert.equal(items.items.if.properties.kind.const,'quote');
  assert.deepEqual(items.items.then.required,['subject','amount','currency']);
});
test('日週邊界由明確時差決定，週一開始，跨年及閏日可正確計算',()=>{
  const day=knowledgeWindow(window);
  assert.equal(day.startTime,'2026-12-30T16:00:00.000Z');assert.equal(day.endTime,'2026-12-31T16:00:00.000Z');
  const week=knowledgeWindow({...window,period:'week',date:'2027-01-03'});
  assert.equal(week.date,'2026-12-28');assert.equal(week.startTime,'2026-12-27T16:00:00.000Z');assert.equal(week.endTime,'2027-01-03T16:00:00.000Z');
  assert.equal(knowledgeWindow({...window,offset:'-03:30',date:'2024-02-29'}).endTime,'2024-03-01T03:30:00.000Z');
  for(const bad of [{date:'2026-02-29'},{offset:'+14:01'},{offset:'-00:00'},{offset:'Asia/Taipei'},{period:'month'},{date:'2026-1-1'}])assert.equal(queryInput.safeParse({...prepare,...bad}).success,false);
});

test('讀取、寫入與管理動作互斥，所有動作限定明確帳號及房間',()=>{
  const configure={action:'configure',...room,autoDay:false,autoWeek:true,offset:'+08:00',writerIds:[],confirmed:true,revision:0};
  for(const v of [prepare,commit,configure,{...room,action:'list'},{...room,action:'settings'}]){
    assert.equal(adminInput.safeParse(v).success,true);
    assert.equal(queryInput.safeParse(v).success,['prepare','list'].includes(v.action));
    assert.equal(commitInput.safeParse(v).success,v.action==='commit');
    for(const extra of [{accountId:''},{chatId:'  '},{chatId:'\n'},{admin:true},{newField:'never'}])assert.equal(adminInput.safeParse({...v,...extra}).success,false);
  }
  for(const extra of [{revision:undefined},{revision:-1},{confirmed:false},{writerIds:['foo','foo']},{writerIds:['   ']}])assert.equal(adminInput.safeParse({...configure,...extra}).success,false);
  for(const extra of [{before:0},{limit:51},{period:'day'},{date:window.date},{query:'    '},{status:'paid'}])assert.equal(queryInput.safeParse({action:'list',...room,...extra}).success,false);
});

test('拒絕無來源、未核對的狀態、含糊價格與跳過摘要的批次',()=>{
  for(const extra of [{items:[]},{items:[{...digest,kind:'task'}]},{through:0},{batchId:'abc'},{items:Array(26).fill(digest)}])assert.equal(commitInput.safeParse({...commit,...extra}).success,false);
  for(const extra of [{title:' '},{title:'x'.repeat(181)},{sources:[]},{sources:[1,1]},{sources:[0]},{sources:[Number.MAX_SAFE_INTEGER+1]},{status:'confirmed'},{kind:'quote',amount:'1e5'},{kind:'quote',amount:'100.11',currency:'USD'}]){
    assert.equal(commitInput.safeParse({...commit,items:[digest,{...digest,...extra}]}).success,false);
  }
  const quote={kind:'quote',sources:[1],title:'單價',subject:'範例',amount:'7200.0010',currency:'TWD'};
  assert.equal(commitInput.parse({...commit,items:[digest,quote]}).items[1].amount,'7200.0010');
  for(const fields of [{amount:'1.12345'},{amount:'123,123'},{amount:123},{currency:'usd'}])assert.equal(commitInput.safeParse({...commit,items:[digest,{...quote,...fields}]}).success,false);
});
