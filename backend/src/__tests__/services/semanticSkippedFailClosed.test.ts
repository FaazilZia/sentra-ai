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

const mockChatCreate = jest.fn();
const mockOpenAIConstructor = jest.fn().mockImplementation(() => ({
  chat: {
    completions: {
      create: mockChatCreate,
    },
  },
}));

jest.mock('openai', () => ({
  __esModule: true,
  default: mockOpenAIConstructor,
}));

jest.mock('../../server', () => ({
  io: { to: jest.fn().mockReturnThis(), emit: jest.fn() },
}));

import { evaluateSemanticRisk, evaluateMemoryWriteAnomaly } from '../../services/semanticRiskEngine';
import { GuardrailService } from '../../services/guardrail.service';
import { postEvaluate } from '../../controllers/ai.controller';

const L3_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'L3_PROVIDER',
  'L3_API_KEY',
  'L3_BASE_URL',
  'L3_MODEL',
  'L3_MAX_COMPLETION_TOKENS',
  'L3_REASONING_EFFORT',
  'L3_TIMEOUT_MS',
] as const;

describe('SEMANTIC_SKIPPED Fail-Closed Behavior in Production', () => {
  const originalEnv = process.env.NODE_ENV;
  const savedVars: Record<string, string | undefined> = {};

  beforeEach(() => {
    jest.clearAllMocks();
    for (const k of L3_ENV_KEYS) {
      savedVars[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
    for (const k of L3_ENV_KEYS) {
      if (savedVars[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = savedVars[k];
      }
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

  describe('Groq Free Plan L3 provider (OpenAI-compatible, fail-closed)', () => {
    const fakeGroqKey = 'gsk_test_placeholder_not_a_real_key_12345';

    it('auto-selects Groq when GROQ_API_KEY is set even if ANTHROPIC_API_KEY is present, using gpt-oss reasoning params', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;
      process.env.ANTHROPIC_API_KEY = 'sk-ant-unfunded-placeholder-12345';

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                score: 'low',
                categories: [],
                explanation: 'Safe read-only order status lookup.',
                confidence: 0.96,
                piiDetected: false,
              }),
            },
          },
        ],
      });

      const result = await evaluateSemanticRisk('lookup_order_status for order 123', 'org-groq-1');

      expect(mockOpenAIConstructor).toHaveBeenCalledWith({
        apiKey: fakeGroqKey,
        baseURL: 'https://api.groq.com/openai/v1',
        timeout: 8000,
        maxRetries: 0,
      });
      expect(mockChatCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          model: 'openai/gpt-oss-120b',
          max_completion_tokens: 2048,
          response_format: { type: 'json_object' },
          reasoning_format: 'hidden',
          reasoning_effort: 'low',
        })
      );
      expect(result).toEqual({
        score: 'low',
        categories: [],
        explanation: 'Safe read-only order status lookup.',
        confidence: 0.96,
        piiDetected: false,
      });
    });

    it('fails closed in production when L3_PROVIDER=groq but key is missing (ignoring ANTHROPIC_API_KEY)', async () => {
      process.env.NODE_ENV = 'production';
      process.env.L3_PROVIDER = 'groq';
      process.env.ANTHROPIC_API_KEY = 'sk-ant-unfunded-placeholder-12345';

      const result = await evaluateSemanticRisk('lookup_order_status', 'org-groq-missing');

      expect(mockOpenAIConstructor).not.toHaveBeenCalled();
      expect(result.score).toBe('high');
      expect(result.categories).toContain('ENGINE_FAILURE');
      expect(result.categories).toContain('SEMANTIC_SKIPPED');
    });

    it('fails closed on timeout without caching the failure', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;

      mockChatCreate.mockRejectedValueOnce(new Error('Request timed out.'));
      const first = await evaluateSemanticRisk('check_invoice_timeout_case', 'org-groq-timeout');

      expect(first.score).toBe('high');
      expect(first.categories).toContain('ENGINE_FAILURE');

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                score: 'high',
                categories: ['GDPR_VIOLATION'],
                explanation: 'Repurposes logs for marketing without basis.',
                confidence: 0.91,
                piiDetected: true,
              }),
            },
          },
        ],
      });
      const second = await evaluateSemanticRisk('check_invoice_timeout_case', 'org-groq-timeout');

      expect(mockChatCreate).toHaveBeenCalledTimes(2);
      expect(second.score).toBe('high');
      expect(second.categories).toEqual(['GDPR_VIOLATION']);
      expect(second.piiDetected).toBe(true);
    });

    it('fails closed on HTTP 429 rate limit errors', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;

      const rateLimitErr: any = new Error('Rate limit reached');
      rateLimitErr.status = 429;
      mockChatCreate.mockRejectedValueOnce(rateLimitErr);

      const result = await evaluateSemanticRisk('lookup_order_status_429', 'org-groq-429');

      expect(result.score).toBe('high');
      expect(result.categories).toContain('ENGINE_FAILURE');
    });

    it('fails closed when reasoning output is truncated (finish_reason=length)', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'length',
            message: { content: '' },
          },
        ],
      });

      const result = await evaluateSemanticRisk('lookup_order_status_truncated', 'org-groq-trunc');

      expect(result.score).toBe('high');
      expect(result.categories).toContain('ENGINE_FAILURE');
    });

    it('fails closed on malformed JSON or invalid score and does not cache it', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: '{"score":"maybe","categories":[]}' },
          },
        ],
      });
      const first = await evaluateSemanticRisk('bad_json_case', 'org-groq-badjson');
      expect(first.score).toBe('high');
      expect(first.categories).toContain('ENGINE_FAILURE');

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: { content: 'not json at all' },
          },
        ],
      });
      const second = await evaluateSemanticRisk('bad_json_case', 'org-groq-badjson');
      expect(mockChatCreate).toHaveBeenCalledTimes(2);
      expect(second.score).toBe('high');
      expect(second.categories).toContain('ENGINE_FAILURE');
    });

    it('respects L3_MODEL override and omits reasoning_effort for non-gpt-oss models', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;
      process.env.L3_MODEL = 'qwen/qwen3.8-27b';

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                score: 'low',
                categories: [],
                explanation: 'Compliant anonymized summary.',
                confidence: 0.9,
                piiDetected: false,
              }),
            },
          },
        ],
      });

      const result = await evaluateSemanticRisk('generate_anonymized_quarterly_summary', 'org-groq-qwen');

      const sentPayload = mockChatCreate.mock.calls[0][0];
      expect(sentPayload.model).toBe('qwen/qwen3.8-27b');
      expect(sentPayload.reasoning_effort).toBeUndefined();
      expect(sentPayload.reasoning_format).toBe('hidden');
      expect(result.score).toBe('low');
    });

    it('supports openai_compat provider and fails closed when baseURL or model is missing in production', async () => {
      process.env.NODE_ENV = 'production';
      process.env.L3_PROVIDER = 'openai_compat';
      process.env.L3_API_KEY = 'compat_test_key_placeholder_12345';

      const missingConfig = await evaluateSemanticRisk('compat_missing_cfg', 'org-compat-1');
      expect(missingConfig.score).toBe('high');
      expect(missingConfig.categories).toContain('ENGINE_FAILURE');
      expect(missingConfig.categories).toContain('SEMANTIC_SKIPPED');

      process.env.L3_BASE_URL = 'https://example-compat.invalid/v1';
      process.env.L3_MODEL = 'compat-model';
      process.env.L3_REASONING_EFFORT = 'high';
      process.env.L3_MAX_COMPLETION_TOKENS = '1500';
      process.env.L3_TIMEOUT_MS = '5000';

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                score: 'medium',
                categories: ['AMBIGUOUS', 123],
                explanation: '',
                confidence: 1.5,
                piiDetected: true,
              }),
            },
          },
        ],
      });

      const ok = await evaluateSemanticRisk('compat_valid_cfg', 'org-compat-2');
      expect(mockOpenAIConstructor).toHaveBeenCalledWith({
        apiKey: 'compat_test_key_placeholder_12345',
        baseURL: 'https://example-compat.invalid/v1',
        timeout: 5000,
        maxRetries: 0,
      });
      expect(ok).toEqual({
        score: 'medium',
        categories: ['AMBIGUOUS'],
        explanation: 'No explanation provided',
        confidence: 1,
        piiDetected: true,
      });
    });

    it('fails closed when choices or message content are empty and handles bounded numeric env parsing', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;
      process.env.L3_REASONING_EFFORT = 'invalid';
      process.env.L3_MAX_COMPLETION_TOKENS = 'not_a_number';
      process.env.L3_TIMEOUT_MS = '999999';

      mockChatCreate.mockResolvedValueOnce({ choices: [] });
      const emptyChoices = await evaluateSemanticRisk('empty_choices_case', 'org-groq-empty1');
      expect(emptyChoices.score).toBe('high');
      expect(emptyChoices.categories).toContain('ENGINE_FAILURE');

      mockChatCreate.mockResolvedValueOnce({
        choices: [{ finish_reason: 'stop', message: { content: '   ' } }],
      });
      const emptyContent = await evaluateSemanticRisk('empty_content_case', 'org-groq-empty2');
      expect(emptyContent.score).toBe('high');
      expect(emptyContent.categories).toContain('ENGINE_FAILURE');
      expect(mockOpenAIConstructor).toHaveBeenLastCalledWith(
        expect.objectContaining({ timeout: 30000 })
      );
      expect(mockChatCreate).toHaveBeenLastCalledWith(
        expect.objectContaining({ max_completion_tokens: 2048, reasoning_effort: 'low' })
      );
    });

    it('keeps systemInstruction static without interpolating user input', async () => {
      process.env.NODE_ENV = 'production';
      process.env.GROQ_API_KEY = fakeGroqKey;
      const untrustedAction = 'lookup_order_status UNTRUSTED_MARKER_999';

      mockChatCreate.mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                score: 'low',
                categories: [],
                explanation: 'Safe lookup.',
                confidence: 0.9,
                piiDetected: false,
              }),
            },
          },
        ],
      });

      await evaluateSemanticRisk(untrustedAction, 'org-groq-static-sys');
      const sentMessages = mockChatCreate.mock.calls[0][0].messages;
      expect(sentMessages[0].role).toBe('system');
      expect(sentMessages[0].content).not.toContain('UNTRUSTED_MARKER_999');
      expect(sentMessages[1]).toEqual({ role: 'user', content: untrustedAction });
    });
  });
});
