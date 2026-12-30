import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createArchive} from '../public/archive.js';
import {formTimeRange} from '../public/search-time.js';

function fixture(t){
  const node=()=>({value:'',listeners:{},hidden:false,disabled:false,innerHTML:'',textContent:'',addEventListener(type,fn){this.listeners[type]=fn;},replaceChildren(){this.innerHTML='';},querySelectorAll(){return [];},focus(){}});
  const resultNode=node(),buttons=[];
  let resultHtml='';
  Object.defineProperty(resultNode,'innerHTML',{configurable:true,get:()=>resultHtml,set:value=>{
    resultHtml=String(value);buttons.length=0;
    for(const match of resultHtml.matchAll(/data-archive-(open|context)="(\d+)"/g)){
      const button={dataset:{[match[1]==='open'?'archiveOpen':'archiveContext']:match[2]},listeners:{},disabled:false,addEventListener(type,fn){this.listeners[type]=fn;}};
      buttons.push({kind:match[1],button});
    }
  }});
  resultNode.querySelectorAll=selector=>buttons.filter(({kind})=>selector===`[data-archive-${kind}]`).map(({button})=>button);
  const nodes=new Map(['form','count','more','submit','status','clear-time'].map(id=>[`#archive-${id}`,node()]));nodes.set('#archive-results',resultNode);
  const form=nodes.get('#archive-form');form.elements=Object.fromEntries(['query','mode','accountId','chatId','startTime','endTime','timeOffset','senderId','contentType'].map(key=>[key,node()]));
  Object.assign(form.elements.query,{value:'needle'});form.elements.mode.value='all';form.elements.timeOffset.value='+00:00';
  const original=globalThis.document;globalThis.document={querySelector:s=>nodes.get(s)};t.after(()=>{if(original===undefined)delete globalThis.document;else globalThis.document=original;});
  const requests=[],errors=[],responses=[],opened=[],state={accounts:[{id:'a',label:'Synthetic',monitor:{storedMessages:0}}]};
  const archive=createArchive({api:async(path,options)=>{if(path!=='/messages/search')return [{id:'c',name:'Synthetic chat',enabled:true}];requests.push(JSON.parse(options.body));return await (responses.shift()??{results:[],hasMore:false,nextBefore:null});},action:async job=>{try{return await job();}catch(e){errors.push(e);}},escape:String,when:String,short:String,getState:()=>state,openChat(...args){opened.push(args);}});
  return {nodes,form,requests,errors,responses,opened,archive,submit:()=>form.listeners.submit({preventDefault(){}}),more:()=>nodes.get('#archive-more').listeners.click(),change:()=>form.listeners.input(),resultButtons:kind=>resultNode.querySelectorAll(`[data-archive-${kind}]`)};
}

test('archive UI keeps time criteria through empty pages, resets new searches and clears filters',async t=>{
  const f=fixture(t);f.form.elements.startTime.value='2026-10-06T08:00';f.form.elements.endTime.value='2026-10-07T08:00';f.form.elements.timeOffset.value='+08:00';
  f.responses.push({results:[],hasMore:true,nextBefore:15});await f.submit();assert.equal(f.nodes.get('#archive-more').hidden,false);
  await f.more();assert.deepEqual(f.requests[1],{...f.requests[0],before:15});
  assert.equal(f.requests[0].startTime,'2026-10-06T08:00:00+08:00');
  f.form.elements.startTime.value='2026-10-06T12:00';f.change();assert.equal(f.nodes.get('#archive-more').hidden,true);
  await f.more();assert.equal(f.requests.length,2);await f.submit();assert.equal(f.requests[2].before,undefined);
  assert.equal(f.requests[2].startTime,'2026-10-06T12:00:00+08:00');
  f.nodes.get('#archive-clear-time').listeners.click();await f.submit();assert.equal(f.requests[3].startTime,undefined);assert.equal(f.requests[3].endTime,undefined);
  f.form.elements.endTime.value='2026-10-07T00:00';await f.submit();assert.equal(f.requests[4].startTime,undefined);assert.equal(f.requests[4].endTime,'2026-10-07T00:00:00+08:00');
  await f.archive.open('a','c');assert.equal(f.form.elements.endTime.value,'');assert.equal(f.form.elements.startTime.value,'');
  assert.equal(f.errors.length,0);
});

test('archive UI prevents invalid range requests and ignores responses after editing filters',async t=>{
  const f=fixture(t);
  for(const [start,end,offset] of [['2026-10-07T00:00','2026-10-06T00:00','+00:00'],['2026-10-06T00:00','',''],['2026-02-30T00:00','','+00:00']]){
    f.form.elements.startTime.value=start;f.form.elements.endTime.value=end;f.form.elements.timeOffset.value=offset;await f.submit();
  }
  assert.equal(f.requests.length,0);assert.equal(f.errors.length,3);assert.ok(f.nodes.get('#archive-status').textContent);
  f.form.elements.startTime.value='2026-10-06T00:00';f.form.elements.timeOffset.value='+00:00';
  let complete;f.responses.push(new Promise(resolve=>{complete=resolve;}));const pending=f.submit();
  await f.submit();assert.equal(f.requests.length,1); // no duplicate while pending
  f.form.elements.startTime.value='2026-10-06T01:00';f.change();complete({results:[],hasMore:true,nextBefore:100});await pending;
  assert.equal(f.nodes.get('#archive-more').hidden,true);assert.equal(f.nodes.get('#archive-submit').disabled,false);
  assert.match(f.nodes.get('#archive-status').textContent,/重新搜尋/);
  await f.submit();assert.equal(f.requests.length,2);assert.equal(f.requests[1].before,undefined);
});

test('web time inputs expose timezone and preserve seconds/milliseconds without host timezone inference',()=>{
  assert.deepEqual(formTimeRange('2026-10-06T08:30:01.005','','+08:00'),{startTime:'2026-10-06T08:30:01.005+08:00'});
  assert.deepEqual(formTimeRange('','2026-10-06T08:30','-03:30'),{endTime:'2026-10-06T08:30:00-03:30'});
  assert.throws(()=>formTimeRange('2026-10-06T08:30','','-00:00'));
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  assert.match(html,/name="timeOffset"[^>]*value="\+00:00"/);assert.match(html,/id="archive-time-help"/);assert.match(html,/step="0.001"/);
});

test('archive UI accepts filter-only searches, renders sender IDs and types, and loads ordered context',async t=>{
  const f=fixture(t),message={text:'needle',senderId:'sender-001',senderName:'Synthetic sender',contentType:'VIDEO',timestamp:'2026-10-06T00:00:00.000Z'},result={sequence:42,accountId:'a',chatId:'c',chatName:'Synthetic chat',receivedAt:message.timestamp,message};
  f.form.elements.query.value='';f.form.elements.senderId.value='sender-001';f.form.elements.contentType.value='VIDEO';
  f.responses.push({results:[result],hasMore:false,nextBefore:null},{results:[
    {...result,sequence:41,message:{...message,text:'before',contentType:'NONE'}},
    result,
    {...result,sequence:43,message:{...message,text:'after',contentType:'IMAGE'}}
  ],around:42,hasMore:false,nextBefore:null});
  await f.submit();
  assert.deepEqual(f.requests[0],{senderId:'sender-001',contentType:'VIDEO',limit:30});
  assert.match(f.nodes.get('#archive-results').innerHTML,/VIDEO/);assert.match(f.nodes.get('#archive-results').innerHTML,/sender-001/);
  await f.resultButtons('open')[0].listeners.click();assert.deepEqual(f.opened,[['a','c']]);
  await f.resultButtons('context')[0].listeners.click();
  assert.deepEqual(f.requests[1],{accountId:'a',chatId:'c',around:42,radius:5});
  const html=f.nodes.get('#archive-results').innerHTML;
  assert.ok(html.indexOf('before')<html.indexOf('context-anchor')&&html.indexOf('context-anchor')<html.indexOf('after'));
  assert.match(html,/context-anchor/);assert.match(html,/收合上下文/);
  await f.resultButtons('context')[0].listeners.click();
  assert.doesNotMatch(f.nodes.get('#archive-results').innerHTML,/context-anchor/);assert.equal(f.requests.length,2);
  assert.equal(f.errors.length,0);
});

test('archive UI discards a stale context response after filters change',async t=>{
  const f=fixture(t),result={sequence:7,accountId:'a',chatId:'c',chatName:'Synthetic chat',receivedAt:'2026-10-06T00:00:00.000Z',message:{text:'needle',senderId:'sender-001',contentType:'NONE'}};
  f.responses.push({results:[result],hasMore:false,nextBefore:null});await f.submit();
  let release;f.responses.push(new Promise(resolve=>{release=resolve;}));const pending=f.resultButtons('context')[0].listeners.click();
  f.form.elements.contentType.value='IMAGE';f.change();assert.doesNotMatch(f.nodes.get('#archive-results').innerHTML,/context-anchor/);
  release({results:[{...result,sequence:8,message:{...result.message,text:'stale context'}}],hasMore:false,nextBefore:null});await pending;
  assert.doesNotMatch(f.nodes.get('#archive-results').innerHTML,/stale context|context-anchor/);assert.equal(f.errors.length,0);
});

test('archive UI validates sender and content type limits before sending',async t=>{
  const f=fixture(t);f.form.elements.query.value='';f.form.elements.senderId.value='x'.repeat(151);await f.submit();
  f.form.elements.senderId.value='';f.form.elements.contentType.value='IMAGE-';await f.submit();
  assert.equal(f.requests.length,0);assert.equal(f.errors.length,2);
  const html=readFileSync(new URL('../public/index.html',import.meta.url),'utf8');
  assert.match(html,/name="senderId"[^>]*maxlength="150"/);assert.match(html,/name="contentType"[^>]*maxlength="48"[^>]*pattern="\[A-Za-z0-9_\]\{1,48\}"/);
});
