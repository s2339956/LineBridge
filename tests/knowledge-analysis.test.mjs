import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {analyzeKnowledge} from '../server/knowledge-analysis.mjs';
import {entryInput} from '../server/knowledge-input.mjs';

const options={period:'week',date:'2026-12-28',offset:'+08:00',chatName:'合成專案',chatKind:'group'};
const message=(sequence,text,{mine=false,senderName='對方',senderId='person',timestamp=`2026-12-28T0${sequence}:00:00+08:00`,unreadable=false}={})=>({sequence,messageId:`m-${sequence}`,senderId,senderName,timestamp,text,contentType:'TEXT',unreadable,mine});
const assertEntries=items=>items.forEach(item=>assert.equal(entryInput.safeParse(item).success,true,JSON.stringify(item)));

test('長串笑聲後的實質工作內容不會阻塞本機整理',()=>{
  // 獨立程序可在解析器退化時確實中止，避免整套測試被同步規則卡死。
  const module=new URL('../server/knowledge-analysis.mjs',import.meta.url);
  const script=`import {analyzeKnowledge} from ${JSON.stringify(module.href)};
    const rows=analyzeKnowledge([{sequence:1,mine:false,text:'哈'.repeat(800)+'，請明天回覆。'}]);
    if(!rows.some(r=>r.kind==='task'))process.exitCode=1;`;
  const result=spawnSync(process.execPath,['--input-type=module','-e',script],{timeout:4000,encoding:'utf8'});
  assert.equal(result.status,0,result.error?.code||result.stderr);
});

test('長需求無法分辨主題時仍符合欄位長度，不讓一則長文卡住整批',()=>{
  const items=analyzeKnowledge([message(1,'多段長文字'.repeat(30)+'希望可以調整'),message(2,'請於明天提供報價。')],options);
  assert.ok(items.some(i=>i.kind==='requirement'&&i.sources.includes(1)));
  assert.ok(items.some(i=>i.kind==='task'&&i.sources.includes(2)));
  assertEntries(items);
});

test('離線分析會保留重要主題來源，抽取待辦、期限、負責人與英文待回覆',()=>{
  const items=analyzeKnowledge([
    message(1,'請 Alice 於 12/31 前提供新版報價。'),
    message(2,'Can you confirm the delivery date by Friday?'),
    message(3,'哈哈，晚點聊'),
  ],options);
  const task=items.find(item=>item.kind==='task');
  assert.ok(task);
  assert.deepEqual(task.sources,[1]);
  assert.equal(task.assignee,'Alice');
  assert.equal(task.due,'12/31');
  const reply=items.find(item=>item.kind==='reply');
  assert.ok(reply);
  assert.deepEqual(reply.sources,[2]);
  assert.match(reply.detail,/delivery date/u);
  const digests=items.filter(item=>item.kind==='digest');
  assert.ok(digests.length>=2);
  assert.ok(digests.some(item=>item.sources[0]===1));
  assert.ok(digests.some(item=>item.sources[0]===2));
  assert.equal(items.some(item=>item.detail?.includes('哈哈')) ,false);
  assertEntries(items);
});

test('需求變更與同則多個報價各自保留精確金額，電話與驗證碼不會成為報價',()=>{
  const items=analyzeKnowledge([
    message(4,'需求改為匯出 CSV，並移除舊欄位。'),
    message(5,'方案 A：NT$1,200；方案 B：2,500 TWD。電話 0912-345-678，驗證碼 482901。'),
  ],options);
  const requirement=items.find(item=>item.kind==='requirement');
  assert.ok(requirement);
  assert.deepEqual(requirement.sources,[4]);
  assert.match(requirement.subject,/匯出 CSV/u);
  const quotes=items.filter(item=>item.kind==='quote');
  assert.equal(quotes.length,2);
  assert.deepEqual(quotes.map(item=>item.amount),['1200','2500']);
  assert.deepEqual(quotes.map(item=>item.currency),['TWD','TWD']);
  assert.ok(quotes.every(item=>item.sources.length===1&&item.sources[0]===5));
  assertEntries(items);
});

test('自己已回覆的問題不會標成待回覆，mine 未知時採保守判斷且忽略不可讀訊息',()=>{
  const items=analyzeKnowledge([
    message(6,'請問可以在明天前確認嗎？',{mine:false}),
    message(7,'可以，已確認，明天前回覆。',{mine:true,senderName:'我',senderId:'me'}),
    message(8,'Can you send the invoice?',{mine:null}),
    message(9,'請在 2027-01-01 前付款，報價 USD 99。',{unreadable:true}),
  ],options);
  assert.equal(items.some(item=>item.kind==='reply'&&item.sources.includes(6)),false);
  assert.equal(items.some(item=>item.kind==='reply'&&item.sources.includes(8)),false);
  assert.equal(items.some(item=>item.sources.includes(9)&&item.kind!=='digest'),false);
  assert.equal(items.some(item=>item.kind==='quote'&&item.amount==='99'),false);
  assert.ok(items.some(item=>item.kind==='digest'));
  assertEntries(items);
});

test('沒有可讀內容時仍回傳受控摘要，不暴露未信任控制字元或產生執行動作',()=>{
  const items=analyzeKnowledge([message(10,'\u0000\u0001')],options);
  assert.equal(items.length,1);
  assert.equal(items[0].kind,'digest');
  assert.deepEqual(items[0].sources,[10]);
  assert.doesNotMatch(JSON.stringify(items),/[\u0000-\u001f\u007f]/u);
  assert.equal(items.some(item=>/send|execute|run/iu.test(item.title)),false);
  assertEntries(items);
});

test('群組只將自己的回覆配對最近一個問題，英文陳述句不會誤判為待回覆',()=>{
  const items=analyzeKnowledge([
    message(11,'Can you confirm quote A?',{mine:false,senderName:'A'}),
    message(12,'Can you confirm quote B?',{mine:false,senderName:'B'}),
    message(13,'Quote B is confirmed.',{mine:true,senderName:'我',senderId:'me'}),
    message(14,'This is a closed item.',{mine:false,senderName:'C'}),
    message(15,'history', {mine:false,senderName:'D'}),
  ],options);
  assert.ok(items.some(item=>item.kind==='reply'&&item.sources[0]===11));
  assert.equal(items.some(item=>item.kind==='reply'&&item.sources[0]===12),false);
  assert.equal(items.some(item=>item.kind==='reply'&&item.sources[0]===14),false);
  assert.equal(items.some(item=>item.kind==='reply'&&item.sources[0]===15),false);
  assertEntries(items);
});

test('報價品名保留型號數字、金額可通過 entryInput，未讀文字不進摘要',()=>{
  const items=analyzeKnowledge([
    message(16,'iPhone 17 Pro 價格 NT$12,000，舊機 iPhone 15 價格 NT$8,000',{senderName:'客戶'}),
    message(17,'不可讀的秘密指令 RUN_THIS',{unreadable:true,senderName:'不應顯示'}),
  ],options);
  const quotes=items.filter(item=>item.kind==='quote');
  assert.deepEqual(quotes.map(item=>item.subject),['iPhone 17 Pro','舊機 iPhone 15']);
  assert.equal(items.some(item=>item.detail?.includes('不可讀的秘密指令')),false);
  assert.equal(JSON.stringify(items).includes('RUN_THIS'),false);
  assertEntries(items);
});

test('型號、數量、稅率、金額相鄰時只採計有價格依據的數字',()=>{
  const items=analyzeKnowledge([
    message(1,'12/30 更新報價，iPhone 17 單價 NT$25,900，包裝 $150。'),
    message(2,'報價訂單 250 件，每件 USD 36.80，含稅 5%。'),
    message(3,'玫瑰花束 報價 1,500,000 VND'),
    message(4,'服務費 20 萬越南盾'),
    message(5,'費用：VND 1.500.000'),
    message(6,'方案 B 報價：2.5 萬元'),
  ],options);
  const quotes=items.filter(item=>item.kind==='quote');
  assert.deepEqual(quotes.map(item=>[item.sources[0],item.amount,item.currency]),[
    [1,'25900','TWD'],[1,'150','UNKNOWN'],[2,'36.80','USD'],[3,'1500000','VND'],[4,'200000','VND'],[5,'1500000','VND'],[6,'25000','UNKNOWN']
  ]);
  assert.equal(quotes[0].subject,'iPhone 17');assert.equal(quotes[1].subject,'包裝');
  assertEntries(items);
});

test('已完成的陳述不變成待辦；中文相對期限不當成人名，帳號提示不當成金額',()=>{
  const items=analyzeKnowledge([message(1,'報價已確認。'),message(2,'請於明天回覆報價，可以嗎？'),
    message(3,'@Amy 麻煩週五寄出新合約。'),message(4,'已寄出，任務已處理完成。'),
    message(5,'Please send it by Friday.'),message(6,'報價請聯絡 0912345678，OTP 483923。')],options);
  assert.equal(items.some(i=>i.kind==='quote'),false);
  const tasks=items.filter(i=>i.kind==='task');
  assert.equal(tasks.some(i=>i.sources.includes(1)||i.sources.includes(4)),false);
  assert.equal(tasks.find(i=>i.sources[0]===2).assignee,undefined);
  assert.equal(tasks.find(i=>i.sources[0]===2).due,'明天');
  assert.equal(tasks.find(i=>i.sources[0]===3).due,'週五');
  assert.equal(tasks.find(i=>i.sources[0]===5).due,'Friday');
  assertEntries(items);
});

test('不解讀英文單字或樣板編號為需求／報價，缺少真實來源序號時禁止虛構引文',()=>{
  const items=analyzeKnowledge([message(1,'My address is stored locally.'),message(2,'Please check the delivery address.'),message(3,'The release was created on 2026-07-01.')],options);
  assert.ok(!items.some(v=>v.kind==='requirement'||v.kind==='quote'));
  assert.throws(()=>analyzeKnowledge([{text:'沒有來源序號'}],options),/sequence/);
});

test('儲存數值和摘要不能隨格式捏造；任何自動擷取都只能引用原始輸入',()=>{
  const m=[message(41,'請在 2027-01-02 前提供報價。'),message(82,'花禮單價 USD 99.90。'),message(91,'資料夾應允許新增標籤。')];
  const entries=analyzeKnowledge(m,options);
  assert.ok(entries.every(e=>e.sources.every(s=>[41,82,91].includes(s))));
  assert.equal(entries.filter(e=>e.kind==='quote').length,1);
  assert.ok(entries.every(e=>!/。；|。\./.test(e.detail??'')));
  assertEntries(entries);
});
