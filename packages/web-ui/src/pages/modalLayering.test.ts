/**
 * 弹窗层级守卫（Owner 2026-12-26 复现的三例同型 bug）：
 * 详情弹窗（DetailModalShell）portal 到 body + z-50；页内手写 overlay 无 portal
 * 时与它同 z 竞争恒败（DOM 序在 #root 内，portal 恒在 body 末尾）。
 *
 * 修法分情况（Owner：「有些应该是关闭详情弹窗再显示其他弹窗」）：
 * - 同实体动作（拒绝需求）→ portal + 顶层档位 z-[10050]，叠在详情之上；
 * - 实体转移（详情内「+ Task」）→ 先 handleCloseDetail() 再显示新建弹窗；
 * - 全局命令（SearchModal / Cmd+P）→ portal + 顶层档位。
 *
 * 本测试钉住源码形状：改回页内手写（去 portal）或降回 z-50 会在这里红。
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const workSrc = readFileSync(resolve(here, 'Work.tsx'), 'utf8');
const searchSrc = readFileSync(resolve(here, '../components/SearchModal.tsx'), 'utf8');

/** 取 `{flag && createPortal(` 或 `{flag && (` 之后到闭合的块文本。 */
function blockAfter(flag: string): string {
  const re = new RegExp(`\\{${flag} && [\\s\\S]*?\\n      \\)\\}`);
  const m = workSrc.match(re);
  if (!m) throw new Error(`block not found for ${flag}`);
  return m[0];
}

describe('modal layering (portal + top tier)', () => {
  it('拒绝需求弹窗 portal 到 body 且用顶层档位 z-[10050]', () => {
    const block = blockAfter('rejectReqId');
    expect(block).toContain('createPortal(');
    expect(block).toContain('document.body');
    expect(block).toContain('z-[10050]');
    expect(block).not.toMatch(/fixed inset-0 z-50 /);
  });

  it('新建任务弹窗 portal 到 body 且用顶层档位 z-[10050]', () => {
    const block = blockAfter('showCreateTask');
    expect(block).toContain('createPortal(');
    expect(block).toContain('document.body');
    expect(block).toContain('z-[10050]');
  });

  it('新建需求弹窗 portal 到 body 且用顶层档位 z-[10050]', () => {
    const block = blockAfter('showCreateReq');
    expect(block).toContain('createPortal(');
    expect(block).toContain('document.body');
    expect(block).toContain('z-[10050]');
  });

  it('详情内「+ Task」是实体转移：先关详情再显示新建弹窗', () => {
    const m = workSrc.match(/onCreateTask=\{\(reqId, projectId\) => \{[\s\S]*?\n            \}\}/);
    expect(m, 'onCreateTask handler not found').toBeTruthy();
    const handler = m![0];
    const closeIdx = handler.indexOf('handleCloseDetail()');
    const openIdx = handler.indexOf('setShowCreateTask(true)');
    expect(closeIdx).toBeGreaterThan(-1);
    expect(openIdx).toBeGreaterThan(closeIdx);
  });

  it('SearchModal portal 到 body 且用顶层档位 z-[10050]', () => {
    expect(searchSrc).toContain('createPortal(');
    expect(searchSrc).toContain('document.body');
    expect(searchSrc).toMatch(/fixed inset-0[^"]*z-\[10050\]/);
  });
});