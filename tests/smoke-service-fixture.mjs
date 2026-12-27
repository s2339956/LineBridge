import {createServer} from 'node:http';
import {appendFile,realpath,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

const value=name=>{const index=process.argv.indexOf(name);return index<0?undefined:process.argv[index+1];};
const data=await realpath(value('--data-dir')),adminPort=Number(value('--admin-port')),gatewayPort=Number(value('--gateway-port'));
const instance=`synthetic-smoke-${process.pid}`,marker=process.env.SMOKE_FIXTURE_MARKER;
const metadataPatch=JSON.parse(process.env.SMOKE_FIXTURE_METADATA_PATCH??'{}'),statusPatch=JSON.parse(process.env.SMOKE_FIXTURE_STATUS_PATCH??'{}');
let session='original-session',statusReads=0;
const record=async req=>{if(marker&&req.method!=='GET')await appendFile(marker,`${req.method} ${req.url}\n`);};
const admin=createServer(async(req,res)=>{
  await record(req);
  if(req.url==='/'){res.setHeader('Content-Type','text/html');res.setHeader('Set-Cookie','lb_admin=original-session; HttpOnly; SameSite=Strict');res.end('<!doctype html><title>LineBridge</title>');return;}
  res.setHeader('Content-Type','application/json');
  if(req.headers.cookie!==`lb_admin=${session}`){res.statusCode=401;res.end('{"error":"dashboard_session_required"}');return;}
  if(req.url==='/admin/status'){
    res.end(JSON.stringify({instance,dataDir:data,...statusPatch}));
    statusReads++;if(process.env.SMOKE_FIXTURE_REPLACE_SESSION==='1'&&statusReads===2)session='replacement-session';
    return;
  }
  res.end('{"ok":true}');
});
const gateway=createServer((req,res)=>{res.setHeader('Content-Type','application/json');if(req.url==='/health')res.end('{"service":"LineBridge","status":"running"}');else{res.statusCode=404;res.end('{}');}});
const listen=(server,port)=>new Promise((resolve,reject)=>{server.once('error',reject);server.listen(port,'127.0.0.1',resolve);});
const close=server=>new Promise(resolve=>server.listening?server.close(resolve):resolve());
try{
  if(process.env.SMOKE_FIXTURE_STARTUP_FAILURE==='1')throw new Error('synthetic startup failure');
  await listen(admin,adminPort);await listen(gateway,gatewayPort);
  await writeFile(join(data,'service.json'),JSON.stringify({runtime:'node',pid:process.pid,instance,adminPort,gatewayPort,dataDir:data,...metadataPatch}));
}catch(error){await close(gateway);await close(admin);console.error(error.message);process.exit(1);}
const shutdown=async()=>{await close(gateway);await close(admin);process.exit(0);};
process.on('SIGTERM',shutdown);process.on('SIGINT',shutdown);
