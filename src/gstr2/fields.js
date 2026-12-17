/** GSTR-2A/2B field names, generated from india_compliance/gst_returns/fields/gstr2.py */
import { createRequire } from 'node:module';

const F = createRequire(import.meta.url)('./fields.json');
export const { Category, DocField, ItemField, RawField2a, RawField2b, Y_N_TO_CHECK, YES_NO, NOTE_TYPE, ISD_TYPE_2A, ISD_TYPE_2B, AMEND_TYPE } = F;
/** Upstream: DIFF_PERCENT = {1: 1, 0.65: 0.65, None: 1} — numeric keys, absent means 1 */
export const decodeDiffPercent = (v) => (v === null || v === undefined ? 1 : v === 1 ? 1 : v === 0.65 ? 0.65 : null);
