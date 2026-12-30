import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmod,lstat,mkdir,mkdtemp,readFile,rm,stat,writeFile} from 'node:fs/promises';
import {dirname,isAbsolute,join,resolve,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {privateDirectory,privateTemporary} from '../server/backup-permissions.mjs';

async function fixture(t,prefix='linebridge-backup-permissions-'){
  const root=await mkdtemp(join(tmpdir(),prefix));
  t.after(async()=>{const path=resolve(root),base=resolve(tmpdir())+sep;if(!path.startsWith(base)||!path.slice(base.length).startsWith(prefix))throw new Error('Unsafe cleanup');await rm(root,{recursive:true,force:true});});
  return root;
}

test('POSIX 私有目錄只能全新建立為 0700，既有目錄保持不變',{skip:process.platform==='win32'&&'POSIX only'},async t=>{
  const root=await fixture(t),created=join(root,'created');
  await privateDirectory(created);
  assert.equal((await stat(created)).mode&0o777,0o700);

  const existing=join(root,'existing');await mkdir(existing,{mode:0o755});await chmod(existing,0o755);await writeFile(join(existing,'sentinel'),'keep');
  await assert.rejects(privateDirectory(existing),{code:'output_exists'});
  assert.equal((await stat(existing)).mode&0o777,0o755);assert.equal(await readFile(join(existing,'sentinel'),'utf8'),'keep');
});

test('建立失敗只回傳去敏錯誤，且不留下可寫入的目的目錄',async t=>{
  const root=await fixture(t),secret='private-path-sentinel',target=join(root,'missing',secret);
  await assert.rejects(privateDirectory(target),error=>error.code==='private_directory_failed'&&!error.message.includes(secret));
  await assert.rejects(lstat(target),{code:'ENOENT'});
});

test('privateTemporary 透過 OS 暫存區建立不同的絕對私有子目錄',async t=>{
  const paths=[await privateTemporary(),await privateTemporary()];
  t.after(async()=>Promise.all(paths.map(path=>rm(path,{recursive:true,force:true}))));
  assert.notEqual(paths[0],paths[1]);
  for(const path of paths){assert.equal(isAbsolute(path),true);assert.equal(dirname(path),resolve(tmpdir()));assert.match(path,/linebridge-backup-[0-9a-f-]{36}$/i);if(process.platform!=='win32')assert.equal((await stat(path)).mode&0o777,0o700);}
});

test('Windows helper 只從私有管線收路徑，設定並驗證單一 CurrentUser 完整控制 DACL',{skip:process.platform==='win32'&&'POSIX helper fixture'},async t=>{
  const root=await fixture(t),systemRoot=join(root,'Windows'),powershell=join(systemRoot,'System32','WindowsPowerShell','v1.0','powershell.exe');
  await mkdir(dirname(powershell),{recursive:true});
  await writeFile(powershell,`#!/usr/bin/env node
let input='';process.stdin.setEncoding('utf8');process.stdin.on('data',chunk=>input+=chunk);process.stdin.on('end',()=>{
  const args=process.argv.slice(2),script=args.at(-1),data=JSON.parse(Buffer.from(input,'base64').toString('utf8'));
  const required=['WindowsIdentity]::GetCurrent().User','SetAccessRuleProtection($true,$false)','FileSystemAccessRule','FullControl','ContainerInherit','ObjectInherit','ReparsePoint','GetAccessRules','AreAccessRulesProtected','GetFileSystemEntries'];
  if(!data.path.includes('私人 $ literal')||args.some(value=>value.includes(data.path))||!required.every(value=>script.includes(value)))process.exit(2);
  if(data.path.endsWith('failure')){process.stdout.write('private-native-output');process.stderr.write('private-native-error');process.exit(9);}
  process.stdout.write('ok');
});
`,{mode:0o700});await chmod(powershell,0o700);

  const descriptor=Object.getOwnPropertyDescriptor(process,'platform'),oldRoot=process.env.SystemRoot;
  Object.defineProperty(process,'platform',{...descriptor,value:'win32'});process.env.SystemRoot=systemRoot;
  try{
    const created=join(root,'私人 $ literal');await privateDirectory(created);assert.equal((await stat(created)).isDirectory(),true);
    const failure=join(root,'私人 $ literal failure');
    await assert.rejects(privateDirectory(failure),error=>error.code==='private_directory_failed'&&!error.message.includes('private-native'));
    await assert.rejects(lstat(failure),{code:'ENOENT'});
    const existing=join(root,'existing');await mkdir(existing);await writeFile(join(existing,'sentinel'),'keep');await assert.rejects(privateDirectory(existing),{code:'output_exists'});assert.equal(await readFile(join(existing,'sentinel'),'utf8'),'keep');
  }finally{Object.defineProperty(process,'platform',descriptor);if(oldRoot===undefined)delete process.env.SystemRoot;else process.env.SystemRoot=oldRoot;}
});

test('Windows 原生 helper 在一次性目錄套用可繼承且無其他主體的 DACL',{skip:process.platform!=='win32'&&'Windows only'},async t=>{
  const root=await fixture(t),created=join(root,'private');await privateDirectory(created);await writeFile(join(created,'child'),'child');
  const powershell=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const script=`$p=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd()));$a=Get-Acl -LiteralPath $p;$c=Get-Acl -LiteralPath ([IO.Path]::Combine($p,'child'));$m=[Security.Principal.WindowsIdentity]::GetCurrent().User;$r=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));$cr=@($c.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));@{owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;me=$m.Value;protected=$a.AreAccessRulesProtected;rules=$r.Count;identity=$r[0].IdentityReference.Value;rights=$r[0].FileSystemRights.ToString();inheritance=$r[0].InheritanceFlags.ToString();type=$r[0].AccessControlType.ToString();childRules=$cr.Count;childIdentity=$cr[0].IdentityReference.Value;childRights=$cr[0].FileSystemRights.ToString();childInherited=$cr[0].IsInherited;childType=$cr[0].AccessControlType.ToString()}|ConvertTo-Json -Compress`;
  const input=Buffer.from(created).toString('base64');
  const stdout=execFileSync(powershell,['-NoProfile','-NonInteractive','-Command',script],{input,encoding:'utf8',windowsHide:true,timeout:10000}),acl=JSON.parse(stdout);
  assert.deepEqual({owner:acl.owner,protected:acl.protected,rules:acl.rules,identity:acl.identity,type:acl.type},{owner:acl.me,protected:true,rules:1,identity:acl.me,type:'Allow'});
  assert.match(acl.rights,/FullControl/);assert.match(acl.inheritance,/ContainerInherit/);assert.match(acl.inheritance,/ObjectInherit/);
  assert.deepEqual({childRules:acl.childRules,childIdentity:acl.childIdentity,childInherited:acl.childInherited,childType:acl.childType},{childRules:1,childIdentity:acl.me,childInherited:true,childType:'Allow'});assert.match(acl.childRights,/FullControl/);
});
