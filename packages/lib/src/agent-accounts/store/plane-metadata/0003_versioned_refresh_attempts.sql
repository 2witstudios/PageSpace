-- Keep one attempt per OAuth account and identify the exact material it describes.
-- Older plane processes still write the previous table during rollout.
CREATE TABLE agent_account_versioned_refresh_attempts (
  tenant_id text NOT NULL,
  account_id text NOT NULL,
  credential_version integer NOT NULL,
  attempt_at bigint NOT NULL,
  consecutive_failures integer NOT NULL,
  retry_at bigint,
  rotation_replayed boolean NOT NULL,
  PRIMARY KEY (tenant_id, account_id)
);

INSERT INTO agent_account_versioned_refresh_attempts (
  tenant_id, account_id, credential_version, attempt_at, consecutive_failures, retry_at, rotation_replayed
)
SELECT attempts.tenant_id, attempts.account_id, versions.current_version,
       attempts.attempt_at, attempts.consecutive_failures, attempts.retry_at, attempts.rotation_replayed
FROM agent_account_refresh_attempts AS attempts
JOIN agent_account_secret_versions AS versions
  ON versions.tenant_id = attempts.tenant_id AND versions.account_id = attempts.account_id
WHERE versions.kind = 'oauth2' AND versions.revoked_at IS NULL AND versions.pending_version IS NULL
  AND (versions.rotated_at IS NULL OR attempts.attempt_at >= floor(extract(epoch FROM versions.rotated_at) * 1000));
