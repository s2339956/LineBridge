import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {monitorRoomsMarkup} from '../public/monitor-ui.js';

const escape=value=>String(value??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const short=value=>`time:${value}`;

test('monitor feed requests the latest window and reverses the old-to-new service response',()=>{
  const source=readFileSync(new URL('../public/app.js',import.meta.url),'utf8');
  assert.match(source,/events\?latest=100/);
  assert.match(source,/data\.events\.slice\(\)\.reverse\(\)/);
});

test('monitor room status shows coverage and last captured timestamps without exposing markup',()=>{
  const html=monitorRoomsMarkup([
    {chatId:'<room>',coverageSince:null,lastCapturedAt:'2026-10-06T00:00:00.000Z'},
    {chatId:'room-2',coverageSince:'2026-10-05T00:00:00.000Z',lastCapturedAt:null}
  ],escape,short);
  assert.match(html,/聊天室收訊範圍/);
  assert.match(html,/未確認/);assert.match(html,/尚無封存/);
  assert.match(html,/time:2026-10-05T00:00:00.000Z/);assert.match(html,/time:2026-10-06T00:00:00.000Z/);
  assert.doesNotMatch(html,/<room>/);assert.match(html,/&lt;room&gt;/);
});
