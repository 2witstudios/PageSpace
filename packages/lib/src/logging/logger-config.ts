/**
 * Logger Configuration and Helper Utilities
 */

import { logger, LogContext } from './logger';
import type { LogInput, HttpMethod } from './logger-types';
import { getClientIP } from '../security/client-ip';
import { trimAddress, trimQuery } from '../observability/trim-addresses';

interface NextLikeRequest {
  nextUrl: { pathname: string; searchParams: URLSearchParams };
  method: string;
  headers: { get(name: string): string | null };
}

interface ExpressLikeRequest {
  path?: string;
  url?: string;
  method: string;
  ip?: string;
  socket?: { remoteAddress?: string };
  headers: Record<string, string | string[] | undefined>;
  query?: Record<string, string>;
}

type LoggableRequest = NextLikeRequest | ExpressLikeRequest;

// Category-specific loggers
export const loggers = {
  auth: logger.child({ category: 'auth' }),
  api: logger.child({ category: 'api' }),
  ai: logger.child({ category: 'ai' }),
  database: logger.child({ category: 'database' }),
  realtime: logger.child({ category: 'realtime' }),
  performance: logger.child({ category: 'performance' }),
  security: logger.child({ category: 'security' }),
  system: logger.child({ category: 'system' }),
  processor: logger.child({ category: 'processor' })
};

/** The query parameters a log line may hold, or undefined for none. */
const keptQuery = (query: URLSearchParams): Record<string, string> | undefined => {
  const kept = trimQuery(query.toString());
  return kept === '' ? undefined : Object.fromEntries(new URLSearchParams(kept));
};

/**
 * Extract context from HTTP request
 * Accepts Express Request or Next.js NextRequest
 */
export function extractRequestContext(req: LoggableRequest): LogContext {
  const context: LogContext = {};

  // Handle Next.js request
  if ('nextUrl' in req) {
    context.endpoint = trimAddress(req.nextUrl.pathname);
    context.method = req.method;
    context.ip = getClientIP(req);
    context.userAgent = req.headers.get('user-agent') || undefined;
    
    // Extract query params
    const query = keptQuery(req.nextUrl.searchParams);
    if (query) context.query = query;
  } 
  // Handle Express request
  else {
    context.endpoint = trimAddress(req.path || req.url || '');
    context.method = req.method;
    context.ip = req.ip || req.socket?.remoteAddress;
    const ua = req.headers['user-agent'];
    context.userAgent = Array.isArray(ua) ? ua[0] : ua;
    
    const query = keptQuery(new URLSearchParams(req.query));
    if (query) context.query = query;
  }

  return context;
}

/**
 * Log API request with automatic context extraction
 */
export function logRequest(
  req: LoggableRequest,
  additionalContext?: LogContext
): void {
  const context = {
    ...extractRequestContext(req),
    ...additionalContext
  };
  
  loggers.api.info(`${context.method} ${context.endpoint}`, { context });
}

/**
 * Log API response with timing
 */
export function logResponse(
  req: LoggableRequest,
  statusCode: number,
  startTime: number,
  additionalContext?: LogContext
): void {
  const duration = Date.now() - startTime;
  const context = {
    ...extractRequestContext(req),
    statusCode,
    duration,
    ...additionalContext
  };
  
  const level = statusCode >= 500 ? 'error' : 
                statusCode >= 400 ? 'warn' : 
                'info';
  
  const message = `${context.method} ${context.endpoint} ${statusCode} ${duration}ms`;
  
  if (level === 'error') {
    loggers.api.error(message, undefined, { context });
  } else if (level === 'warn') {
    loggers.api.warn(message, { context });
  } else {
    loggers.api.info(message, { context });
  }
}

/**
 * Log AI request with token tracking
 */
export function logAIRequest(
  provider: string,
  model: string,
  userId: string,
  tokens?: { input?: number; output?: number; total?: number },
  cost?: number,
  duration?: number
): void {
  loggers.ai.info(`AI request to ${provider}/${model}`, {
    provider,
    model,
    userId,
    tokens,
    cost,
    duration
  });
}

/**
 * Log database query with timing
 */
export function logDatabaseQuery(
  operation: string,
  table: string,
  duration: number,
  rowCount?: number,
  error?: Error
): void {
  const metadata = {
    operation,
    table,
    duration,
    rowCount
  };
  
  if (error) {
    loggers.database.error(`Database error: ${operation} ${table}`, error, metadata);
  } else if (duration > 1000) {
    loggers.database.warn(`Slow query: ${operation} ${table}`, metadata);
  } else {
    loggers.database.debug(`${operation} ${table}`, metadata);
  }
}

/**
 * Log authentication events
 */
export function logAuthEvent(
  event: 'login' | 'logout' | 'signup' | 'refresh' | 'failed' | 'magic_link_login',
  userId?: string,
  email?: string,
  ip?: string,
  reason?: string
): void {
  const metadata = {
    event,
    userId,
    email: email ? '[REDACTED]' : undefined,
    ip,
    reason
  };
  
  if (event === 'failed') {
    loggers.auth.warn(`Authentication failed`, metadata);
  } else {
    loggers.auth.info(`Authentication: ${event}`, metadata);
  }
}

/**
 * Log security events
 */
export function logSecurityEvent(
  event: 'rate_limit' | 'invalid_token' | 'unauthorized' | 'suspicious_activity' |
         'login_csrf_missing' | 'login_csrf_mismatch' | 'login_csrf_invalid' |
         'signup_csrf_missing' | 'signup_csrf_mismatch' | 'signup_csrf_invalid' |
         'origin_validation_failed' | 'origin_validation_warning' | 'origin_validation_allowlisted' |
         'account_locked_login_attempt' | 'admin_role_version_mismatch' |
         'magic_link_csrf_missing' | 'magic_link_csrf_mismatch' | 'magic_link_csrf_invalid' |
         'magic_link_rate_limit_ip' | 'magic_link_rate_limit_email' | 'magic_link_suspended_user' |
         'passkey_csrf_invalid' | 'passkey_rate_limit_auth' | 'passkey_rate_limit_options' | 'passkey_rate_limit_register' |
         'passkey_rate_limit_signup_ip' | 'passkey_rate_limit_signup_email' |
         'signup_blocked_onprem',
  details: LogInput
): void {
  loggers.security.warn(`Security event: ${event}`, details);
}

/**
 * Log performance metrics
 */
export function logPerformance(
  metric: string,
  value: number,
  unit: 'ms' | 'bytes' | 'count' | 'percent' = 'ms',
  metadata?: LogInput
): void {
  loggers.performance.info(`Performance: ${metric}`, {
    metric,
    value,
    unit,
    ...metadata
  });
}

/**
 * Create request-scoped logger with request ID
 */
export function createRequestLogger(requestId: string): typeof logger {
  return logger.child({ requestId });
}

/**
 * Async error handler wrapper
 */
export function withLogging<T extends (...args: unknown[]) => Promise<unknown>>(
  fn: T,
  name: string
): T {
  return (async (...args: Parameters<T>) => {
    const timer = logger.startTimer(name);
    try {
      const result = await fn(...args);
      timer();
      return result;
    } catch (error) {
      timer();
      logger.error(`Error in ${name}`, error as Error);
      throw error;
    }
  }) as T;
}

/**
 * Log unhandled errors and exit. Node (15+) crashes the process by default on
 * BOTH uncaughtException and unhandledRejection — but registering a listener
 * for either event, for any reason, suppresses that default. Since a state-
 * corrupting failure that leaves the process silently running unsupervised is
 * worse than one that gets restarted, this handler always exits after
 * logging, matching the default it's overriding. An optional onFatalError
 * hook (e.g. Sentry capture + flush) is awaited before that exit; the hook's
 * own errors are swallowed so a broken hook never blocks shutdown or masks
 * the original error.
 */
export function setupErrorHandlers(onFatalError?: (error: unknown) => Promise<void> | void): void {
  const handleFatal = async (error: unknown) => {
    if (onFatalError) {
      try {
        await onFatalError(error);
      } catch { /* never let the hook block shutdown */ }
    }
    process.exit(1);
  };

  process.on('uncaughtException', async (error: Error) => {
    loggers.system.fatal('Uncaught exception', error);
    await handleFatal(error);
  });

  process.on('unhandledRejection', async (reason: unknown) => {
    loggers.system.error('Unhandled rejection', undefined, {
      reason: String(reason),
    });
    await handleFatal(reason);
  });
}

/**
 * Performance monitoring decorator
 */
export function logPerformanceDecorator(target: object, propertyName: string, descriptor: PropertyDescriptor) {
  const originalMethod = descriptor.value;

  descriptor.value = async function (...args: unknown[]) {
    const timer = logger.startTimer(`${target.constructor.name}.${propertyName}`);
    try {
      const result = await originalMethod.apply(this, args);
      timer();
      return result;
    } catch (error) {
      timer();
      throw error;
    }
  };

  return descriptor;
}

/**
 * Initialize logging for the application
 */
export function initializeLogging(onFatalError?: (error: unknown) => Promise<void> | void): void {
  // Set up error handlers
  setupErrorHandlers(onFatalError);
  
  // Log startup
  loggers.system.info('Application starting', {
    node_version: process.version,
    env: process.env.NODE_ENV,
    pid: process.pid,
    platform: process.platform,
    memory: {
      total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
      used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
    }
  });
}

/**
 * Execute fn(); swallow any exception so a broken logger never propagates into
 * call-site error handling.
 */
export function trySilently(fn: () => void): void {
  try { fn(); } catch { /* */ }
}

// Export everything
export * from './logger';
