import {randomUUID} from 'node:crypto';
import {chmod,mkdir,rmdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {runProtectedHelper} from '../client/credentials.mjs';

const outputExists=()=>Object.assign(new Error('The output path already exists.'),{code:'output_exists'});
const refused=()=>Object.assign(new Error('A private directory could not be created.'),{code:'private_directory_failed'});

// 路徑只經由 stdin 傳入；完成後再讀回原生 ACL，避免在未證實私有前寫入備份資料。
const WINDOWS=`$ErrorActionPreference='Stop';try{
  $i=ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadToEnd())));$p=[string]$i.path;
  $attrs=[IO.File]::GetAttributes($p);if(($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0){exit 2}
  $me=[Security.Principal.WindowsIdentity]::GetCurrent().User;$inherit=[Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit;
  $acl=[Security.AccessControl.DirectorySecurity]::new();$acl.SetOwner($me);$acl.SetAccessRuleProtection($true,$false);
  $rule=[Security.AccessControl.FileSystemAccessRule]::new($me,[Security.AccessControl.FileSystemRights]::FullControl,$inherit,[Security.AccessControl.PropagationFlags]::None,[Security.AccessControl.AccessControlType]::Allow);$null=$acl.AddAccessRule($rule);Set-Acl -LiteralPath $p -AclObject $acl;
  $attrs=[IO.File]::GetAttributes($p);$check=Get-Acl -LiteralPath $p;$rules=@($check.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]));
  if(($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or $check.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $me.Value -or -not $check.AreAccessRulesProtected -or -not $check.AreAccessRulesCanonical -or $rules.Count -ne 1){exit 2}
  $r=$rules[0];if($r.IdentityReference.Value -ne $me.Value -or $r.IsInherited -or $r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or [int]$r.FileSystemRights -ne [int][Security.AccessControl.FileSystemRights]::FullControl -or $r.InheritanceFlags -ne $inherit -or $r.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None -or [IO.Directory]::GetFileSystemEntries($p).Length -ne 0){exit 2}
  [Console]::Out.Write('ok');exit 0
}catch{exit 1}`;

async function protectWindows(path){
  const powershell=join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const input=Buffer.from(JSON.stringify({path})).toString('base64'),result=await runProtectedHelper(powershell,['-NoProfile','-NonInteractive','-Command',WINDOWS],{input,timeoutMs:10000});
  if(result.code!==0||result.stdout!=='ok')throw refused();
}

export async function privateDirectory(path){
  let target,created=false;
  try{
    target=resolve(path);await mkdir(target,{mode:0o700});created=true;
    if(process.platform==='win32')await protectWindows(target);else await chmod(target,0o700);
    return target;
  }catch(error){
    if(error?.code==='EEXIST')throw outputExists();
    // 只移除本次建立且仍為空的目錄；絕不遞迴刪除競爭者可能放入的內容。
    if(created)await rmdir(target).catch(()=>{});
    if(error?.code==='private_directory_failed')throw error;
    throw refused();
  }
}

export async function privateTemporary(){
  const path=resolve(tmpdir(),`linebridge-backup-${randomUUID()}`);await privateDirectory(path);return path;
}
