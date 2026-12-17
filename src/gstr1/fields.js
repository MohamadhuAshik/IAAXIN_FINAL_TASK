/** GSTR-1 field names and labels, generated from india_compliance/gst_returns/fields/gstr1.py. */
import { createRequire } from 'node:module';

const F = createRequire(import.meta.url)('./fields.json');
export const {
  Category, SubCategory, DocField, ItemField, RawField, JsonKey, B2BInvoiceType, CreditDebitNoteType, SheetName, ExcelLabel, HSNKey,
  NilRatedCategory, DocumentNature, CATEGORY_SUB_CATEGORY_MAPPING, SUB_CATEGORY_GOV_CATEGORY_MAPPING, JSON_CATEGORY_EXCEL_CATEGORY_MAPPING,
} = F;
export default F;
