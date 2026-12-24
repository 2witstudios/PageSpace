/** The one origin the run's browsers use, as in production: the proxy in front of web and realtime. */
export const IMAGO_ORIGIN =
  process.env.E2E_BASE_URL ?? process.env.PLAYWRIGHT_BASE_URL ?? 'http://localhost:3000';
