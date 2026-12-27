/**
 * GST settings per organisation (upstream single doctype "GST Settings").
 * Defaults copied from gst_settings.json in india-compliance v16.11.1.
 */
export const DEFAULT_GST_SETTINGS = Object.freeze({
  enable_e_invoice: false,
  e_invoice_applicable_from: null, // 'YYYY-MM-DD'
  enable_e_waybill: true,
  auto_generate_e_invoice: true,
  auto_generate_e_waybill: true,
  generate_e_waybill_with_e_invoice: true,
  e_waybill_threshold: 50000,
  /** [{ state: 'Tamil Nadu', intrastate_applicable: true, intrastate_threshold: 100000 }] */
  e_waybill_threshold_for_intrastate: [],
  /** 'Do Not Generate' | 'Generate with Other Charges' | 'Generate with Taxable Values' */
  nil_exempt_e_invoice_treatment: 'Do Not Generate',
  sandbox_mode: false,
  /** upstream setup default: retry e-Invoice / e-Waybill every 5 minutes while the portal is down */
  enable_retry_einv_ewb_generation: true,
  is_retry_einv_ewb_generation_pending: false,
  /** [{ uom: 'Box', gst_uom: 'BOX (BOX)' }] */
  gst_uom_map: [],
  /** Accounts Settings.determine_address_tax_category_from */
  pos_basis: 'Billing Address',
  /** Email alert preferences (Phase 1 #11 & Section 5 #43) */
  enable_email_alerts: true,
  alert_emails: [],
  send_vendor_followup_email: true,
});

export const withDefaults = (s = {}) => ({ ...DEFAULT_GST_SETTINGS, ...s });
