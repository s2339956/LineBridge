import test from 'node:test';
import assert from 'node:assert/strict';
import crypto,{randomBytes} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {spawn} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {PassThrough,Readable} from 'node:stream';
import {InternalError} from '@evex/linejs/base';
import {Store} from '../server/store.mjs';
import {Vault,VaultStorage} from '../server/vault.mjs';
import {Hub,loginMode} from '../server/hub.mjs';
import {LineDriver} from '../server/drivers.mjs';
import {ProtocolWorker} from '../server/worker.mjs';
import {emailLogin,readPassword} from '../client/email-login.mjs';
import {startSource} from './worker-test-utils.mjs';

const password='Synthetic-pass1',email='someone@example.com',self='u'+'1'.repeat(32);
const settle=async()=>{for(let i=0;i<5;i++)await new Promise(resolve=>setImmediate(resolve));};

test('login input selects QR by default and validates email login without echoing the submitted values',()=>{
  assert.equal(loginMode({}),true);assert.equal(loginMode({method:'qr'}),true);
  assert.deepEqual(loginMode({method:'email',email:` ${email} `,password}),{email,password});
  const cases=[[{method:'email',email:'not-an-address',password},'email'],[{method:'email',email,password:'short'},'password'],[{method:'email',email,password:'has a space'},'password'],
    [{method:'email',email,password:'x'.repeat(129)},'password'],[{method:'email',email,password:12345678},'password']];
  for(const [input,field] of cases)assert.throws(()=>loginMode(input),error=>error.code==='invalid_input'&&error.field===field&&!error.message.includes(String(input[field]).slice(0,8)));
  assert.throws(()=>loginMode({method:'email',email,password,remember:true}),{code:'invalid_input'});
  assert.throws(()=>loginMode({method:'sms'}),{code:'invalid_input'});assert.throws(()=>loginMode({method:'qr',email}),{code:'invalid_input'});
  assert.throws(()=>loginMode([]),{code:'invalid_json'});
});

function hubFixture(t,login){
  const seen=[],store=new Store(':memory:'),hub=new Hub(store,new Vault(randomBytes(32),'synthetic'),(_account,_storage,events)=>({ready:false,
    async login(mode){seen.push(mode);await login(mode,events);this.ready=true;return {displayName:'Synthetic',mid:self};},async check(){return {displayName:'Synthetic',mid:self};},stop(){this.ready=false;}}));
  t.after(()=>{hub.close();store.close();});return {hub,store,seen,account:store.addAccount('Synthetic phone','line','IOSIPAD')};
}

test('email login reaches the driver once, shows the phone PIN and leaves the password nowhere in account state',async t=>{
  let release;const approved=new Promise(resolve=>{release=resolve;});
  const f=hubFixture(t,async(mode,events)=>{events.pin('204816');await approved;});
  assert.deepEqual(f.hub.beginLogin(f.account.id,{method:'email',email,password}),{status:'awaiting_login',method:'email'});await settle();
  assert.deepEqual(f.seen,[{email,password}]);assert.deepEqual(f.hub.loginState(f.account.id),{status:'awaiting_login',qr:null,pin:'204816',error:null});
  assert.throws(()=>f.hub.beginLogin(f.account.id,{method:'email',email,password}),{code:'login_in_progress'});
  release();await settle();assert.equal(f.hub.loginState(f.account.id).status,'connected');
  const visible=JSON.stringify([f.hub.loginState(f.account.id),f.hub.accounts({id:'local-admin',admin:true}),f.store.audits(),f.store.secrets(f.account.id)]);
  assert.ok(!visible.includes(password),'The password is never kept in runtime, audit or vault state');
  assert.ok(!JSON.stringify([...f.hub.runtime.values()].map(({driver,...rest})=>rest)).includes(password));
});

test('a rejected email login reports email_login_rejected, keeps the saved connection and is never retried',async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const f=hubFixture(t,async()=>{throw Object.assign(new Error('synthetic'),{code:'email_login_rejected'});});
  f.store.connect(f.account.id,true);f.hub.beginLogin(f.account.id,{method:'email',email,password});await settle();
  assert.deepEqual(f.hub.loginState(f.account.id),{status:'error',qr:null,pin:null,error:'email_login_rejected'});assert.equal(f.store.account(f.account.id).connected,1);
  t.mock.timers.tick(3600000);await settle();assert.equal(f.seen.length,1,'An interactive email attempt is never retried');
  assert.throws(()=>f.hub.beginLogin(f.account.id,{method:'email',email:'bad',password}),{code:'invalid_input'});assert.equal(f.seen.length,1);
  const demo=f.store.addAccount('Sandbox','demo','IOSIPAD');assert.throws(()=>f.hub.beginLogin(demo.id,{method:'email',email,password}),{code:'invalid_account'});
});

function driverFixture(t,device='IOSIPAD'){
  const store=new Store(':memory:'),vault=new Vault(randomBytes(32),'synthetic'),account=store.addAccount('Synthetic','line',device),storage=new VaultStorage(store,vault,account.id),pins=[];
  const driver=new LineDriver(account,storage,{fault:()=>{},pin:pin=>pins.push(pin)},{fetch:async()=>assert.fail('No live transport permitted')});
  driver.client.e2ee.verifyLoginKey=async()=>{};driver.client.talk.getProfile=async()=>({mid:self,displayName:'Synthetic'});
  t.after(()=>{driver.stop();store.close();});return {store,storage,driver,pins,account};
}

test('real LineJS email login uses a fresh PIN and stores its certificate under a hashed key',async t=>{
  const originalRandomInt=crypto.randomInt,randomValues=[114514,7,314159,161803],randomCalls=[];
  // 固定亂數以涵蓋合法的預設值與補零情境，測試結束後還原內建模組。
  crypto.randomInt=(min,max)=>{randomCalls.push([min,max]);return randomValues[randomCalls.length-1];};syncBuiltinESMExports();
  try {
    let offset=0;
    for(const [device,method] of [['IOSIPAD','requestEmailLogin'],['DESKTOPWIN','requestEmailLoginV2']]){
      const f=driverFixture(t,device),login=f.driver.client.loginProcess,pins=[];
      login[method]=async function(address,secret,pincode){
        assert.equal(address,email);assert.equal(secret,password);pins.push(pincode);
        assert.equal(await this.getCert(address),pins.length>1?'synthetic-cert':undefined);
        this.client.emit('pincall',pincode);await this.registerCert('synthetic-cert',address);return 'synthetic-access';
      };
      assert.deepEqual(await f.driver.login({email,password}),{displayName:'Synthetic',mid:self});
      f.driver.ready=false;await f.driver.login({email,password});
      const expected=randomValues.slice(offset,offset+2).map(value=>String(value).padStart(6,'0'));offset+=2;
      assert.deepEqual(pins,expected);for(const pin of pins)assert.match(pin,/^\d{6}$/);assert.notEqual(pins[0],pins[1]);
      assert.deepEqual(f.pins,pins,'The PIN to type on the phone is the one used to wrap the E2EE key');
      const keys=f.store.secrets(f.account.id).map(row=>row.key);
      assert.ok(keys.some(key=>/^cert:[0-9a-f]{64}$/.test(key)));assert.ok(!keys.some(key=>key.includes(email)),'Vault key names never contain the address');
      assert.equal(await f.storage.get('bridge.authToken'),'synthetic-access');
    }
    assert.deepEqual(randomCalls,randomValues.map(()=>[0,1e6]));
  } finally {crypto.randomInt=originalRandomInt;syncBuiltinESMExports();}
});

test('real LineJS email login failures surface only a sanitized rejection',async t=>{
  const f=driverFixture(t);
  f.driver.client.loginProcess.requestEmailLogin=async()=>{throw new InternalError('RequestError','loginZ -> {"raw":"synthetic-upstream-detail"}',{code:'INVALID_IDENTITY_CREDENTIAL'});};
  await assert.rejects(f.driver.login({email,password}),error=>error.code==='email_login_rejected'&&!error.message.includes('synthetic-upstream'));
  await assert.rejects(f.driver.login({email,password:'has a space'}),{code:'email_login_rejected'});
  f.driver.client.loginProcess.requestEmailLogin=async()=>{throw Object.assign(new Error('synthetic'),{name:'TimeoutError'});};
  await assert.rejects(f.driver.login({email,password}),{name:'TimeoutError'},'Transport failures keep their meaning for the hub');
});

test('the worker pipe forwards email credentials only to the driver login',async t=>{
  const source=`import {LineDriver} from './server/drivers.mjs';
    LineDriver.prototype.login=async function(mode){return {mid:'synthetic',mode:mode&&typeof mode==='object'?{email:mode.email,length:mode.password.length}:mode};};
    await import('./protocol/worker.mjs');`;
  const store=new Store(':memory:'),account=store.addAccount('Synthetic','line','IOSIPAD'),worker=new ProtocolWorker(store,new Vault(randomBytes(32),'synthetic'),null);
  startSource(t,worker,source);t.after(()=>{worker.close();store.close();});
  assert.deepEqual((await worker.driver(account,{}).login({email,password})).mode,{email,length:password.length});
  assert.equal((await worker.driver(account,{}).login(true)).mode,true);assert.equal((await worker.driver(account,{}).login(false)).mode,false);
});

test('linebridge login posts once, prints the PIN once and rejects malformed or unavailable state without leaking it',async()=>{
  const posts=[],lines=[],stderr={write:line=>lines.push(line)},states=[{status:'awaiting_login',pin:null},{status:'awaiting_login',pin:'204816'},{status:'awaiting_login',pin:'204816'},{status:'connected',pin:null}];
  const result=await emailLogin({post:async(path,body)=>{posts.push([path,body]);return {ok:true,body:{status:'awaiting_login'}};},get:async()=>({ok:true,body:states.shift()}),account:'a1',email,password,stderr,sleep:async()=>{}});
  assert.deepEqual(result,{status:'connected',accountId:'a1'});assert.deepEqual(posts,[['/admin/accounts/a1/login',{method:'email',email,password}]]);
  assert.equal(lines.length,1);assert.match(lines[0],/PIN 204816/);
  const rejected=await emailLogin({post:async()=>({ok:true,body:{status:'awaiting_login'}}),get:async()=>({ok:true,body:{status:'error',error:'email_login_rejected'}}),account:'a1',email,password,stderr,sleep:async()=>{}});
  assert.deepEqual(rejected,{status:'error',error:'email_login_rejected',accountId:'a1'});
  const raw='private upstream response',invalid=await emailLogin({post:async()=>({ok:false,body:{error:'invalid_input',message:raw}}),get:()=>assert.fail('No poll after a refused start'),account:'a1',email,password,stderr});
  assert.deepEqual(invalid,{status:'error',error:'invalid_input',accountId:'a1'});assert.ok(!JSON.stringify(invalid).includes(raw));
  for(const body of [null,[],{status:null},{status:'awaiting_login',pin:'204816\nprivate'},{status:'awaiting_login',pin:204816},{status:'awaiting_login',pin:['204816']}]){
    const malformed=await emailLogin({post:async()=>({ok:true,body:{status:'awaiting_login'}}),get:async()=>({ok:true,body}),account:'a1',email,password,stderr,sleep:async()=>{}});
    assert.deepEqual(malformed,{status:'error',error:'login_state_invalid',accountId:'a1'});
  }
  const unavailable=await emailLogin({post:async()=>({ok:true,body:{status:'awaiting_login'}}),get:async()=>{throw new Error(raw);},account:'a1',email,password,stderr});
  assert.deepEqual(unavailable,{status:'error',error:'service_unavailable',accountId:'a1'});assert.ok(!JSON.stringify(unavailable).includes(raw));
  const cancelled=[],timedOut=await emailLogin({post:async path=>{cancelled.push(path);return {ok:true,body:path.endsWith('/disconnect')?{ok:true}:{status:'awaiting_login'}};},get:async()=>({ok:true,body:{status:'awaiting_login'}}),account:'a1',email,password,stderr,timeoutMs:0});
  assert.equal(timedOut.error,'login_timeout');assert.match(timedOut.message,/was cancelled/);assert.deepEqual(cancelled,['/admin/accounts/a1/login','/admin/accounts/a1/disconnect']);
  for(const cancel of [async()=>({ok:false,body:{message:raw}}),async()=>{throw new Error(raw);}]){
    let calls=0;const uncertain=await emailLogin({post:async(path,body)=>++calls===1?{ok:true,body:{status:'awaiting_login'}}:cancel(path,body),get:async()=>({ok:true,body:{status:'awaiting_login'}}),account:'a1',email,password,stderr,timeoutMs:0});
    assert.equal(uncertain.error,'login_timeout');assert.match(uncertain.message,/may still be active/);assert.doesNotMatch(uncertain.message,/was cancelled/);assert.ok(!JSON.stringify(uncertain).includes(raw));
  }
});

test('the password comes from stdin or a hidden terminal prompt and restores every TTY exit path once',async()=>{
  assert.equal(await readPassword({fromStdin:true,stdin:Readable.from([`${password}\n`])}),password);
  await assert.rejects(readPassword({fromStdin:true,stdin:Readable.from(['x'.repeat(200)])}),/too long/);
  await assert.rejects(readPassword({fromStdin:true,stdin:Readable.from([`${'x'.repeat(129)}\n`])}),/at most 128/);
  await assert.rejects(readPassword({fromStdin:true,stdin:Readable.from(['first\nsecond\n'])}),/exactly one/);
  await assert.rejects(readPassword({stdin:Readable.from([]),stderr:{write(){}}}),/--password-stdin/);
  const written=[],modes=[],tty=Object.assign(Readable.from([`${password.slice(0,4)}x\u007f`,`${password.slice(4)}\r`]),{isTTY:true,setRawMode:on=>modes.push(on)});
  assert.equal(await readPassword({stdin:tty,stderr:{write:text=>written.push(text)}}),password);
  assert.deepEqual(modes,[true,false]);assert.ok(!written.join('').includes(password.slice(0,4)),'Typed characters are not echoed');
  for(const event of ['end','close','error']){
    const stream=new PassThrough(),changes=[];Object.assign(stream,{isTTY:true,isRaw:false,setRawMode(value){this.isRaw=value;changes.push(value);}});
    const pending=readPassword({stdin:stream,stderr:{write(){}}});
    if(event==='error')stream.emit(event,new Error('private terminal failure'));else stream.emit(event);
    await assert.rejects(pending,error=>error.code===(event==='error'?'password_input_failed':'login_cancelled')&&!error.message.includes('private'));
    stream.emit('close');stream.emit('end');
    assert.deepEqual(changes,[true,false]);
    assert.equal(stream.isPaused(),true,`${event} restores an initially non-flowing stream`);
    for(const name of ['data','end','close','error'])assert.equal(stream.listenerCount(name),0,`${event} removes ${name}`);
  }
  const alreadyRaw=new PassThrough(),changes=[];Object.assign(alreadyRaw,{isTTY:true,isRaw:true,setRawMode:value=>changes.push(value)});
  const pending=readPassword({stdin:alreadyRaw,stderr:{write(){}}});alreadyRaw.end(`${password}\r`);
  assert.equal(await pending,password);assert.deepEqual(changes,[],'An existing raw-mode owner is left unchanged');
});

async function runEntry(args,{input=''}={}){
  return new Promise((resolvePromise,reject)=>{
    const child=spawn(process.execPath,[resolve('bin/linebridge.mjs'),...args],{windowsHide:true,stdio:['pipe','pipe','pipe']}),timer=setTimeout(()=>{child.kill();reject(new Error('Synthetic login CLI timed out'));},15000);
    let stdout='',stderr='';child.stdout.on('data',data=>stdout+=data);child.stderr.on('data',data=>stderr+=data);
    child.once('error',error=>{clearTimeout(timer);reject(error);});child.once('close',code=>{clearTimeout(timer);let json=null;try{json=stdout?JSON.parse(stdout):null;}catch{}resolvePromise({code,stdout,stderr,json});});child.stdin.end(input);
  });
}

test('the installed login entry has one connected success and sanitized JSON failures without a real service',async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'linebridge-email-cli-'))),instance='synthetic-login-instance';let mode='connected';
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','application/json');
    if(req.url==='/'){res.setHeader('Set-Cookie','lb_admin=synthetic; HttpOnly');res.end('{}');return;}
    if(req.url==='/admin/status'){res.end(mode==='bad-identity'?'null':JSON.stringify({version:'synthetic',backend:'node',instance,authentication:'token',accounts:1}));return;}
    if(req.method==='POST'&&req.url==='/admin/accounts/a1/login'){res.end(JSON.stringify({status:'awaiting_login'}));return;}
    if(req.method==='GET'&&req.url==='/admin/accounts/a1/login'){res.end(mode==='bad-state'?'null':JSON.stringify({status:'connected',pin:null,error:null}));return;}
    res.statusCode=404;res.end('{}');
  });
  await new Promise((resolvePromise,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolvePromise();});});
  t.after(async()=>{if(server.listening){server.closeAllConnections();await new Promise(resolvePromise=>server.close(resolvePromise));}await rm(directory,{recursive:true,force:true});});
  const adminPort=server.address().port,gatewayPort=adminPort===65534?adminPort-1:adminPort+1;
  await writeFile(join(directory,'service.json'),JSON.stringify({runtime:'node',instance,pid:process.pid,dataDir:directory,adminPort,gatewayPort}));
  const args=['login','--account','a1','--email',email,'--password-stdin','--data-dir',directory];
  const connected=await runEntry(args,{input:`${password}\n`});assert.equal(connected.code,0);assert.deepEqual(connected.json,{status:'connected',accountId:'a1'});assert.equal(connected.stdout.trim().split('\n').length,1);assert.equal(connected.stderr,'');
  mode='bad-state';const malformed=await runEntry(args,{input:`${password}\n`});assert.equal(malformed.code,1);assert.deepEqual(malformed.json,{status:'error',error:'login_state_invalid',accountId:'a1'});assert.equal(malformed.stderr,'');
  mode='bad-identity';const identity=await runEntry(args,{input:`${password}\n`});assert.equal(identity.code,1);assert.deepEqual(identity.json,{status:'error',error:'service_unavailable'});assert.equal(identity.stderr,'');
  await new Promise(resolvePromise=>server.close(resolvePromise));const unavailable=await runEntry(args,{input:`${password}\n`});assert.equal(unavailable.code,1);assert.deepEqual(unavailable.json,{status:'error',error:'service_unavailable'});assert.ok(!unavailable.stderr.includes('ECONNREFUSED'));
  await rm(join(directory,'service.json'));const stopped=await runEntry(args,{input:`${password}\n`});assert.equal(stopped.code,1);assert.deepEqual(stopped.json,{status:'error',error:'service_stopped'});assert.equal(stopped.stderr,'');
});

test('service commands reject individual login-only flags while login help remains available',async t=>{
  const directory=await realpath(await mkdtemp(join(tmpdir(),'linebridge-email-options-')));t.after(()=>rm(directory,{recursive:true,force:true}));
  for(const args of [['status','--account','a1'],['status','--email',email],['status','--password-stdin']]){
    const result=await runEntry([...args,'--data-dir',directory]);assert.equal(result.code,1);assert.equal(result.stdout,'');assert.match(result.stderr,/for login only/);
  }
  const help=await runEntry(['login','--help','--data-dir',directory]);assert.equal(help.code,0);assert.match(help.stdout,/linebridge login/);assert.equal(help.stderr,'');
});
