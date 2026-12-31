// 只整理本機已授權的封存。規則只建立有來源的候選，不會發送、下單或推定已成交。

const controlCharacters=/[\u0000-\u001f\u007f]/gu;
const lowValue=/^(?:ok(?:ay)?|thanks?|thank you|收到|了解|好的?|好喔|沒問題|哈哈+|呵呵+|lol+|嗯+|👍+|👌+)[\s.!！?？。]*$/iu;
// 長串笑聲只匹配一次，避免後接實質內容時反覆回溯，拖慢同一程序的收訊。
const lowChatter=/^(?:哈{2,}|呵{2,}|lol+)(?:[，,、\s]*(?:晚點聊|先這樣|再聊|掰掰|笑死))*[\s.!！?？。]*$/iu;
const genericAssignee=/^(?:你|您|我|我們|大家|團隊|對方|you|we|us|team|someone|everyone|all)$/iu;
const priceWords=/(?:價格|報價|費用|金額|收費|成本|售價|單價|總價|預算|訂金|押金|價錢|款項|合計|總共|共|price|quote|cost|fee|amount|charge|rate|budget|deposit|total|subtotal|grand\s+total|per\s+(?:month|day|unit)|monthly)/iu;
const codeOrContactWords=/(?:電話|手機|聯絡|驗證碼|驗證|一次性密碼|otp|密碼|訂單(?:編號|號)?|編號|郵遞區號|郵編|日期|時間|account\s*(?:id|number)?|order\s*(?:id|number)|verification\s*(?:code|number)|one[- ]time\s+password|phone|telephone|mobile|date|time)/iu;
const currencyPattern=/(?:US\$|\$US|NT\$|\$NT|USD|TWD|NTD|EUR|GBP|JPY|CNY|AUD|CAD|HKD|SGD|RMB|VND|越南盾|越南幣|đồng|₫|€|£|¥|新台幣|台幣|臺幣|美元|歐元|英鎊|日圓|日元|人民幣|澳幣|港幣|新加坡幣|元|\$)/iu;
const prefixPattern=new RegExp(currencyPattern.source+'$','iu');
const suffixPattern=new RegExp('^'+currencyPattern.source,'iu');
const pricePrefix=new RegExp(priceWords.source+'(?:為|是|約|含稅|[:：=])? *$','iu');
const currencyCodes=[
  [/^(?:VND|越南盾|越南幣|đồng|₫)$/iu,'VND'],
  [/^(?:US\$|\$US|USD|美元)$/iu,'USD'],[/^(?:NT\$|\$NT|TWD|NTD|新台幣|台幣|臺幣)$/iu,'TWD'],
  [/^(?:EUR|€|歐元)$/iu,'EUR'],[/^(?:GBP|£|英鎊)$/iu,'GBP'],[/^(?:JPY|日圓|日元)$/iu,'JPY'],
  [/^(?:CNY|RMB|人民幣)$/iu,'CNY'],[/^(?:AUD|澳幣)$/iu,'AUD'],[/^CAD$/iu,'CAD'],
  [/^(?:HKD|港幣)$/iu,'HKD'],[/^(?:SGD|新加坡幣)$/iu,'SGD'],[/^(?:\$|¥|元)$/iu,'UNKNOWN']
];

function clean(value,max=1000){
  return String(value??'').replace(controlCharacters,' ').replace(/\s+/gu,' ').trim().slice(0,max).trim();
}

// due 與暱稱是來源欄位，保留原本的大小寫與內部空白，只移除控制字元及外側空白。
function rawText(value,max=1000){
  return String(value??'').replace(controlCharacters,' ').trim().slice(0,max).trim();
}

function readable(message){
  return message?.unreadable!==true&&typeof message?.text==='string'&&clean(message.text).length>0;
}

function lowValueText(text){
  const value=clean(text);
  return !value||lowValue.test(value)||lowChatter.test(value)||!/[A-Za-z\d\u00c0-\uffff]/u.test(value);
}

function has(pattern,text){
  pattern.lastIndex=0;
  return pattern.test(text);
}

function item(kind,title,source,detail,extra={}){
  const result={kind,title:clean(title,180),sources:[source],...extra};
  if(detail!==undefined)result.detail=clean(detail,1000);
  return result;
}

function snippet(text,max=360){
  return clean(text,max);
}

function isQuestion(text){
  const value=clean(text);
  if(!value||lowValueText(value))return false;
  if(/[?？]/u.test(value))return true;
  return has(/(?:請問|是否|能否|可否|可以嗎|行嗎|好嗎|什麼|哪裡|何時|幾點|多少|怎麼|為何|為什麼|有沒有|可不可以)/iu,value)||has(/^(?:please\s+confirm|let\s+me\s+know|can|could|would|will|is|are|do|does|did|when|where|what|which|who|how|confirm\s+whether)\b/iu,value);
}

function isTask(text){
  const value=clean(text);
  if(!value||lowValueText(value))return false;
  if(/(?:請(?!問)|麻煩|待辦|負責|需要|須於|務必|截止|期限|\b(?:please|need to|action item|to[- ]?do|task|assigned to|owner|follow up)\b)/iu.test(value))return true;
  if(/(?:已(?:經)?(?:完成|確認|處理|寄出|交付|提供|回覆|更新)|(?:取消|無需|不用|不必)|\b(?:sent|confirmed|done|completed|cancelled)\b)/iu.test(value))return false;
  return /(?:跟進|追蹤|提醒|(?:明天|今天|後天|週[一二三四五六日天]|前|要|將|會)(?:再|請|先)?(?:完成|提供|確認|回覆|處理|安排|更新|整理|交付|寄出)|^(?:send|provide|confirm|review|prepare|deliver|complete|finish|reply|respond|schedule|book)\b)/iu.test(value);
}

function extractDue(text){
  const value=clean(text,1000);
  const patterns=[
    /(?:截止(?:日期)?|期限(?:為|是)?|最晚(?:於)?|於|在)\s*((?:\d{4}\s*[年/-]\s*\d{1,2}\s*[月/-]\s*\d{1,2}\s*日?)|(?:\d{1,2}\s*[月/-]\s*\d{1,2}\s*日?)|(?:\d{1,2}\s*\/\s*\d{1,2})|(?:週|周)[一二三四五六日天0-6]|(?:本週|下週)[一二三四五六日天0-6]?|今天|明天|後天)/iu,
    /((?:本|下)?[週周][一二三四五六日天]|今天|明天|後天|(?:\d{4}[年/-])?\d{1,2}[月/-]\d{1,2}日?(?=前|截止))/u,
    /\b(?:by|before|due(?:\s+(?:on|date))?|deadline\s*[:：]?|on)\s+((?:\d{4}-\d{1,2}-\d{1,2})|(?:[A-Za-z]{3,9}\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?)|(?:(?:next|this)\s+)?(?:Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?|Sun(?:day)?)|today|tomorrow|EOD|end\s+of\s+(?:day|week))\b/iu
  ];
  for(const pattern of patterns){
    const match=pattern.exec(value);
    if(match)return rawText(match[1],80).replace(/[，,。.!！?？;；]+$/u,'');
  }
  return undefined;
}

function assigneeValue(value){
  const result=rawText(value,100),comparison=result.replace(/^[@#]/u,'');
  return result&&!genericAssignee.test(comparison)&&!/^(?:於|在|麻煩|協助|幫忙|今天|明天|後天|下?[週周]|確認|提供|負責|安排|問|回覆|完成|處理|更新|整理|寄出)/u.test(comparison)?result:undefined;
}

function extractAssignee(text){
  const value=clean(text,1000);
  const mention=/(?:^|\s)@([A-Za-z\d._-]{1,40})/u.exec(value);
  if(mention)return assigneeValue(mention[1]);
  const chinese=/(?:請|麻煩|由|交給)\s*@?([A-Za-z\u4e00-\u9fff][A-Za-z\u4e00-\u9fff\d._ -]{0,30}?)(?=\s*(?:於|在|負責|處理|提供|確認|回覆|完成|整理|更新|交付|寄出|$))/u.exec(value);
  if(chinese){const result=assigneeValue(chinese[1]);if(result)return result;}
  const responsibility=/([A-Za-z\u4e00-\u9fff][A-Za-z\u4e00-\u9fff\d._ -]{0,30}?)\s*(?:負責|owner\b|assigned\s+to\b)/iu.exec(value);
  if(responsibility){const result=assigneeValue(responsibility[1]);if(result)return result;}
  const namedRequest=/^(?:@?)([A-Za-z][A-Za-z\d._-]*(?:\s+[A-Za-z][A-Za-z\d._-]*){0,2})\s*[,：:]\s*(?:please\s+)?/iu.exec(value);
  if(namedRequest){const result=assigneeValue(namedRequest[1]);if(result)return result;}
  const english=/\b(?:assigned\s+to|owner\s*[:：]?|for)\s+([A-Za-z][A-Za-z\d._-]*(?:\s+[A-Za-z][A-Za-z\d._-]*){0,2})\b/iu.exec(value);
  if(english){const result=assigneeValue(english[1]);if(result&&!/^(?:quote|the|this|that)$/iu.test(result))return result;}
  return undefined;
}

function topicFromText(text){
  let value=clean(text,180).replace(/^(?:請|麻煩|請協助|需要|待辦|please|could\s+you|can\s+you|would\s+you)\s*/iu,'').trim();
  return value||clean(text,180);
}

function isRequirement(text){
  const value=clean(text);
  return !!value&&!lowValueText(value)&&has(/(?:需求[：:]|需求變更|規格變更|希望(?:可以|能|新增|改為)|改為|改成|調整為|變更為|修改為|改用|新增|移除|取消|更新規格|requirement\s+(?:changed|updated|revised)|spec(?:ification)?\s+(?:changed|updated|revised)|scope\s+(?:changed|updated)|feature\s+(?:changed|updated)|\b(?:change(?:d)?|revis(?:e|ed|ion)|add(?:ed)?|remove(?:d)?|cancel(?:led)?)\b)/iu,value);
}

function extractRequirementSubject(text){
  const value=clean(text,1000);
  const patterns=[
    /(?:需求變更|規格變更|需求[：:])\s*[:：]?\s*([^，,。；;!?？\n]{2,120})/u,
    /(?:改為|改成|調整為|變更為|修改為|改用)\s*([^，,。；;!?？\n]{2,120})/u,
    /(?:新增|移除|取消)\s*(?:需求|規格|功能)?\s*[:：]?\s*([^，,。；;!?？\n]{2,120})/u,
    /\b(?:requirement|spec(?:ification)?|scope|feature)\s+(?:changed|updated|revised)\s*(?:to|:)?\s*([^,.;!?]{2,120})/iu,
    /\b(?:change|update|revise|add|remove|cancel)(?:d|ed|s)?\s+(?:the\s+)?(?:requirement|spec(?:ification)?|scope|feature)?\s*(?:to|:)?\s*([^,.;!?]{2,120})/iu
  ];
  for(const pattern of patterns){
    const match=pattern.exec(value);
    if(match){const subject=clean(match[1],120).replace(/[，,。.!！?？;；]+$/u,'');if(subject)return subject;}
  }
  // 主題欄位比待辦標題短，未辨識到片語時沿用相同的長度上限。
  return clean(topicFromText(value),120);
}

function normalizeAmount(raw){
  const value=String(raw).replace(/,/gu,'');
  let [integer,fraction]=value.split('.');
  if(!integer||integer.length>16||!/^\d+$/u.test(integer)||fraction!==undefined&&!/^\d{1,4}$/u.test(fraction))return undefined;
  integer=integer.replace(/^0+(?=\d)/u,'');
  if(Number(integer)===0&&(!fraction||Number(fraction)===0))return undefined;
  return fraction===undefined?integer:`${integer}.${fraction}`;
}

function currencyCode(marker){
  const value=clean(marker,50);
  for(const [pattern,code] of currencyCodes)if(pattern.test(value))return code;
  return 'UNKNOWN';
}

// 只換算明確的中文數量單位，採十進位字串避免浮點數捨入。
function scaleAmount(raw,power){
  const value=normalizeAmount(raw);
  if(!value||!power)return value;
  const [whole,part='']=value.split('.');
  const tail=part.slice(power);
  return normalizeAmount(whole+part.slice(0,power).padEnd(power,'0')+(tail?'.'+tail:''));
}
function moneyCandidates(text){
  const value=clean(text,2000),matches=[];
  // 貨幣或價目詞必須緊鄰數字。不能把同一句的型號、稅率、數量或電話誤當報價。
  const numberPattern=/(?<![\d,./-])(?:\d{1,3}(?:,\d{3})+|\d{1,3}(?:\.\d{3}){2,}|\d+)(?:\.\d{1,4})?(?![\d/:-]|[.,]\d)/gu;
  for(const match of value.matchAll(numberPattern)){
    const raw=match[0],start=match.index;
    const before=value.slice(Math.max(0,start-60),start).trimEnd(),after=value.slice(start+raw.length,start+raw.length+30).trimStart();
    if(/^[%％]|^(?:件|人|個|台|號|日|月|年|時|點|次|份|套)(?!幣)/u.test(after))continue;
    const unit=/^[千萬億]/u.exec(after)?.[0],power=unit?{千:3,萬:4,億:8}[unit]:0;
    const prefix=prefixPattern.exec(before)?.[0],suffix=suffixPattern.exec(after.slice(unit?1:0).trimStart())?.[0];
    const marker=prefix??suffix,currency=marker?currencyCode(marker):'UNKNOWN';
    const clause=before.split(/[，,；;。.!！?？]/u).at(-1).trim();
    if(!marker&&!pricePrefix.test(clause))continue;
    if(codeOrContactWords.test(clause)&&!priceWords.test(clause)&&!prefix)continue;
    if(/(?:電話|手機|驗證碼|OTP|編號|訂單號|序號|時間|日期|代碼)[：:]? *$/iu.test(before))continue;
    if((raw.match(/\./g)?.length??0)>1&&currency!=='VND')continue;
    const amount=scaleAmount(currency==='VND'&&/^\d{1,3}(?:\.\d{3})+$/u.test(raw)?raw.replaceAll('.',''):raw,power);
    if(amount)matches.push({amount,currency,start,raw});
    if(matches.length===11)break;
  }
  return matches;
}

function subjectForMoney(text,candidate,sequence){
  const value=clean(text,2000),start=candidate.start,end=start+candidate.raw.length;
  let left=value.slice(Math.max(0,value.lastIndexOf('\n',start)+1),start);
  const boundary=Math.max(left.lastIndexOf('，'),left.lastIndexOf(','),left.lastIndexOf('；'),left.lastIndexOf(';'));
  if(boundary>=0)left=left.slice(boundary+1);
  const right=value.slice(end).split(/[，,；;。.!！?？\n]/u)[0];
  let subject='';
  const colon=left.search(/[:：]/u);
  if(colon>=0)subject=left.slice(0,colon);
  else{
    const forMatch=/(?:\bfor\s+)([^:，,；;。.!！?？\n]+)$/iu.exec(left);
    subject=forMatch?forMatch[1]:left;
  }
  if(!subject||/\bfor\s*$/iu.test(subject)){
    const forAfter=/\bfor\s+([^，,；;。.!！?？\n]+)/iu.exec(right);
    if(forAfter)subject=forAfter[1];
  }
  subject=subject.replace(currencyPattern,'').replace(priceWords,'').replace(/[：:：\s]+$/gu,'').trim();
  if(!subject||!/[A-Za-z\d\u00c0-\uffff]/u.test(subject))subject=`原文未標示品項（訊息${sequence}、金額${candidate.amount}）`;
  return clean(subject,120);
}

function extractQuotes(text,sequence,amounts){
  const result=[];
  for(const candidate of amounts.slice(0,10)){
    const subject=subjectForMoney(text,candidate,sequence);
    result.push(item('quote',`報價候選：${subject}`,sequence,snippet(text),{subject,amount:candidate.amount,currency:candidate.currency}));
  }
  if(amounts.length>10)result.at(-1).detail+=' 此訊息超過 10 筆金額，請回查原文。';
  return result;
}

function importance({text,task,question,requirement,amounts}){
  if(lowValueText(text))return 0;
  let score=1;
  if(task)score+=3;
  if(question)score+=2;
  if(requirement)score+=4;
  if(amounts.length)score+=4;
  if(has(/(?:重要|緊急|阻塞|風險|錯誤|問題|決定|確認|urgent|blocker|risk|error|incident|decision|important)/iu,text))score+=2;
  if(clean(text).length>80)score++;
  return score;
}

function digestItems(records,period){
  // 不可讀訊息只可作為游標來源，絕不把其內容放進摘要或其他項目。
  const ranked=records.filter(record=>readable(record.message)).map(record=>({...record,score:importance(record)})).filter(record=>record.score>0).sort((a,b)=>b.score-a.score||a.sequence-b.sequence).slice(0,5).sort((a,b)=>a.sequence-b.sequence);
  const label=period==='week'?'週報':'日報';
  if(!ranked.length){
    return [item('digest',`${label}摘要`,records[0].sequence,'本批沒有辨識出可摘錄的重點，請依需要核對封存訊息。')];
  }
  return ranked.map(record=>{
    const kind=record.requirement?'需求變更':record.amounts.length?'報價':record.question?'提問':record.task?'待辦':'對話';
    return item('digest',`${label} · ${kind}`,record.sequence,snippet(record.text,420));
  });
}

function inferredCustomer(message,chatName){
  if(message?.mine!==false)return undefined;
  const sender=rawText(message?.senderName,100);
  if(sender)return clean(`推估：${sender}`,120);
  const room=rawText(chatName,100);
  return room?clean(`推估聊天室：${room}`,120):undefined;
}

function answeredQuestions(records){
  const answered=new Set();let pending;
  for(let index=0;index<records.length;index++){
    const record=records[index];
    if(!record.text)continue;
    if(record.message.mine===false&&record.question){pending=index;continue;}
    // 一則自己的訊息只配對最近一個尚未處理的問題，避免群組中回答 A 被誤套到 B、C。
    if(record.message.mine===true&&pending!==undefined&&!record.question){answered.add(pending);pending=undefined;}
  }
  return answered;
}

export function analyzeKnowledge(messages,{period='day',chatName}={}){
  if(!Array.isArray(messages)||messages.length===0)return [];
  // 日期由呼叫端篩選；來源序號不可用陣列位置代替。各規則只分析一次，供摘要與各分類共用。
  const records=messages.map(message=>{
    const sequence=message?.sequence;
    if(!Number.isSafeInteger(sequence)||sequence<=0)throw new TypeError('Invalid source sequence.');
    const text=readable(message)?clean(message.text,2000):'';
    return {message,sequence,text,task:isTask(text),question:isQuestion(text),requirement:isRequirement(text),amounts:moneyCandidates(text)};
  }).sort((a,b)=>a.sequence-b.sequence);
  const outputs=[...digestItems(records,period)],answered=answeredQuestions(records);
  for(let index=0;index<records.length;index++){
    const record=records[index],{message,text,sequence}=record;
    if(!text)continue;
    if(record.task){
      const extra={},assignee=extractAssignee(text),due=extractDue(text),customer=inferredCustomer(message,chatName);
      if(assignee!==undefined)extra.assignee=assignee;
      if(due!==undefined)extra.due=due;
      if(customer!==undefined)extra.customer=customer;
      outputs.push(item('task',topicFromText(text),sequence,text.length>180?snippet(text):'',extra));
    }
    if(record.question&&message.mine===false){
      const customer=inferredCustomer(message,chatName),extra=customer===undefined?{}:{customer};
      if(!answered.has(index))outputs.push(item('reply','待核對的提問',sequence,snippet(text),extra));
    }
    if(record.requirement){
      const subject=extractRequirementSubject(text);
      const customer=inferredCustomer(message,chatName),extra=customer===undefined?{subject}:{subject,customer};
      outputs.push(item('requirement',subject,sequence,snippet(text),extra));
    }
    for(const quote of extractQuotes(text,sequence,record.amounts)){
      const customer=inferredCustomer(message,chatName);
      if(customer!==undefined)quote.customer=customer;
      outputs.push(quote);
    }
  }
  return outputs;
}
