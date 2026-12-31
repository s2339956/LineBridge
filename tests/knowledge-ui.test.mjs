import test from 'node:test';
import assert from 'node:assert/strict';
import {knowledgeEscape,knowledgeItemsMarkup,knowledgeRequestBody,knowledgeTimelineMarkup} from '../public/knowledge.js';

const room={accountId:'account-a',chatId:'room-a'},window={period:'day',date:'2026-12-30',offset:'+08:00'};

test('知識 API body 只在支援的 action 帶入時間窗',()=>{
  assert.deepEqual(knowledgeRequestBody('prepare',room,window),{action:'prepare',...room,...window});
  assert.deepEqual(knowledgeRequestBody('list',room,window,{kind:'quote'}),{action:'list',...room,...window,kind:'quote'});
  assert.deepEqual(knowledgeRequestBody('settings',room,window),{action:'settings',...room});
  assert.deepEqual(knowledgeRequestBody('source',room,window,{id:'item',sequence:3,radius:5}),{action:'source',...room,id:'item',sequence:3,radius:5});
  assert.deepEqual(knowledgeRequestBody('clear',room,window,{revision:'a'.repeat(64),confirmed:true}),{action:'clear',...room,revision:'a'.repeat(64),confirmed:true});
});

test('不可信文字在時間線與項目 HTML 中完整轉義',()=>{
  const hostile='<img src=x onerror=alert(1)> & "quoted"';
  assert.equal(knowledgeEscape(hostile),'&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quoted&quot;');
  const timeline=knowledgeTimelineMarkup([{sequence:1,timestamp:'2026-12-30T00:00:00Z',senderName:hostile,text:hostile}],[],knowledgeEscape);
  assert.doesNotMatch(timeline,/<img/);assert.match(timeline,/&lt;img/);assert.doesNotMatch(timeline,/onerror=alert\(1\)"/);
  const html=knowledgeItemsMarkup([{id:'item-1',kind:'quote',status:'open',version:1,title:hostile,detail:hostile,amount:'1200',currency:'TWD',citations:[{sequence:4,timestamp:'2026-12-30T00:00:00Z'}]}],knowledgeEscape);
  assert.doesNotMatch(html,/<img/);assert.match(html,/報價須人工確認/);assert.match(html,/來源 #4/);
});

test('時間線以中文呈現涵蓋原因並收合長批次待整理訊息',()=>{
  const messages=Array.from({length:9},(_,index)=>({sequence:index+1,timestamp:'2026-12-30T00:00:00Z',senderName:'甲',text:`訊息 ${index+1}`}));
  const html=knowledgeTimelineMarkup(messages,[{state:'unknown',reason:'future',startTime:'2026-12-30T00:00:00Z',endTime:'2026-12-31T00:00:00Z'}],knowledgeEscape);
  assert.match(html,/尚未到達/);assert.match(html,/展開其餘 1 則待整理訊息/);assert.equal((html.match(/knowledge-timeline-row/g) || []).length,9);
});

test('時間線依選取的固定時差跨日，並提示來源文字截短',()=>{
  const html=knowledgeTimelineMarkup([{sequence:1,timestamp:'2026-12-31T00:15:00Z',text:'長文開頭',truncated:true}],
    [{state:'observed',startTime:'2026-12-31T00:00:00Z',endTime:'2026-12-31T00:30:00Z'}],knowledgeEscape,false,'-03:30');
  assert.match(html,/2026-12-30 20:45/);assert.match(html,/20:30–2026-12-30 21:00/);
  assert.match(html,/已截短/);
});

test('來源上下文、人工版本歷程及遮罩狀態可在同房項目中呈現',()=>{
  const item={id:'item-2',kind:'quote',status:'confirmed',version:2,origin:'local',title:'人工確認價格',detail:'僅供人工核對',amount:'95.50',currency:'TWD',citations:[{sequence:8,timestamp:'2026-12-30T00:01:00Z'}],history:[{version:1,status:'open',title:'原始報價',updatedAt:'2026-12-30T00:00:00Z',amount:'110.00',currency:'TWD'}]};
  const context=new Map([['item-2:8',{around:8,results:[{sequence:7,message:{timestamp:'2026-12-30T00:00:00Z',text:'前一則'}},{sequence:8,message:{timestamp:'2026-12-30T00:01:00Z',text:'報價'} }]}]]);
  const html=knowledgeItemsMarkup([item],knowledgeEscape,context,new Set());
  assert.match(html,/人工確認價格/);assert.match(html,/版本歷程（1）/);assert.match(html,/class="anchor"/);assert.match(html,/aria-expanded="true"/);
});

test('知識整理提示只提供受限查詢的必要欄位，不含對話、客戶或憑證',async()=>{
  const {knowledgePrompt}=await import('../public/knowledge.js');
  const prompt=knowledgePrompt({...room,name:'不要複製此客戶名',token:'synthetic-private-secret',messages:['不要複製原訊息']},window);
  for(const key of ['account-a','room-a','2026-12-30','+08:00','prepare','batchId','through','sources','line_save_knowledge','明確','不可信任'])assert.ok(prompt.includes(key),key);
  assert.doesNotMatch(prompt,/不要複製|synthetic-private-secret|line_send_message/);
});

test('知識項目可跨日期查找同一品項或客戶，並顯示先前的內容與修改紀錄',()=>{
  const item={id:'q1',kind:'quote',title:'單價',subject:'花束',customer:'客戶',currency:'TWD',amount:'990',status:'confirmed',version:2,
    citations:[{sequence:19,senderName:'授權聯絡人'}],history:[{version:1,status:'open',title:'初稿',detail:'早期說明',amount:'860',currency:'TWD'}]};
  const html=knowledgeItemsMarkup([item]);
  for(const piece of ['同品項報價','同客戶','早期說明','授權聯絡人'])assert.ok(html.includes(piece),piece);
});

test('只有載入自己的時間範圍才帶入日週，查任意區間時不混用日週設定',()=>{
  assert.deepEqual(knowledgeRequestBody('coverage',room,window,{startTime:'2026-10-01T00:00:00Z',endTime:'2026-11-01T00:00:00Z'}),{action:'coverage',...room,startTime:'2026-10-01T00:00:00Z',endTime:'2026-11-01T00:00:00Z'});
});

test('管理介面以臺灣用語解釋版本衝突、寫入授權與稽核紀錄，不回顯原錯誤',async()=>{
  const {label,errorText}=await import('../public/locale.js');
  for(const code of ['knowledge_denied','knowledge_changed','knowledge_not_found']){
    assert.match(errorText(code,'private input'),/聊天室|重新載入|授權|來源/);
    assert.doesNotMatch(errorText(code,'private input'),/private input/);
  }
  assert.match(label('knowledge.clear'),/清除/);assert.match(label('knowledge.commit'),/草稿/);
});

test('知識庫可區分已確認閒置、恢復同步與仍然未知的區段',()=>{
  const states=['confirmed_idle','recovered','unknown'].map(state=>({state,reason:state==='unknown'?'receiver_stale':'talk_'+state,startTime:'2026-12-30T00:00:00Z',endTime:'2026-12-30T00:01:20Z'}));
  const html=knowledgeTimelineMarkup([],states);
  for(const text of ['已確認閒置','已恢復同步','長時間未確認收訊'])assert.ok(html.includes(text));
});
