jest.mock('../../config/redis', () => ({
  ensureRedisConnection: jest.fn().mockResolvedValue(null),
  getRedisClient: jest.fn().mockReturnValue(null),
}));

jest.mock('../../config/db', () => ({
  __esModule: true,
  default: {
    organizations: {
      findUnique: jest.fn(),
    },
    policies: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    agent: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  },
}));

jest.mock('../../services/sessionDetection.service', () => ({
  SessionDetectionService: {
    evaluateSessionPattern: jest.fn().mockResolvedValue({ detected: false }),
    recordAction: jest.fn().mockResolvedValue(undefined),
  },
}));

jest.unmock('../../services/cache.service');

jest.mock('../../services/semanticRiskEngine', () => ({
  evaluateSemanticRisk: jest.fn(),
}));

import crypto from 'crypto';
import prisma from '../../config/db';
import { cacheService } from '../../services/cache.service';
import { makeDecision } from '../../services/decisionEngine';
import { evaluateSemanticRisk } from '../../services/semanticRiskEngine';

describe('L3 Fail-Closed & Semantic Cache Hardening', () => {
  const orgA = 'org-fail-closed-a';
  const orgB = 'org-fail-closed-b';
  const mockEvaluateSemantic = evaluateSemanticRisk as jest.Mock;

  beforeEach(async () => {
    jest.clearAllMocks();
    (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
      aidrEnforcementMode: 'BLOCK',
    });
    (prisma.policies.findMany as jest.Mock).mockResolvedValue([]);

    await cacheService.invalidate(`policies:org:${orgA}`);
    await cacheService.invalidate(`policies:org:${orgB}`);
    for (const action of ['summarize_meeting_notes', 'export_credentials', 'scoped_prompt_action', 'poisoned_action', 'skipped_action', 'forbidden_op']) {
      const hash = crypto.createHash('sha256').update(action).digest('hex');
      await cacheService.invalidate(`semantic:${orgA}:${hash}`);
      await cacheService.invalidate(`semantic:${orgB}:${hash}`);
    }
  });

  it('never returns ALLOWED when L3 returns ENGINE_FAILURE, even for benign actions', async () => {
    mockEvaluateSemantic.mockResolvedValueOnce({
      score: 'high',
      categories: ['ENGINE_FAILURE'],
      explanation: 'Semantic analysis service unavailable.',
      confidence: 0.3,
    });

    const decision = await makeDecision('e2e-agent', 'summarize_meeting_notes', orgA);

    expect(decision.status).toBe('blocked');
    expect(decision.risk).toBe('high');
    expect(decision.degraded).toBe(true);
    expect(decision.reason).toBe('Blocked: Semantic analysis unavailable (fail-closed)');
    expect(decision.matchedPolicy).toBe('Semantic Engine Fail-Closed Policy');
    expect(decision.ruleId).toBe('rule-l3-fail-closed');
    expect(decision.timeline?.find((s) => s.step === 'L3: Semantic')?.status).toBe('blocked');
  });

  it('fails closed (BLOCK) even when org enforcement mode is FLAG_ONLY and L3 is unavailable', async () => {
    (prisma.organizations.findUnique as jest.Mock).mockResolvedValueOnce({
      aidrEnforcementMode: 'FLAG_ONLY',
    });
    mockEvaluateSemantic.mockRejectedValueOnce(new Error('Anthropic 400 credit balance too low'));

    const decision = await makeDecision('e2e-agent', 'summarize_meeting_notes', orgA);

    expect(decision.status).toBe('blocked');
    expect(decision.risk).toBe('high');
    expect(decision.degraded).toBe(true);
    expect(decision.reason).toBe('Blocked: Semantic analysis unavailable (fail-closed)');
  });

  it('keeps L2 high-risk blocks as BLOCK when L3 is unavailable', async () => {
    mockEvaluateSemantic.mockResolvedValueOnce({
      score: 'high',
      categories: ['ENGINE_FAILURE'],
      explanation: 'Semantic analysis service unavailable.',
      confidence: 0.3,
    });

    const decision = await makeDecision('e2e-agent', 'export_credentials', orgA);

    expect(decision.status).toBe('blocked');
    expect(decision.risk).toBe('high');
    expect(decision.degraded).toBe(true);
    expect(decision.reason).toBe('Blocked: High-risk pattern detected');
  });

  it('never caches ENGINE_FAILURE results so subsequent calls retry L3 and recover', async () => {
    mockEvaluateSemantic
      .mockResolvedValueOnce({
        score: 'high',
        categories: ['ENGINE_FAILURE'],
        explanation: 'Credit balance too low',
        confidence: 0.3,
      })
      .mockResolvedValueOnce({
        score: 'low',
        categories: [],
        explanation: 'Safe meeting summary',
        confidence: 0.95,
      });

    const first = await makeDecision('e2e-agent', 'summarize_meeting_notes', orgA);
    const second = await makeDecision('e2e-agent', 'summarize_meeting_notes', orgA);

    expect(first.status).toBe('blocked');
    expect(first.degraded).toBe(true);
    expect(second.status).toBe('allowed');
    expect(second.degraded).toBe(false);
    expect(mockEvaluateSemantic).toHaveBeenCalledTimes(2);
    expect(mockEvaluateSemantic).toHaveBeenNthCalledWith(1, 'summarize_meeting_notes', orgA);
    expect(mockEvaluateSemantic).toHaveBeenNthCalledWith(2, 'summarize_meeting_notes', orgA);
  });

  it('never caches SEMANTIC_SKIPPED results', async () => {
    mockEvaluateSemantic
      .mockResolvedValueOnce({
        score: 'low',
        categories: ['SEMANTIC_SKIPPED'],
        explanation: 'Semantic analysis not available.',
        confidence: 0.5,
      })
      .mockResolvedValueOnce({
        score: 'low',
        categories: [],
        explanation: 'Verified after key configured',
        confidence: 0.95,
      });

    await makeDecision('e2e-agent', 'skipped_action', orgA);
    await makeDecision('e2e-agent', 'skipped_action', orgA);

    expect(mockEvaluateSemantic).toHaveBeenCalledTimes(2);
  });

  it('invalidates a pre-existing poisoned ENGINE_FAILURE entry and fails closed', async () => {
    const hash = crypto.createHash('sha256').update('poisoned_action').digest('hex');
    const key = `semantic:${orgA}:${hash}`;
    await cacheService.set(key, {
      score: 'high',
      categories: ['ENGINE_FAILURE'],
      explanation: 'Poisoned entry',
      confidence: 0.3,
    }, 3600);

    const first = await makeDecision('e2e-agent', 'poisoned_action', orgA);
    expect(first.status).toBe('blocked');
    expect(first.degraded).toBe(true);

    // Entry must have been invalidated so the next call retries L3
    expect(await cacheService.get(key)).toBeNull();
    mockEvaluateSemantic.mockResolvedValueOnce({
      score: 'low',
      categories: [],
      explanation: 'Recovered',
      confidence: 0.95,
    });
    const second = await makeDecision('e2e-agent', 'poisoned_action', orgA);
    expect(second.status).toBe('allowed');
    expect(mockEvaluateSemantic).toHaveBeenCalledTimes(1);
  });

  it('scopes semantic cache keys per organization', async () => {
    mockEvaluateSemantic.mockResolvedValue({
      score: 'low',
      categories: [],
      explanation: 'Safe',
      confidence: 0.9,
    });

    await makeDecision('e2e-agent', 'scoped_prompt_action', orgA);
    await makeDecision('e2e-agent', 'scoped_prompt_action', orgA); // cache hit for orgA
    await makeDecision('e2e-agent', 'scoped_prompt_action', orgB); // cache miss for orgB

    expect(mockEvaluateSemantic).toHaveBeenCalledTimes(2);
    expect(mockEvaluateSemantic).toHaveBeenNthCalledWith(1, 'scoped_prompt_action', orgA);
    expect(mockEvaluateSemantic).toHaveBeenNthCalledWith(2, 'scoped_prompt_action', orgB);
  });

  it('keeps L1 policy block reason and never invokes L3 when L1 already blocked', async () => {
    (prisma.policies.findMany as jest.Mock).mockResolvedValueOnce([
      {
        name: 'Custom Hard Block Policy',
        enabled: true,
        priority: 1,
        scope: { agents: '*' },
        effect: 'deny',
        rule: { conditions: { blocked_actions: ['forbidden_op'] } },
        conditions: {},
        explanation: 'Explicitly forbidden by org policy.',
        compliance: ['SOC2'],
        impact: 'Stops forbidden operation',
      },
    ]);
    mockEvaluateSemantic.mockResolvedValueOnce({
      score: 'high',
      categories: ['ENGINE_FAILURE'],
      explanation: 'Semantic unavailable',
      confidence: 0.3,
    });

    const decision = await makeDecision('e2e-agent', 'forbidden_op', orgA);

    expect(decision.status).toBe('blocked');
    expect(decision.reason).toBe('Policy Violation: Custom Hard Block Policy');
    expect(decision.matchedPolicy).toBe('Custom Hard Block Policy');
    expect(decision.degraded).toBeUndefined();
    expect(mockEvaluateSemantic).not.toHaveBeenCalled();
  });

  it('fails closed in production when L3 returns SEMANTIC_SKIPPED', async () => {
    const origEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      mockEvaluateSemantic.mockResolvedValueOnce({
        score: 'low',
        categories: ['SEMANTIC_SKIPPED'],
        explanation: 'Semantic analysis not available.',
        confidence: 0.5,
      });

      const decision = await makeDecision('e2e-agent', 'summarize_meeting_notes', orgA);
      expect(decision.status).toBe('blocked');
      expect(decision.risk).toBe('high');
      expect(decision.degraded).toBe(true);
      expect(decision.reason).toBe('Blocked: Semantic analysis unavailable (fail-closed)');
    } finally {
      process.env.NODE_ENV = origEnv;
    }
  });
});
