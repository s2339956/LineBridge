import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {BaseStorage} from '@evex/linejs/storage';
import {LineDriver} from '../server/drivers.mjs';
import {HubError,SendRejectedError,publicError} from '../server/errors.mjs';
import {LiveMonitor} from './monitor.mjs';
import {accountCheckError} from '../server/account-health.mjs';

// This process owns only LINE RPCs. The parent owns policy, storage and HTTP.
// stdout is a private JSON pipe; never attach the adapter's raw logging events.
console.log=()=>{};console.error=()=>{};
const drivers=new Map(),writes=new Map(),monitors=new Map(),controlJobs=new Map(),sessions=new WeakMap();
const jobs=new Set();let closing=false;
const controlMethods=new Set(['connect','disconnect','monitor_start','monitor_stop','monitor_update','monitor_interval','monitor_talk_recovery','monitor_talk_send_hint']);
const recoveryModes=new Set(['off','observe','active']);
const validId=value=>typeof value==='string'&&value.length>0&&value.length<=150&&value.trim()===value&&!/[\u0000-\u001f\u007f]/u.test(value);
function control(accountId,operation){
  const job=(controlJobs.get(accountId)??Promise.resolve()).catch(()=>{}).then(operation);
  controlJobs.set(accountId,job);
  const settled=()=>{if(controlJobs.get(accountId)===job)controlJobs.delete(accountId);};
  void job.then(settled,settled);return job;
}
async function stopMonitor(accountId){
  const monitor=monitors.get(accountId);monitor?.stop();await monitor?.done();monitors.delete(accountId);
}
// readline also ends a line at U+2028/U+2029, which JSON.stringify leaves raw.
const separators=new RegExp(`[${String.fromCharCode(0x2028,0x2029)}]`,'g');
function emit(value,checkPage=false){
  const line=JSON.stringify(value,(_,v)=>typeof v==='bigint'?{$bigint:String(v)}:v).replace(separators,c=>`\\u${c.charCodeAt(0).toString(16)}`);
  // 父端會結束送出超長行的子程序。先檢查最終轉義長度，避免單次對帳中斷整台服務的收訊。
  if(checkPage&&line.length>2_000_000)throw new HubError(502,'protocol_mismatch','The requested history page exceeds the local limit.');
  return process.stdout.write(line+'\n');
}
function authorizeDispatch(id){
  return new Promise((resolve,reject)=>{
    const denied=()=>reject(new SendRejectedError(403,'send_authorization_revoked','Send authorization expired or changed during preparation. No message was sent.'));
    const timer=setTimeout(()=>{writes.delete(id);denied();},5000);
    writes.set(id,{resolve:()=>{clearTimeout(timer);resolve();},reject:()=>{clearTimeout(timer);denied();}});
    emit({type:'authorize_send',id});
  });
}
class PipeStorage extends BaseStorage {
  constructor(accountId,initial){super();this.accountId=accountId;this.data=new Map(Object.entries(initial));}
  async get(key){return this.data.get(key);}
  async set(key,value){await this.persist('set',key,value);this.data.set(key,value);}
  async delete(key){await this.persist('delete',key);this.data.delete(key);}
  async clear(){for(const key of this.data.keys())await this.delete(key);}
  getAll(){return Object.fromEntries(this.data);}
  async migrate(storage){for(const [key,value] of this.data)await storage.set(key,value);}
  async persist(operation,key,value){
    const id=randomUUID();
    return new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>{writes.delete(id);reject(new Error('vault_write_failed'));},10000);
      writes.set(id,{resolve:()=>{clearTimeout(timer);resolve();},reject:()=>{clearTimeout(timer);reject(new Error('vault_write_failed'));}});
      emit({type:'storage',id,accountId:this.accountId,operation,key,value});
    });
  }
}
async function handle(request){
  const {id,method,params={}}=request,accountId=params.accountId;
  try{
    let result;
    const operation=async()=>{
    if(closing)throw new HubError(503,'service_stopping','The LINE worker is draining.');
    if(method==='connect'){
      await stopMonitor(accountId);
      if(closing)throw new HubError(503,'service_stopping','The LINE worker is draining.');
      drivers.get(accountId)?.stop();
      const storage=new PipeStorage(accountId,params.storage ?? {});
      let driver;
      const event=(event,value)=>{if(drivers.get(accountId)===driver)emit({type:'event',accountId,event,value});};
      driver=new LineDriver(params.account,storage,{qr:v=>event('qr',v),pin:v=>event('pin',v),fault:v=>event('fault',v)});sessions.set(driver,params.session);
      // Do not hold the lifecycle queue during login: disconnect/reconnect must
      // still be able to cancel an outstanding QR or token request.
      drivers.set(accountId,driver);result=driver.login(params.email?{email:params.email.email,password:params.email.password}:!!params.qr);
    }else{
      const driver=drivers.get(accountId);if(!driver)throw new HubError(409,'account_disconnected','Account is not connected.');
      const talkMonitor=chatId=>{
        if(!validId(params.session)||!Number.isSafeInteger(params.monitorRevision)||params.monitorRevision<0)
          throw new HubError(400,'invalid_input','Invalid recovery control.');
        // 每次控制都重驗目前的私有 session、driver、世代與指定房，避免佇列等待期間套用到替代監聽。
        if(sessions.get(driver)!==params.session)
          throw new HubError(409,'talk_monitor_changed','The Talk monitor changed.');
        const monitor=monitors.get(accountId),chat=chatId===undefined?undefined:monitor?.allowed?.get(chatId);
        if(!monitor?.active||monitor.driver!==driver||monitor.monitorRevision!==params.monitorRevision||
          (chatId===undefined?![...monitor.allowed.values()].some(value=>['direct','group'].includes(value?.kind)):!['direct','group'].includes(chat?.kind)))
          throw new HubError(409,'talk_monitor_changed','The Talk monitor changed.');
        return monitor;
      };
      switch(method){
        // A superseded parent stub may disconnect only its own session.
        case 'disconnect':if(params.session!==undefined&&sessions.get(driver)!==params.session){result={ok:true};break;}await stopMonitor(accountId);driver.stop();drivers.delete(accountId);result={ok:true};break;
        case 'check':result=await driver.check();break;
        case 'discover':result=await driver.discover();break;
        case 'read':result=await driver.read(params.chat,params.limit,params.cursor);break;
        case 'recent_talk_ids':
        case 'recent_talk':{
          if(sessions.get(driver)!==params.session)throw new HubError(409,'account_disconnected','The account session changed.');
          result=method==='recent_talk_ids'?await driver.recentTalkIds(params.chat,params.limit):await driver.recentTalk(params.chat,params.limit);
          // RPC 完成時再確認一次，避免重連競態把舊 session 的頁面交給新連線。
          if(drivers.get(accountId)!==driver||sessions.get(driver)!==params.session)throw new HubError(409,'account_disconnected','The account session changed.');
          if(!Array.isArray(result))throw new HubError(502,'protocol_mismatch','LINE returned an unexpected history response.');
          break;
        }
        case 'media':result=await driver.media(params.chat,params.message);break;
        case 'send_flex':result=await driver.sendFlex(params.chat,params.input,()=>authorizeDispatch(id));break;
        case 'resolve_names':result=await driver.resolveMessageNames(params.chat,(params.messages ?? []).slice(0,100));break;
        case 'text_capability':result=await driver.textCapability(params.chat);break;
        case 'send':result=await driver.send(params.chat,params.text,params.options,()=>authorizeDispatch(id));break;
        case 'monitor_start':{
          await stopMonitor(accountId);
          if(closing)throw new HubError(503,'service_stopping','The LINE worker is draining.');
          if(params.reset)for(const key of Object.keys(driver.storage.getAll()))if(key.startsWith('monitor.'))await driver.storage.delete(key);
          if(closing)throw new HubError(503,'service_stopping','The LINE worker is draining.');
          const notify=(event,value)=>emit({type:'event',accountId,event,value,monitorRevision:params.monitorRevision});
          const monitor=new LiveMonitor(driver,notify,async(chatId,message,timing)=>{
            const ackId=randomUUID();return new Promise((resolve,reject)=>{
              const timer=setTimeout(()=>{writes.delete(ackId);reject(new Error('capture_failed'));},10000);
              writes.set(ackId,{resolve:receipt=>{clearTimeout(timer);resolve(receipt);},reject:()=>{clearTimeout(timer);reject(new Error('capture_failed'));}});
              emit({type:'capture',id:ackId,accountId,chatId,message,...(timing?{pollStartedAt:timing.pollStartedAt,monitorRevision:params.monitorRevision}:{})});
            });
          },{onTalkSamples:rows=>notify('talk_samples',rows),onTalkProgress:value=>notify('talk_progress',value),refreshIntervalMs:params.refreshIntervalMs,diagnostics:process.env.LINE_BRIDGE_MONITOR_DIAGNOSTICS==='1'});monitor.monitorRevision=params.monitorRevision;monitor.update(params.chats ?? []);monitors.set(accountId,monitor);result={ok:true};break;
        }
        case 'monitor_talk_probe':{
          const monitor=monitors.get(accountId);
          result=monitor&&sessions.get(driver)===params.session&&monitor.monitorRevision===params.monitorRevision?await monitor.probeTalk(params.lastAttemptAt):null;
          break;
        }
        case 'monitor_talk_recovery':{
          if(!recoveryModes.has(params.mode))throw new HubError(400,'invalid_input','Invalid recovery control.');
          const monitor=talkMonitor();result={mode:monitor.setRecoveryMode(params.mode)};break;
        }
        case 'monitor_talk_send_hint':{
          if(!validId(params.chatId)||!validId(params.messageId))throw new HubError(400,'invalid_input','Invalid recovery control.');
          talkMonitor(params.chatId).hintTalkSend(params.chatId,params.messageId);result={ok:true};break;
        }
        case 'monitor_update':monitors.get(accountId)?.update(params.chats ?? []);result={ok:true};break;
        case 'monitor_interval':monitors.get(accountId)?.setRefreshInterval(params.refreshIntervalMs);result={ok:true};break;
        case 'monitor_stop':await stopMonitor(accountId);result={ok:true};break;
        default:throw new Error('Unknown worker operation');
      }
    }
    };
    // ACKs stay outside this queue so an old monitor can finish durable writes
    // before its replacement starts. Different accounts also remain independent.
    if(controlMethods.has(method))await control(accountId,operation);else await operation();
    result=await result;
    emit({type:'result',id,result},method==='recent_talk'||method==='recent_talk_ids');
  }catch(error){
    const checked=method==='check'?accountCheckError(error):error,safe=publicError(checked);
    emit({type:'result',id,error:{status:safe.status,code:safe.code,message:safe.message,rejected_send:error instanceof SendRejectedError,...(method==='check'?{accountDiagnostic:checked.accountDiagnostic}:{})}});
  }
}
const input=createInterface({input:process.stdin,crlfDelay:Infinity});
async function shutdown(){
  if(closing)return;closing=true;
  for(const monitor of monitors.values())monitor.stop();
  // Cancel login waits, but let already dispatched work report its outcome.
  for(const driver of drivers.values())if(!driver.ready)driver.stop();
  await Promise.allSettled([...jobs]);
  await Promise.allSettled([...monitors.values()].map(monitor=>monitor.done()));
  for(const driver of drivers.values())driver.stop();
  // Storage/capture ACKs are still handled by the input loop while draining.
  while(writes.size)await new Promise(resolve=>setTimeout(resolve,10));
  emit({type:'shutdown_complete'});input.close();process.stdin.destroy();
}
input.on('line',line=>{
  if(line.length>2_000_000){process.exit(2);return;}
  try{const message=JSON.parse(line,(_,v)=>v&&typeof v==='object'&&'$bigint'in v?BigInt(v.$bigint):v);
    if(['storage_ack','capture_ack','authorize_send_ack'].includes(message.type)){const pending=writes.get(message.id);writes.delete(message.id);message.ok?pending?.resolve(message.receipt):pending?.reject();}
    else if(message.type==='shutdown')void shutdown();
    else {const job=handle(message);jobs.add(job);void job.finally(()=>jobs.delete(job));}
  }catch{process.exit(2);}
});
input.on('close',()=>{if(closing)return;for(const m of monitors.values())m.stop();for(const d of drivers.values())d.stop();process.exit(0);});
