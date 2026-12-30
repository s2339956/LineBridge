export function monitorRoomsMarkup(rooms,escape,short){
  if(!Array.isArray(rooms)||!rooms.length)return '';
  // coverageSince 為 null 代表尚未確認涵蓋起點；lastCapturedAt 仍獨立顯示。
  const time=(value,empty)=>value==null?empty:short(value);
  return `<section class="monitor-rooms-list" aria-labelledby="monitor-rooms-title"><h2 id="monitor-rooms-title">聊天室收訊範圍</h2><ul class="monitor-room-list">${rooms.map(room=>{
    const chatId=String(room?.chatId??''),name=typeof room?.name==='string'&&room.name.trim()&&room.name!==chatId?room.name:null;
    return `<li class="monitor-room" data-monitor-room="${escape(chatId)}"><div class="monitor-room-main"><strong>${escape(name||chatId)}</strong>${name?`<code>${escape(chatId)}</code>`:''}</div><dl class="monitor-room-meta"><div><dt>涵蓋自</dt><dd>${escape(time(room?.coverageSince,'未確認'))}</dd></div><div><dt>最近封存</dt><dd>${escape(time(room?.lastCapturedAt,'尚無封存'))}</dd></div></dl></li>`;
  }).join('')}</ul></section>`;
}
