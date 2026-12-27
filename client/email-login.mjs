// `linebridge login`: the password comes from a hidden terminal prompt or stdin, never argv,
// and goes only to the loopback admin API of this data directory's service.
const MAX_PASSWORD=128;
const PUBLIC_LOGIN_ERRORS=new Set(['invalid_input','invalid_json','invalid_account','account_not_found','login_in_progress','email_login_rejected','login_required','line_login_failed','service_stopping']);
const inputError=(code,message)=>Object.assign(new Error(message),{code});
const failed=(error,account)=>({status:'error',error,...(account===undefined?{}:{accountId:account})});
const publicError=(body,fallback='login_failed')=>PUBLIC_LOGIN_ERRORS.has(body?.error)?body.error:fallback;
const object=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);

export async function readPassword({stdin=process.stdin,stderr=process.stderr,fromStdin=false}={}) {
  if(fromStdin){
    let text='';stdin.setEncoding('utf8');
    try{for await(const chunk of stdin){text+=chunk;if(text.length>MAX_PASSWORD+2)throw inputError('invalid_input','The password from stdin is too long.');}}
    catch(error){if(error?.code==='invalid_input')throw error;throw inputError('password_input_failed','The password input could not be read.');}
    const value=text.replace(/\r?\n$/,'');if(value.length>MAX_PASSWORD||/[\r\n]/.test(value))throw inputError('invalid_input','Read exactly one password line of at most 128 characters from stdin.');return value;
  }
  if(!stdin.isTTY||typeof stdin.setRawMode!=='function')throw inputError('password_input_failed','No terminal for a hidden password prompt. Pipe the password with --password-stdin instead.');
  stderr.write('LINE password: ');
  return new Promise((resolve,reject)=>{
    let value='',finished=false,rawChanged=false;const wasRaw=stdin.isRaw===true,wasFlowing=stdin.readableFlowing===true;
    // TTY 關閉時可能連續觸發多個事件，僅還原一次並隱藏原始錯誤。
    const done=error=>{
      if(finished)return;finished=true;
      for(const [event,listener] of [['data',onData],['end',onEnd],['close',onEnd],['error',onError]])stdin.off(event,listener);
      if(rawChanged)try{stdin.setRawMode(false);}catch{}
      if(!wasFlowing)stdin.pause();
      try{stderr.write('\n');}catch{}
      error?reject(error):resolve(value);
    };
    const onData=chunk=>{
      for(const c of String(chunk)){
        if(c==='\r'||c==='\n')return done();
        if(c==='\u0003'||c==='\u0004')return done(inputError('login_cancelled','Login cancelled.'));
        if(c==='\u007f'||c==='\b')value=value.slice(0,-1);
        else if(c>=' '){if(value.length>=MAX_PASSWORD)return done(inputError('invalid_input','The password is too long.'));value+=c;}
      }
    };
    const onEnd=()=>done(inputError('login_cancelled','Login cancelled.'));
    const onError=()=>done(inputError('password_input_failed','The password input could not be read.'));
    stdin.on('data',onData);stdin.once('end',onEnd);stdin.once('close',onEnd);stdin.once('error',onError);
    try{if(!wasRaw){stdin.setRawMode(true);rawChanged=true;}stdin.setEncoding('utf8');stdin.resume();}
    catch{done(inputError('password_input_failed','The password input could not be read.'));}
  });
}

// Starts the login, shows the phone PIN on stderr and waits for the outcome. Resolves to one JSON-ready value.
export async function emailLogin({post,get,account,email,password,stderr=process.stderr,intervalMs=1500,timeoutMs=300000,sleep=ms=>new Promise(r=>setTimeout(r,ms))}) {
  const loginPath=`/admin/accounts/${encodeURIComponent(account)}/login`;let started;
  try{started=await post(loginPath,{method:'email',email,password});}catch{return failed('service_unavailable',account);}
  if(!started?.ok)return failed(publicError(started?.body),account);
  if(!object(started.body)||started.body.status!=='awaiting_login')return failed('login_state_invalid',account);
  let shown=null;
  for(const end=Date.now()+timeoutMs;Date.now()<end;){
    let state;try{state=await get(loginPath);}catch{return failed('service_unavailable',account);}
    if(!state?.ok)return failed(publicError(state?.body),account);
    if(!object(state.body)||!['awaiting_login','connecting','connected','error','disconnected'].includes(state.body.status)||state.body.pin!=null&&(typeof state.body.pin!=='string'||!/^\d{6}$/.test(state.body.pin)))return failed('login_state_invalid',account);
    const {status,pin,error}=state.body;
    if(pin&&pin!==shown){shown=pin;stderr.write(`Enter PIN ${pin} in LINE on your phone to approve this device.\n`);}
    if(status==='connected')return {status:'connected',accountId:account};
    if(status==='error'||status==='disconnected')return failed(publicError({error},'line_login_failed'),account);
    await sleep(intervalMs);
  }
  let cancelled=false;
  try{const response=await post(`/admin/accounts/${encodeURIComponent(account)}/disconnect`,{});cancelled=response?.ok===true&&object(response.body)&&response.body.ok===true;}catch{}
  return {...failed('login_timeout',account),message:cancelled?'No phone approval within 5 minutes; the login attempt was cancelled.':'No phone approval within 5 minutes; the login attempt may still be active.'};
}
