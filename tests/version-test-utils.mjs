import {execFileSync} from 'node:child_process';
import {mkdtemp, mkdir, writeFile} from 'node:fs/promises';
import {dirname, join} from 'node:path';
import {tmpdir} from 'node:os';
import {versionPlan} from '../scripts/version.mjs';
import {removeClientFixture} from './client-test-utils.mjs';

// 建立發布測試共用的分支與 Git 設定；遠端和忽略規則由各測試保留差異。
export function initGitFixture(directory) {
  const git = args => execFileSync('git', args, {cwd: directory, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']}).trim();
  git(['init', '-b', 'release-test']);
  for (const [name, value] of [['user.name', 'Release Test'], ['user.email', 'release@example.invalid'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false'], ['core.autocrlf', 'false'], ['core.hooksPath', '.git/empty-hooks']]) git(['config', name, value]);
  return git;
}

export async function versionFixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'linebridge-version-'));
  t.after(() => removeClientFixture(directory));
  const plan = await versionPlan();
  for (const file of plan.files) {
    await mkdir(dirname(join(directory, file.path)), {recursive: true});
    await writeFile(join(directory, file.path), file.before);
  }
  return {directory, current: plan.current};
}
