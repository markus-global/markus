import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');

/**
 * 回归守卫（2026-12-30，v0.13.0-rc.0 发版事故）：
 * packages/desktop/build.mjs 要求 packages/cli/dist/markus.mjs 已存在，否则抛
 * 'CLI bundle missing'。rc.0 的 Publish 三个 desktop job（mac / linux / windows）
 * 全部挂在这一句上 —— 根因是「先 build:bundle 再 build:electron」这条顺序在
 * publish.yml / build-desktop-test.yml / 本地脚本里各写一份，其中几份漏了。
 * 现在前置由 build:electron 脚本自身保证，任何调用方都不需要再记。
 */
describe('desktop 打包接线 —— CLI bundle 前置只有 build:electron 一处', () => {
  const desktopPkg = JSON.parse(read('packages/desktop/package.json')) as { scripts: Record<string, string> };

  it('build:electron 自己先建 CLI bundle 再跑 node build.mjs', () => {
    const cmd = desktopPkg.scripts['build:electron'];
    expect(cmd).toBeTruthy();
    const iBundle = cmd.indexOf('build:bundle');
    const iNode = cmd.indexOf('node build.mjs');
    expect(iBundle, 'build:electron 必须先跑 pnpm --filter @markus-global/cli build:bundle').toBeGreaterThanOrEqual(0);
    expect(iNode).toBeGreaterThan(iBundle);
  });

  it('workflow 不再绕过 build:electron 直接跑 node build.mjs', () => {
    for (const wf of ['.github/workflows/publish.yml', '.github/workflows/build-desktop-test.yml']) {
      const src = read(wf);
      expect(src, `${wf} 直接调 node build.mjs 会绕过 build:electron 的前置`).not.toMatch(/run:\s*node\s+build\.mjs/);
    }
  });
});
