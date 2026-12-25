import { describe, expect, it } from 'vitest';
import { holdsSecrets, isSecretFilePath } from '../secret-file';

describe('isSecretFilePath', () => {
  it.each([
    '.env', '.env.local', 'apps/web/.env.production', '.envrc', 'prod.env', '.ENV', 'certs/server.pem', 'server.key', 'a.p12', 'app.jks',
    'id_rsa', 'id_ed25519.pub', '/home/u/.ssh/config', '.aws/credentials', '.kube/config', '.docker/config.json', '.netrc', '.npmrc', '.pypirc', '.git-credentials',
    'credentials.json', 'client_secret_123.json', 'config/secrets.yaml', 'service-account.json', 'service_account-prod.json', 'api-keys.txt', 'prod.tfvars', 'terraform.tfstate', 'secrets/db',
  ])('%s holds secrets', (path) => expect(isSecretFilePath(path)).toBe(true));

  it.each(['README.md', 'src/environment.ts', 'src/secrets.ts', 'token-counter.py', 'package.json', 'keyboard.json', 'tokenizer.json', 'monkey.txt', 'src/env.ts', '', 'docs/secrets/guide.md'])(
    '%s does not', (path) => expect(isSecretFilePath(path)).toBe(false));
});

describe('holdsSecrets', () => {
  it('looks for a literal key in either version of an ordinary file', () => {
    const pem = '-----BEGIN RSA PRIVATE KEY-----\nabc';
    expect(holdsSecrets('a.ts', pem, '')).toBe(true);
    expect(holdsSecrets('a.ts', `const t = 'mcp_${'a1b2'.repeat(8)}';`, '')).toBe(true);
    expect(holdsSecrets('a.ts', '', pem)).toBe(true);
    expect(holdsSecrets('a.ts', 'const token: string = read();', '')).toBe(false);
  });
});
