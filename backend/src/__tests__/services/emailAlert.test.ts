jest.mock('../../config/db', () => ({
  __esModule: true,
  default: {
    organizations: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
    users: {
      findFirst: jest.fn(),
    },
    slack_config: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
    jira_config: {
      findUnique: jest.fn().mockResolvedValue(null),
    },
  },
}));

jest.mock('nodemailer');
jest.mock('@slack/webhook', () => ({
  IncomingWebhook: jest.fn().mockImplementation(() => ({
    send: jest.fn().mockResolvedValue({ text: 'ok' }),
  })),
}));

import nodemailer from 'nodemailer';
import prisma from '../../config/db';
import logger from '../../utils/logger';
import { emailAlertService, isValidEmail, validateRecipients, normalizeSeverityFilter, resolveDashboardBaseUrl, sanitizeEmailError } from '../../services/emailAlert.service';
import { processAlertJob, DecisionAlertEvent } from '../../services/alertPipeline.service';

describe('Day 11: Per-Organization Email Alert Channel', () => {
  const orgA = 'org-tenant-alpha-111';
  const orgB = 'org-tenant-beta-222';

  const mockSendMail = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    emailAlertService.resetRateLimits();
    emailAlertService.setDb(prisma);

    process.env.SMTP_HOST = 'smtp.testprovider.com';
    process.env.SMTP_PORT = '587';
    process.env.SMTP_USER = 'test-smtp-user';
    process.env.SMTP_PASS = 'super-secret-smtp-password-12345';
    process.env.SMTP_FROM = '"Sentra Security" <alerts@sentraatech.com>';
    process.env.ALERT_EMAIL_RATE_LIMIT_PER_HOUR = '10';

    mockSendMail.mockResolvedValue({ messageId: 'msg-alert-12345' });
    (nodemailer.createTransport as jest.Mock).mockReturnValue({
      sendMail: mockSendMail,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Validation & Helpers', () => {
    it('validates email addresses accurately', () => {
      expect(isValidEmail('sec@sentra.ai')).toBe(true);
      expect(isValidEmail('dev.ops+alerts@company.co.uk')).toBe(true);
      expect(isValidEmail('invalid-email-address')).toBe(false);
      expect(isValidEmail('missing-domain@')).toBe(false);
      expect(isValidEmail('@missing-user.com')).toBe(false);
      expect(isValidEmail('')).toBe(false);
    });

    it('enforces maximum 10 recipients and deduplicates addresses', () => {
      const validList = ['a@corp.com', 'b@corp.com', 'A@corp.com'];
      const res = validateRecipients(validList);
      expect(res.valid).toBe(true);
      expect(res.recipients).toEqual(['a@corp.com', 'b@corp.com']);

      const elevenEmails = Array.from({ length: 11 }, (_, i) => `user${i}@corp.com`);
      const overLimitRes = validateRecipients(elevenEmails);
      expect(overLimitRes.valid).toBe(false);
      expect(overLimitRes.error).toContain('maximum of 10 alert recipients');

      const invalidEmailRes = validateRecipients(['valid@corp.com', 'not-an-email']);
      expect(invalidEmailRes.valid).toBe(false);
      expect(invalidEmailRes.error).toContain('Invalid email address format');
    });

    it('normalizes severity filters correctly', () => {
      expect(normalizeSeverityFilter('high')).toBe('high');
      expect(normalizeSeverityFilter('HIGH')).toBe('high');
      expect(normalizeSeverityFilter('medium_and_high')).toBe('medium_and_high');
      expect(normalizeSeverityFilter('medium')).toBe('medium_and_high');
      expect(normalizeSeverityFilter('all')).toBe('all');
      expect(normalizeSeverityFilter('low')).toBe('all');
      expect(normalizeSeverityFilter('unknown_value')).toBe('high');
    });
  });

  describe('Configuration Persistence & Multi-Tenant Retrieval', () => {
    it('parses valid JSON config from organizations.alertEmail', async () => {
      const storedConfig = {
        recipients: ['security@alpha.com', 'ops@alpha.com'],
        enabled: true,
        severityFilter: 'medium_and_high',
        hourlyRateLimit: 15,
      };

      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify(storedConfig),
      });

      const config = await emailAlertService.getConfig(orgA);
      expect(config.recipients).toEqual(['security@alpha.com', 'ops@alpha.com']);
      expect(config.enabled).toBe(true);
      expect(config.severityFilter).toBe('medium_and_high');
      expect(config.hourlyRateLimit).toBe(15);
    });

    it('handles legacy single-email strings by keeping recipients but defaulting enabled to false', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: 'admin@legacy-company.com',
      });

      const config = await emailAlertService.getConfig(orgA);
      expect(config.recipients).toEqual(['admin@legacy-company.com']);
      expect(config.enabled).toBe(false);
      expect(config.severityFilter).toBe('high');
      expect(config.hourlyRateLimit).toBe(10);
    });

    it('preserves existing JSON config unchanged when enabled is true', async () => {
      const storedConfig = {
        recipients: ['security@alpha.com'],
        enabled: true,
        severityFilter: 'high',
        hourlyRateLimit: 10,
      };

      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify(storedConfig),
      });

      const config = await emailAlertService.getConfig(orgA);
      expect(config.recipients).toEqual(['security@alpha.com']);
      expect(config.enabled).toBe(true);
      expect(config.severityFilter).toBe('high');
    });

    it('preserves existing JSON config unchanged when enabled is false', async () => {
      const storedConfig = {
        recipients: ['security@alpha.com'],
        enabled: false,
        severityFilter: 'all',
        hourlyRateLimit: 25,
      };

      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify(storedConfig),
      });

      const config = await emailAlertService.getConfig(orgA);
      expect(config.recipients).toEqual(['security@alpha.com']);
      expect(config.enabled).toBe(false);
      expect(config.severityFilter).toBe('all');
      expect(config.hourlyRateLimit).toBe(25);
    });

    it('returns empty disabled defaults when alertEmail is null', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: null,
      });

      const config = await emailAlertService.getConfig(orgA);
      expect(config.recipients).toEqual([]);
      expect(config.enabled).toBe(false);
      expect(config.severityFilter).toBe('high');
    });

    it('returns empty disabled defaults when alertEmail is empty string or whitespace', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: '   ',
      });

      const config = await emailAlertService.getConfig(orgA);
      expect(config.recipients).toEqual([]);
      expect(config.enabled).toBe(false);
      expect(config.severityFilter).toBe('high');
    });

    it('saves configuration with validated JSON into organizations.alertEmail', async () => {
      (prisma.organizations.update as jest.Mock).mockResolvedValue({
        id: orgA,
      });

      const saved = await emailAlertService.saveConfig(orgA, {
        recipients: ['sec@alpha.com', 'soc@alpha.com'],
        enabled: true,
        severityFilter: 'high',
        hourlyRateLimit: 20,
      });

      expect(saved.recipients).toEqual(['sec@alpha.com', 'soc@alpha.com']);
      expect(saved.enabled).toBe(true);
      expect(saved.severityFilter).toBe('high');
      expect(saved.hourlyRateLimit).toBe(20);

      expect(prisma.organizations.update).toHaveBeenCalledWith({
        where: { id: orgA },
        data: expect.objectContaining({
          alertEmail: expect.stringContaining('"recipients":["sec@alpha.com","soc@alpha.com"]'),
        }),
      });
    });
  });

  describe('AlertPipeline Event Routing & Multi-Tenant Isolation', () => {
    it('routes blocked high-risk decision alerts to configured recipients in alertPipeline', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['security@alpha.com', 'alerts@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      const alertEvent: DecisionAlertEvent = {
        organizationId: orgA,
        agent: 'sql-agent',
        action: 'DROP TABLE customers;',
        status: 'blocked',
        risk: 'high',
        reason: 'Unauthorized database alteration detected',
        matchedPolicy: 'Data Protection Guardrail',
        compliance: ['SOC2', 'ISO27001'],
      };

      await processAlertJob(alertEvent);

      expect(mockSendMail).toHaveBeenCalledTimes(2);
      const calls = mockSendMail.mock.calls.map(c => c[0]);
      // Multi-recipient privacy: sends one individual email per recipient with only that recipient in `to` and no `bcc`
      expect(calls[0].to).toEqual(['security@alpha.com']);
      expect(calls[0].bcc).toBeUndefined();
      expect(calls[1].to).toEqual(['alerts@alpha.com']);
      expect(calls[1].bcc).toBeUndefined();
      for (const mailCall of calls) {
        expect(mailCall.subject).toContain('[BLOCKED]');
        expect(mailCall.subject).toContain('DROP TABLE customers;');
        expect(mailCall.html).toContain('sql-agent');
        expect(mailCall.html).toContain('Data Protection Guardrail');
        expect(mailCall.html).toContain('Alpha Corp');
      }
    });

    it('enforces multi-tenant isolation: Org A alerts never reach Org B recipients', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockImplementation((args: any) => {
        const id = args?.where?.id;
        if (id === orgA) {
          return Promise.resolve({
            id: orgA,
            name: 'Alpha Corp',
            alertEmail: JSON.stringify({
              recipients: ['alpha-security@alpha.com'],
              enabled: true,
              severityFilter: 'high',
              hourlyRateLimit: 10,
            }),
          });
        }
        if (id === orgB) {
          return Promise.resolve({
            id: orgB,
            name: 'Beta Corp',
            alertEmail: JSON.stringify({
              recipients: ['beta-team@beta.com'],
              enabled: true,
              severityFilter: 'high',
              hourlyRateLimit: 10,
            }),
          });
        }
        return Promise.resolve(null);
      });

      // Dispatch event for Org A
      await processAlertJob({
        organizationId: orgA,
        agent: 'agent-alpha',
        action: 'sensitive_export',
        status: 'blocked',
        risk: 'high',
        reason: 'Policy block',
      });

      expect(mockSendMail).toHaveBeenCalledTimes(1);
      expect(mockSendMail.mock.calls[0][0].to).toEqual(['alpha-security@alpha.com']);
      expect(mockSendMail.mock.calls[0][0].to).not.toContain('beta-team@beta.com');

      mockSendMail.mockClear();

      // Dispatch event for Org B
      await processAlertJob({
        organizationId: orgB,
        agent: 'agent-beta',
        action: 'delete_backup',
        status: 'blocked',
        risk: 'high',
        reason: 'Destructive action',
      });

      expect(mockSendMail).toHaveBeenCalledTimes(1);
      expect(mockSendMail.mock.calls[0][0].to).toEqual(['beta-team@beta.com']);
      expect(mockSendMail.mock.calls[0][0].to).not.toContain('alpha-security@alpha.com');
    });

    it('does not send alerts and logs a warning when email channel is disabled', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['disabled-alerts@alpha.com'],
          enabled: false,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      await processAlertJob({
        organizationId: orgA,
        agent: 'bot',
        action: 'leak_credentials',
        status: 'blocked',
        risk: 'high',
        reason: 'Credential leak prevented',
      });

      expect(mockSendMail).not.toHaveBeenCalled();
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`[AlertEmail] Skipping alert email for org ${orgA}: channel disabled.`)
      );
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('disabled-alerts@alpha.com');
    });
  });

  describe('Severity Filter Enforcement', () => {
    it('severityFilter: high - dispatches high risk and drops medium/low', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['sec@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      // Low risk event -> suppressed
      const lowResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'reader-agent',
        action: 'read_doc',
        status: 'flagged',
        risk: 'low',
        reason: 'Flagged for audit',
      });
      expect(lowResult).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();

      // Medium risk event -> suppressed
      const mediumResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'reader-agent',
        action: 'bulk_fetch',
        status: 'flagged',
        risk: 'medium',
        reason: 'Volume anomaly',
      });
      expect(mediumResult).toBe(false);
      expect(mockSendMail).not.toHaveBeenCalled();

      // High risk event -> dispatched
      const highResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'reader-agent',
        action: 'exfiltrate_pii',
        status: 'blocked',
        risk: 'high',
        reason: 'PII exfiltration attempt',
      });
      expect(highResult).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(1);
    });

    it('severityFilter: medium_and_high - dispatches medium and high, drops low', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['sec@alpha.com'],
          enabled: true,
          severityFilter: 'medium_and_high',
          hourlyRateLimit: 10,
        }),
      });

      // Low risk -> suppressed
      const lowResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'test-agent',
        action: 'routine_ping',
        status: 'flagged',
        risk: 'low',
        reason: 'Informational flag',
      });
      expect(lowResult).toBe(false);

      // Medium risk -> dispatched
      const mediumResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'test-agent',
        action: 'anomalous_query',
        status: 'flagged',
        risk: 'medium',
        reason: 'Anomalous query rate',
      });
      expect(mediumResult).toBe(true);

      // High risk -> dispatched
      const highResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'test-agent',
        action: 'drop_schema',
        status: 'blocked',
        risk: 'high',
        reason: 'Destructive command',
      });
      expect(highResult).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(2);
    });

    it('severityFilter: all - dispatches all risk levels', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['sec@alpha.com'],
          enabled: true,
          severityFilter: 'all',
          hourlyRateLimit: 10,
        }),
      });

      const lowResult = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'test-agent',
        action: 'low_risk_action',
        status: 'flagged',
        risk: 'low',
        reason: 'Low risk audit note',
      });
      expect(lowResult).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(1);
    });
  });

  describe('Per-Organization Rate Limiting', () => {
    it('enforces hourly cap (10 emails/hour) and suppresses subsequent alerts with clear log line', async () => {
      const warnSpy = jest.spyOn(logger, 'warn');

      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['rate-test@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      const baseEvent: DecisionAlertEvent = {
        organizationId: orgA,
        agent: 'stress-agent',
        action: 'repeated_block',
        status: 'blocked',
        risk: 'high',
        reason: 'Violation loop',
      };

      // Dispatch 10 alerts -> all should succeed
      for (let i = 0; i < 10; i++) {
        const sent = await emailAlertService.sendAlert(orgA, baseEvent);
        expect(sent).toBe(true);
      }
      expect(mockSendMail).toHaveBeenCalledTimes(10);

      // 11th alert -> must be suppressed
      const eleven = await emailAlertService.sendAlert(orgA, baseEvent);
      expect(eleven).toBe(false);
      expect(mockSendMail).toHaveBeenCalledTimes(10);

      // Verify clear log line when rate limited
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`[AlertEmail] Rate limit exceeded for org ${orgA}`)
      );
    });

    it('isolates rate limits between tenants so Org A exhaustion does not block Org B', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockImplementation(({ where }) => {
        if (where.id === orgA) {
          return Promise.resolve({
            id: orgA,
            name: 'Alpha Corp',
            alertEmail: JSON.stringify({
              recipients: ['alpha@alpha.com'],
              enabled: true,
              severityFilter: 'high',
              hourlyRateLimit: 2,
            }),
          });
        }
        if (where.id === orgB) {
          return Promise.resolve({
            id: orgB,
            name: 'Beta Corp',
            alertEmail: JSON.stringify({
              recipients: ['beta@beta.com'],
              enabled: true,
              severityFilter: 'high',
              hourlyRateLimit: 2,
            }),
          });
        }
        return Promise.resolve(null);
      });

      const eventA: DecisionAlertEvent = {
        organizationId: orgA,
        agent: 'agent-a',
        action: 'act-a',
        status: 'blocked',
        risk: 'high',
        reason: 'Blocked A',
      };

      const eventB: DecisionAlertEvent = {
        organizationId: orgB,
        agent: 'agent-b',
        action: 'act-b',
        status: 'blocked',
        risk: 'high',
        reason: 'Blocked B',
      };

      // Org A consumes its limit of 2
      expect(await emailAlertService.sendAlert(orgA, eventA)).toBe(true);
      expect(await emailAlertService.sendAlert(orgA, eventA)).toBe(true);
      expect(await emailAlertService.sendAlert(orgA, eventA)).toBe(false); // Org A blocked

      // Org B should still be allowed to send its alerts
      expect(await emailAlertService.sendAlert(orgB, eventB)).toBe(true);
      expect(await emailAlertService.sendAlert(orgB, eventB)).toBe(true);
      expect(await emailAlertService.sendAlert(orgB, eventB)).toBe(false); // Org B now blocked
    });
  });

  describe('Secret Protection & PII Redaction in Logs', () => {
    it('never prints SMTP secrets or full raw email addresses in logs', async () => {
      const infoSpy = jest.spyOn(logger, 'info');
      const warnSpy = jest.spyOn(logger, 'warn');
      const errorSpy = jest.spyOn(logger, 'error');

      const rawSecret = process.env.SMTP_PASS as string;
      const rawEmail = 'confidential.user@alpha-enterprise.com';

      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: [rawEmail],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'audit-bot',
        action: 'view_financial_record',
        status: 'blocked',
        risk: 'high',
        reason: 'Financial compliance rule',
      });

      const allLoggedMessages: string[] = [
        ...infoSpy.mock.calls.map(c => String(c[0])),
        ...warnSpy.mock.calls.map(c => String(c[0])),
        ...errorSpy.mock.calls.map(c => String(c[0])),
      ];

      for (const logMsg of allLoggedMessages) {
        // Assert password / secrets are NEVER logged
        expect(logMsg).not.toContain(rawSecret);
        // Assert full email address is masked (not printed in full)
        expect(logMsg).not.toContain(rawEmail);
        // But masked email is acceptable
        if (logMsg.includes('[AlertEmail]')) {
          expect(logMsg).toMatch(/c\*\*\*@alpha-enterprise\.com|recipients/);
        }
      }
    });
  });

  describe('Send Test Email Feature', () => {
    it('dispatches a test email successfully to configured recipients', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['admin@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      const result = await emailAlertService.sendTestEmail(orgA);
      expect(result.success).toBe(true);
      expect(result.realAlertsEnabled).toBe(true);
      expect(result.warning).toBeUndefined();
      expect(result.message).toContain('Test alert email sent');
      expect(result.message).not.toContain('Real alerts are OFF');
      expect(mockSendMail).toHaveBeenCalledTimes(1);

      const mailCall = mockSendMail.mock.calls[0][0];
      expect(mailCall.to).toEqual(['admin@alpha.com']);
      expect(mailCall.subject).toContain('🧪 Sentraa AI: Test Alert for Alpha Corp');
      expect(mailCall.html).toContain('🧪 Sentraa AI: Test Email Alert');
    });

    it('allows testing with an override recipient', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
      });

      const result = await emailAlertService.sendTestEmail(orgA, 'on-demand-test@alpha.com');
      expect(result.success).toBe(true);
      expect(mockSendMail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: ['on-demand-test@alpha.com'],
        })
      );
    });

    it('rejects test emails when no recipients are configured and none provided', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: null,
      });

      await expect(emailAlertService.sendTestEmail(orgA)).rejects.toThrow(
        'No email alert recipients configured'
      );
    });

    it('enforces test rate limit (5 test emails per 10 minutes)', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['test-limit@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      // 5 tests succeed
      for (let i = 0; i < 5; i++) {
        const res = await emailAlertService.sendTestEmail(orgA);
        expect(res.success).toBe(true);
      }

      // 6th test triggers rate limit rejection
      await expect(emailAlertService.sendTestEmail(orgA)).rejects.toThrow(
        'Rate limit exceeded: Too many test alert requests'
      );
    });

    it('rejects test emails when override recipient format is invalid', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
      });

      await expect(emailAlertService.sendTestEmail(orgA, 'invalid-email-address')).rejects.toThrow(
        'Invalid recipient email address'
      );
    });

    it('rejects test emails when SMTP transporter is not configured', async () => {
      const originalHost = process.env.SMTP_HOST;
      try {
        delete process.env.SMTP_HOST;
        (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
          id: orgA,
          name: 'Alpha Corp',
          alertEmail: JSON.stringify({
            recipients: ['valid@alpha.com'],
            enabled: true,
          }),
        });

        await expect(emailAlertService.sendTestEmail(orgA)).rejects.toThrow(
          'SMTP transporter is not configured'
        );
      } finally {
        process.env.SMTP_HOST = originalHost;
      }
    });

    it('skips alert dispatch and returns false when SMTP transport is not configured', async () => {
      const originalHost = process.env.SMTP_HOST;
      try {
        delete process.env.SMTP_HOST;
        (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
          id: orgA,
          name: 'Alpha Corp',
          alertEmail: JSON.stringify({
            recipients: ['sec@alpha.com'],
            enabled: true,
            severityFilter: 'high',
          }),
        });

        const result = await emailAlertService.sendAlert(orgA, {
          organizationId: orgA,
          agent: 'agent-1',
          action: 'exfil',
          status: 'blocked',
          risk: 'high',
          reason: 'Policy block',
        });

        expect(result).toBe(false);
      } finally {
        process.env.SMTP_HOST = originalHost;
      }
    });

    it('returns false and logs error when transporter sendMail throws', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['sec@alpha.com'],
          enabled: true,
          severityFilter: 'high',
        }),
      });

      mockSendMail.mockRejectedValueOnce(new Error('Connection reset by peer'));

      const result = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'agent-1',
        action: 'exfil',
        status: 'blocked',
        risk: 'high',
        reason: 'Policy block',
      });

      expect(result).toBe(false);
    });
  });

  describe('Branding and Dashboard Link Resolution', () => {
    const origAppBaseUrl = process.env.APP_BASE_URL;
    const origAppUrl = process.env.APP_URL;
    const origFrontendUrl = process.env.FRONTEND_URL;
    const origSmtpFrom = process.env.SMTP_FROM;

    afterEach(() => {
      process.env.APP_BASE_URL = origAppBaseUrl;
      process.env.APP_URL = origAppUrl;
      process.env.FRONTEND_URL = origFrontendUrl;
      process.env.SMTP_FROM = origSmtpFrom;
    });

    it('resolves dashboard URL from APP_BASE_URL, stripping trailing slash and list', () => {
      process.env.APP_BASE_URL = 'https://app.sentraatech.com/, https://admin.sentraatech.com/';
      delete process.env.APP_URL;
      delete process.env.FRONTEND_URL;

      expect(resolveDashboardBaseUrl()).toBe('https://app.sentraatech.com');
    });

    it('falls back to APP_URL when APP_BASE_URL is not set', () => {
      delete process.env.APP_BASE_URL;
      process.env.APP_URL = 'https://custom-app.sentraatech.info/';
      delete process.env.FRONTEND_URL;

      expect(resolveDashboardBaseUrl()).toBe('https://custom-app.sentraatech.info');
    });

    it('falls back to FRONTEND_URL when APP_BASE_URL and APP_URL are not set', () => {
      delete process.env.APP_BASE_URL;
      delete process.env.APP_URL;
      process.env.FRONTEND_URL = 'https://dashboard.sentraatech.info';

      expect(resolveDashboardBaseUrl()).toBe('https://dashboard.sentraatech.info');
    });

    it('defaults to canonical production https://sentraatech.info when no env vars are defined', () => {
      delete process.env.APP_BASE_URL;
      delete process.env.APP_URL;
      delete process.env.FRONTEND_URL;

      expect(resolveDashboardBaseUrl()).toBe('https://sentraatech.info');
    });

    it('embeds configured dashboard URL and Sentraa AI branding in alert emails', async () => {
      process.env.APP_BASE_URL = 'https://governance.sentraatech.info';
      delete process.env.SMTP_FROM;

      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['security@alpha.com'],
          enabled: true,
          severityFilter: 'high',
        }),
      });

      await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        incidentId: 'inc-9999',
        agent: 'prod-copilot',
        action: 'leak_api_token',
        status: 'blocked',
        risk: 'high',
        reason: 'Credential exfiltration blocked',
      });

      expect(mockSendMail).toHaveBeenCalledTimes(1);
      const call = mockSendMail.mock.calls[0][0];

      // Branding checks
      expect(call.subject).toContain('🚨 [BLOCKED] Sentraa AI Security Violation:');
      expect(call.html).toContain('🚨 [BLOCKED] AI Action Blocked — Sentraa AI');
      expect(call.html).toContain('Sentraa AI Automated Governance Platform | Tenant ID:');
      expect(call.from).toBe('"Sentraa AI Alerts" <alerts@sentraatech.com>');

      // Dashboard link check (configured base URL + incident ID query)
      expect(call.html).toContain('href="https://governance.sentraatech.info/app/incidents?id=inc-9999"');
    });
  });

  describe('Per-Recipient Privacy, Resilience, Error Masking & Test Email Resolution', () => {
    it('dispatches one separate email per recipient in sendAlert with exactly one `to` and no `bcc`', async () => {
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation((() => logger) as any);
      try {
        (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
          id: orgA,
          name: 'Alpha Corp',
          alertEmail: JSON.stringify({
            recipients: ['alice@alpha.com', 'bob@alpha.com', 'carol@alpha.com'],
            enabled: true,
            severityFilter: 'high',
            hourlyRateLimit: 10,
          }),
        });

        const sent = await emailAlertService.sendAlert(orgA, {
          organizationId: orgA,
          agent: 'sql-copilot',
          action: 'SELECT * FROM secrets;',
          status: 'blocked',
          risk: 'high',
          reason: 'Unauthorized database read',
        });

        expect(sent).toBe(true);
        expect(mockSendMail).toHaveBeenCalledTimes(3);

        const calls = mockSendMail.mock.calls.map(c => c[0]);
        expect(calls.map(c => c.to)).toEqual([
          ['alice@alpha.com'],
          ['bob@alpha.com'],
          ['carol@alpha.com'],
        ]);
        for (const call of calls) {
          expect(call.to).toHaveLength(1);
          expect(call.bcc).toBeUndefined();
        }

        const loggedText = infoSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(loggedText).toContain('sent 3 of 3');
        expect(loggedText).toContain('a***@alpha.com');
        expect(loggedText).toContain('b***@alpha.com');
        expect(loggedText).toContain('c***@alpha.com');
        expect(loggedText).not.toContain('alice@alpha.com');
        expect(loggedText).not.toContain('bob@alpha.com');
        expect(loggedText).not.toContain('carol@alpha.com');
      } finally {
        infoSpy.mockRestore();
      }
    });

    it('dispatches single-recipient alerts with exactly one `to` and no `bcc`', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['solo@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      const sent = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'sql-copilot',
        action: 'DROP TABLE logs;',
        status: 'blocked',
        risk: 'high',
        reason: 'Table drop',
      });

      expect(sent).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(1);
      const call = mockSendMail.mock.calls[0][0];
      expect(call.to).toEqual(['solo@alpha.com']);
      expect(call.bcc).toBeUndefined();
    });

    it('dispatches one separate email per recipient in sendTestEmail with exactly one `to` and no `bcc`', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['test1@alpha.com', 'test2@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      const res = await emailAlertService.sendTestEmail(orgA);
      expect(res.success).toBe(true);
      expect(res.message).toContain('sent 2 of 2');
      expect(res.recipients).toEqual(['t***@alpha.com', 't***@alpha.com']);
      expect(mockSendMail).toHaveBeenCalledTimes(2);
      const calls = mockSendMail.mock.calls.map(c => c[0]);
      expect(calls[0].to).toEqual(['test1@alpha.com']);
      expect(calls[0].bcc).toBeUndefined();
      expect(calls[1].to).toEqual(['test2@alpha.com']);
      expect(calls[1].bcc).toBeUndefined();
    });

    it('one failing recipient does not block remaining recipients in sendAlert (Promise.allSettled)', async () => {
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation((() => logger) as any);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation((() => logger) as any);
      try {
        (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
          id: orgA,
          name: 'Alpha Corp',
          alertEmail: JSON.stringify({
            recipients: ['alice@alpha.com', 'failing@alpha.com', 'carol@alpha.com'],
            enabled: true,
            severityFilter: 'high',
            hourlyRateLimit: 10,
          }),
        });

        mockSendMail.mockImplementation((opts: any) => {
          if (opts.to?.[0] === 'failing@alpha.com') {
            return Promise.reject(new Error('550 Mailbox unavailable for failing@alpha.com'));
          }
          return Promise.resolve({ messageId: `msg-${opts.to?.[0]}` });
        });

        const sent = await emailAlertService.sendAlert(orgA, {
          organizationId: orgA,
          agent: 'sql-copilot',
          action: 'DELETE FROM users;',
          status: 'blocked',
          risk: 'high',
          reason: 'Destructive write',
        });

        expect(sent).toBe(true);
        expect(mockSendMail).toHaveBeenCalledTimes(3);
        const infoText = infoSpy.mock.calls.map(args => args.join(' ')).join('\n');
        expect(infoText).toContain('sent 2 of 3');
        expect(infoText).toContain('a***@alpha.com');
        expect(infoText).toContain('c***@alpha.com');
        expect(infoText).not.toContain('alice@alpha.com');
        expect(infoText).not.toContain('carol@alpha.com');
        expect(errorSpy).toHaveBeenCalled();
      } finally {
        infoSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it('one failing recipient does not block remaining recipients in sendTestEmail (Promise.allSettled)', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation((() => logger) as any);
      try {
        (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
          id: orgA,
          name: 'Alpha Corp',
          alertEmail: JSON.stringify({
            recipients: ['good1@alpha.com', 'bad@alpha.com', 'good2@alpha.com'],
            enabled: true,
            severityFilter: 'high',
            hourlyRateLimit: 10,
          }),
        });

        mockSendMail.mockImplementation((opts: any) => {
          if (opts.to?.[0] === 'bad@alpha.com') {
            return Promise.reject(new Error('550 Rejected recipient bad@alpha.com'));
          }
          return Promise.resolve({ messageId: `msg-${opts.to?.[0]}` });
        });

        const res = await emailAlertService.sendTestEmail(orgA);
        expect(res.success).toBe(true);
        expect(res.message).toContain('sent 2 of 3');
        expect(res.recipients).toEqual(['g***@alpha.com', 'g***@alpha.com']);
        expect(mockSendMail).toHaveBeenCalledTimes(3);
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('masks email addresses in err.message, err.stack, and err.response before logging', async () => {
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation((() => logger) as any);
      try {
        (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
          id: orgA,
          name: 'Alpha Corp',
          alertEmail: JSON.stringify({
            recipients: ['victim@alpha.com'],
            enabled: true,
            severityFilter: 'high',
            hourlyRateLimit: 10,
          }),
        });

        const smtpErr: any = new Error(
          'Message failed: 550 You can only send testing emails to your own email address (owner@alpha.com).'
        );
        smtpErr.code = 'EMESSAGE';
        smtpErr.responseCode = 550;
        smtpErr.command = 'DATA';
        smtpErr.response =
          '550 You can only send testing emails to your own email address (owner@alpha.com). Recipient victim@alpha.com rejected.';
        smtpErr.stack =
          'Error: Message failed: 550 (owner@alpha.com) rejected victim@alpha.com\n    at SMTPConnection._formatError (smtp.js:10:5)';

        mockSendMail.mockRejectedValueOnce(smtpErr);

        const sent = await emailAlertService.sendAlert(orgA, {
          organizationId: orgA,
          agent: 'agent-1',
          action: 'exfil',
          status: 'blocked',
          risk: 'high',
          reason: 'Policy block',
        });

        expect(sent).toBe(false);
        expect(errorSpy).toHaveBeenCalled();

        const serializedLogs = JSON.stringify(errorSpy.mock.calls);
        expect(serializedLogs).not.toContain('owner@alpha.com');
        expect(serializedLogs).not.toContain('victim@alpha.com');
        expect(serializedLogs).toContain('o***@alpha.com');
        expect(serializedLogs).toContain('v***@alpha.com');

        // Also verify sanitizeEmailError directly preserves surrounding message while masking all fields
        const sanitized = sanitizeEmailError(smtpErr);
        expect(sanitized.message).toContain('550 You can only send testing emails');
        expect(sanitized.message).toContain('o***@alpha.com');
        expect(sanitized.message).not.toContain('owner@alpha.com');
        expect(sanitized.response).toContain('o***@alpha.com');
        expect(sanitized.response).toContain('v***@alpha.com');
        expect(sanitized.response).not.toContain('owner@alpha.com');
        expect(sanitized.response).not.toContain('victim@alpha.com');
        expect(sanitized.stack).toContain('o***@alpha.com');
        expect(sanitized.stack).toContain('v***@alpha.com');
        expect(sanitized.stack).not.toContain('owner@alpha.com');
        expect(sanitized.stack).not.toContain('victim@alpha.com');
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('counts hourly rate limit per alert rather than per recipient', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['one@alpha.com', 'two@alpha.com', 'three@alpha.com'],
          enabled: true,
          severityFilter: 'high',
          hourlyRateLimit: 2,
        }),
      });

      const event: DecisionAlertEvent = {
        organizationId: orgA,
        agent: 'sql-copilot',
        action: 'DROP TABLE audit;',
        status: 'blocked',
        risk: 'high',
        reason: 'Destructive SQL',
      };

      // Alert #1 -> 3 per-recipient emails, counts as 1 alert toward cap of 2
      const first = await emailAlertService.sendAlert(orgA, event);
      expect(first).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(3);

      // Alert #2 -> 3 more per-recipient emails (total 6), counts as 2nd alert toward cap of 2
      const second = await emailAlertService.sendAlert(orgA, event);
      expect(second).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(6);

      // Alert #3 -> suppressed because hourly cap of 2 alerts is reached
      const third = await emailAlertService.sendAlert(orgA, event);
      expect(third).toBe(false);
      expect(mockSendMail).toHaveBeenCalledTimes(6);
    });

    it('falls back to active organization admin user when alertEmail is not configured and warns real alerts are OFF', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: null,
      });

      const findFirstMock = jest.fn().mockResolvedValue({
        id: 'user-admin-1',
        email: 'fallback-admin@alpha.com',
        role: 'ADMIN',
        is_active: true,
      });
      (prisma.users.findFirst as jest.Mock) = findFirstMock;

      const res = await emailAlertService.sendTestEmail(orgA);
      expect(res.success).toBe(true);
      expect(res.realAlertsEnabled).toBe(false);
      expect(res.warning).toContain('Real alerts are OFF');
      expect(res.warning).toContain('disabled');
      expect(res.warning).toContain('no recipients');
      expect(res.message).toContain('Real alerts are OFF');
      expect(findFirstMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgA,
            role: 'ADMIN',
            is_active: true,
          },
        })
      );
      expect(mockSendMail).toHaveBeenCalledTimes(1);
      const call = mockSendMail.mock.calls[0][0];
      expect(call.to).toEqual(['fallback-admin@alpha.com']);
    });

    it('sendTestEmail fallback strictly filters for ADMIN role and ignores non-admin users', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: null,
      });

      // findFirst with role: 'ADMIN' returns null when only VIEWER / non-admin users exist
      const findFirstMock = jest.fn().mockImplementation(({ where }) => {
        if (where.role === 'ADMIN') {
          return Promise.resolve(null);
        }
        return Promise.resolve({
          id: 'viewer-1',
          email: 'viewer@alpha.com',
          role: 'VIEWER',
          is_active: true,
        });
      });
      (prisma.users.findFirst as jest.Mock) = findFirstMock;

      await expect(emailAlertService.sendTestEmail(orgA)).rejects.toThrow(
        /No email alert recipients configured for this organization/
      );
      expect(findFirstMock).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            organizationId: orgA,
            role: 'ADMIN',
            is_active: true,
          },
        })
      );
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it('sendTestEmail reports realAlertsEnabled: false when recipients exist but channel is disabled', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: ['saved@alpha.com'],
          enabled: false,
          severityFilter: 'high',
          hourlyRateLimit: 10,
        }),
      });

      const res = await emailAlertService.sendTestEmail(orgA);
      expect(res.success).toBe(true);
      expect(res.realAlertsEnabled).toBe(false);
      expect(res.warning).toContain('channel is disabled');
      expect(res.message).toContain('Real alerts are OFF');
    });

    it('sendAlert (real alert sends) logs a warning and NEVER applies fallback to admin user when recipients is empty', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({
          recipients: [],
          enabled: true,
          severityFilter: 'all',
          hourlyRateLimit: 10,
        }),
      });

      const findFirstMock = jest.fn().mockResolvedValue({
        id: 'admin-1',
        email: 'admin@alpha.com',
        role: 'ADMIN',
        is_active: true,
      });
      (prisma.users.findFirst as jest.Mock) = findFirstMock;

      const sent = await emailAlertService.sendAlert(orgA, {
        organizationId: orgA,
        agent: 'production-agent',
        action: 'financial_transfer',
        status: 'blocked',
        risk: 'critical',
        reason: 'Unauthorized transfer attempt',
      });

      // Real alert MUST return false and not dispatch
      expect(sent).toBe(false);
      // Warning MUST be logged without exposing emails
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(`[AlertEmail] Skipping alert email for org ${orgA}: no recipients configured.`)
      );
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('admin@alpha.com');
      // Admin lookup fallback MUST NOT be executed for real alert sends
      expect(findFirstMock).not.toHaveBeenCalled();
      expect(mockSendMail).not.toHaveBeenCalled();
    });

    it('accepts array or comma-separated string as overrideRecipient in test email', async () => {
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValue({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: null,
      });

      const res = await emailAlertService.sendTestEmail(orgA, 'first@alpha.com, second@alpha.com');
      expect(res.success).toBe(true);
      expect(mockSendMail).toHaveBeenCalledTimes(2);
      const calls = mockSendMail.mock.calls.map(c => c[0]);
      expect(calls[0].to).toEqual(['first@alpha.com']);
      expect(calls[0].bcc).toBeUndefined();
      expect(calls[1].to).toEqual(['second@alpha.com']);
      expect(calls[1].bcc).toBeUndefined();
    });

    it('parses legacy comma-separated plain strings and JSON variations in getConfig', async () => {
      // 1. Comma-separated plain string
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValueOnce({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: 'user1@alpha.com, user2@alpha.com',
      });
      const cfg1 = await emailAlertService.getConfig(orgA);
      expect(cfg1.recipients).toEqual(['user1@alpha.com', 'user2@alpha.com']);
      expect(cfg1.enabled).toBe(false);

      // 2. JSON with singular recipient key
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValueOnce({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({ recipient: 'singular@alpha.com', enabled: true }),
      });
      const cfg2 = await emailAlertService.getConfig(orgA);
      expect(cfg2.recipients).toEqual(['singular@alpha.com']);
      expect(cfg2.enabled).toBe(true);

      // 3. JSON with email key
      (prisma.organizations.findUnique as jest.Mock).mockResolvedValueOnce({
        id: orgA,
        name: 'Alpha Corp',
        alertEmail: JSON.stringify({ email: 'emailkey@alpha.com', enabled: false }),
      });
      const cfg3 = await emailAlertService.getConfig(orgA);
      expect(cfg3.recipients).toEqual(['emailkey@alpha.com']);
    });
  });
});
