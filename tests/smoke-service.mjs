import {spawn} from 'node:child_process';
import {validPort} from '../server/service-location.mjs';
import {mkdtemp,readFile,realpath,rm} from 'node:fs/promises';
import {createServer} from 'node:net';
import {tmpdir} from 'node:os';
import {basename,dirname,join,resolve} from 'node:path';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const listen=(server,port=0)=>new Promise((ok,fail)=>{server.once('error',fail);server.listen(port,'127.0.0.1',ok);});
const closeServer=server=>new Promise(ok=>server.listening?server.close(ok):ok());
export async function freePorts(){
  for(let i=0;i<30;i++){const servers=[];try{
    const gateway=createServer();servers.push(gateway);await listen(gateway);const gatewayPort=gateway.address().port;if(gatewayPort>=65535)continue;
    const reserved=createServer();servers.push(reserved);await listen(reserved,gatewayPort+1);
    const admin=createServer();servers.push(admin);await listen(admin);return {adminPort:admin.address().port,gatewayPort};
  }catch{}finally{await Promise.all(servers.map(closeServer));}}
  throw new Error('找不到可供 smoke 測試獨占的 loopback 連接埠。');
}
function alive(child){if(!Number.isInteger(child.pid)||child.exitCode!==null||child.signalCode!==null)return false;try{process.kill(child.pid,0);return true;}catch{return false;}}
async function waitForExit(child,ms){if(!alive(child))return true;return new Promise(ok=>{const done=()=>{clearTimeout(timer);child.off('exit',done);ok(true);},timer=setTimeout(()=>{child.off('exit',done);ok(false);},ms);child.once('exit',done);});}
async function metadataFile(data){try{const text=await readFile(join(data,'service.json'),'utf8');return text.length<=16384?JSON.parse(text):null;}catch{return null;}}

export async function startSmokeService({root=process.cwd(),cli=join(root,'bin/linebridge.mjs'),prefix='linebridge-smoke-',timeoutMs=15000,trustLocal=false,adminPort,gatewayPort,env={}}={}){
  if(!/^[a-z0-9-]+-$/.test(prefix))throw new Error('Smoke 暫存目錄前綴格式無效。');
  if((adminPort===undefined)!==(gatewayPort===undefined))throw new Error('Smoke 測試必須同時指定兩個連接埠，或由 helper 一併配置。');
  if(adminPort===undefined)({adminPort,gatewayPort}=await freePorts());
  if(!validPort(adminPort)||!validPort(gatewayPort)||!validPort(gatewayPort+1)||adminPort===gatewayPort||adminPort===gatewayPort+1)throw new Error('Smoke 測試連接埠無效或互相碰撞。');
  const data=await mkdtemp(join(tmpdir(),prefix)),realData=await realpath(data),temporaryRoot=resolve(tmpdir());
  const child=spawn(process.execPath,[resolve(cli),'serve','--data-dir',data,'--admin-port',String(adminPort),'--gateway-port',String(gatewayPort),trustLocal?'--trust-local':'--require-token'],{cwd:resolve(root),env:{...process.env,...env},stdio:'ignore',windowsHide:true});
  let spawnError,closed=false,cookie,instance;child.once('error',e=>{spawnError=e;});
  const admin=`http://127.0.0.1:${adminPort}`,gateway=`http://127.0.0.1:${gatewayPort}`;
  const request=(url,options={},ms=1000)=>fetch(url,{...options,redirect:'error',signal:AbortSignal.timeout(Math.max(1,ms))});
  const assertChild=()=>{if(spawnError)throw spawnError;if(!alive(child))throw new Error('Smoke 服務子程序已退出。');};
  // 僅啟動時允許等待檔案。取得身分後，即使原埠重新有人監聽，也不能換用新實例。
  const metadata=async()=>{
    assertChild();const value=await metadataFile(realData);
    if(!value){
      if(instance)throw new Error('Smoke 服務遺失原始 metadata。');
      return null;
    }
    if(value.runtime!=='node'||value.pid!==child.pid||typeof value.instance!=='string'||!value.instance||value.dataDir!==realData||value.adminPort!==adminPort||value.gatewayPort!==gatewayPort||instance&&value.instance!==instance)throw new Error('Smoke 服務 metadata 與本次子程序、資料目錄、連接埠或原始身分不符。');return value;
  };
  const verifyStatus=async(ms=1000)=>{
    await metadata();
    const response=await request(`${admin}/admin/status`,{headers:{Cookie:cookie}},ms);
    if(!response.ok)throw new Error(`Smoke dashboard session 驗證失敗（HTTP ${response.status}）。`);
    const status=await response.json();
    if(status.instance!==instance||status.dataDir!==realData)throw new Error('Smoke dashboard 身分與原始 metadata 不符。');
    await metadata();assertChild();
  };
  const close=async()=>{
    if(closed)return;closed=true;
    if(alive(child)){child.kill();if(!await waitForExit(child,5000)){child.kill('SIGKILL');if(!await waitForExit(child,5000))throw new Error('Smoke 服務子程序無法停止；保留其資料目錄。');}}
    // 只刪除本 helper 建立的暫存目錄，絕不採用 service.json 內可能遭置換的路徑。
    if(dirname(resolve(data))!==temporaryRoot||!basename(data).startsWith(prefix))throw new Error('拒絕清理無法確認擁有權的 smoke 資料目錄。');await rm(data,{recursive:true,force:true});
  };
  try{
    const deadline=performance.now()+timeoutMs;
    while(performance.now()<deadline){const value=await metadata();if(value){instance=value.instance;break;}await wait(50);}
    if(!instance)throw new Error('Smoke 服務未在期限內產生可驗證的 metadata。');
    const budget=()=>Math.min(1000,Math.max(1,Math.ceil(deadline-performance.now()))),page=await request(admin,{},budget());if(!page.ok)throw new Error(`Smoke dashboard 未就緒（HTTP ${page.status}）。`);
    const setCookie=page.headers.getSetCookie?.()[0]??page.headers.get('set-cookie');cookie=setCookie?.split(';')[0];if(!cookie||!/LineBridge/.test(await page.text()))throw new Error('Smoke dashboard 頁面或 session cookie 無法驗證。');
    await verifyStatus(budget());const health=await request(`${gateway}/health`,{},budget());if(!health.ok||(await health.json()).service!=='LineBridge')throw new Error('Smoke gateway 身分驗證失敗。');await verifyStatus(budget());
    const call=async(path,method='GET',value)=>{
      if(typeof path!=='string'||!path.startsWith('/')||path.startsWith('//'))throw new Error('Smoke 管理路徑無效。');
      await verifyStatus();
      const response=await request(`${admin}/admin${path}`,{method,headers:{Cookie:cookie,Origin:admin,'X-Line-Bridge':'dashboard','Content-Type':'application/json'},...(value===undefined?{}:{body:JSON.stringify(value)})},5000);
      if(!response.ok)throw new Error(`Smoke 管理操作失敗（HTTP ${response.status}）。`);
      return response.json();
    };
    return {gateway,data,call,close};
  }catch(error){await close();throw error;}
}
