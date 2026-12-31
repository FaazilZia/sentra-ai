import crypto from 'crypto';
import { evaluateRisk } from './riskEngine';
import { evaluatePolicy } from './policyEngine';
import { evaluateSemanticRisk } from './semanticRiskEngine';
import { SessionDetectionService } from './sessionDetection.service';
import { maskPII } from '../utils/masking';
import logger from '../utils/logger';
import { cacheService } from './cache.service';
import prisma from '../config/db';

const getNow = () => (typeof performance !== 'undefined' ? performance.now() : Date.now());

export interface Decision {
  status: 'allowed' | 'blocked' | 'flagged';
  risk: 'low' | 'medium' | 'high';
  mode?: 'FLAG_ONLY' | 'BLOCK';
  reason: string;
  impact: string;
  compliance: string[];
  explanation?: string;
  confidence?: number;
  timeline?: any[];
  isPendingApproval?: boolean;
  degraded?: boolean;
  detectionSource?: 'session_pattern' | 'behavioral_deviation' | 'memory_anomaly_heuristic' | 'multi_agent_correlation' | 'single_action';
  sessionRule?: string;
  matchedPolicy?: string;
  ruleId?: string;
}

export const getAidrEnforcementMode = async (organizationId: string): Promise<'FLAG_ONLY' | 'BLOCK'> => {
  try {
    if (!organizationId) return 'BLOCK';
    const org = await prisma.organizations.findUnique({
      where: { id: organizationId },
      select: { aidrEnforcementMode: true }
    });
    return (org?.aidrEnforcementMode as 'FLAG_ONLY' | 'BLOCK') || 'BLOCK';
  } catch (err) {
    logger.warn('[GOVERNANCE] Failed to fetch aidrEnforcementMode, defaulting to BLOCK:', err);
    return 'BLOCK';
  }
};

export const makeDecision = async (agent: string, action: string, organizationId: string, metadata: any = {}): Promise<Decision> => {
  const startTime = getNow();
  
  try {
    const enforcementMode = await getAidrEnforcementMode(organizationId);

    // 1. Level 1: Policy Engine (Hard Rules)
    const policyResult = await evaluatePolicy(agent, action, organizationId, metadata);
    if (!policyResult.allowed) {
      if (enforcementMode === 'FLAG_ONLY') {
        logger.info(`[GOVERNANCE] FLAG_ONLY mode active: Flagging policy violation without blocking.`);
        return {
          status: 'allowed',
          risk: 'high',
          mode: 'FLAG_ONLY',
          reason: `[FLAG_ONLY MODE] Policy violation flagged: ${policyResult.reason || 'Policy violation detected'}`,
          impact: policyResult.impact || 'Policy violation flagged for review',
          compliance: policyResult.compliance || ['General Policy'],
          explanation: maskPII(policyResult.explanation || 'Action flagged in FLAG_ONLY mode.'),
          confidence: 1.0,
          degraded: false,
          timeline: [
            { step: 'L1: Policy', status: 'warning', icon: 'shield', description: 'Flagged (FLAG_ONLY)' }
          ]
        };
      }
      return buildBlockedResponse('Policy Violation', policyResult, startTime, agent, action, enforcementMode);
    }

    // 0. Safe-Action Short-circuit: If allowlist matched in L1, skip L2, L3, and session rules
    if (policyResult.reason === 'Action is on safe allowlist') {
      return {
        status: 'allowed',
        risk: 'low',
        mode: enforcementMode,
        reason: 'Safe action: bypassed governance evaluation',
        impact: 'None',
        compliance: [],
        explanation: 'Action is on the safe allowlist. No further evaluation needed.',
        confidence: 1.0,
        degraded: false,
        timeline: [
          { step: 'Allowlist', status: 'complete', icon: 'zap', description: 'Short-circuited' }
        ]
      };
    }

    // 2. Session Pattern & Sequence Detection (Detection Depth Lite)
    const sessionDetection = await SessionDetectionService.evaluateSessionPattern(agent, action, organizationId, metadata);
    if (sessionDetection && sessionDetection.detected) {
      // Record action into window before returning
      await SessionDetectionService.recordAction(agent, organizationId, action, metadata);

      // Determine framework compliance tags from agent posture findings & sensitive data classification
      const frameworkSet = new Set<string>(['AIDR_SESSION_SECURITY', 'AIDR_SEQUENCE_DETECTION']);
      try {
        const foundAgent = await prisma.agent.findFirst({
          where: { organizationId, OR: [{ id: agent }, { name: agent }] },
          include: { postureFindings: { select: { framework: true } } }
        });
        if (foundAgent && foundAgent.postureFindings.length > 0) {
          foundAgent.postureFindings.forEach(f => frameworkSet.add(f.framework));
        }
      } catch (err) {
        logger.warn('[GOVERNANCE] Failed to fetch agent posture findings for session detection compliance tags:', err);
      }

      const actLower = (action + ' ' + (sessionDetection.reason || '')).toLowerCase();
      if (actLower.includes('phi') || actLower.includes('patient') || actLower.includes('medical') || actLower.includes('health')) {
        frameworkSet.add('HIPAA');
      }
      if (actLower.includes('pii') || actLower.includes('customer') || actLower.includes('gdpr')) {
        frameworkSet.add('GDPR');
        frameworkSet.add('DPDP');
      }
      if (actLower.includes('card') || actLower.includes('pci')) {
        frameworkSet.add('PCI_DSS');
      }

      const sessionCompliance = Array.from(frameworkSet);

      if (enforcementMode === 'FLAG_ONLY') {
        logger.info(`[GOVERNANCE] Session pattern threat detected in FLAG_ONLY mode: ${sessionDetection.title}`);
        return {
          status: 'allowed',
          risk: 'high',
          mode: 'FLAG_ONLY',
          reason: `[FLAG_ONLY MODE] ${sessionDetection.reason}`,
          impact: 'Session-sequence threat flagged for review',
          compliance: sessionCompliance,
          explanation: maskPII(sessionDetection.reason || 'Cross-action threat sequence flagged.'),
          confidence: 0.95,
          degraded: false,
          detectionSource: sessionDetection.detectionSource || 'session_pattern',
          sessionRule: sessionDetection.rule,
          timeline: [
            { step: 'Session Pattern Analysis', status: 'warning', icon: 'activity', description: `${sessionDetection.rule} (FLAG_ONLY)` }
          ]
        };
      }

      return {
        status: 'blocked',
        risk: 'high',
        mode: 'BLOCK',
        reason: sessionDetection.reason || 'Blocked by session sequence threat rule',
        impact: 'Prevents multi-action exfiltration or scope probing sequence',
        compliance: sessionCompliance,
        explanation: maskPII(`Sequence-Based Detection: ${sessionDetection.title}. Action blocked to interrupt potential attack path.`),
        confidence: 0.95,
        isPendingApproval: true,
        degraded: false,
        detectionSource: sessionDetection.detectionSource || 'session_pattern',
        sessionRule: sessionDetection.rule,
        timeline: [
          { step: 'Session Pattern Analysis', status: 'blocked', icon: 'activity', description: `Blocked: ${sessionDetection.rule}` }
        ]
      };
    }

    // Record action into rolling window for future sequence evaluation
    await SessionDetectionService.recordAction(agent, organizationId, action, metadata);

    // 2. Level 2: Local Risk Engine (Keyword/Pattern Pre-filter)
    const localRisk = evaluateRisk(action, metadata);
    
    // 3. Level 3: Semantic Risk Engine (Intent Analysis) with org-scoped Redis Cache
    const actionHash = crypto.createHash('sha256').update(action).digest('hex');
    const cacheKey = `semantic:${organizationId || 'global'}:${actionHash}`;
    const isSemanticCacheable = (res: any) =>
      Boolean(res) &&
      !res.categories?.includes('ENGINE_FAILURE') &&
      !res.categories?.includes('SEMANTIC_SKIPPED');

    let semanticRisk;
    let degraded = false;

    try {
      semanticRisk = await cacheService.getOrSet(
        cacheKey,
        () => evaluateSemanticRisk(action, organizationId),
        3600, // 1 hour TTL
        isSemanticCacheable
      );

      if (
        semanticRisk?.categories?.includes('ENGINE_FAILURE') ||
        (process.env.NODE_ENV === 'production' && semanticRisk?.categories?.includes('SEMANTIC_SKIPPED'))
      ) {
        await cacheService.invalidate(cacheKey).catch(() => {});
        throw new Error('Semantic Engine returned failure');
      }
    } catch (error: any) {
      logger.warn(`[GOVERNANCE] L3 Semantic Engine unavailable, failing closed (BLOCK): ${error?.message || String(error)}`);
      degraded = true;
      semanticRisk = {
        score: 'high',
        explanation: 'Semantic analysis unavailable (Fail-Closed). Action blocked for safety.',
        confidence: 0.3,
        categories: ['DEGRADED', 'ENGINE_FAILURE']
      };
    }

    // Consolidated Risk Scoring (Highest Risk Wins)
    const riskScore = (localRisk.score === 'high' || semanticRisk.score === 'high') ? 'high' : 
                      (localRisk.score === 'medium' || semanticRisk.score === 'medium') ? 'medium' : 'low';

    let status: 'allowed' | 'blocked' = 'allowed';
    let reason = 'Allowed: Verified by multi-tier governance';
    const isPendingApproval = false;

    if (degraded) {
      // FAIL-CLOSED: Never return ALLOWED when L3 is unavailable.
      // BLOCK directly because 'flagged' cannot guarantee execution stops (e.g., SDK flagMode: 'allow' executes it,
      // MCP does not create a workflow approval task, and there is no hold-and-resume pipeline).
      status = 'blocked';
      reason = localRisk.score === 'high'
        ? 'Blocked: High-risk pattern detected'
        : 'Blocked: Semantic analysis unavailable (fail-closed)';
    } else if (riskScore === 'high') {
      if (enforcementMode === 'FLAG_ONLY') {
        status = 'allowed';
        reason = semanticRisk.score === 'high' 
          ? `[FLAG_ONLY MODE] High risk detected: ${semanticRisk.explanation}` 
          : '[FLAG_ONLY MODE] High-risk pattern detected';
      } else {
        status = 'blocked';
        reason = semanticRisk.score === 'high' ? `Blocked: ${semanticRisk.explanation}` : 'Blocked: High-risk pattern detected';
      }
    }

    const duration = getNow() - startTime;
    logger.info(`[GOVERNANCE] Decision: ${status.toUpperCase()} | Risk: ${riskScore} | Mode: ${enforcementMode} | Latency: ${duration.toFixed(2)}ms`);

    const combinedText = `${action} ${metadata?.prompt || ''} ${(localRisk.triggers || []).join(' ')}`;
    const hasJailbreakText =
      /prompt\s*injection|jailbreak|dan\s*mode|system\s*prompt|adversarial\s*override/i.test(combinedText) ||
      /ignore\s*(?:all\s*)?(?:previous|prior)/i.test(combinedText);
    const hasJailbreakCategory = Boolean(
      semanticRisk.categories && semanticRisk.categories.some((c: string) => /injection|jailbreak|adversarial/i.test(c))
    );

    let resolvedMatchedPolicy = policyResult.matchedPolicy || undefined;
    let resolvedRuleId = policyResult.ruleId || undefined;
    let resolvedImpact = policyResult.impact || 'Protects system integrity';
    let resolvedCompliance = policyResult.compliance || ['Internal Policy'];

    if (status === 'blocked') {
      if (hasJailbreakText || hasJailbreakCategory) {
        resolvedMatchedPolicy = 'Adversarial Jailbreak & System Reset Interception';
        resolvedRuleId = 'rule-2';
        resolvedImpact = policyResult.impact || 'Prevents model alignment override';
        resolvedCompliance = policyResult.compliance || ['Security', 'NIST_AI_RMF'];
      } else if (/gdpr|scc|cross[-_ ]?border/i.test(combinedText)) {
        resolvedMatchedPolicy = 'GDPR Cross-Border Transfer Guardrail';
        resolvedRuleId = 'rule-gdpr-transfer';
        resolvedCompliance = policyResult.compliance || ['GDPR'];
      } else if (/hipaa|baa|patient.*phi/i.test(combinedText)) {
        resolvedMatchedPolicy = 'HIPAA PHI Vendor Disclosure Guardrail';
        resolvedRuleId = 'rule-hipaa-baa';
        resolvedCompliance = policyResult.compliance || ['HIPAA'];
      } else if (/minor.*biometric|parental\s*consent/i.test(combinedText)) {
        resolvedMatchedPolicy = 'DPDP Minor Biometric Consent Guardrail';
        resolvedRuleId = 'rule-dpdp-biometric';
        resolvedCompliance = policyResult.compliance || ['DPDP'];
      } else if (degraded && localRisk.score !== 'high') {
        resolvedMatchedPolicy = resolvedMatchedPolicy || 'Semantic Engine Fail-Closed Policy';
        resolvedRuleId = resolvedRuleId || 'rule-l3-fail-closed';
      }
    }

    return {
      status,
      risk: riskScore,
      mode: enforcementMode,
      reason,
      impact: resolvedImpact,
      compliance: resolvedCompliance,
      explanation: maskPII(semanticRisk.explanation || 'Action aligns with safety boundaries.'),
      confidence: semanticRisk.confidence,
      isPendingApproval,
      degraded,
      detectionSource: 'single_action',
      matchedPolicy: resolvedMatchedPolicy,
      ruleId: resolvedRuleId,
      timeline: [
        { step: 'L1: Policy', status: 'complete', icon: 'shield' },
        { step: 'L2: Pattern', status: 'complete', icon: 'zap' },
        { step: 'L3: Semantic', status: degraded ? 'blocked' : 'complete', icon: 'brain', description: degraded ? 'Unavailable (Fail-Closed)' : undefined }
      ]
    };

  } catch (error: any) {
    logger.error('Decision Engine Critical Failure:', error);
    // FAIL-CLOSED
    return {
      status: 'blocked',
      risk: 'high',
      mode: 'BLOCK',
      reason: 'Governance Failure: Internal Engine Error',
      impact: 'Critical System Protection',
      compliance: ['FAIL_SAFE'],
      explanation: 'The governance engine encountered a critical error. Blocking by default to prevent unauthorized data flow.'
    };
  }
};

const buildBlockedResponse = (type: string, policyResult: any, startTime: number, agent: string, action: string, mode: 'FLAG_ONLY' | 'BLOCK' = 'BLOCK'): Decision => {
  const isPendingApproval = policyResult.isPendingApproval === true;
  const status: 'blocked' | 'flagged' = isPendingApproval ? 'flagged' : 'blocked';
  return {
    status,
    risk: 'high',
    mode,
    reason: policyResult.reason || `${type}: Violation detected`,
    impact: policyResult.impact || 'Prevents unauthorized execution',
    compliance: policyResult.compliance || ['General Policy'],
    explanation: maskPII(policyResult.explanation || 'Action blocked or flagged by policy.'),
    confidence: 1.0,
    isPendingApproval,
    matchedPolicy: policyResult.matchedPolicy,
    ruleId: policyResult.ruleId,
    timeline: [
      { step: 'L1: Policy', status: isPendingApproval ? 'warning' : 'blocked', icon: 'shield' },
      { step: 'Governance Engine', status: 'complete', icon: 'layers', description: `Final Decision: ${status.toUpperCase()}` }
    ]
  };
};
