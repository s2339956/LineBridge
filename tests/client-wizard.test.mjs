import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createWizard,staleText} from '../public/wizard.js';

test('wizard staleness text uses the service threshold instead of a hardcoded 60 seconds',async()=>{
  assert.equal(staleText(75000),'超過 75 秒未成功接收');
  assert.equal(staleText(120000),'超過 120 秒未成功接收');
  for(const missing of [undefined,null,0,-1,'75000',NaN,Infinity,1.5])assert.equal(staleText(missing),'超過接收健康門檻未成功接收',String(missing));
  const source=await readFile(new URL('../public/wizard.js',import.meta.url),'utf8');
  assert.ok(!source.includes('超過 60 秒'));assert.match(source,/stale:staleText\(setup\?\.monitor\?\.staleAfterMs\?\?a\?\.monitor\?\.staleAfterMs\)/);
});

// Just enough DOM for the wizard's own rendering and click handlers.
async function wizardAtChats(t,localSetup){
  let html='',elements={};const jobs=[],calls=[],account={id:'a',label:'Synthetic',kind:'demo',status:'connected',localSetup},classList={add(){},toggle(){}};
  const root={firstElementChild:{classList},get innerHTML(){return html;},set innerHTML(value){html=value;elements={};},querySelectorAll:()=>[],querySelector(selector){
    const id=selector.slice(1);if(!html.includes(`id="${id}"`))return null;
    return elements[id]??={dataset:{},listeners:{},innerHTML:'',classList,focus(){},querySelector:()=>null,querySelectorAll:()=>[],addEventListener(type,job){this.listeners[type]=job;}};
  }};
  globalThis.document={querySelector:()=>root,querySelectorAll:()=>[],activeElement:null};t.after(()=>{delete globalThis.document;});
  const chats=[{id:'c1',name:'C1',kind:'group',enabled:true}],wizard=createWizard({escape:String,nice:String,avatar:()=>'',action:job=>jobs.push(Promise.resolve().then(job)),getState:()=>({accounts:[account]}),getSelected:()=>'a',getChats:()=>chats,enable:async(id,body)=>calls.push(body),updateScope:async(id,body)=>calls.push(body),openAccount(){},go(){}});
  const fire=async(id,type='click',event)=>{root.querySelector(`#${id}`).listeners[type](event);await Promise.all(jobs);};
  wizard.start();await fire('wizard-next');wizard.accountAdded();assert.equal(wizard.step,2);
  return {account,calls,fire,html:()=>html};
}
const setupState=(send,active=true)=>({phase:active?'enabled':'not_enabled',grantActive:active,permissions:{read:true,send},profileSend:send,chatIds:['c1'],sendChatIds:send?['c1']:[],autoMonitorNewChats:false,health:'sandbox'});

test('the wizard enables read and send by default and read-only when sending is turned off',async t=>{
  for(const send of [true,false]){
    const f=await wizardAtChats(t,setupState(true,false));await f.fire('wizard-next');
    if(!send)await f.fire('setup-allow-send','change',{target:{checked:false}});
    assert.equal(f.html().includes('不可傳送'),!send);await f.fire('wizard-next');assert.equal(f.calls[0].send,send);assert.deepEqual(f.calls[0].sendChatIds,send?['c1']:undefined);
  }
});

test('confirming an active setup shows its current permission, not the one loaded with the draft',async t=>{
  for(const send of [true,false]){
    const f=await wizardAtChats(t,setupState(!send));f.account.localSetup=setupState(send);
    await f.fire('wizard-next');assert.equal(f.html().includes('不可傳送'),!send);assert.equal(f.html().includes('setup-allow-send'),false);
  }
});

// Run the real wizard against a minimal root; only the DOM is simulated.
test('the wizard shows read-only chats, says automatic adding is for reading, and allows sending only when chosen',async t=>{
  const nodes=new Map(),node=selector=>nodes.get(selector)??nodes.set(selector,{listeners:{},dataset:{},innerHTML:'',addEventListener(type,job){this.listeners[type]=job;},querySelector:()=>null,querySelectorAll:()=>[],focus(){}}).get(selector);
  let boxes=[];const root={innerHTML:'',firstElementChild:{classList:{add(){}}},querySelector:selector=>node(selector),
    querySelectorAll(selector){if(selector!=='[data-allow-send]')return selector==='[data-wizard-account]'?[{dataset:{wizardAccount:'a'},addEventListener(_type,job){node('pick').job=job;}}]:[];
      return boxes=[...this.innerHTML.matchAll(/data-allow-send="([^"]+)"( checked)?/g)].map(m=>({dataset:{allowSend:m[1]},checked:!!m[2],focus(){},addEventListener(_type,job){this.job=job;}}));}};
  const saved=globalThis.document;globalThis.document={querySelector:()=>root,querySelectorAll:()=>[]};t.after(()=>{globalThis.document=saved;});
  const {createWizard}=await import('../public/wizard.js'),sent=[];
  const setup={phase:'enabled',grantActive:true,chatIds:['g','x'],sendChatIds:['g'],autoMonitorNewChats:true},account={id:'a',label:'A',status:'connected',localSetup:setup};
  const wizard=createWizard({escape:String,nice:String,avatar:()=>'',action:async job=>job(),getState:()=>({accounts:[account]}),getSelected:()=>'a',getChats:()=>['g','x'].map(id=>({id,name:`Room ${id}`,kind:'group',enabled:1})),select:async()=>{},go(){},updateScope:async(_id,body)=>sent.push(['update',body]),enable:async(_id,body)=>sent.push(['enable',body])});
  const settle=()=>new Promise(resolve=>setImmediate(resolve)),open=async()=>{wizard.start();node('pick').job();await settle();assert.equal(wizard.step,2);const html=root.innerHTML;node('#wizard-next').listeners.click();await settle();return html;};
  assert.match(await open(),/自動開放 AI 讀取並封存，不開放傳送/);
  assert.deepEqual(boxes.map(b=>[b.dataset.allowSend,b.checked]),[['x',false]]);assert.match(root.innerHTML,/僅讀取/);assert.match(root.innerHTML,/完成/);assert.doesNotMatch(root.innerHTML,/更新範圍/);
  boxes[0].checked=true;boxes[0].job();assert.equal(boxes[0].checked,true);assert.match(root.innerHTML,/更新範圍/);
  node('#wizard-next').listeners.click();await settle();
  assert.deepEqual(sent.pop(),['update',{chatIds:['g','x'],currentChatIds:['g','x'],sendChatIds:['g','x'],currentSendChatIds:['g'],autoMonitorNewChats:true,confirmed:true}]);
  // Enabling again after a revocation keeps the chat read-only unless allowed.
  Object.assign(setup,{phase:'revoked',grantActive:false});await open();node('#wizard-next').listeners.click();await settle();
  assert.deepEqual(sent.pop(),['enable',{chatIds:['g','x'],sendChatIds:['g'],read:true,send:true,confirmed:true,autoMonitorNewChats:true}]);
});
