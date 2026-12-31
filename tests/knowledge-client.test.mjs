import test from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {mkdtemp,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {runCli,HELP} from '../client/cli.mjs';
import {toolNames,READ_TOOLS,SEND_TOOLS,KNOWLEDGE_TOOLS,MCP_HELP} from '../client/mcp.mjs';
import {CODEX_HELP} from '../client/codex.mjs';
import {removeClientFixture} from './client-test-utils.mjs';

const token='synthetic-knowledge-token';
const query={action:'list',accountId:'synthetic-account',chatId:'synthetic-chat',limit:2,query:'專案',queryField:'subject'};
const commit={action:'commit',accountId:'synthetic-account',chatId:'synthetic-chat',period:'day',date:'2026-12-30',offset:'+08:00',batchId:'a'.repeat(64),through:3,items:[{kind:'digest',title:'Synthetic digest',sources:[1]}]};

async function cli(args,{input='',env={},fetchImpl=async()=>Response.json({untrustedContent:true}),store,tty=false}={}) {
  let stdout='',stderr='';
  const stdin=Readable.from([Buffer.from(input)]);if(tty)stdin.isTTY=true;
  const code=await runCli(args,{env:{LINE_BRIDGE_TOKEN:token,...env},stdin,stdout:{write:s=>{stdout+=s;}},stderr:{write:s=>{stderr+=s;}},fetchImpl,store});
  return {code,stdout,stderr,json:JSON.parse(stdout)};
}

test('knowledge CLI validates the full JSON request and routes query and commit separately',async t=>{
  const calls=[];
  const fetchImpl=async(url,options)=>{calls.push({url,options});return Response.json({accepted:true,untrustedContent:true});};
  const directory=await mkdtemp(join(tmpdir(),'linebridge-knowledge-client-'));t.after(()=>removeClientFixture(directory));
  const requestFile=join(directory,'request.json');
  for(const [body,path,args] of [[query,'/api/v1/knowledge/query',['knowledge','--request-stdin']],[commit,'/api/v1/knowledge/commit',['knowledge','--request-file',requestFile]]]){
    if(args.includes('--request-file'))await writeFile(requestFile,JSON.stringify(body));
    const result=await cli(args,{input:JSON.stringify(body),fetchImpl});
    assert.equal(result.code,0);assert.equal(new URL(calls.at(-1).url).pathname,path);assert.equal(calls.at(-1).options.method,'POST');
    assert.deepEqual(JSON.parse(calls.at(-1).options.body),body);assert.equal(calls.at(-1).options.headers.Authorization,`Bearer ${token}`);
  }
  assert.equal(calls.length,2);
});

test('knowledge CLI rejects invalid or oversized input before credentials or network and never echoes content',async t=>{
  const directory=await mkdtemp(join(tmpdir(),'linebridge-knowledge-client-'));t.after(()=>removeClientFixture(directory));
  const file=join(directory,'request.json');await writeFile(file,JSON.stringify(query));
  let requests=0;
  const offline={fetchImpl:()=>{requests++;throw new Error('must not request');},store:{get:()=>{throw new Error('must not read credentials');}}};
  for(const [args,input,secret] of [
    [['knowledge','--request-stdin'],'{"action":"list","accountId":"a","chatId":"c","secret":"do-not-echo"}','do-not-echo'],
    [['knowledge','--request-stdin'],'{',''],
    [['knowledge','--request-file',file,'--request-stdin'],JSON.stringify(query),''],
    [['knowledge','--request-stdin','--credential-stdin'],JSON.stringify(query),''],
    [['knowledge','--request-stdin'],'x'.repeat(32*1024+1),'']
  ]){
    const result=await cli(args,{...offline,input});
    assert.equal(result.code,2,JSON.stringify(args));assert.equal(result.json.error,args.includes('--request-stdin')&&input.length>32*1024?'input_too_large':'invalid_input');
    if(secret){assert.ok(!result.stdout.includes(secret));assert.ok(!result.stderr.includes(secret));}
  }
  assert.equal(requests,0);
  const tty=await cli(['knowledge','--request-stdin'],{input:JSON.stringify(query),tty:true,fetchImpl:()=>{throw new Error('must not request');}});
  assert.equal(tty.code,2);assert.equal(tty.json.error,'invalid_input');
});

test('knowledge help exposes file and private-stdin input without adding a literal JSON option',async()=>{
  const result=await cli(['knowledge','--help'],{fetchImpl:()=>{throw new Error('help must not request');}});
  assert.equal(result.code,0);assert.match(result.stderr,/linebridge knowledge \(--request-file UTF8_JSON/);assert.match(result.stderr,/--request-stdin/);assert.doesNotMatch(result.stderr,/--request JSON/);assert.ok(result.json.commands.includes('knowledge'));
  assert.match(HELP,/linebridge knowledge/);
});

test('read-knowledge is the only stdio mode exposing knowledge tools and never grants LINE sends',()=>{
  assert.deepEqual(toolNames('read'),READ_TOOLS);
  assert.deepEqual(toolNames('read-send'),[...READ_TOOLS,...SEND_TOOLS]);
  assert.deepEqual(toolNames('read-knowledge'),[...READ_TOOLS,...KNOWLEDGE_TOOLS]);
  assert.equal(toolNames('read-knowledge').some(name=>SEND_TOOLS.includes(name)),false);
  assert.match(MCP_HELP,/read-knowledge/);assert.match(CODEX_HELP,/read-knowledge/);assert.match(CODEX_HELP,/local draft|本機草稿/i);assert.match(CODEX_HELP,/re-read|重新讀取/i);
});
