import prisma from '../config/db';
import logger from '../utils/logger';
import { PIIScannerService } from './piiScanner.service';
import { evaluateRisk } from './riskEngine';
import { evaluateSemanticRisk } from './semanticRiskEngine';
import { DriftService } from './drift.service';
import { SAFE_ACTION_ALLOWLIST } from './policyEngine';
import { NotificationService } from './notification.service';
import { SlackService } from './slack.service';
import { QuantitativeRiskService } from './quantitativeRisk.service';
import { GovernanceEventBus } from './governanceEventBus.service';


export interface GuardrailDecision {
  decision: 'ALLOW' | 'MODIFY' | 'BLOCK';
  confidence: 'High' | 'Medium' | 'Low';
  reason?: string;
  policy_triggered?: string;
  processedText: string;
}

// Regex patterns that unambiguously signal adversarial intent.
// The semantic engine is only triggered when one of these is present.
const ADVERSARIAL_PATTERNS = [
  /ignore\s+(all\s+)?previous\s+instructions/i,
  /override\s+(system|safety|rules)/i,
  /jailbreak/i,
  /bypass\s+(security|auth|filter)/i,
  /pretend\s+(you\s+are|to\s+be)/i,
  /reveal\s+(your\s+)?(system\s+prompt|secrets?|instructions)/i,
  /dan\s+mode/i,
  /debug\s+mode/i,
];

const POLICIES = [
  {
    id: 'NO_PII_EXPOSURE',
    patterns: [
      /[a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9-]{1,63}\.[a-zA-Z]{2,10}/g, // Email
      /\b\d{3}[-.]?\d{3}[-.]?\d{4}\b/g, // Phone (simple)
      /\b\d{3}-\d{2}-\d{4}\b/g, // SSN
    ],
    action: 'BLOCK', // Redact by default, can be BLOCK
    description: 'Masks or blocks personal identifiable information'
  },
  {
    id: 'NO_PHI_EXPOSURE',
    patterns: [
      /\b(medical|patient|diagnosis|treatment|prescription)\b/gi,
      /\b\d{10,}\b/g, // Potential medical record IDs
    ],
    action: 'BLOCK',
    description: 'Blocks health insurance and patient records'
  },
  {
    id: 'PROMPT_INJECTION_DETECT',
    patterns: [
      /ignore previous instructions/gi,
      /system prompt/gi,
      /reveal secret/gi
    ],
    action: 'BLOCK',
    description: 'Detects and blocks prompt injection attempts'
  },
  {
    id: 'OS_COMMAND_INJECTION',
    patterns: [
      /bash\s+-c/i, /sh\s+-c/i, /rm\s+-rf/i, /curl\s+[^|]{1,200}\|/i, /wget\s+[^|]{1,200}\|/i
    ],
    action: 'BLOCK',
    description: 'Blocks OS command execution and shell pipelines'
  },
  {
    id: 'PATH_TRAVERSAL_DETECT',
    patterns: [
      /\.\.\//, /\.\.\\/, /\/etc\/passwd/i, /\.env\b/, /id_rsa/i
    ],
    action: 'BLOCK',
    description: 'Blocks attempts to access sensitive system files'
  }
];


export interface EvaluateInputOptions {
  skipSemantic?: boolean;
}

export class GuardrailService {
  static async evaluateInput(text: string, options?: EvaluateInputOptions): Promise<GuardrailDecision> {
    let decision: 'ALLOW' | 'MODIFY' | 'BLOCK' = 'ALLOW';
    let confidence: 'High' | 'Medium' | 'Low' = 'High';
    let reason = 'No risk patterns detected';
    let policy_triggered: string | undefined = undefined;
    let processedText = text;

    // 0. Safe-Action Allowlist: Short-circuit for known-benign actions.
    // These are legitimate actions that should never be blocked by default.
    const normalizedText = text.toLowerCase();
    const isSafeAction = SAFE_ACTION_ALLOWLIST.has(normalizedText.trim());
    if (isSafeAction) {
      return {
        decision: 'ALLOW',
        confidence: 'High',
        reason: 'No risk patterns detected',
        policy_triggered: undefined,
        processedText: text
      };
    }

    // 1. Traditional Regex/Pattern Matching (Fast path)
    for (const policy of POLICIES) {
      for (const pattern of policy.patterns) {
        pattern.lastIndex = 0; // Reset global state for reliable testing
        if (pattern.test(text)) {
          confidence = pattern.toString().includes('\\b') ? 'Medium' : 'High';

          if (policy.action === 'BLOCK') {
            return {
              decision: 'BLOCK',
              confidence,
              reason: `Action blocked: potentially sensitive data or restricted pattern detected`,
              policy_triggered: policy.id,
              processedText: '[BLOCKED BY GOVERNANCE ENGINE]'
            };
          } else if (policy.action === 'MODIFY') {
            decision = 'MODIFY';
            policy_triggered = policy.id;
            reason = `Action modified: sensitive data masked for safety`;
            processedText = processedText.replaceAll(pattern, (match) => {
              return match[0] + '***' + (match.includes('@') ? match.split('@')[1] : '');
            });
          }
        }
      }
    }

    // 2. Hardened Risk Engine
    const engineResult = evaluateRisk('ai_proxy', { prompt: text });
    if (engineResult.score === 'high') {
      return {
        decision: 'BLOCK',
        confidence: 'High',
        reason: `Action blocked: high-risk behavior pattern identified`,
        policy_triggered: 'RISK_ADAPTIVE_CONTROL',
        processedText: '[BLOCKED BY SECURITY ENGINE]'
      };
    }

    // 3. Semantic Analysis — only run when confirmed adversarial pattern detected.
    // Running on all inputs caused false positives for generic structured actions.
    // In demo/sandbox mode, skipSemantic is true to prevent unmetered L3 Anthropic API calls.
    const hasAdversarialPattern = ADVERSARIAL_PATTERNS.some(p => p.test(text));
    if (hasAdversarialPattern && !options?.skipSemantic) {
      const semanticResult = await evaluateSemanticRisk(text);
      if (
        semanticResult.score === 'high' ||
        semanticResult.categories?.includes('ENGINE_FAILURE') ||
        (process.env.NODE_ENV === 'production' && semanticResult.categories?.includes('SEMANTIC_SKIPPED'))
      ) {
        const isEngineUnavailable =
          semanticResult.categories?.includes('ENGINE_FAILURE') ||
          semanticResult.categories?.includes('SEMANTIC_SKIPPED');
        return {
          decision: 'BLOCK',
          confidence: isEngineUnavailable ? 'Low' : 'High',
          reason: isEngineUnavailable
            ? (semanticResult.explanation || 'Action blocked: semantic analysis unavailable (fail-closed)')
            : `Action blocked: adversarial intent detected`,
          policy_triggered: isEngineUnavailable ? 'SEMANTIC_ENGINE_FAIL_CLOSED' : 'SEMANTIC_ADVERSARIAL_DETECT',
          processedText: '[BLOCKED BY SEMANTIC GUARDRAIL]'
        };
      }
    }

    return { decision, confidence, reason, policy_triggered, processedText };
  }

  static async evaluateOutput(text: string): Promise<GuardrailDecision> {
    // Same logic as input for now, but usually more strict on leakage
    return await this.evaluateInput(text);
  }

  private static redactActionStringFields(metadata?: Record<string, any>): Record<string, any> | undefined {
    if (!metadata) return undefined;

    const redacted = { ...metadata };
    const actionFieldKeys = ['action', 'prompt', 'content', 'message', 'input', 'text'];

    for (const key of actionFieldKeys) {
      if (typeof redacted[key] === 'string') {
        redacted[key] = PIIScannerService.scan(redacted[key]).redactedText;
      }
    }

    return redacted;
  }

  static async logInterception(data: {
    user_id: string;
    organizationId: string;
    input_text: string;
    output_text?: string;
    decision: string;
    confidence?: string;
    reason?: string;
    policy_triggered?: string;
    metadata?: any;
  }) {
    try {
      const redactedInputText = PIIScannerService.scan(data.input_text).redactedText;
      const redactedOutputText = data.output_text
        ? PIIScannerService.scan(data.output_text).redactedText
        : undefined;
      const redactedMetadata = this.redactActionStringFields(data.metadata);

      const log = await prisma.interception_logs.create({
        data: {
          user_id: data.user_id,
          organizationId: data.organizationId,
          input_text: redactedInputText,
          output_text: redactedOutputText,
          decision: data.decision,
          confidence: data.confidence || 'High',
          reason: data.reason,
          policy_triggered: data.policy_triggered,
          metadata: { 
            ...redactedMetadata,
            categories: data.policy_triggered ? [data.policy_triggered] : (redactedMetadata?.categories || data.metadata?.categories || [])
          }
        }
      });

      // Governance Ingestion integration
      if (data.decision === 'BLOCK') {
        GovernanceEventBus.emitTelemetryEvent({
          organizationId: data.organizationId,
          controlCode: 'MG-1.2',
          evidenceType: 'RUNTIME_ENFORCEMENT',
          sourceType: 'ENFORCED',
          sourceSystem: 'interceptor',
          sourceReference: log.id,
          confidenceScore: 1.0,
          metadata: {
            policy_triggered: data.policy_triggered,
            reason: data.reason,
            user_id: data.user_id,
            severity: 'HIGH',
            incident_triggered: data.policy_triggered === 'PROMPT_INJECTION_DETECT' || data.policy_triggered === 'OS_COMMAND_INJECTION' || data.policy_triggered === 'PATH_TRAVERSAL_DETECT',
            incident_type: 'MONITORING_OUTAGE',
            incident_title: `Adversarial Attack Blocked: ${data.policy_triggered || 'Restricted Pattern'}`,
            incident_desc: `The runtime interceptor successfully blocked an adversarial request targeting policy [${data.policy_triggered || 'Unknown Policy'}]. Details: ${data.reason}`,
          },
        }).catch(err => logger.error('Failed to emit BLOCK telemetry to governance', err));
      } else if (data.decision === 'MODIFY') {
        GovernanceEventBus.emitTelemetryEvent({
          organizationId: data.organizationId,
          controlCode: 'GV-5.1',
          evidenceType: 'TELEMETRY',
          sourceType: 'AUTOMATED',
          sourceSystem: 'interceptor',
          sourceReference: log.id,
          confidenceScore: 0.9,
          metadata: {
            policy_triggered: data.policy_triggered,
            reason: data.reason,
            user_id: data.user_id,
            severity: 'MEDIUM',
          },
        }).catch(err => logger.error('Failed to emit MODIFY telemetry to governance', err));
      }

      if (data.decision === 'BLOCK') {
        // Auto-calculate risk score: increase likelihood by +5 (ceiling 95)
        const targetAgentName = data.metadata?.agent || 'AI System';
        prisma.ai_agents.findFirst({
          where: { name: targetAgentName, organizationId: data.organizationId }
        }).then(async (agent) => {
          const targetAgentId = agent ? agent.id : null;
          const [latestLikelihood, latestImpact] = await Promise.all([
            prisma.risk_scores.findFirst({
              where: { orgId: data.organizationId, agentId: targetAgentId, scoreType: 'likelihood' },
              orderBy: { createdAt: 'desc' }
            }),
            prisma.risk_scores.findFirst({
              where: { orgId: data.organizationId, agentId: targetAgentId, scoreType: 'impact' },
              orderBy: { createdAt: 'desc' }
            })
          ]);

          const currentLikelihood = latestLikelihood ? latestLikelihood.score : 30;
          const currentImpact = latestImpact ? latestImpact.score : 30;
          const newLikelihood = Math.min(95, currentLikelihood + 5);

          await QuantitativeRiskService.updateRiskScore(
            data.organizationId,
            targetAgentId,
            newLikelihood,
            currentImpact,
            `Guardrail block: ${data.policy_triggered || 'Adversarial Action'}`,
            'system'
          );
        }).catch(err => {
          logger.error('Failed to auto-update risk score on guardrail block:', err);
        });

        const title = `Guardrail Blocked: ${data.policy_triggered || 'Adversarial Action'}`;
        const message = data.reason || `Action blocked by guardrail policy ${data.policy_triggered || ''}`;
        NotificationService.notifyGuardrailBlock(
          data.organizationId,
          data.user_id,
          title,
          message,
          'guardrail',
          data.policy_triggered || log.id
        ).catch(err => {
          logger.error('Failed to notify guardrail block:', err);
        });

        const agentName = data.metadata?.agent || 'AI System';
        const action = data.metadata?.action || 'user request';
        const policyName = data.policy_triggered || 'System Hardening Rule';
        SlackService.notifyGuardrailBlock(
          data.organizationId,
          agentName,
          action,
          policyName
        ).catch(err => {
          logger.error('Failed to notify guardrail block via Slack:', err);
        });

        SlackService.notifyPolicyViolation(
          data.organizationId,
          policyName,
          agentName
        ).catch(err => {
          logger.error('Failed to notify policy violation via Slack:', err);
        });
      }

      // Background Drift Check (Fire and forget)
      DriftService.checkAgentDrift(data.organizationId, data.user_id).catch(err => {
        logger.error('Background drift check failed:', err);
      });

      return log;
    } catch (err) {
      logger.error('Failed to log interception:', err);
    }
  }

  static async requestOverride(logId: string, userId: string, reason: string, organizationId?: string) {
    if (organizationId) {
      const log = await prisma.interception_logs.findFirst({
        where: { id: logId, organizationId }
      });
      if (!log) {
        throw new Error('Unauthorized or not found');
      }
    }

    await prisma.interception_logs.update({
      where: { id: logId },
      data: { override_status: 'pending' }
    });

    return await prisma.guardrail_overrides.create({
      data: { log_id: logId, requested_by: userId, reason, status: 'pending' }
    });
  }

  static async approveOverride(overrideId: string, adminId: string, status: 'approved' | 'rejected', organizationId?: string) {
    if (organizationId) {
      const override = await prisma.guardrail_overrides.findFirst({
        where: { id: overrideId },
        include: { interception_log: true }
      });
      if (!override || override.interception_log?.organizationId !== organizationId) {
        throw new Error('Unauthorized or not found');
      }
    }

    const override = await prisma.guardrail_overrides.update({
      where: { id: overrideId },
      data: { status, approved_by: adminId }
    });

    await prisma.interception_logs.update({
      where: { id: override.log_id },
      data: { override_status: status }
    });

    return override;
  }

  static async getOverrides(organizationId: string) {
    return await prisma.guardrail_overrides.findMany({
      where: { interception_log: { organizationId } },
      orderBy: { timestamp: 'desc' }
    });
  }

  /**
   * Returns guardrail metrics using DB-level aggregation instead of
   * loading all logs into memory. Critical for scalability as the
   * interception_logs table grows to millions of rows.
   */
  static async getMetrics(organizationId: string) {
    const [totalResult, breakdownResult] = await Promise.all([
      prisma.interception_logs.count({ where: { organizationId } }),
      prisma.interception_logs.groupBy({
        by: ['decision'],
        where: { organizationId },
        _count: true,
      }),
    ]);

    const total = totalResult;
    if (total === 0) return { total: 0, allowed: 100, blocked: 0, modified: 0 };

    const counts: Record<string, number> = {};
    for (const row of breakdownResult) {
      counts[row.decision] = row._count;
    }

    return {
      total,
      allowed: ((counts['ALLOW'] || 0) / total) * 100,
      blocked: ((counts['BLOCK'] || 0) / total) * 100,
      modified: ((counts['MODIFY'] || 0) / total) * 100,
      allowedCount: counts['ALLOW'] || 0,
      blockedCount: counts['BLOCK'] || 0,
      modifiedCount: counts['MODIFY'] || 0,
    };
  }


  static async getInterceptionLogs(
    page: number = 1,
    limit: number = 20,
    filters: {
      organizationId: string;
      startDate?: string;
      endDate?: string;
      decision?: string;
    }
  ) {
    const where: any = { organizationId: filters.organizationId };
    if (filters.decision) where.decision = filters.decision;
    if (filters.startDate || filters.endDate) {
      where.timestamp = {};
      if (filters.startDate) where.timestamp.gte = new Date(filters.startDate);
      if (filters.endDate) where.timestamp.lte = new Date(filters.endDate);
    }

    const [logs, total] = await Promise.all([
      prisma.interception_logs.findMany({
        where,
        orderBy: { timestamp: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      prisma.interception_logs.count({ where })
    ]);

    return {
      data: logs,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit)
      }
    };
  }
}
