/**
 * @nde/gst-core — Node.js + MongoDB port of resilient-tech/india-compliance (GST core only).
 * See README.md for what is ported, how it is verified, and what remains.
 */
export * from './errors.js';
export * from './gstin.js';
export * from './address.js';
export * from './placeOfSupply.js';
export * from './transaction.js';
export * as constants from './constants/index.js';
export { assertGstDocument, gstDocumentSchema } from './schema/index.js';
export { DEFAULT_GST_SETTINGS, withDefaults } from './settings.js';
export { computeTaxes } from './tax/engine.js';
export { gstRounded } from './util/rounding.js';
export { EInvoiceData, buildEInvoicePayload, validateEInvoiceApplicability, getEWaybillThreshold } from './einvoice/payload.js';
export { EWaybillData, buildEWaybillPayload } from './ewaybill/payload.js';
export { EInvoiceApi, EWaybillApi, PROVIDER_TEMPLATE, GstApiError, GstServerError } from './portal/client.js';
export { MemorySessionStore, ValkeySessionStore } from './portal/sessionStore.js';
export { buildGstr1, booksToUploadJson, convertToInternalDataFormat } from './gstr1/json.js';
export { itemRowsFromDocuments, prepareBooksData } from './gstr1/books.js';
export { createGstRouter, periodRange } from './service/app.js';
export { MongoRepository, MemoryRepository } from './service/repository.js';
export { importReturn } from './gstr2/importer.js';
export { transactionsFromReturn, getInwardSupplyFilters } from './gstr2/transactions.js';
export { documentSummary, mapDocumentIssued, mapAdvances, docIssuedRowsFromDocuments } from './gstr1/docIssued.js';
export { pySum } from './util/rounding.js';
export { reconcileCategory, getCleanerBillNo, MatchStatus, GSTIN_RULES, PAN_RULES } from './reconcile/engine.js';
export { runReconciliation, getReconciliationData, linkDocuments, unlinkDocuments, applyAction } from './reconcile/service.js';
export { ratio, partialRatio, WRatio } from './reconcile/fuzz.js';
export { ImsCategory, importIms, updateImsAction, getImsUploadData, markImsUploaded } from './ims/ims.js';
export { buildGstr3b, processOutward, processInward, formatValues } from './gstr3b/gstr3b.js';
export { taxRateWiseSummary, hsnSummaryOutward, hsnSummaryInward, register, eInvoiceSummary, ewayBillRegister, gstinWiseSummary, yearWiseSummary, monthlyLiabilitySummary, itcSummaryReport, payableVsPaidReport, complianceStatusReport, fiscalYearRange, resolveReportBounds } from './reports/reports.js';
export { runBooksCheck, assertBooksInSync } from './reports/booksCheck.js';
export { pyRound } from './util/rounding.js';
export { GstReturnsApi, OtpRequiredError, InvalidOtpError } from './portal/returnsClient.js';
export * from './returns/portalFlows.js';
export { processForQuarterly } from './gstr1/books.js';
export { reconcileGstr1 } from './gstr1/reconcile.js';
export { calculateItcClaimPeriod, setItcClaimPeriodOnMatch, setItcClaimPeriodOnImsAction } from './itc/claimPeriod.js';
export { exportGstr2a, exportGstr2b } from './exports/gstr2Excel.js';
export { runNightlyBooksCheck } from './jobs/nightly.js';
export { summarizeGstr1 } from './gstr1/summary.js';
export { exportGstr1Excel } from './exports/gstr1Excel.js';
export { exportGstr1BooksExcel, exportGstr1ReconcileExcel } from './exports/gstr1BooksReconcileExcel.js';
export { exportReconciliationExcel } from './exports/reconciliationExcel.js';
export { assertGstAdjustment } from './schema/index.js';
export {
  generateEInvoice,
  generateEWaybill,
  generateWithRetry,
  retryPendingGenerations,
  autoGenerateForDocument,
  isEligibleForAutoGeneration,
  createBulkGenerationJob,
  runBulkGenerationInProcess,
  processBulkItem,
} from './service/generation.js';
export { ensureCollections, COLLECTIONS, validatorFor } from './service/collections.js';
export { seedHsnCodes, searchHsn } from './service/hsn.js';
export { normalizeGstinRegistration, mergeEffectiveSettings, mapPortalGstinInfo } from './service/gstinRegistry.js';
export { normalizeTransporterPayload, mapPortalTransporterInfo, lookupTransporterFromPortal } from './service/transporters.js';
export { parseEwbTimestamp, evaluateEwbValidity, listEwbValidity, runEwbExpiryWatch } from './service/ewaybillMonitor.js';
export { computeStatutorySchedule, generateCalendarForOrg, listCalendarWithSummary, extendCalendarDueDate, updateCalendarStatus, runDueDateReminders } from './service/calendar.js';
export { NOTICE_TYPES, NOTICE_STATUSES, createNotice, updateNotice, getNoticeById, deleteNoticeById, listNoticesWithSummary } from './service/notices.js';
export { NOTIFICATION_CATEGORIES, NOTIFICATION_SEVERITIES, emitAlert, listNotificationsWithSummary, markAlertRead, markAllAlertsRead, buildBooksMismatchNotifyHook, generateAllDueReminders } from './service/notifications.js';
export { RETURN_LOG_TYPES, normalizeReturnStatus, summarizeReturnEntry, listReturnHistory, getReturnHistoryDetail } from './service/returnHistory.js';
export { reconcileGstr1Vs3b } from './reconcile/gstr1Vs3b.js';
export {
  MONTH_END_STEPS,
  MONTH_END_STATUSES,
  initMonthEndRun,
  stepBooksCheck,
  stepRecon2b,
  stepPrepareDrafts,
  recordApprovalDecision,
  stepPortalOtp,
  stepFileReturns,
  stepFinalize,
  runMonthEndPreparePhase,
  runMonthEndPostApprovalPhase,
  listMonthEndRuns,
  getMonthEndRun,
} from './service/monthEnd.js';
export {
  CHALLAN_REASONS,
  PAYMENT_MODES,
  CHALLAN_STATUSES,
  MAJOR_HEADS,
  MINOR_HEADS,
  normalizeBreakup,
  decorateChallan,
  createChallan,
  payChallan,
  updateChallan,
  getChallanById,
  deleteChallanById,
  listChallansWithSummary,
} from './service/challans.js';
export {
  DUPLICATE_MATCH_TYPES,
  DUPLICATE_RESOLUTIONS,
  normalizeBillForDuplicate,
  scanDuplicatePurchases,
  resolveDuplicatePurchase,
  runNightlyDuplicateScan,
} from './reconcile/duplicates.js';
export {
  DEFAULT_DEMO_USER,
  hashPassword,
  verifyPassword,
  signJwt,
  verifyJwt,
  ensureDemoUser,
  createLoginHandler,
  createJwtAuthMiddleware,
} from './service/auth.js';
export {
  createMailerService,
  buildMailTransportFromEnv,
  resolveAlertEmailConfig,
  parseEmailList,
} from './service/mailer.js';
export {
  renderAlertEmail,
  renderVendorFollowupEmail,
  renderTestEmail,
} from './service/emailTemplates.js';
