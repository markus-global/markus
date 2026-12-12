import {
  createLogger,
  type AgentTrustLevel,
  type TrustLevel,
  type ApprovalTier,
} from '@markus/shared';

const log = createLogger('trust-service');

/**
 * 信任层级（D5）的持久化端口。
 *
 * SSOT 是 `agents.trust_level` 这一列，**唯一写者**是 `TrustService`（经
 * `SqliteAgentRepo.updateTrustLevel`）。这里之所以是一个端口而不是直接依赖 storage：
 * org-manager 不 import storage 的实现，装配点在组合根（`cli/commands/start.ts`）。
 */
export interface TrustLevelStore {
  /** 读出该 agent 已记录的层级；未记录 = undefined（按 probation 处理）。 */
  load(agentId: string): TrustLevel | undefined;
  /** 写入新层级。整个仓库里只应有一个实现（`storage.agentRepo.updateTrustLevel`）。 */
  save(agentId: string, level: TrustLevel, snapshot: AgentTrustLevel): void;
}

const LEVEL_RANK: Record<TrustLevel, number> = {
  probation: 0,
  standard: 1,
  trusted: 2,
  senior: 3,
};

/**
 * 每次「交付结果」都重算一次层级，但**降档需要足够的新鲜证据**。
 *
 * 为什么不能简单取 `scoreToLevel(score, totalDeliveries)`：
 * 持久化的是**层级**（一列），不是计数器。进程重启后计数器归零，若直接按
 * `totalDeliveries<3 ⇒ probation` 重算，第一个交付结果就会把一个攒了 25 次通过
 * 的 agent 悄悄降成 probation —— 而它「不满足升档所需的历史量」并不等于
 * 「有负面证据」。所以：
 *   - 计算结果更高 ⇒ 升档（新鲜证据足以支撑更高档位）；
 *   - 计算结果更低 **且** 新鲜证据本身是负面的（score < 40）⇒ 降档；
 *   - 其余情况（证据只是不够多）⇒ 保持已记录的层级。
 *
 * 纯函数，便于 table-driven 冻结。
 */
export function nextTrustLevel(
  current: TrustLevel,
  computed: TrustLevel,
  counters: { score: number; totalDeliveries: number },
): TrustLevel {
  if (LEVEL_RANK[computed] > LEVEL_RANK[current]) return computed;
  if (LEVEL_RANK[computed] < LEVEL_RANK[current]) {
    // 负面证据的判据与 scoreToLevel 的下限一致（score<40 或 total<3 都是 probation 区），
    // 但只有「分数真为负」才算负面证据 —— total<3 只是「量不够」。
    if (counters.totalDeliveries >= 3 && counters.score < 40) return computed;
    return current;
  }
  return computed;
}

export class TrustService {
  private trustLevels = new Map<string, AgentTrustLevel>();
  private store?: TrustLevelStore;

  /**
   * 装配持久化端口。未装配时**不静默**：层级的任何变化只留在内存里，重启即失忆 ——
   * 调用方（组合根）必须显式选择「本实例是否记账」，这里只负责在变化时报告一声。
   */
  setStore(store: TrustLevelStore): void {
    this.store = store;
  }

  /**
   * 从持久层把已记录的层级装进内存（启动时的唯一入口）。
   * 只搬层级，不编造计数器 —— 计数器是本进程的观察，不是可恢复的历史。
   */
  hydrate(agentId: string): AgentTrustLevel {
    const trust = this.getOrCreate(agentId);
    const persisted = this.store?.load(agentId);
    if (persisted && persisted !== trust.level) {
      trust.level = persisted;
      this.trustLevels.set(agentId, trust);
    }
    return trust;
  }

  getOrCreate(agentId: string): AgentTrustLevel {
    let trust = this.trustLevels.get(agentId);
    if (!trust) {
      trust = {
        agentId,
        // D5: 层级来自持久列，而不是「内存里没有就 probation」—— 后者会让每次
        // 重启都把已建立的信任清零（同一事实两个写者的典型后果）。
        level: this.store?.load(agentId) ?? 'probation',
        score: 0,
        totalDeliveries: 0,
        acceptedDeliveries: 0,
        rejectedDeliveries: 0,
        revisionRequests: 0,
        consecutiveAcceptances: 0,
        lastEvaluatedAt: new Date().toISOString(),
      };
      this.trustLevels.set(agentId, trust);
    }
    return trust;
  }

  recordDeliveryAccepted(agentId: string): AgentTrustLevel {
    const trust = this.getOrCreate(agentId);
    trust.totalDeliveries++;
    trust.acceptedDeliveries++;
    trust.consecutiveAcceptances++;
    return this.recalculate(trust);
  }

  recordDeliveryRejected(agentId: string): AgentTrustLevel {
    const trust = this.getOrCreate(agentId);
    trust.totalDeliveries++;
    trust.rejectedDeliveries++;
    trust.consecutiveAcceptances = 0;
    return this.recalculate(trust);
  }

  recordRevisionRequested(agentId: string): AgentTrustLevel {
    const trust = this.getOrCreate(agentId);
    // 打回不是交付失败（一次打回 + 一次通过 = 一次交付），所以 totalDeliveries 不加，
    // 只清零「连续通过」并记账 revisionRequests —— 与 TrustService 原始口径一致。
    trust.revisionRequests++;
    trust.consecutiveAcceptances = 0;
    return this.recalculate(trust);
  }

  private recalculate(trust: AgentTrustLevel): AgentTrustLevel {
    const oldLevel = trust.level;

    if (trust.totalDeliveries > 0) {
      trust.score = Math.max(
        0,
        Math.min(
          100,
          (trust.acceptedDeliveries / trust.totalDeliveries) * 80 +
            Math.min(trust.consecutiveAcceptances / 10, 1) * 20 -
            trust.rejectedDeliveries * 5
        )
      );
    }

    trust.level = nextTrustLevel(oldLevel, this.scoreToLevel(trust.score, trust.totalDeliveries), {
      score: trust.score,
      totalDeliveries: trust.totalDeliveries,
    });
    trust.lastEvaluatedAt = new Date().toISOString();
    this.trustLevels.set(trust.agentId, trust);

    if (trust.level !== oldLevel) {
      log.info('Trust level changed', {
        agentId: trust.agentId,
        oldLevel,
        newLevel: trust.level,
        score: trust.score,
      });
      // 唯一写者在这里落库：层级只在「交付结果」之后变化，层级的持久化也只在这里发生。
      if (this.store) {
        this.store.save(trust.agentId, trust.level, { ...trust });
      } else {
        log.warn('Trust level changed but no store is wired — change is memory-only', {
          agentId: trust.agentId,
          newLevel: trust.level,
        });
      }
    }
    return trust;
  }

  private scoreToLevel(score: number, totalDeliveries: number): TrustLevel {
    if (score < 40 || totalDeliveries < 3) return 'probation';
    if (score >= 85 && totalDeliveries >= 25) return 'senior';
    if (score >= 70 && totalDeliveries >= 10) return 'trusted';
    return 'standard';
  }

  /**
   * 闸口（D5）：政策档位 × 该 agent 的信任层级 → 实际审批档位。
   * 纯映射，不写任何状态；`createTask` 是它唯一的消费者。
   */
  adjustApprovalTier(policyTier: ApprovalTier, agentId: string): ApprovalTier {
    const trust = this.getOrCreate(agentId);

    if (policyTier === 'auto') return 'auto';

    if (trust.level === 'probation') {
      return 'human';
    }
    if (trust.level === 'trusted' || trust.level === 'senior') {
      if (policyTier === 'manager') return 'auto';
      if (policyTier === 'human') return 'manager';
    }

    return policyTier;
  }

  getTrustLevel(agentId: string): AgentTrustLevel | undefined {
    return this.trustLevels.get(agentId);
  }

  listAll(): AgentTrustLevel[] {
    return [...this.trustLevels.values()];
  }
}
