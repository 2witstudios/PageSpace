/**
 * Error carrying an HTTP status so route handlers can map publish failures
 * (invalid/taken subdomain, path collision, non-canvas page, …) back to the
 * actionable 4xx response they had before this logic was extracted, instead of
 * collapsing every expected failure into a 500.
 */
export class PublishError extends Error {
  statusCode: number;
  constructor(message: string, statusCode: number = 500) {
    super(message);
    this.name = 'PublishError';
    this.statusCode = statusCode;
  }
}
