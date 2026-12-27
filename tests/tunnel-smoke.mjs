// Explicit live Cloudflare smoke check. Uses a disposable, synthetic-only database.
import assert from 'node:assert/strict';
import {seedSyntheticMonitor} from './synthetic-monitor-fixture.mjs';
import {lookup,Resolver} from 'node:dns/promises';
import {request as httpsRequest} from 'node:https';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {assertHttpTools} from './tunnel-transport.mjs';
import {startSmokeService} from './smoke-service.mjs';
let service,client;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function dohFetchFor(hostname) {
  let address;
  for(let i=0;i<40;i++){
    const result=await fetch(`https://cloudflare-dns.com/dns-query?name=${hostname}&type=A`,{headers:{Accept:'application/dns-json'}}).then(r=>r.json());
    address=result.Answer?.find(a=>a.type===1)?.data;if(address)break;await wait(2000);
  }
  assert.match(address||'',/^\d+\.\d+\.\d+\.\d+$/,'DoH did not resolve the Quick Tunnel');
  // Test-only resolver override. TLS still verifies the original hostname; no OS DNS changes.
  return async(input,init={})=>{
    const url=new URL(input instanceof Request?input.url:input);assert.equal(url.hostname,hostname);assert.equal(url.protocol,'https:');
    const reqInput=input instanceof Request?input:null;
    const headers=Object.fromEntries(new Headers(init.headers||reqInput?.headers));
    const body=init.body??(reqInput&&reqInput.body?await reqInput.arrayBuffer():null);
    return new Promise((resolve,reject)=>{
      const req=httpsRequest(url,{method:init.method||reqInput?.method||'GET',headers,signal:init.signal||reqInput?.signal,lookup:(_host,opts,cb)=>cb(null,opts.all?[{address,family:4}]:address,4)},res=>{
        const chunks=[];res.on('data',c=>chunks.push(c));res.on('end',()=>{const status=res.statusCode;resolve(new Response([204,205,304].includes(status)?null:Buffer.concat(chunks),{status,headers:res.headers}));});res.on('error',reject);
      });req.on('error',reject);if(body)req.write(typeof body==='string'?body:Buffer.from(body));req.end();
    });
  };
}
try {
  service=await startSmokeService({prefix:'linebridge-tunnel-test-'});const {data,call}=service;
  const account=await call('/accounts','POST',{label:'synthetic tunnel check',kind:'demo'});
  seedSyntheticMonitor(data,account.id);await call(`/accounts/${account.id}/monitor`,'POST',{enabled:true});
  await call(`/accounts/${account.id}/chats/demo-group/messages`,'POST',{text:'tunnel multilingual 會議 مرحبا 🦜',idempotencyKey:'tunnel-synthetic-0001'});
  const token=await call('/tokens','POST',{name:'synthetic reader',days:1,grants:[{accountId:account.id,read:true,send:false}]});
  await call('/tunnel','PUT',{provider:'cloudflare_quick'});
  await call('/tunnel/start','POST',{});
  let tunnel;
  for(let i=0;i<60;i++){tunnel=(await call('/state')).tunnel;if(tunnel.connected&&tunnel.url)break;if(tunnel.status==='failed')throw new Error('cloudflared exited before connecting');await wait(1000);}
  assert.equal(tunnel.connected,true,'Quick Tunnel did not become ready');assert.match(tunnel.url,/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/);
  if(process.env.LINE_BRIDGE_DNS_DIAGNOSTIC){
    const hostname=new URL(tunnel.url).hostname,resolver=new Resolver();resolver.setServers(['1.1.1.1']);
    const checks=await Promise.allSettled([lookup(hostname),resolver.resolve4(hostname)]);
    console.log('Synthetic Quick Tunnel DNS diagnostics:',hostname,checks.map(r=>r.status==='fulfilled'?r.value:r.reason.code));
  }
  const tunnelFetch=process.env.LINE_BRIDGE_TUNNEL_DOH?await dohFetchFor(new URL(tunnel.url).hostname):fetch;
  let health,lastError;
  for(let i=0;i<45;i++){try{health=await tunnelFetch(`${tunnel.url}/health`,{signal:AbortSignal.timeout(6000)});if(health.ok)break;lastError=`HTTP ${health.status}`;}catch(error){lastError=error.cause?.code||error.message;}await wait(2000);}
  assert.equal(health?.status,200,`Public endpoint did not respond: ${lastError}`);assert.equal((await health.json()).service,'LineBridge');
  assert.equal((await tunnelFetch(`${tunnel.url}/api/v1/accounts`)).status,401);
  const headers={Authorization:`Bearer ${token.token}`};
  const accounts=await tunnelFetch(`${tunnel.url}/api/v1/accounts`,{headers});assert.equal(accounts.status,200);assert.equal((await accounts.json()).length,1);
  assert.equal((await tunnelFetch(`${tunnel.url}/admin/state`,{headers})).status,404);
  client=new Client({name:'Quick Tunnel JSON MCP check',version:'1.0'});
  await client.connect(new StreamableHTTPClientTransport(new URL(`${tunnel.url}/mcp`),{requestInit:{headers},fetch:tunnelFetch}));
  assertHttpTools(await client.listTools());
  const search=await client.callTool({name:'line_search_messages',arguments:{query:'會議 مرحبا',mode:'all'}});assert.equal(search.isError,undefined);assert.equal(JSON.parse(search.content[0].text).results[0].message.text,'tunnel multilingual 會議 مرحبا 🦜');
  await client.close();client=null;
  await call('/tunnel/stop','POST',{});const stopped=(await call('/state')).tunnel;
  assert.equal(stopped.connected,false);assert.equal(stopped.url,null);assert.equal(stopped.hostname,'');
  console.log('Live Quick Tunnel: HTTPS ready, unauthenticated API denied, scoped API and JSON MCP multilingual archive search work, dashboard unavailable, stop clears URL. Synthetic accounts only.');
} finally {
  await client?.close().catch(()=>{});await service?.close();
}
