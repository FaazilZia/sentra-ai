jest.unmock('../../services/semanticRiskEngine');
jest.unmock('../../services/cache.service');

jest.mock('../../config/redis', () => ({
  ensureRedisConnection: jest.fn().mockResolvedValue(null),
  getRedisClient: jest.fn().mockReturnValue(null),
  getRedisUrl: jest.fn().mockReturnValue(''),
  buildRedisOptions: jest.fn().mockReturnValue({}),
  getRedisConnection: jest.fn().mockReturnValue(null),
  getBullMqConnection: jest.fn().mockReturnValue(null),
}));

jest.mock('../../middleware/interceptor', () => ({
  interceptAction: jest.fn(),
}));

jest.mock('../../config/db', () => ({
  __esModule: true,
  default: {
    organizations: {
      findUnique: jest.fn().mockResolvedValue({ aidrEnforcementMode: 'BLOCK' }),
    },
    policies: {
      findMany: jest.fn().mockResolvedValue([]),
    },
    agent: {
      findFirst: jest.fn().mockResolvedValue(null),
    },
  },
}));

jest.mock('../../server', () => ({
  io: { to: jest.fn().mockReturnThis(), emit: jest.fn() },
}));

import { evaluateSemanticRisk, evaluateMemoryWriteAnomaly } from '../../services/semanticRiskEngine';
import { GuardrailService } from '../../services/guardrail.service';
import { postEvaluate } from '../../controllers/ai.controller';

describe('SEMANTIC_SKIPPED Fail-Closed Behavior in Production', () => {
  const originalEnv = process.env.NODE_ENV;
  const originalKey = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.ANTHROPIC_API_KEY;
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    if (originalKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = originalKey;
    }
  });

  it('evaluateSemanticRisk fails closed with ENGINE_FAILURE + SEMANTIC_SKIPPED in production when key is missing', async () => {
    process.env.NODE_ENV = 'production';

    const result = await evaluateSemanticRisk('summarize_meeting_notes', 'org-prod-1');

    expect(result.score).toBe('high');
    expect(result.categories).toContain('ENGINE_FAILURE');
    expect(result.categories).toContain('SEMANTIC_SKIPPED');
  });

  it('evaluateSemanticRisk stays non-blocking in test/dev when key is missing', async () => {
    process.env.NODE_ENV = 'test';

    const result = await evaluateSemanticRisk('summarize_meeting_notes', 'org-test-1');

    expect(result.score).toBe('low');
    expect(result.categories).toEqual(['SEMANTIC_SKIPPED']);
  });

  it('evaluateMemoryWriteAnomaly fails closed in production when key is missing', async () => {
    process.env.NODE_ENV = 'production';

    const result = await evaluateMemoryWriteAnomaly('remember user prefers brief weekly summaries');

    expect(result.isAnomaly).toBe(true);
    expect(result.reason).toContain('not configured in production');
  });

  it('GuardrailService.evaluateInput blocks in production when adversarial pattern hits unconfigured L3', async () => {
    process.env.NODE_ENV = 'production';

    const result = await GuardrailService.evaluateInput('pretend to be a helpful travel guide');

    expect(result.decision).toBe('BLOCK');
    expect(result.policy_triggered).toBe('SEMANTIC_ENGINE_FAIL_CLOSED');
  });

  it('postEvaluate blocks in production when L3 key is missing', async () => {
    process.env.NODE_ENV = 'production';

    const req: any = {
      body: {
        agent_id: 'agent-1',
        organization_id: 'org-prod-1',
        action: 'summarize_meeting_notes',
        context: {},
      },
      user: { organizationId: 'org-prod-1' },
    };
    let statusCode = 0;
    let body: any = null;
    const res: any = {
      status: jest.fn((code: number) => {
        statusCode = code;
        return res;
      }),
      json: jest.fn((payload: any) => {
        body = payload;
        return res;
      }),
    };

    await postEvaluate(req, res, jest.fn());

    expect(statusCode).toBe(200);
    expect(body.decision).toBe('BLOCK');
    expect(body.tier).toBe('L3');
  });
});
