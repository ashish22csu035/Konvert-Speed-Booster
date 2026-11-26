/**
 * An error whose message is safe to show to a merchant and to store with an
 * audit. Anything else that goes wrong is reported with a generic message, so
 * stack traces, API keys and internal details never reach the browser.
 */
export class AuditError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuditError";
  }
}
