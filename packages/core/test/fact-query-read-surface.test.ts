/**
 * T9b ④ ⑤ · facts 读面的两个结构不变量（AST 读源码，不 grep）
 *
 * ④ 模型面 `fact_query` 的入参键集合被冻结：只允许「标识 + 收窄 + 分页」六键
 *    （subject_kind / subject_id / predicate / predicate_prefix / fact_id / limit）。
 *    宽化轴 `states / viewer / orderBy / includeExpired / injections` 一律不得出现；
 *    `active_only` 已由 T10 删除（与 `claim_get(id)` 同一提交落地）：模型面**恰好六键**，
 *    任何宽化轴、任何第二项都不允许出现。
 *
 * ⑤ `queryActive(` 的消费点是一个**冻结集合**，具体点数与分类拆分以用例标题与 `EXPECTED`
 *    为唯一度量（本注释不再自称点数 —— 三处各写一个数就是 R2：一个不变量多个度量）。
 *    为什么用 AST 而不是 `git grep`：`scripts/architecture-guard.mjs` 的 check fixture
 *    里就有 `queryActive({...})` 的**字符串**，grep 会把它算成调用点（假红）；
 *    AST 只认 CallExpression，声明（interface 方法签名）与实现（方法声明）
 *    天然不是调用，也不需要手写「排除 core:212 / om:349」的豁免名单。
 *
 * 判据：往 fact_query 的 properties 里加一个键（例如 states），④ 必红；
 * 在任一新文件里加一处 `facts.queryActive(...)`，⑤ 必红并指出多出来的文件。
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, '..', '..', '..');

function parse(file: string, kind: ts.ScriptKind): ts.SourceFile {
  return ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, kind);
}

function propName(p: ts.ObjectLiteralElementLike): string | undefined {
  if (!ts.isPropertyAssignment(p) && !ts.isShorthandPropertyAssignment(p)) return undefined;
  const name = p.name;
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) return name.text;
  return undefined;
}

function objProp(obj: ts.ObjectLiteralExpression, name: string): ts.ObjectLiteralExpression | undefined {
  for (const p of obj.properties) {
    if (propName(p) === name && ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer)) {
      return p.initializer;
    }
  }
  return undefined;
}

function walk(node: ts.Node, cb: (n: ts.Node) => void): void {
  cb(node);
  node.forEachChild(child => walk(child, cb));
}

describe('④ 模型面 fact_query：键集合冻结（白名单六键 + 唯一待删项）', () => {
  const FINAL_WHITELIST = ['fact_id', 'limit', 'predicate', 'predicate_prefix', 'subject_id', 'subject_kind'];
  /** T10 已落地：删除项清空（模型面恰好六键），任何 extras 都是回归。 */
  const PENDING_REMOVAL_IN_T10: string[] = [];
  const FORBIDDEN_WIDENING_AXES = ['states', 'viewer', 'orderBy', 'includeExpired', 'injections'];

  function factQueryPropertyKeys(): string[] {
    const file = join(REPO_ROOT, 'packages/core/src/tools/fact-tools.ts');
    const sf = parse(file, ts.ScriptKind.TS);
    let keys: string[] | undefined;
    walk(sf, node => {
      if (keys || !ts.isObjectLiteralExpression(node)) return;
      const isFactQuery =
        node.properties.some(
          p => propName(p) === 'name' && ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer) && p.initializer.text === 'fact_query',
        );
      if (!isFactQuery) return;
      const schema = objProp(node, 'inputSchema');
      const properties = schema ? objProp(schema, 'properties') : undefined;
      if (!properties) throw new Error('fact_query 的 inputSchema.properties 不是对象字面量 —— ④ 的结构断言失去锚点');
      keys = properties.properties.map(p => propName(p) ?? '').filter(Boolean);
    });
    if (!keys) throw new Error('没有在 fact-tools.ts 里找到 name = "fact_query" 的工具字面量');
    return keys;
  }

  it('fact_query 的入参键 ⊆ 六键白名单 ∪ 唯一待删项（不许新增第二项）', () => {
    const keys = factQueryPropertyKeys();
    const extras = keys.filter(k => !FINAL_WHITELIST.includes(k));
    expect(extras).toEqual(extras.filter(k => PENDING_REMOVAL_IN_T10.includes(k)));
    expect(extras.length).toBeLessThanOrEqual(PENDING_REMOVAL_IN_T10.length);
    // 白名单里的键必须都在（少一个 = 「按 id 取」之类的精确取能力被悄悄删掉）
    for (const required of FINAL_WHITELIST) {
      expect(keys, `missing whitelisted key ${required}`).toContain(required);
    }
  });

  it('宽化轴一个都不许出现在模型面（states / viewer / orderBy / includeExpired / injections）', () => {
    const keys = factQueryPropertyKeys();
    for (const axis of FORBIDDEN_WIDENING_AXES) {
      expect(keys, `${axis} must not be a model-facing argument`).not.toContain(axis);
    }
  });
});

describe('⑤ queryActive 消费点 = 冻结集合（22 点：packages 11 + scripts 11）', () => {
  /** 写死期望集合，不按「跑出来是多少就期望多少」的方式同义反复。 */
  const EXPECTED: Record<string, number> = {
    // 任务块 1（目录的 T1/T2 已抽到 claims-directory.ts，不再在这里）
    'packages/core/src/agent-manager.ts': 1,
    // 目录 T1 + T2
    'packages/core/src/facts/claims-directory.ts': 2,
    // T10b：记忆读源读结论表（`agent.*` 主体的 procedure/conclusion/focus 行）——
    // 这条新增是**有意**的：记忆与目录现在同一个事实源，不是消费者数量漂移。
    'packages/core/src/memory/read-source.ts': 1,
    // fact_query 1 + claim_get 2（按 id 取行 + 同 subject/predicate 的取代链）
    'packages/core/src/tools/fact-tools.ts': 3,
    'packages/org-manager/src/api-server.ts': 1,
    'packages/org-manager/src/routes/tasks.ts': 1,
    'packages/org-manager/src/task-service.ts': 2,
    'scripts/migrate-claims-2026-12-10.mjs': 3,
    // L2 验收 harness：可造性腿 / 可见性腿必须直接读端口（测试/harness 也算读者，
    // 新增一个端口读者就得过一次数字复核 —— 这条严格性是有意保留的）
    'scripts/l2-claims-directory-2026-12-10.mjs': 7,
    // T10b：记忆读源 L2 harness 直接读端口（Proxy trap 内的 `target.queryActive(query)` 1 处调用；
    // `prop === 'queryActive'` 是比较不是调用，AST 不计）。新增端口读者必须过一次数字复核 ——
    // 漏登记会让本守卫在引入 harness 的同一提交上就红（实测该红自 779e5980 起即存在）。
    'scripts/l2-memory-read-source-2026-12-10.mjs': 1,
  };
  /** 声明本体与实现本体：AST 下天然不是调用，这两条是**反向**断言（防止有人把它们改成调用形式）。 */
  const NOT_CALL_SITES = ['packages/core/src/facts/fact-service.ts', 'packages/org-manager/src/fact-service.ts'];

  function listFiles(dir: string, exts: string[], out: string[] = []): string[] {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) {
        if (entry === 'node_modules' || entry === 'dist' || entry === 'build') continue;
        listFiles(full, exts, out);
      } else if (exts.some(e => entry.endsWith(e))) {
        out.push(full);
      }
    }
    return out;
  }

  function actual(): Record<string, number> {
    const files = [
      ...readdirSync(join(REPO_ROOT, 'packages'))
        .map(p => join(REPO_ROOT, 'packages', p, 'src'))
        .filter(d => {
          try {
            return statSync(d).isDirectory();
          } catch {
            return false;
          }
        })
        .flatMap(d => listFiles(d, ['.ts'])),
      ...listFiles(join(REPO_ROOT, 'scripts'), ['.mjs', '.ts']),
    ];
    const counts: Record<string, number> = {};
    for (const file of files) {
      const kind = file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      const sf = parse(file, kind);
      let n = 0;
      walk(sf, node => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'queryActive'
        ) {
          n += 1;
        }
      });
      if (n > 0) counts[relative(REPO_ROOT, file).split('\\').join('/')] = n;
    }
    return counts;
  }

  it('调用点集合逐文件对上（不是只断总数）', () => {
    expect(actual()).toEqual(EXPECTED);
  });

  it('22 点 = packages 11 + scripts 11（分类不变量，防止整套调用点搬去 scripts 而总数不变）', () => {
    const counts = actual();
    const inPackages = Object.entries(counts).filter(([f]) => f.startsWith('packages/')).reduce((s, [, n]) => s + n, 0);
    const inScripts = Object.entries(counts).filter(([f]) => f.startsWith('scripts/')).reduce((s, [, n]) => s + n, 0);
    // T10 抬四处：fact-tools.ts 1→3（claim_get 两次查询）、claims-directory.ts 0→2
    // （目录 T1/T2 抽成纯函数，agent-manager 3→1）、L2 harness 0→7（验收脚本直接调端口）。
    // T10b：记忆读源新增 1 点（packages 10 → 11，总 20 → 21）；
    // 同时 T10b 的 L2 harness 是新的端口读者（scripts 10 → 11，总 21 → 22）。
    expect({ inPackages, inScripts, total: inPackages + inScripts }).toEqual({ inPackages: 11, inScripts: 11, total: 22 });
  });

  it('port 声明与唯一实现本体不在调用点集合里（AST 语义：声明/实现 ≠ 调用）', () => {
    const counts = actual();
    for (const f of NOT_CALL_SITES) expect(counts[f], `${f} 不该被算成调用点`).toBeUndefined();
  });
});
