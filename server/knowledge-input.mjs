import {z} from 'zod';
import {instantMillis} from '../public/search-time.js';

// 外部提交只能描述觀察到的事實，不能自報 owner、人工確認狀態或任意游標。
const id=z.string().min(1).max(150).regex(/^[^\x00-\x1f\x7f]+$/).refine(s=>!!s.trim());
const instant=z.string().refine(s=>instantMillis(s)!==null);
const seq=z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const date=z.string().regex(/^[1-9]\d{3}-\d\d-\d\d$/).refine(s=>instantMillis(s+'T00:00:00Z')!==null);
const offset=z.string().regex(/^[+-]\d\d:\d\d$/).refine(s=>instantMillis('2026-01-01T00:00:00'+s)!==null);
const period=z.enum(['day','week']),room={accountId:id,chatId:id},window={period,date,offset:offset.default('+08:00')};
const kind=z.enum(['digest','task','reply','requirement','quote']);
const status=z.enum(['open','done','confirmed','dismissed','superseded']);
const text=n=>z.string().trim().max(n).refine(s=>!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(s));
const unique=values=>new Set(values).size===values.length;
const editable={
  title:z.string().trim().min(1).max(180).regex(/^[^\x00-\x1f\x7f]+$/),
  detail:text(1000),assignee:text(100),due:text(80),customer:text(120),subject:text(120),
  amount:z.string().regex(/^(?:0|[1-9]\d{0,15})(?:\.\d{1,4})?$/),currency:z.string().regex(/^(?:[A-Z]{3}|UNKNOWN)$/)
};
const item=z.strictObject({kind,...Object.fromEntries(Object.entries(editable).map(([k,v])=>[k,v.optional()])),title:editable.title,sources:z.array(seq).min(1).max(10).refine(unique)});
export const entryInput=item.refine(v=>v.kind==='quote'?!!(v.subject&&v.currency&&v.amount):v.currency===undefined&&v.amount===undefined,{path:['amount'],message:'Verify the quoted amount, subject and currency.'});
export const queryFields={
  ...room,action:z.enum(['prepare','list','source','coverage']),period:period.optional(),date:date.optional(),offset:offset.optional(),
  startTime:instant.optional(),endTime:instant.optional(),
  id:z.uuid().optional(),sequence:seq.optional(),radius:z.number().int().min(1).max(25).optional(),
  query:z.string().trim().min(1).max(120).optional(),queryField:z.enum(['customer','subject']).optional().describe('List only. Match the normalized field exactly. Requires query.'),
  kind:kind.optional(),status:status.optional(),before:seq.optional(),limit:z.number().int().min(1).max(50).optional()
};
const action=(name,fields={})=>z.strictObject({action:z.literal(name),...room,...fields});
const listInput=z.strictObject({...queryFields,action:z.literal('list')}).omit({id:true,sequence:true,radius:true,startTime:true,endTime:true})
  .refine(v=>!!v.period===!!v.date&&(!v.offset||v.date),{path:['date'],message:'Use date and period together.'})
  .refine(v=>!v.queryField||!!v.query,{path:['query'],message:'Provide text to match the selected field.'});
const coverage=action('coverage',{period:period.optional(),date:date.optional(),offset:offset.optional(),startTime:instant.optional(),endTime:instant.optional()})
  .refine(v=>{
    if(!v.startTime&&!v.endTime)return !!(v.date&&v.period);
    const length=Date.parse(v.endTime)-Date.parse(v.startTime);
    return !v.period&&!v.date&&!v.offset&&length>0&&length<=366*DAY;
  },{path:['startTime'],message:'Choose a calendar period or a time range up to 366 days.'});
const read=[action('prepare',window),coverage,listInput,action('source',{id:z.uuid(),sequence:seq,radius:z.number().int().min(1).max(25).default(5)})];
export const queryInput=z.discriminatedUnion('action',read);
export const commitFields={...room,...window,action:z.literal('commit'),batchId:z.string().regex(/^[a-f0-9]{64}$/),through:seq,items:z.array(entryInput).min(1).max(25).refine(rows=>rows.some(v=>v.kind==='digest'))};
export const commitInput=z.strictObject(commitFields);
const changes=z.strictObject({...editable,status}).partial().refine(v=>Object.keys(v).length>0);
export const adminInput=z.discriminatedUnion('action',[
  ...read,commitInput,action('run',window),
  action('update',{id:z.uuid(),version:seq,changes}),
  action('settings'),action('configure',{revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),autoDay:z.boolean(),autoWeek:z.boolean(),offset,writerIds:z.array(z.uuid()).max(50).refine(unique),confirmed:z.literal(true)}),
  action('clearPreview'),action('clear',{revision:z.string().regex(/^[a-f0-9]{64}$/),confirmed:z.literal(true)})
]);

const DAY=86400000;
// 日曆週以指定的固定時差及週一為準，不借用執行機器的本地時區。
export function knowledgeWindow({period,date,offset='+08:00'}){
  const midnight=Date.parse(date+'T00:00:00Z');
  if(period==='week')date=new Date(midnight-((new Date(midnight).getUTCDay()+6)%7)*DAY).toISOString().slice(0,10);
  const start=instantMillis(date+'T00:00:00'+offset);
  return {period,date,offset,startTime:new Date(start).toISOString(),endTime:new Date(start+DAY*(period==='week'?7:1)).toISOString()};
}
