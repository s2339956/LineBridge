import {once} from 'node:events';
import {createServer} from 'node:http';
import {rm} from 'node:fs/promises';
import {resolve, sep, basename} from 'node:path';
import {tmpdir} from 'node:os';

export function clientFixturePath(directory) {
  const path=resolve(directory),parent=resolve(tmpdir())+sep;
  if(!path.startsWith(parent) || !basename(path).startsWith('linebridge-'))throw new Error('Refusing unsafe client fixture cleanup.');
  return path;
}
export async function removeClientFixture(directory) {
  await rm(clientFixturePath(directory),{recursive:true,force:true});
}

// 先綁定回環埠供 Host 驗證，再掛上 Express。中途不釋放，避免其他程序搶用同一個埠。
export async function listenLocal(t){
  const server=createServer();
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{server.close();server.closeAllConnections();await once(server,'close');});
  return server;
}
