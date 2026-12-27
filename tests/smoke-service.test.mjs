import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {createServer} from 'node:net';
import {startSmokeService,freePorts} from './smoke-service.mjs';

const fixture=resolve('tests/smoke-service-fixture.mjs');
const listen=(server,port)=>new Promise((ok,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',ok);});
const close=server=>new Promise(ok=>server.close(ok));
async function absent(path){await assert.rejects(stat(path),{code:'ENOENT'});}

test('smoke service exposes management calls only after verifying its child, metadata and dashboard identity',async t=>{
  const holder=await mkdtemp(join(tmpdir(),'linebridge-smoke-harness-test-')),marker=join(holder,'writes.log');
  t.after(()=>rm(holder,{recursive:true,force:true}));
  const service=await startSmokeService({cli:fixture,prefix:'linebridge-smoke-harness-',timeoutMs:3000,env:{SMOKE_FIXTURE_MARKER:marker}});
  try{await service.call('/accounts','POST',{label:'synthetic'});}finally{await service.close();}
  assert.equal(await readFile(marker,'utf8'),'POST /admin/accounts\n');
  await absent(service.data);
});

test('metadata and dashboard identity mismatches never reach a management write or foreign cleanup',async t=>{
  const holder=await mkdtemp(join(tmpdir(),'linebridge-smoke-harness-test-')),foreign=await mkdtemp(join(tmpdir(),'linebridge-smoke-foreign-')),sentinel=join(foreign,'keep');
  await writeFile(sentinel,'owned elsewhere');t.after(()=>Promise.all([rm(holder,{recursive:true,force:true}),rm(foreign,{recursive:true,force:true})]));
  const cases=[
    ['runtime',{SMOKE_FIXTURE_METADATA_PATCH:'{"runtime":"other"}'}],['pid',{SMOKE_FIXTURE_METADATA_PATCH:'{"pid":1}'}],['instance',{SMOKE_FIXTURE_METADATA_PATCH:'{"instance":null}'}],
    ['dataDir',{SMOKE_FIXTURE_METADATA_PATCH:JSON.stringify({dataDir:foreign})}],['admin port',{SMOKE_FIXTURE_METADATA_PATCH:'{"adminPort":2048}'}],['gateway port',{SMOKE_FIXTURE_METADATA_PATCH:'{"gatewayPort":2049}'}],
    ['status instance',{SMOKE_FIXTURE_STATUS_PATCH:'{"instance":"other"}'}],['status dataDir',{SMOKE_FIXTURE_STATUS_PATCH:JSON.stringify({dataDir:foreign})}],
  ];
  for(const [name,env] of cases)await t.test(name,async()=>{
    const marker=join(holder,`${name.replace(' ','-')}.log`);await assert.rejects(startSmokeService({cli:fixture,prefix:'linebridge-smoke-harness-',timeoutMs:2000,env:{...env,SMOKE_FIXTURE_MARKER:marker}}),/metadata|dashboard/);await absent(marker);
  });
  assert.equal(await readFile(sentinel,'utf8'),'owned elsewhere');
});

test('a replaced dashboard session blocks the next management operation without writing',async t=>{
  const holder=await mkdtemp(join(tmpdir(),'linebridge-smoke-harness-test-')),marker=join(holder,'writes.log');t.after(()=>rm(holder,{recursive:true,force:true}));
  const service=await startSmokeService({cli:fixture,prefix:'linebridge-smoke-harness-',timeoutMs:3000,env:{SMOKE_FIXTURE_MARKER:marker,SMOKE_FIXTURE_REPLACE_SESSION:'1'}});
  try{await assert.rejects(service.call('/accounts','POST',{label:'must not write'}),/session/);await absent(marker);}finally{await service.close();}
});

test('startup failure and real admin or gateway collisions stay bounded and leave the unrelated listener untouched',async t=>{
  const holder=await mkdtemp(join(tmpdir(),'linebridge-smoke-harness-test-')),marker=join(holder,'writes.log');t.after(()=>rm(holder,{recursive:true,force:true}));
  await assert.rejects(startSmokeService({cli:fixture,prefix:'linebridge-smoke-harness-',timeoutMs:5000,env:{SMOKE_FIXTURE_MARKER:marker,SMOKE_FIXTURE_STARTUP_FAILURE:'1'}}),/已退出/);await absent(marker);
  for(const kind of ['admin','gateway'])await t.test(`${kind} collision`,async()=>{
    const selected=await freePorts();let connections=0;
    const held=createServer(socket=>{connections++;socket.destroy();});
    await listen(held,selected[kind==='admin'?'adminPort':'gatewayPort']);
    try{
      await assert.rejects(startSmokeService({cli:fixture,prefix:'linebridge-smoke-harness-',timeoutMs:5000,...selected,env:{SMOKE_FIXTURE_MARKER:marker}}),/已退出/);assert.equal(held.listening,true);assert.equal(connections,0);await absent(marker);
    }finally{await close(held);}
  });
});
