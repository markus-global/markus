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

describe('⑤ queryActive 消费点 = 冻结集合（25 点：packages 14 + scripts 11）', () => {
  /** 写死期望集合，不按「跑出来是多少就期望多少」的方式同义反复。 */
  const EXPECTED: Record<string, number> = {
    // 任务块 1（目录的 T1/T2 已抽到 claims-directory.ts，不再在这里）
    'packages/core/src/agent-manager.ts': 1,
    // 目录 T1 + T2
    'packages/core/src/facts/claims-directory.ts': 2,
    // T10b：记忆读源读结论表（`agent.*` 主体的 procedure/conclusion/focus 行）——
    // 这条新增是**有意**的：记忆与目录现在同一个事实源，不是消费者数量漂移。
    'packages/core/src/memory/read-source.ts': 1,
    // D1（tsk_ddcf9062）：knowledge.md 降为 facts 派生视图 —— 渲染器要读一个 agent 的
    // knowledge 段才能出视图，所以它是**有意新增**的端口读者，不是漂移。目录从
    // `packages/org-manager/src/claims/knowledge-view.ts` 下沉到 core（与唯一写原语同包），
    // 因此本条按新路径登记。
    'packages/core/src/memory/knowledge-view.ts': 1,
    // D1 第五轮返工（tsk_ddcf9062）：knowledge.md 的**写路径**换成 facts 行 ——
    // 覆盖写必须先读当前行才能决定 assert 还是 supersede，迁移也要逐段落地。
    // 这是有意新增的第四个 D1 端口读者（不是漂移）；冻结集 23 → 24、packages 12 → 13。
    'packages/core/src/memory/knowledge-facts.ts': 1,
    // R13-T3：NOTEBOOK.md 降为 facts 派生导出 —— focus-facts.ts 的 queryFocusRows 是
    // 三处读侧（## Notebook 注入 / notebook_read / 分身快照）的唯一查询函数，
    // 有意新增的端口读者（不是漂移）；冻结集 24 → 25、packages 13 → 14。
    'packages/core/src/memory/focus-facts.ts': 1,
    // fact_query 1 + claim_get 2（按 id 取行 + 同 subject/predicate 的取代链）
    'packages/core/src/tools/fact-tools.ts': 3,
    'packages/org-manager/src/api-server.ts': 1,
    'packages/org-manager/src/routes/tasks.ts': 1,
    'packages/org-manager/src/task-service.ts': 2,
    'scripts/migrate-claims-2026-12-10.mjs': 3,
    // L2 验收 harness：可造性腿 / 可见性腿必须直接读端口（测试/harness 也算读者，
    // 新增一个端口读者就得过一次数字复核 —— 这条严格性是有意保留的）
    'scripts/l2-claims-directory-2026-12-10.mjs': 7,
    // T10b：记忆读源 L2 harness 自己直接调端口（1 处）——新增读者必须显式登记，
    // 这就是上面「新增一个端口读者就得过一次数字复核」的落地。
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

  /**
   * 预筛 + 只算一次（CI 冷启动超时修复，2026-12-10）：原实现每条 it 各全量扫一遍，
   * 且对扫描域内**每一个**文件都 `ts.createSourceFile`，而域远大于命中域（具体数看
   * 「预筛等价性」用例打印的解析数/跳过数，本文不写死数字，避免随仓长大变谎）。
   * 在 2~4 核 CI runner + 冷页缓存 + 全量并发下，单条 it 撞满 `testTimeout: 10000`
   * （同 sha attempt1 红 / attempt2 绿 = 成本 flake，不是产品缺陷）。
   * **只改成本，不改判据**：EXPECTED、扫描域、AST 判定口径、testTimeout 全部不动。
   *
   * 预筛的**前提**（由下方「预筛降级自证」那条反向断言守着）：
   *   预筛条件 = 文件文本含 `queryActive` 字面量。真调用必然写成 `X.queryActive(...)`，
   *   该标识符字面量必然出现在文本里 ⇒ 预筛不会漏掉任何可能被计数的文件（无假阴）。
   *   只在字符串/注释里出现的文件仍会被解析、并由 AST 判 0（例如 `scripts/architecture-guard.mjs`
   *   里的 check fixture）—— 「AST 语义不是 grep」这条不变。
   *   **若将来出现 `import { queryActive as q }` 这类别名调用**：`queryActive` 字面量仍在 import
   *   语句里 ⇒ 预筛照样会解析该文件；真正会漏判的是下面的计数口径本身（只看 `PropertyAccess`
   *   且 name === 'queryActive'），别名/解构调用在改动前就算不到。届时须扩计数口径为别名集合，
   *   不许放宽预筛（放宽 = 退回全量解析 = 重新超时）。
   */
  const LITERAL = 'queryActive';

  interface ScanResult {
    /** 调用点计数（三条用例的唯一度量来源） */
    counts: Record<string, number>;
    /** 扫描域（口径与改动前逐字一致：packages/*/src/**.ts + scripts/**.mjs|ts） */
    domain: string[];
    /** 真的进了 `ts.createSourceFile` 的文件 */
    parsed: string[];
    /** 被预筛跳过的文件 */
    skipped: string[];
  }

  let cached: ScanResult | undefined;

  function scan(): ScanResult {
    const domain = [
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
    const parsed: string[] = [];
    const skipped: string[] = [];
    for (const file of domain) {
      const rel = relative(REPO_ROOT, file).split('\\').join('/');
      if (!readFileSync(file, 'utf8').includes(LITERAL)) {
        skipped.push(rel);
        continue;
      }
      parsed.push(rel);
      const kind = file.endsWith('.mjs') ? ts.ScriptKind.JS : ts.ScriptKind.TS;
      const sf = parse(file, kind);
      let n = 0;
      walk(sf, node => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === LITERAL
        ) {
          n += 1;
        }
      });
      if (n > 0) counts[relative(REPO_ROOT, file).split('\\').join('/')] = n;
    }
    // 解析数/跳过数打进 CI 日志：少了 0 也要看得见（数字不写死在注释里，避免随仓长大变谎）。
    console.log(`[⑤ scan] 域 ${domain.length} 文件 · 进 AST ${parsed.length} · 预筛跳过 ${skipped.length}`);
    return { counts, domain, parsed, skipped };
  }

  /** 只算一次：三条用例共用同一份扫描结果（原实现 3 次全量重扫）。 */
  function scanOnce(): ScanResult {
    if (!cached) cached = scan();
    return cached;
  }

  function actual(): Record<string, number> {
    return scanOnce().counts;
  }

  it('调用点集合逐文件对上（不是只断总数）', () => {
    expect(actual()).toEqual(EXPECTED);
  });

  it('25 点 = packages 14 + scripts 11（分类不变量，防止整套调用点搬去 scripts 而总数不变）', () => {
    const counts = actual();
    const inPackages = Object.entries(counts).filter(([f]) => f.startsWith('packages/')).reduce((s, [, n]) => s + n, 0);
    const inScripts = Object.entries(counts).filter(([f]) => f.startsWith('scripts/')).reduce((s, [, n]) => s + n, 0);
    // T10 抬四处：fact-tools.ts 1→3（claim_get 两次查询）、claims-directory.ts 0→2
    // （目录 T1/T2 抽成纯函数，agent-manager 3→1）、L2 harness 0→7（验收脚本直接调端口）。
    // T10b：记忆读源新增 2 点 —— packages 侧 read-source 消费 +1（10 → 11），
    // scripts 侧 L2 harness `l2-memory-read-source-2026-12-10.mjs` 直接调端口 +1（10 → 11）。
    // 合计 20 → 22。逐文件 EXPECTED 表已含这两点（见上一条用例），此处只同步派生总计。
    // D1 第五轮返工：packages 侧 knowledge-facts.ts 新增 1 点（写前读当前行）⇒ 12 → 13、
    // 合计 23 → 24。判据未弱化：逐文件 EXPECTED 仍是写死的字面量清单。
    // R13-T3：focus-facts.ts queryFocusRows（三读侧唯一查询函数）+1 ⇒ packages 13 → 14、
    // 合计 24 → 25。判据未弱化：逐文件 EXPECTED 仍是写死的字面量清单。
    expect({ inPackages, inScripts, total: inPackages + inScripts }).toEqual({ inPackages: 14, inScripts: 11, total: 25 });
  });

  it('预筛等价性：解析集合 ⊇ 含字面量集合，且 EXPECTED 文件都被解析过（降级自证）', () => {
    const { domain, parsed, skipped } = scanOnce();
    const withLiteral = domain
      .filter(f => readFileSync(f, 'utf8').includes(LITERAL))
      .map(f => relative(REPO_ROOT, f).split('\\').join('/'));
    const parsedSet = new Set(parsed);
    // 解析数 / 跳过数 / 命中文件数 打出来（数字不写死在这条注释里，避免随仓长大变谎）。
    console.log(
      `[⑤ 预筛] 扫描域 ${domain.length} · 含字面量 ${withLiteral.length} · 进 AST ${parsed.length} · 跳过 ${skipped.length}`,
    );
    // ① 守「预筛把全量 AST 降级为字面量过滤后的 AST」这一层：含字面量的文件必须都进过 AST。
    //    若有人把预筛收窄成正则 / 后缀白名单 / 别名白名单，这条立刻红。
    expect(withLiteral.filter(f => !parsedSet.has(f)), '含 queryActive 字面量的文件必须被解析（预筛不许漏放）').toEqual([]);
    // ② 解析数 + 跳过数 == 扫描域：防「两边同时少算」让 ① 恒真。
    expect({ parsed: parsed.length, skipped: skipped.length, sum: parsed.length + skipped.length }).toEqual({
      parsed: withLiteral.length,
      skipped: domain.length - withLiteral.length,
      sum: domain.length,
    });
    // ③ 上一条在「预筛被收窄到什么都不匹配」时会两边同时变空而恒真 ⇒ 再加一条不依赖预筛的：
    //    凡 EXPECTED 登记的、确有调用点的文件，必须真的被解析过。
    expect(Object.keys(EXPECTED).filter(f => !parsedSet.has(f)), 'EXPECTED 里登记的文件必须有被解析').toEqual([]);
  });

  it('port 声明与唯一实现本体不在调用点集合里（AST 语义：声明/实现 ≠ 调用）', () => {
    const counts = actual();
    for (const f of NOT_CALL_SITES) expect(counts[f], `${f} 不该被算成调用点`).toBeUndefined();
  });
});
