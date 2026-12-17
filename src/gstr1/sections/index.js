/** Port of sections/__init__.py: JSON key -> [toCanonical, toGov] */
import { JsonKey } from '../fields.js';
import * as b2b from './b2b.js';
import * as b2cl from './b2cl.js';
import * as b2cs from './b2cs.js';
import * as cdnr from './cdnr.js';
import * as cdnur from './cdnur.js';
import * as exportsSec from './exports.js';
import * as hsn from './hsn.js';
import * as nilRated from './nilRated.js';
import * as docIssue from './docIssue.js';
import * as advances from './advances.js';
import * as supecom from './supecom.js';

export { stripEmpty } from './shared.js';
export const SECTIONS = {
  [JsonKey.B2B]: [b2b.toCanonical, b2b.toGov],
  [JsonKey.B2CL]: [b2cl.toCanonical, b2cl.toGov],
  [JsonKey.EXP]: [exportsSec.toCanonical, exportsSec.toGov],
  [JsonKey.B2CS]: [b2cs.toCanonical, b2cs.toGov],
  [JsonKey.NIL_EXEMPT]: [nilRated.toCanonical, nilRated.toGov],
  [JsonKey.CDNR]: [cdnr.toCanonical, cdnr.toGov],
  [JsonKey.CDNUR]: [cdnur.toCanonical, cdnur.toGov],
  [JsonKey.HSN]: [hsn.toCanonical, hsn.toGov],
  [JsonKey.DOC_ISSUE]: [docIssue.toCanonical, docIssue.toGov],
  [JsonKey.AT]: [advances.receivedToCanonical, advances.receivedToGov],
  [JsonKey.TXP]: [advances.adjustedToCanonical, advances.adjustedToGov],
  [JsonKey.SUPECOM]: [supecom.toCanonical, supecom.toGov],
};
