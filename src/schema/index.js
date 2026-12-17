/**
 * Validates incoming documents against the canonical GST document schema.
 * Uses Ajv (MIT, the de-facto JSON Schema validator for Node) instead of hand-rolled checks.
 * Defaults declared in the schema are applied (useDefaults), so downstream code can rely on
 * e.g. item.discount_amount being a number.
 */
import { createRequire } from 'node:module';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { GstValidationError } from '../errors.js';

const require = createRequire(import.meta.url);
export const gstDocumentSchema = require('./gst-document.schema.json');

const ajv = new Ajv({ allErrors: true, useDefaults: true, strict: false });
addFormats(ajv);
const validateFn = ajv.compile(gstDocumentSchema);

export const gstAdjustmentSchema = require('./gst-adjustment.schema.json');
const validateAdjustmentFn = ajv.compile(gstAdjustmentSchema);

/** ISD recipient invoices and ITC journals (amounts given, no tax computation) */
export function assertGstAdjustment(doc) {
  if (validateAdjustmentFn(doc)) return doc;
  const err = new GstValidationError('SCHEMA_INVALID', `Invalid GST adjustment: ${validateAdjustmentFn.errors.map((e) => `${e.instancePath || '/'} ${e.message}`).join('; ')}`, { title: 'Invalid GST Document' });
  err.details = validateAdjustmentFn.errors;
  throw err;
}

/**
 * Validate (and apply defaults to) a GST document IN PLACE.
 * Throws GstValidationError('SCHEMA_INVALID') listing every problem with its JSON path.
 */
export function assertGstDocument(doc) {
  if (validateFn(doc)) return doc;
  const details = validateFn.errors.map((e) => `${e.instancePath || '/'} ${e.message}`);
  const err = new GstValidationError('SCHEMA_INVALID', `Invalid GST document: ${details.join('; ')}`, {
    title: 'Invalid GST Document',
  });
  err.details = validateFn.errors;
  throw err;
}
