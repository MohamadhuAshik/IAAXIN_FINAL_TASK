/**
 * HTML & Plain-Text Email Templates for GST Compliance Alerts & Vendor Follow-Ups (Phase 1 #11 & #43).
 */

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtInr(v) {
  const n = Number(v) || 0;
  return `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const SEVERITY_META = {
  critical: { label: 'CRITICAL', bg: '#FFE4E6', color: '#BE123C', border: '#FDA4AF' },
  warning: { label: 'ACTION NEEDED', bg: '#FEF3C7', color: '#B45309', border: '#FCD34D' },
  info: { label: 'INFO', bg: '#EEF2FF', color: '#4338CA', border: '#C7D2FE' },
};

function wrapLayout({ title, subtitle, badge, bodyHtml, ctaLabel, ctaUrl, footerNote }) {
  const b = SEVERITY_META[badge] || SEVERITY_META.info;
  const safeBaseCta = ctaUrl && /^https?:\/\//i.test(ctaUrl) ? ctaUrl : null;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escHtml(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#F5F7FB;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#1E293B;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background-color:#F5F7FB;padding:28px 16px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background-color:#FFFFFF;border:1px solid #E2E8F0;border-radius:12px;overflow:hidden;">
          <tr>
            <td style="background-color:#1E1B4B;padding:18px 24px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0">
                <tr>
                  <td style="color:#FFFFFF;font-size:16px;font-weight:700;letter-spacing:0.02em;">
                    NDE GST Compliance
                  </td>
                  <td align="right">
                    <span style="display:inline-block;padding:4px 10px;border-radius:999px;background-color:${b.bg};color:${b.color};font-size:11px;font-weight:700;letter-spacing:0.04em;">
                      ${b.label}
                    </span>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;">
              <h1 style="margin:0 0 6px;font-size:19px;line-height:1.35;color:#0F172A;">
                ${escHtml(title)}
              </h1>
              ${subtitle ? `<p style="margin:0 0 18px;font-size:13px;line-height:1.5;color:#64748B;">${escHtml(subtitle)}</p>` : ''}
              ${bodyHtml}
              ${safeBaseCta && ctaLabel ? `
              <table role="presentation" cellspacing="0" cellpadding="0" style="margin-top:22px;">
                <tr>
                  <td style="border-radius:8px;background-color:#4F46E5;">
                    <a href="${escHtml(safeBaseCta)}" target="_blank" style="display:inline-block;padding:10px 18px;font-size:13px;font-weight:600;color:#FFFFFF;text-decoration:none;">
                      ${escHtml(ctaLabel)} &rarr;
                    </a>
                  </td>
                </tr>
              </table>` : ''}
            </td>
          </tr>
          <tr>
            <td style="padding:14px 24px;background-color:#F8FAFC;border-top:1px solid #E2E8F0;font-size:11.5px;color:#64748B;">
              ${escHtml(footerNote || 'Automated alert from NDE GST Compliance Workspace.')}
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function keyValueTable(rows = []) {
  const valid = rows.filter(([, val]) => val !== undefined && val !== null && val !== '');
  if (!valid.length) return '';
  return `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E2E8F0;border-radius:8px;border-collapse:separate;border-spacing:0;overflow:hidden;margin-top:12px;">
    ${valid.map(([k, v], idx) => `
      <tr>
        <td style="padding:9px 12px;font-size:12.5px;font-weight:600;color:#475569;background-color:#F8FAFC;border-bottom:${idx === valid.length - 1 ? '0' : '1px solid #E2E8F0'};width:38%;">
          ${escHtml(k)}
        </td>
        <td style="padding:9px 12px;font-size:12.5px;color:#0F172A;border-bottom:${idx === valid.length - 1 ? '0' : '1px solid #E2E8F0'};font-family:${/GSTIN|ARN|Period|EWB/i.test(k) ? 'monospace' : 'inherit'};">
          ${escHtml(v)}
        </td>
      </tr>
    `).join('')}
  </table>`;
}

const ROUTE_BY_CATEGORY = {
  calendar_due: { path: '/calendar', label: 'Open Compliance Calendar' },
  notice_due: { path: '/notices', label: 'Open GST Notices' },
  books_mismatch: { path: '/return-automation', label: 'Review Books Check' },
  ewb_expiring: { path: '/ewb-tracker', label: 'Open e-Waybill Tracker' },
  month_end: { path: '/month-end', label: 'Open Month-End Wizard' },
  einvoice_failed: { path: '/documents', label: 'View GST Documents' },
  general: { path: '/notifications', label: 'Open Notification Centre' },
};

/**
 * Render an internal alert notification email (`calendar_due`, `notice_due`, `books_mismatch`, `ewb_expiring`, `month_end`, `einvoice_failed`, `general`, `test_email`).
 */
export function renderAlertEmail(notification = {}, { appBaseUrl = '', companyName = '' } = {}) {
  const category = notification.category || 'general';
  const severity = notification.severity || 'info';
  const title = notification.title || 'GST Compliance Alert';
  const message = notification.message || '';
  const baseUrl = String(appBaseUrl || '').replace(/\/$/, '');
  const cta = ROUTE_BY_CATEGORY[category] || ROUTE_BY_CATEGORY.general;
  const ctaUrl = baseUrl ? `${baseUrl}${cta.path}` : null;

  const entityParts = String(notification.entity_id || '').split('|');
  const rows = [
    ['Company', companyName || null],
    ['Company GSTIN', notification.gstin || null],
    ['Category', category.replace(/_/g, ' ').toUpperCase()],
  ];
  if (category === 'calendar_due' && entityParts.length >= 3) {
    rows.push(['Return Type', entityParts[1]], ['Return Period', entityParts[2]]);
  } else if (category === 'notice_due' && entityParts[0]) {
    rows.push(['Notice ID', entityParts[0]]);
  } else if (category === 'ewb_expiring' && entityParts.length >= 2) {
    rows.push(['Document', `${entityParts[1]} (${entityParts[0]})`]);
  } else if (category === 'books_mismatch' && entityParts.length >= 2) {
    rows.push(['Period', entityParts[1]]);
  }
  if (notification.due_date) {
    rows.push(['Due / Valid Date', notification.due_date]);
  }

  const bodyHtml = `
    <p style="margin:0 0 14px;font-size:14px;line-height:1.6;color:#1E293B;">
      ${escHtml(message)}
    </p>
    ${keyValueTable(rows)}
  `;

  const html = wrapLayout({
    title,
    subtitle: 'GST Compliance Notification',
    badge: severity,
    bodyHtml,
    ctaLabel: ctaUrl ? cta.label : null,
    ctaUrl,
  });

  const text = [
    `[NDE GST - ${(SEVERITY_META[severity] || SEVERITY_META.info).label}] ${title}`,
    '',
    message,
    '',
    ...rows.filter(([, v]) => v).map(([k, v]) => `${k}: ${v}`),
    ctaUrl ? `\nOpen: ${ctaUrl}` : '',
  ].filter(Boolean).join('\n');

  const prefix = severity === 'critical' ? '[URGENT] ' : severity === 'warning' ? '[Reminder] ' : '';
  return {
    subject: `${prefix}${title}`,
    html,
    text,
  };
}

/**
 * Render a supplier-facing Vendor ITC Follow-Up email listing missing / mismatched bills in GSTR-2B.
 */
export function renderVendorFollowupEmail({
  companyName = 'Our Accounts Team',
  companyGstin,
  supplierName,
  supplierGstin,
  itcAtRisk = 0,
  atRiskDocs = 0,
  matchedCount = 0,
  totalBills = 0,
  bills = [],
  notes = '',
  nextFollowupDate = '',
} = {}) {
  const title = `GSTR-1 / GSTR-2B ITC Reconciliation Reminder`;
  const billsHtml = bills.length
    ? `<table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border:1px solid #E2E8F0;border-radius:8px;border-collapse:separate;border-spacing:0;overflow:hidden;margin-top:16px;">
        <tr style="background-color:#F8FAFC;">
          <th align="left" style="padding:8px 10px;font-size:11.5px;color:#475569;border-bottom:1px solid #E2E8F0;">Bill No &amp; Date</th>
          <th align="left" style="padding:8px 10px;font-size:11.5px;color:#475569;border-bottom:1px solid #E2E8F0;">2B Status</th>
          <th align="right" style="padding:8px 10px;font-size:11.5px;color:#475569;border-bottom:1px solid #E2E8F0;">ITC at Risk</th>
        </tr>
        ${bills.slice(0, 15).map((b, idx) => `
          <tr>
            <td style="padding:8px 10px;font-size:12px;color:#0F172A;border-bottom:${idx === Math.min(bills.length, 15) - 1 ? '0' : '1px solid #E2E8F0'};">
              <strong>${escHtml(b.bill_no || b.purchase_invoice || '—')}</strong><br/>
              <span style="color:#64748B;font-size:11px;">${escHtml(b.bill_date || '—')}</span>
            </td>
            <td style="padding:8px 10px;font-size:12px;color:#B45309;border-bottom:${idx === Math.min(bills.length, 15) - 1 ? '0' : '1px solid #E2E8F0'};">
              ${escHtml(b.match_status || 'Not in GSTR-2B')}
            </td>
            <td align="right" style="padding:8px 10px;font-size:12px;font-weight:700;color:#BE123C;border-bottom:${idx === Math.min(bills.length, 15) - 1 ? '0' : '1px solid #E2E8F0'};">
              ${escHtml(fmtInr(b.tax_amount))}
            </td>
          </tr>
        `).join('')}
      </table>`
    : '';

  const bodyHtml = `
    <p style="margin:0 0 12px;font-size:13.5px;line-height:1.6;color:#1E293B;">
      Dear <strong>${escHtml(supplierName || supplierGstin)}</strong> team,
    </p>
    <p style="margin:0 0 14px;font-size:13.5px;line-height:1.6;color:#1E293B;">
      During our GSTR-2B reconciliation for <strong>${escHtml(companyName)}</strong> (GSTIN: <code>${escHtml(companyGstin)}</code>), we noticed <strong>${escHtml(atRiskDocs)}</strong> invoice(s) totaling <strong>${escHtml(fmtInr(itcAtRisk))}</strong> in Input Tax Credit that are missing or mismatched in GSTR-2B.
    </p>
    ${keyValueTable([
      ['Buyer GSTIN', companyGstin],
      ['Supplier GSTIN', supplierGstin],
      ['Matched Bills', `${matchedCount} / ${totalBills}`],
      ['At-Risk Bills', String(atRiskDocs)],
      ['Total ITC at Risk', fmtInr(itcAtRisk)],
      ['Requested Resolution Date', nextFollowupDate || null],
    ])}
    ${billsHtml}
    ${notes ? `<p style="margin:14px 0 0;padding:10px 12px;background-color:#FFFBEB;border:1px solid #FDE68A;border-radius:8px;font-size:12.5px;color:#92400E;"><strong>Note:</strong> ${escHtml(notes)}</p>` : ''}
    <p style="margin:16px 0 0;font-size:13px;line-height:1.6;color:#334155;">
      Kindly upload or amend these B2B invoices in your upcoming <strong>GSTR-1 / IFF</strong> so the credit reflects in our GSTR-2B.
    </p>
  `;

  const html = wrapLayout({
    title: `Action Required: Missing / Mismatched Invoices in GSTR-2B`,
    subtitle: `${companyName} (${companyGstin})`,
    badge: itcAtRisk > 0 ? 'warning' : 'info',
    bodyHtml,
    footerNote: `Sent on behalf of ${companyName} (${companyGstin}) via NDE GST Compliance.`,
  });

  const text = [
    `GSTR-1 / GSTR-2B ITC Reconciliation Reminder`,
    `Buyer: ${companyName} (${companyGstin})`,
    `Supplier: ${supplierName || supplierGstin} (${supplierGstin})`,
    `At-Risk Bills: ${atRiskDocs} (Matched ${matchedCount}/${totalBills})`,
    `Total ITC at Risk: ${fmtInr(itcAtRisk)}`,
    nextFollowupDate ? `Requested Date: ${nextFollowupDate}` : '',
    notes ? `Note: ${notes}` : '',
    '',
    ...bills.slice(0, 15).map((b) => `- ${b.bill_no || b.purchase_invoice} (${b.bill_date || '—'}): ${b.match_status} | ITC ${fmtInr(b.tax_amount)}`),
    '',
    'Kindly upload or amend these invoices in your upcoming GSTR-1 / IFF.',
  ].filter(Boolean).join('\n');

  return {
    subject: `Action Required: ${atRiskDocs} Invoice(s) Missing/Mismatched in GSTR-2B (${fmtInr(itcAtRisk)} ITC) — ${companyName}`,
    html,
    text,
  };
}

export function renderTestEmail({ to = [], from = '', appBaseUrl = '' } = {}) {
  const recipients = Array.isArray(to) ? to.join(', ') : String(to || '');
  const html = wrapLayout({
    title: 'Email Notifications Configured',
    subtitle: 'NDE GST SMTP / Email Delivery Test',
    badge: 'info',
    bodyHtml: `
      <p style="margin:0 0 12px;font-size:13.5px;line-height:1.6;color:#1E293B;">
        Your GST email notification pipeline is connected and working properly. Scheduled due-date reminders, GST notice alerts, e-Waybill expiry warnings, and vendor ITC follow-ups will be formatted with this template.
      </p>
      ${keyValueTable([
        ['Recipients', recipients || '—'],
        ['Sender', from || 'Default SMTP Sender'],
        ['Timestamp', new Date().toISOString()],
      ])}
    `,
    ctaLabel: appBaseUrl ? 'Open NDE GST Workspace' : null,
    ctaUrl: appBaseUrl || null,
  });

  return {
    subject: '[NDE GST] Test Email Notification — Configuration Verified',
    html,
    text: `NDE GST email delivery verified for ${recipients} at ${new Date().toISOString()}.`,
  };
}
