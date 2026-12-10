import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

/**
 * T10b 验收守卫 —— 两条进程级 L2 harness 的**唯一**执行点。
 *
 * 为什么是 vitest 用例、不是 ci.yml 里的独立 step（2026-12-10 研发负责人裁定）：
 *   「脚本进仓」≠「有守卫」。脚本自带 process.exit(failures === 0 ? 0 : 1)，但没有
 *   执行点就等于零信号；而把执行点挂在一个 job 级 continue-on-error: true 的 job 上，
 *   红了也**不拦合并** —— 那是假守卫。落在这里，它跟着已有的阻塞门（quality job 的
 *   `npm run test`）跑：收集范围见 `vitest.config.ts` 里 node project 的 include
 *   （通配覆盖每个包的 test 目录与包内 src 下的测试文件），dist 由 quality job 的
 *   `pnpm typecheck`（= `tsc -b` + web-ui 类型检查）保证，无需额外的 build 前置 ——
 *   ci.yml 的注释里已经写明这件事：quality job 从来没暴露 dist 缺失，正是因为它的
 *   typecheck 顺手把 dist 建了出来。
 *
 * 为什么放 packages/org-manager/test：两只 harness 都吃 SqliteFactService（org-manager）
 * 加 core 的 claims-directory / memory read-source。`packages/core` 的 deps 里没有
 * org-manager（分层方向不许反向依赖），所以放在 core/test 要么违反分层、要么被
 * architecture-guard 咬。
 *
 * 形态先例：`packages/shared/src/utils/crash.e2e.test.ts` 同样用
 * execFileSync(process.execPath, …) spawn 真子进程跑 dist，ci.yml 里有记录。
 *
 * 定位成本：失败时把子进程 stdout/stderr 的**尾部**拼进断言消息。只给 exit code
 * 的话，CI 上要复现整条链路才能知道红在哪一条 check。
 */

const SCRIPT_DIR = new URL('../../../scripts/', import.meta.url);

/** 子进程超时（内层）。脚本纯 scratch SQLite、无网络，实测 <1s；30s 是兜底防挂死。 */
const CHILD_TIMEOUT_MS = 30_000;
/** 用例超时（外层）从内层派生，不写与内层等待无关的魔法数。 */
const TEST_TIMEOUT_MS = CHILD_TIMEOUT_MS * 2;

interface Harness {
  /** 用例标题里的能力名（不是文件名） */
  label: string;
  /** scripts/ 下的入口。日期是 harness 的 provenance（哪次迁移固化下来的），不是有效期。 */
  script: string;
  /**
   * 脚本里 `check(...)` 的**调用点数**（断言点数量）。
   *
   * 为什么必须断这个数：退出码 0 只证明「跑过的断言没有失败」，不证明「断言还在」。
   * 把 29 条 check 重构成 2 条，退出码依然 0 —— 那是一个静默变稀的守卫，比没有守卫更坏。
   * 计数口径：行首缩进的 `check(` 才算调用点，`function check(` 不计。
   * 实测（2026-12-10，交付树）：claims-directory = 30 次总出现 / 1 处定义 / 29 调用点；
   * memory-read-source = 14 次总出现 / 1 处定义 / 13 调用点（本轮新增 L2 四腿 (a)–(d)）。
   */
  assertionPoints: number;
}

const HARNESSES: Harness[] = [
  {
    label: 'claims 目录 + FACTS 任务块（[CLAIMS:] / [FACTS:] 端到端）',
    script: 'l2-claims-directory-2026-12-10.mjs',
    assertionPoints: 29,
  },
  {
    label: '记忆单一读源（ClaimsMemoryReadSource 端到端）',
    script: 'l2-memory-read-source-2026-12-10.mjs',
    assertionPoints: 13,
  },
];

/** 数一个脚本的 `check(...)` 调用点（行首缩进的调用；函数定义不在其中）。 */
function countAssertionPoints(source: string): number {
  return (source.match(/^\s+check\(/gm) ?? []).length;
}

function tail(text: string, max = 3000): string {
  if (!text) return '(空)';
  return text.length <= max ? text : `…(前 ${text.length - max} 字符省略)\n${text.slice(-max)}`;
}

/** 跑一只 harness；成功返回 null，失败返回拼好的诊断消息。 */
function runHarness(script: string): string | null {
  const entry = fileURLToPath(new URL(script, SCRIPT_DIR));
  if (!existsSync(entry)) return `harness 入口不存在：${entry}`;

  try {
    execFileSync(process.execPath, [entry], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: CHILD_TIMEOUT_MS,
      // scratch 库建在 os.tmpdir()，与 cwd 无关；显式给 cwd 只为让相对路径类输出好读。
      cwd: fileURLToPath(SCRIPT_DIR),
    });
    return null;
  } catch (err) {
    const e = err as {
      status?: number | null;
      signal?: string | null;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    const head = e.signal
      ? `子进程被信号 ${e.signal} 终止（${
          e.signal === 'SIGTERM' ? `超时 > ${CHILD_TIMEOUT_MS}ms` : '异常退出'
        }）`
      : `子进程退出码 ${e.status}`;
    return [
      head,
      e.message ? `\n[execFileSync] ${e.message}` : '',
      `\n──── stdout 尾部 ────\n${tail(e.stdout ?? '')}`,
      `\n──── stderr 尾部 ────\n${tail(e.stderr ?? '')}`,
    ].join('');
  }
}

describe('T10b L2 harness 守卫（进程级 + 真 SQLite）', () => {
  for (const h of HARNESSES) {
    it(
      `${h.label}：harness 退出码 0（任一 check 红即本例红）`,
      () => {
        const failure = runHarness(h.script);
        expect(failure, failure ?? '').toBeNull();
      },
      TEST_TIMEOUT_MS,
    );

    it(`${h.label}：断言点数为 ${h.assertionPoints}（少一条即红，不让守卫静默变稀）`, () => {
      const entry = fileURLToPath(new URL(h.script, SCRIPT_DIR));
      expect(existsSync(entry), `harness 入口不存在：${entry}`).toBe(true);
      expect(countAssertionPoints(readFileSync(entry, 'utf-8'))).toBe(h.assertionPoints);
    });
  }
});
