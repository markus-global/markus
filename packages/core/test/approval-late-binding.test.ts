import { describe, it, expect, vi } from 'vitest';
import { AgentManager } from '../src/agent-manager.js';

/**
 * rc.8 Windows report P4: `create_project` / `delete_project` promised "requires
 * user approval" but ran directly. Boot order is the cause — agents are restored
 * during `orgService.loadFromDB` and `setApprovalHandler()` only runs later, so
 * capturing `this.approvalHandler` while wiring tools gave every restored agent
 * `requestApproval: undefined` and `if (ctx.requestApproval)` skipped the gate.
 *
 * These tests pin the late binding: a requester built BEFORE a handler exists
 * must still reach the handler once it is installed.
 */
describe('approval gate is late-bound (wiring happens before setApprovalHandler)', () => {
  // Only the two private members under test; no constructor deps needed.
  const makeManager = () => Object.create(AgentManager.prototype) as {
    approvalHandler?: (agentId: string, req: { toolName: string; toolArgs: Record<string, unknown>; reason: string }) => Promise<{ approved: boolean; comment?: string }>;
    approvalRequester(agentId: string): (req: { toolName: string; toolArgs: Record<string, unknown>; reason: string }) => Promise<{ approved: boolean; comment?: string }>;
  };

  it('reaches a handler installed AFTER the requester was created', async () => {
    const am = makeManager();
    const requestApproval = am.approvalRequester('agt_dev'); // wired at restore time
    const handler = vi.fn(async () => ({ approved: false, comment: 'not now' }));
    am.approvalHandler = handler; // installed later in boot

    const res = await requestApproval({ toolName: 'delete_project', toolArgs: { project_id: 'p1' }, reason: 'r' });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledWith('agt_dev', expect.objectContaining({ toolName: 'delete_project' }));
    expect(res).toEqual({ approved: false, comment: 'not now' });
  });

  it('allows when no handler is ever installed (tests / headless)', async () => {
    const am = makeManager();
    const requestApproval = am.approvalRequester('agt_dev');
    await expect(requestApproval({ toolName: 'create_project', toolArgs: {}, reason: 'r' }))
      .resolves.toEqual({ approved: true });
  });
});
