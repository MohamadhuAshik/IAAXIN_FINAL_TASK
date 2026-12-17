/**
 * Replacement for frappe.throw().
 *
 * Upstream raises frappe.ValidationError with a message and optional title.
 * In Express we want a typed error carrying a stable machine-readable `code`
 * so the React/Flutter clients can localise or highlight the right field,
 * plus the upstream-style `title` and `message` for display.
 *
 * Map to HTTP 422 in your Express error middleware:
 *   if (err instanceof GstValidationError) return res.status(422).json(err.toJSON());
 */
export class GstValidationError extends Error {
  /**
   * @param {string} code    stable code, e.g. 'GSTIN_CHECK_DIGIT'
   * @param {string} message human-readable message (kept close to upstream wording)
   * @param {object} [opts]
   * @param {string} [opts.title] dialog title, as upstream passes to frappe.throw
   * @param {string} [opts.field] field the error relates to, for UI highlighting
   */
  constructor(code, message, { title, field } = {}) {
    super(message);
    this.name = 'GstValidationError';
    this.code = code;
    this.title = title ?? 'Validation Error';
    this.field = field;
  }

  toJSON() {
    return { code: this.code, title: this.title, message: this.message, field: this.field };
  }
}
