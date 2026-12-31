import {request as httpsRequest} from 'node:https';
import {Resolver} from 'node:dns/promises';
import assert from 'node:assert/strict';
// HTTP 閘道的目錄與 stdio 唯讀子集不同。逐名驗證，避免工具數沒變卻選錯工具。
export function assertHttpTools({tools}){
  assert.deepEqual(tools.map(tool=>tool.name).sort(),[
    'line_get_send_receipt','line_get_version','line_knowledge','line_list_accounts','line_list_chats','line_poll_events',
    'line_read_audio','line_read_image','line_read_messages','line_save_knowledge','line_search_messages','line_send_flex','line_send_message'
  ]);
}
export function nativeFetch(request,hostname,options={}){
  return async(input,init={})=>{
    const original=input instanceof Request?input:null,url=new URL(original?original.url:input);assert.equal(url.hostname,hostname);
    const headers=Object.fromEntries(new Headers(init.headers??original?.headers));
    const body=init.body??(original?.body?await original.arrayBuffer():null);
    return new Promise((resolve,reject)=>{const req=request(url,{method:init.method??original?.method??'GET',headers,signal:init.signal??original?.signal,...(options.lookup?{lookup:options.lookup}:{})},res=>{const chunks=[];res.on('data',v=>chunks.push(v));res.on('error',reject);res.on('end',()=>resolve(new Response([204,205,304].includes(res.statusCode)?null:Buffer.concat(chunks),{status:res.statusCode,headers:res.headers})));});req.on('error',reject);if(body)req.write(typeof body==='string'?body:Buffer.from(body));req.end();});
  };
}
export async function publicFetch(hostname){
  const resolver=new Resolver();resolver.setServers(['1.1.1.1']);const [address]=await resolver.resolve4(hostname);assert.ok(address);
  return nativeFetch(httpsRequest,hostname,{lookup:(_host,opts,cb)=>cb(null,opts.all?[{address,family:4}]:address,4)});
}
