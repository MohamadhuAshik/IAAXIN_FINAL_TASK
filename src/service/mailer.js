/**
 * Unified Email Transport & Notification Email Hook (Phase 1 #11 + Section 5 #43).
 *
 * Supports:
 *   1. Standard SMTP (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `EMAIL_FROM`) via nodemailer
 *   2. Resend HTTP API (`RESEND_API_KEY`, `EMAIL_FROM`) if SMTP_HOST is not set
 *   3. Custom injected transport (for unit/integration tests)
 *   4. Graceful `skipped` return when no mail provider is configured (never crashes workflows)
 */
import nodemailer from 'nodemailer';
import { renderAlertEmail, renderTestEmail, renderVendorFollowupEmail } from './emailTemplates.js';

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseEmailList(input) {
  const raw = Array.isArray(input) ? input : String(input || '').split(/[,;\s]+/);
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const clean = String(item || '').trim().toLowerCase();
    if (clean && EMAIL_RE.test(clean) && !seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

function cleanEnvStr(v) {
  return String(v ?? '').trim().replace(/^["'](.*)["']$/, '$1').trim();
}

export function buildMailTransportFromEnv() {
  const host = cleanEnvStr(process.env.SMTP_HOST);
  const user = cleanEnvStr(process.env.SMTP_USER);
  const pass = cleanEnvStr(process.env.SMTP_PASS);
  const from = cleanEnvStr(process.env.EMAIL_FROM) || user || 'noreply@ndegst.local';

  if (host) {
    const port = Number(cleanEnvStr(process.env.SMTP_PORT) || 587);
    const secure = cleanEnvStr(process.env.SMTP_SECURE) === 'true' || port === 465;
    const transporter = nodemailer.createTransport({
      host,
      port,
      secure,
      ...(user && pass ? { auth: { user, pass } } : {}),
    });
    return {
      provider: 'smtp',
      from,
      async send({ to, cc, subject, html, text }) {
        const info = await transporter.sendMail({
          from,
          to: Array.isArray(to) ? to.join(', ') : to,
          ...(cc?.length ? { cc: Array.isArray(cc) ? cc.join(', ') : cc } : {}),
          subject,
          html,
          text,
        });
        return { messageId: info?.messageId || null, provider: 'smtp' };
      },
    };
  }

  const resendKey = cleanEnvStr(process.env.RESEND_API_KEY);
  if (resendKey) {
    const apiKey = resendKey;
    return {
      provider: 'resend',
      from,
      async send({ to, cc, subject, html, text }) {
        const r = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from,
            to: Array.isArray(to) ? to : [to],
            ...(cc?.length ? { cc: Array.isArray(cc) ? cc : [cc] } : {}),
            subject,
            html,
            text,
          }),
        });
        const body = await r.json().catch(() => ({}));
        if (!r.ok) {
          throw new Error(body?.message || `Resend HTTP ${r.status}`);
        }
        return { messageId: body?.id || null, provider: 'resend' };
      },
    };
  }

  return null;
}

export async function resolveAlertEmailConfig(repo, orgId, gstin = null) {
  const orgSettings = (repo?.getSettings ? await repo.getSettings(orgId) : null) || {};
  const reg = gstin && repo?.getGstinRegistration ? await repo.getGstinRegistration(orgId, gstin) : null;
  const gstinSettings = reg?.settings || {};

  const enabled = gstinSettings.enable_email_alerts ?? orgSettings.enable_email_alerts ?? true;
  const companyName = reg?.trade_name || reg?.legal_name || orgSettings.company_name || '';

  const candidates = [
    ...parseEmailList(gstinSettings.alert_emails),
    ...parseEmailList((reg?.contacts || []).map((c) => c?.email).filter(Boolean)),
    ...parseEmailList(orgSettings.alert_emails),
    ...parseEmailList(process.env.ALERT_EMAIL_TO),
  ];

  // Fallback to active org users in `users` collection if no alert_emails configured yet
  if (!candidates.length && repo?.users) {
    const activeUsers = await repo.users.find({ org_id: orgId, is_active: { $ne: false } }).toArray().catch(() => []);
    for (const u of activeUsers) {
      for (const e of parseEmailList(u?.email)) candidates.push(e);
    }
  } else if (!candidates.length && repo?.s?.users) {
    for (const u of repo.s.users.values()) {
      if (u?.org_id === orgId && u?.is_active !== false) {
        for (const e of parseEmailList(u?.email)) candidates.push(e);
      }
    }
  }

  return {
    enabled: Boolean(enabled),
    companyName,
    recipients: parseEmailList(candidates),
    sendVendorEmail: gstinSettings.send_vendor_followup_email ?? orgSettings.send_vendor_followup_email ?? true,
  };
}

export function createMailerService(repo, { transport = buildMailTransportFromEnv(), appBaseUrl = process.env.APP_BASE_URL || '' } = {}) {
  async function dispatch({ to, cc, subject, html, text }) {
    const toList = parseEmailList(to);
    const ccList = parseEmailList(cc);
    if (!toList.length) {
      return { status: 'skipped', to: [], reason: 'No valid recipient email configured' };
    }
    if (!transport) {
      return { status: 'skipped', to: toList, reason: 'SMTP / Resend not configured' };
    }
    try {
      const info = await transport.send({ to: toList, cc: ccList, subject, html, text });
      return {
        status: 'sent',
        to: toList,
        message_id: info?.messageId || null,
        provider: info?.provider || transport.provider || 'custom',
        sent_at: new Date().toISOString(),
      };
    } catch (err) {
      return {
        status: 'failed',
        to: toList,
        error: err?.message || 'Failed to send email',
      };
    }
  }

  /** Hook compatible with `emitAlert(repo, orgId, alert, { sendEmail })`. */
  async function sendEmail(orgId, notification) {
    const cfg = await resolveAlertEmailConfig(repo, orgId, notification?.gstin);
    if (!cfg.enabled) {
      const patch = { email_status: 'skipped', email_error: 'Email alerts disabled in GST Settings' };
      if (repo?.saveNotification && notification?.notification_id) {
        await repo.saveNotification(orgId, { ...notification, ...patch });
      }
      return patch;
    }

    const rendered = renderAlertEmail(notification, {
      appBaseUrl,
      companyName: cfg.companyName,
    });
    const result = await dispatch({
      to: cfg.recipients,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });

    const patch = {
      email_status: result.status,
      email_to: result.to?.join(', ') || null,
      email_sent_at: result.sent_at || null,
      email_error: result.error || result.reason || null,
    };
    if (repo?.saveNotification && notification?.notification_id) {
      await repo.saveNotification(orgId, { ...notification, ...patch });
    }
    return { ...result, ...patch };
  }

  async function sendVendorFollowupEmail(orgId, { companyGstin, supplierName, supplierGstin, email, itcAtRisk, atRiskDocs, matchedCount, totalBills, bills, notes, nextFollowupDate }) {
    const cfg = await resolveAlertEmailConfig(repo, orgId, companyGstin);
    const rendered = renderVendorFollowupEmail({
      companyName: cfg.companyName || companyGstin,
      companyGstin,
      supplierName,
      supplierGstin,
      itcAtRisk,
      atRiskDocs,
      matchedCount,
      totalBills,
      bills,
      notes,
      nextFollowupDate,
    });
    return dispatch({
      to: email,
      cc: cfg.recipients,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  }

  async function sendTestEmail(orgId, explicitTo = null, gstin = null) {
    const cfg = await resolveAlertEmailConfig(repo, orgId, gstin);
    const to = explicitTo ? parseEmailList(explicitTo) : cfg.recipients;
    const rendered = renderTestEmail({
      to,
      from: transport?.from || process.env.EMAIL_FROM || 'noreply@ndegst.local',
      appBaseUrl,
    });
    return dispatch({
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    });
  }

  return {
    isConfigured: Boolean(transport),
    provider: transport?.provider || null,
    sendEmail,
    sendVendorFollowupEmail,
    sendTestEmail,
  };
}
