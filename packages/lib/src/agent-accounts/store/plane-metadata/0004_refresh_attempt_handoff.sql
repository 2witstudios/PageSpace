-- Old workers can still write their unversioned ledger after 0003 copies it.
-- Pin those writes to the versions present at handoff. Never infer the
-- version from the time an old worker writes: it may have refreshed a token
-- before a replacement and received the provider's response afterward.
CREATE TABLE agent_account_refresh_handoff_versions (
  tenant_id text NOT NULL,
  account_id text NOT NULL,
  credential_version integer NOT NULL,
  PRIMARY KEY (tenant_id, account_id)
);

INSERT INTO agent_account_refresh_handoff_versions (tenant_id, account_id, credential_version)
SELECT tenant_id, account_id, current_version
FROM agent_account_secret_versions
WHERE kind = 'oauth2' AND revoked_at IS NULL AND current_version > 0;
