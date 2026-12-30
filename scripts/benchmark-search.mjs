// 只用合成密文。舊版模組來自指定的本機基準目錄，兩版共用同一個記憶體資料庫。
import {randomBytes} from 'node:crypto';
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {Store} from '../server/store.mjs';
import {Vault} from '../server/vault.mjs';
import {capture} from '../server/inbox.mjs';
import {searchArchive,searchInput} from '../server/search.mjs';

const {values}=parseArgs({options:{baseline:{type:'string'},rows:{type:'string',default:'50000'}}});
const rows=Number(values.rows);
if(!values.baseline||!Number.isSafeInteger(rows)||rows<1000||rows>1000000)throw new Error('用法：node scripts/benchmark-search.mjs --baseline OLD_CHECKOUT [--rows 50000]，筆數 1000 到 1000000。');
const old=(await import(pathToFileURL(resolve(values.baseline,'server/search.mjs')))).searchArchive;
assert.notEqual(old,searchArchive,'基準須與待測版本分開');
const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic');
const account=store.addAccount('fixture','demo','sandbox').id;
const chatIds=['old','busy','recent'];
try{
  store.setSetting('monitor:'+account,true);
  let serial=0;
  for(const chat of chatIds){
    store.putChat(account,{id:chat,name:chat,kind:'group'});store.designate(account,chat,true);
    for(let i=0;i<(chat==='busy'?rows:40);i++){
      capture(store,vault,account,chat,{id:String(++serial),text:i%1000===0?'會議 稀有':'會議',timestamp:chat==='old'?'2026-01-01T00:00:00Z':'2026-01-02T00:00:00Z'});
    }
  }
  const cases={recent:{chatId:'recent'},old:{chatId:'old'},oldNext:{chatId:'old',before:11},any:{},rare:{query:'稀有'},missing:{chatId:'old',query:'沒有'},dated:{chatId:'old',endTime:'2026-01-02T00:00:00Z'}};
  const report={node:process.version,rows:serial,repeats:21,cases:{}};
  const evaluate=(fn,input)=>fn(store,vault,input,[account],false,[{accountId:account,read:true,chatIds:input.chatId?[input.chatId]:chatIds}]);
  for(const [name,extra] of Object.entries(cases)){
    const input=searchInput.parse({accountId:account,query:'會議',limit:30,...extra});
    const times=[[],[]],versions=[old,searchArchive];
    for(let i=-4;i<report.repeats;i++){
      const pages=[];
      for(const index of i%2?[1,0]:[0,1]){
        const start=performance.now();pages[index]=evaluate(versions[index],input);
        if(i>=0)times[index].push(performance.now()-start);
      }
      assert.deepEqual(pages[0],pages[1],name);
    }
    const [baseline,current]=times.map(ms=>{ms.sort((a,b)=>a-b);return {medianMs:+ms[10].toFixed(4),p95Ms:+ms[19].toFixed(4)};});
    report.cases[name]={baseline,current};
  }
  // 另跑探針，不將 JS 回呼成本混進上方時間，也不把它誤稱為實體磁碟 I/O。
  let visits=0;store.db.function('visit',()=>{visits++;return 1;});
  store.db.exec('CREATE TEMP VIEW messages AS SELECT * FROM main.messages WHERE visit()');
  for(const [name,extra] of Object.entries(cases)){
    const input=searchInput.parse({accountId:account,query:'會議',limit:30,...extra});
    for(const [key,fn] of [['baseline',old],['current',searchArchive]]){
      visits=0;const page=evaluate(fn,input);
      Object.assign(report.cases[name][key],{visits,results:page.results.length,scanned:page.scanned});
    }
  }
  assert.ok(report.cases.old.current.visits<report.cases.old.baseline.visits);
  console.log(JSON.stringify(report,null,2));
}finally{store.close();}
