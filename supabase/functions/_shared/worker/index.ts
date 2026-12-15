// Public surface of the worker core, for the two entry points and the tests.
export { backoffDelayMs, parseRetryAfter, queueBackoffSeconds } from './backoff.ts';
export {
  ConfigError,
  isLoopbackHost,
  parseSharedSecret,
  parseWorkerConfig,
  type Env,
  type ParsedWorkerConfig,
  type WorkerConfig,
  type WorkerConnections,
} from './config.ts';
export { WorkerError, safeErrorCode } from './errors.ts';
export { createGraphFixtureProvider } from './graph/client.ts';
export { scriptedMockFaults, type MockFault, type MockFaultPlan } from './helpdesk/mock.ts';
export { handleWorkerRequest, type WorkerHttpOptions } from './http.ts';
export { createLogger, silentLogger, type LogFields, type LogLevel, type Logger } from './logger.ts';
export { createTransportMailer, type SmtpTransport } from './mail/send.ts';
export { type FetchLike } from './net.ts';
export { runTask, type RunSummary } from './run.ts';
export { createWorkerState, type WorkerDeps, type WorkerState } from './runtime.ts';
export { configuredSecretRefs, envSecretSource, secretEnvName } from './secrets.ts';
export { createSupabaseObjectStore } from './storage.ts';
export {
  MailError,
  WORKER_TASKS,
  isWorkerTask,
  systemClock,
  type Clock,
  type Db,
  type GraphFixtureProvider,
  type MailMessage,
  type Mailer,
  type ObjectStore,
  type SecretSource,
  type WorkerTask,
} from './types.ts';
export { createSqlDb, type SqlClient } from './worker-api.ts';
