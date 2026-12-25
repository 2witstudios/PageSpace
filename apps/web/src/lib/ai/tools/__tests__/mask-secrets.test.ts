import { describe, expect, it } from 'vitest';
import { isSecretName, maskSecrets, maskSecretsInOutput, maskSecretsInText } from '../mask-secrets';
import { describeToolCall } from '../tool-labels';

const S = 'hunter2';

describe('isSecretName', () => {
  it.each(['password', 'dbPassword', 'X-Api-Key', 'apiKey', 'API_KEY', 'apikey', 'token', 'accessToken', 'GITHUB_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'client_secret', 'Authorization', 'Cookie', 'X-Amz-Signature', 'privateKey', 'tokens'])(
    '%s', (name) => expect(isSecretName(name)).toBe(true));
  it.each(['tokenCount', 'key', 'keyboard', 'author', 'path', 'title', 'primaryKey', 'monkey', ''])('not %s', (name) => expect(isSecretName(name)).toBe(false));
  it('a number of tokens is a count', () => expect(isSecretName('maxTokens', 4000)).toBe(false));
});

describe('maskSecretsInText', () => {
  it.each([
    `Authorization: Bearer ${S}${S}`,
    `curl -H "Authorization: Basic ${S}${S}" https://x.dev`,
    `curl -H 'X-Api-Key: ${S}' https://x.dev`,
    `curl -u me:${S} https://x.dev`,
    `Cookie: a=${S}; b=${S}`,
    `GITHUB_TOKEN=${S} npm publish`,
    `export DB_PASSWORD="${S} with spaces"`,
    `deploy --api-key ${S} --region eu`,
    `deploy --token=${S}`,
    `{\\"apiKey\\":\\"${S}\\"}`,
    `https://me:${S}@x.dev/a`,
    `postgres://me:${S}@db:5432/app`,
    `https://x.dev/a?access_token=${S}&b=1`,
    `https://x.dev/cb?code=${S}#id_token=${S}`,
    `https://x.dev/a?X-Amz-Signature=${S}`,
    `https://hooks.slack.com/services/T0/B0/${S}`,
    `https://discord.com/api/webhooks/123/${S}`,
    `https://api.telegram.org/bot12:${S}/send`,
    `-----BEGIN RSA PRIVATE KEY-----\n${S}\n-----END RSA PRIVATE KEY-----`,
    `-----BEGIN PRIVATE KEY-----\n${S} cut short`,
  ])('hides the secret in %s', (text) => {
    const masked = maskSecretsInText(text);
    expect(masked).not.toContain(S);
    expect(masked).toContain('[redacted]');
  });

  it.each([`sk-ant-${'a1'.repeat(20)}`, `ghp_${'a1B2'.repeat(10)}`, `ASIA${'A1B2'.repeat(4)}`, `eyJhbGci.eyJzdWIi.c2lnbmF0`, `https://x.dev/?s=${'a1b2'.repeat(10)}`])('hides %s, whatever it is called', (key) => {
    expect(maskSecretsInText(`use ${key} now`)).toMatch(/^use .*\[redacted\] now$|^\[redacted\]$/);
  });

  it.each(['Reset the password for Ann', 'https://x.dev/a?page=3&sort=name', 'max_tokens=4000', 'path: src/token.ts', 'git commit -m "add auth"', 'a@b.dev'])('leaves alone: %s', (text) => {
    expect(maskSecretsInText(text)).toBe(text);
  });

  it('stays quick on long hostile text', () => {
    const started = Date.now();
    for (const unit of ['a="', 'token=', '--a ', 'https://a:', '-----BEGIN PRIVATE KEY-----', 'x-', '?a=b', 'cookie:']) maskSecretsInText(unit.repeat(200_000 / unit.length));
    expect(Date.now() - started).toBeLessThan(3_000);
  });
});

describe('maskSecrets', () => {
  it('hides values by the name they sit under, at any depth, and keeps the rest', () => {
    expect(maskSecrets({ a: { apiKey: S, n: 1, ok: true, none: null }, auth: { user: 'x' }, list: [{ password: S }], maxTokens: 50 }))
      .toEqual({ a: { apiKey: '[redacted]', n: 1, ok: true, none: null }, auth: '[redacted]', list: [{ password: '[redacted]' }], maxTokens: 50 });
  });

  it.each([
    [{ name: 'Authorization', value: S }],
    [{ key: 'X-Api-Key', value: S }],
    [['Authorization', S]],
    [JSON.stringify({ token: S, note: 'x' })],
    [{ body: JSON.stringify({ nested: { password: S } }) }],
  ])('hides it in %j', (value) => expect(JSON.stringify(maskSecrets(value))).not.toContain(S));

  it('leaves the original alone, and JSON text with no secret as it was written', () => {
    const value = { token: S };
    maskSecrets(value);
    expect(value.token).toBe(S);
    expect(maskSecrets('{ "a":  1 }')).toBe('{ "a":  1 }');
  });

  it('given endless nesting, stops', () => {
    let deep: unknown = S;
    for (let i = 0; i < 5000; i++) deep = [deep];
    expect(JSON.stringify(maskSecrets(deep))).not.toContain(S);
  });
});

describe('maskSecretsInOutput', () => {
  it('hides keys and logins, and leaves code about tokens alone', () => {
    const code = '+const token = getToken();\n-  password: string;';
    expect(maskSecretsInOutput(code)).toBe(code);
    expect(maskSecretsInOutput(`${code}\n+KEY = "ghp_${'a1B2'.repeat(10)}"\nhttps://me:${S}@x.dev`)).toBe(`${code}\n+KEY = "[redacted]"\nhttps://[redacted]@x.dev`);
  });
});

it('a tool call title hides a secret before it is cut short', () => {
  expect(describeToolCall('bash', { command: `TOKEN=${S} ls` }, 'Run')).toBe('Run: TOKEN=[redacted] ls');
  expect(describeToolCall('web_fetch', { url: `https://x.dev/?token=${S}` })).not.toContain(S);
});
