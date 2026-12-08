// config.ts throws on any missing required value and reads process.env at import time, so every
// consumer of the app's modules has to set these BEFORE importing them. Non-secret dummies.
export function setDefaultEnv(pgPort = 55432): void {
  process.env.FLEET_DATABASE_URL ??= `postgres://fleet:fleet@127.0.0.1:${pgPort}/fleet_control`;
  process.env.GOOGLE_CLIENT_ID ??= 'smoke-client-id.apps.googleusercontent.com';
  process.env.FLEET_SESSION_SECRET ??= 'smoke-session-secret-not-a-real-key';
  process.env.LITELLM_MASTER_KEY ??= 'sk-smoke-master';
  process.env.FLEXPRICE_API_KEY ??= 'smoke-flexprice-key';
  process.env.LANGFUSE_SECRET_KEY ??= 'sk-lf-smoke';
  process.env.CLAUDE_MEM_GUARD_SECRET ??= 'smoke-guard-secret-not-a-real-key-0123456789ab';
  // `edge` refuses to boot without a provisioner delegate; `all` is the local single-process shape.
  process.env.FLEET_ROLE ??= 'all';
  // interval|job — the intuitive "timer" is a boot refusal, deliberately.
  process.env.FLEET_SWEEP_MODE ??= 'interval';
  process.env.SWEEPER_INTERVAL_SECONDS ??= '3600';
}
