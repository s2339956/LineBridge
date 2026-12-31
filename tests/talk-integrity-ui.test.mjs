import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createIntegrity} from '../public/talk-integrity.js';

const at='2026-01-01T16:00:00Z';
const inspect={action:'inspect',partial:true,limit:100,upstreamTotal:9,uniqueUpstream:8,localTotal:7,
  matched:6,missing:2,localOnly:1,duplicates:1,localDuplicates:0,beforeStart:6,deleted:1,expired:0,
  invalidTime:0,eligibleBackfill:1,blockedBackfill:1,from:at,to:at,checkedAt:at,
  latency:{count:6,minMs:20,medianMs:50,p95Ms:104000,maxMs:104000,negative:0,over5s:2,over30s:2,over75s:2}};
const row={at,frequency:'daily',status:'ok',checked:8,matched:6,missing:2,localOnly:1,duplicates:1,
  eligibleBackfill:1,gaps:3,stale:2,retries:4,latency:{count:6,medianMs:50,maxMs:104000,over30s:2}};
const list={frequency:'off',revision:0,nextAt:null,reports:[row,{...row,frequency:'weekly',status:'interrupted'}]};
function fixture(respond=body=>body.action==='inspect'?inspect:list){
  // 僅模擬換頁重建節點與事件，請求、確認及過期回應皆走實際元件。
  const requests=[],errors=[],nodes=new Map();
  const root={set innerHTML(value){
    this.html=value;nodes.clear();
    for(const [tag,id] of value.matchAll(/<[^>]* id="([^"]+)"[^>]*>/g)){
      nodes.set('#'+id,{disabled:tag.includes(' disabled'),innerHTML:'',textContent:'',checked:false,addEventListener(type,fn){this[type]=fn;}});
    }
  },get innerHTML(){return this.html;},querySelector:key=>nodes.get(key)};
  const api=async(path,{method,body})=>{
    const input=JSON.parse(body);requests.push([path,method,input]);return respond(input);
  };
  const action=async job=>{try{return await job();}catch(error){errors.push(error.message);}};
  const escape=value=>String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const ui=createIntegrity({root,api,action,escape}),el=name=>root.querySelector('#talk-'+name);
  const consent=name=>{el(name+'-consent').checked=true;el(name+'-consent').change();};
  const choose=value=>{el('report-frequency').value=value;el('report-frequency').change();};
  return {root,requests,errors,el,ui,consent,choose};
}

test('未選房間隱藏。選房只載入本機日週報，單次歷史比對須另行勾選，雙擊不重送',async()=>{
  const {ui,requests,root,el,consent}=fixture();
  await ui.select('acc','');assert.equal(root.hidden,true);assert.equal(requests.length,0);
  await ui.select('acc#1','a/b');assert.equal(root.hidden,false);
  assert.deepEqual(requests,[['/accounts/acc%231/chats/a%2Fb/talk-reports','POST',{action:'list'}]]);
  assert.match(root.innerHTML,/監控前/);assert.match(root.innerHTML,/補存/);assert.match(root.innerHTML,/UTC\+8/);
  assert.match(root.innerHTML,/<details[^>]+talk-inspect-panel/);assert.match(root.innerHTML,/<details[^>]+talk-reports-panel/);
  const reports=el('report-list').innerHTML;
  for(const label of ['日報','週報','中斷','可能漏收 3','狀態未確認 2','重試 4','104,000'])assert.ok(reports.includes(label),label);
  assert.equal(el('inspect').disabled,true);await el('inspect').click();assert.equal(requests.length,1);
  consent('inspect');assert.equal(el('inspect').disabled,false);
  await Promise.all([el('inspect').click(),el('inspect').click()]);
  assert.deepEqual(requests.slice(1),[['/accounts/acc%231/chats/a%2Fb/talk-reconcile','POST',{action:'inspect',limit:100,confirmed:true}]]);
  assert.equal(el('inspect-consent').checked,false);assert.equal(el('inspect').disabled,true);
  const result=el('inspect-result').innerHTML;
  for(const label of ['相符 6','監控前 6','缺件 2','僅本機 1','可進一步預覽 1','超過 75 秒 2','104,000','邊界'])assert.ok(result.includes(label),label);
  assert.doesNotMatch(result,/確認補存|<button/);
});

test('排程同意只適用所選頻率，儲存一次須帶本機版本，關閉不要求授權讀取歷史',async()=>{
  const {ui,requests,el,consent,choose}=fixture(b=>b.action==='configure'?{...list,frequency:b.frequency,nextAt:at,revision:b.revision+1}:list);
  await ui.select('acc','a');choose('daily');consent('inspect');
  await el('report-save').click();assert.equal(requests.length,1);
  consent('report');choose('weekly');assert.equal(el('report-consent').checked,false);
  await el('report-save').click();assert.equal(requests.length,1);
  consent('report');await Promise.all([el('report-save').click(),el('report-save').click()]);
  assert.match(el('report-state').textContent,/週報/);assert.match(el('report-state').textContent,/下次/);
  assert.equal(el('report-consent').checked,false);
  choose('off');assert.equal(el('report-save').disabled,false);await el('report-save').click();
  assert.deepEqual(requests.slice(1).map(r=>r[2]),[
    {action:'configure',frequency:'weekly',revision:0,confirmed:true},{action:'configure',frequency:'off',revision:1,confirmed:true}
  ]);
});

test('切房再切回、換帳號或停用後，舊回應及舊按鈕均失效',async()=>{
  for(const task of ['list','configure','inspect']){
    const wait=Promise.withResolvers();
    let first=true;
    const {ui,root,el,consent,choose,requests}=fixture(body=>{
      if(body.action===task&&first){first=false;return wait.promise;}
      return {...list,reports:[]};
    });
    let pending=ui.select('acc','a');
    if(task!=='list'){
      await pending;
      if(task==='configure'){choose('daily');consent('report');pending=el('report-save').click();}
      else{consent('inspect');pending=el('inspect').click();}
    }
    const stale=el('inspect');consent('inspect');
    await ui.select('acc','b');await ui.select('other','b');await ui.select('acc','a');
    const count=requests.length;await stale.click();assert.equal(requests.length,count);
    wait.resolve(task==='inspect'?inspect:{...list,frequency:'weekly'});await pending;
    assert.doesNotMatch(el('report-list').innerHTML+el('report-state').textContent+el('inspect-result').innerHTML,/104,000|週報/);
    ui.deactivate();assert.equal(root.hidden,true);assert.equal(root.innerHTML,'');
  }
});

test('排程版本衝突須重新載入，拒絕無效版本，異常與格式錯誤一律去敏',async()=>{
  const secret='<img src=x>SECRET';
  let data={...list,reports:[{...row,at:secret,frequency:secret,checked:secret,body:secret},{...row,status:'__proto__'}]};
  const {ui,el,requests,consent,choose,errors}=fixture(b=>{
    if(b.action==='list')return data;
    if(b.action==='inspect')return {...inspect,checkedAt:secret,localTotal:null,localOnly:null,matched:secret,latency:{count:secret},previewId:secret};
    throw Object.assign(new Error(secret),{code:'talk_report_changed'});
  });
  await ui.select('acc','a');consent('inspect');await el('inspect').click();
  assert.match(el('inspect-result').innerHTML,/僅本機 —/);assert.doesNotMatch(el('inspect-result').innerHTML+el('report-list').innerHTML,/SECRET|__proto__|\[object/);
  choose('daily');consent('report');await el('report-save').click();
  assert.equal(el('report-save').disabled,true);assert.match(el('report-state').textContent,/更新|重新/);
  assert.doesNotMatch(el('report-state').textContent+errors.join(''),/SECRET/);
  data={...list,revision:-1};await el('report-refresh').click();choose('weekly');consent('report');await el('report-save').click();
  assert.deepEqual(requests.map(r=>r[2].action),['list','inspect','configure','list']);
  data=list;await el('report-refresh').click();assert.equal(el('report-frequency').disabled,false);
});

test('行動版控制項換行、報告可折行且用色皆採已定義的深淺主題變數',async()=>{
  const css=await readFile(new URL('../public/talk-integrity.css',import.meta.url),'utf8');
  const theme=await readFile(new URL('../public/styles.css',import.meta.url),'utf8');
  assert.match(css,/@media\s*\(max-width:\s*\d+px\)/);assert.match(css,/overflow-wrap:\s*anywhere/);
  assert.match(css,/var\(--surface-2\)/);assert.doesNotMatch(css,/(?:background|color):\s*#/);
  for(const [,name] of css.matchAll(/var\((--[\w-]+)\)/g))assert.ok(theme.split('@media (prefers-color-scheme:dark)')[1].split('}}')[0].includes(name+':'),name);
});

test('離線時可檢查原排程並立即停用，但不可預覽或改成另一種外連週期',async()=>{
  const {ui,choose,consent,requests,el}=fixture(()=>({...list,frequency:'daily',revision:4}));
  await ui.select('a','room',false);
  assert.equal(el('inspect-consent').disabled,true);
  choose('weekly');consent('report');await el('report-save').click();assert.equal(requests.length,1);
  choose('off');await el('report-save').click();assert.deepEqual(requests[1][2],{action:'configure',frequency:'off',revision:4,confirmed:true});
});
