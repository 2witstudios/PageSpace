import { describe, expect, it } from 'vitest';
import { isSecretName, maskSecrets, maskSecretsInOutput, maskSecretsInText } from '../mask-secrets';
import { describeToolCall } from '../tool-labels';

const S = 'hunter2';
/** Values that end early for a careless pattern: punctuation, quotes, spaces. */
const HARD = 'aB3&x,y;z)REST';
const GH = `ghp_${'a1B2'.repeat(10)}`;

describe('isSecretName', () => {
  it.each([
    'password', 'dbPassword', 'PGPASSWORD', 'DB_PASS', 'pass', 'passcode', 'pin', 'X-Api-Key', 'apiKey', 'apiKeys', 'API_KEY', 'apikey', 'STRIPE_KEY', 'OPENAI_KEY', 'MASTER_KEY', 'SERVICE_ROLE_KEY',
    'token', 'TOKEN1', 'accessToken', 'GITHUB_TOKEN', '_authToken', 'authtoken', 'AWS_SECRET_ACCESS_KEY', 'client_secret', 'Authorization', 'Cookie', 'privateKey', 'tokens', 'passwordHash', 'token_value', '--api-key',
  ])('%s', (name) => expect(isSecretName(name)).toBe(true));
  it.each(['tokenCount', 'secretsCount', 'passwordResetUrl', 'designTokens', 'signature', 'key', 'sortKey', 'PRIMARY_KEY', 'PUBLIC_KEY', 'keyboard', 'author', 'path', 'title', 'monkey', 'compass', 'spin', ''])(
    'not %s', (name) => expect(isSecretName(name)).toBe(false));
});

describe('maskSecretsInText hides', () => {
  it.each([
    // variables and flags
    `GITHUB_TOKEN=${S} npm publish`, `PGPASSWORD=${S} psql`, `DB_PASS=${S}`, `pass=${S}`, `STRIPE_KEY=${S}`, `TOKEN1=${S}`, `DB_PASSWORD=${HARD}`, `DB_PASSWORD=aB3"x y"REST`, `export DB_PASSWORD="${S} REST"`, `PASSWORD='it is ${S}'`,
    `deploy --api-key ${S} --region eu`, `deploy --token=${S}`, `deploy --pass ${S}`, `deploy --password "${S} REST"`,
    // headers
    `Authorization: Bearer ${S}${S}`, `curl -H "Authorization: Basic ${S}${S}" https://x.dev`, `curl -H "Authorization: ApiKey REST" https://x.dev`, `Authorization: Digest username="me", response="${S}"`,
    `curl -H 'X-Api-Key: ${S}' https://x.dev`, `Cookie: a=${S}; b=${S}`, `Cookie: a="x"; b=${S}`,
    // commands
    `curl -u me:${S} https://x.dev`, `curl -su me:${S} https://x.dev`, `mysql -u root -p${S} app`, `sshpass -p ${S} ssh me@x.dev`, `docker login -u me -p ${S}`, `redis-cli -a ${S}`,
    `aws configure set aws_secret_access_key ${S}`, `npm config set //registry.npmjs.org/:_authToken ${S}`, `//registry.npmjs.org/:_authToken=${S}`,
    // config and prose
    `password: ${S}`, `password: correcthorse`, `API key: ${S}`, `The password: ${S}, then go on`, `db:\n  password: |\n    ${S}\n    REST\n`, `{\\"apiKey\\":\\"${S}\\"}`, `{"password":"a,b REST","x":`,
    // addresses
    `https://me:${S}@x.dev/a`, `postgres://me:${S}@db:5432/app`, `https://me:a/b${S}@x.dev`, `https://x.dev/a?access_token=${S}&b=1`, `https://x.dev/cb?code=${S}#id_token=${S}`, `https://x.dev/a?X-Amz-Signature=${S}`, `https://x.dev/a?sig=${S}`,
    `https://hooks.slack.com/services/T0/B0/${S}`, `https://discord.com/api/webhooks/123/${S}`, `https://api.telegram.org/bot12:${S}/send`,
    // private keys
    `-----BEGIN RSA PRIVATE KEY-----\n${S}\n-----END RSA PRIVATE KEY-----`, `-----BEGIN PRIVATE KEY-----\n${S}\nREST`, `-----BEGIN PRIVATE KEY----- MIIE${'REST'.repeat(5)} ${'REST'.repeat(5)} -----END PRIVATE KEY-----`, `"-----BEGIN PRIVATE KEY-----\\n${S}\\n-----END PRIVATE KEY-----\\n"`,
  ])('%s', (text) => {
    const masked = maskSecretsInText(text);
    expect(masked).not.toContain(S);
    expect(masked).not.toMatch(/REST|correcthorse/);
    expect(masked).toContain('[redacted]');
    expect(masked).not.toContain(']]');
  });
});

const KEYS = [
  `sk-ant-${'a1'.repeat(20)}`, GH, `ASIA${'A1B2'.repeat(4)}`, 'eyJhbGci.eyJzdWIi.c2lnbmF0', `mcp_${'aB3-'.repeat(8)}`, `ps_at_${'aB3x'.repeat(8)}`, `ps_rt_${'aB3x'.repeat(8)}`, `glpat-${'aB3x'.repeat(5)}`, `npm_${'aB3x'.repeat(9)}`,
  `hf_${'aB3x'.repeat(8)}`, `SG.${'aB3x'.repeat(5)}.${'aB3x'.repeat(8)}`, `xapp-1-${'A1B2'.repeat(5)}`, `ya29.${'aB3x'.repeat(8)}`, `GOCSPX-${'aB3x'.repeat(7)}`, `whsec_${'aB3x'.repeat(8)}`, `shpat_${'a1b2'.repeat(8)}`, `dop_v1_${'a1b2'.repeat(16)}`, `sk_test_${'aB3x'.repeat(6)}`,
];
describe.each(KEYS)('the key format %s', (key) => {
  it('is hidden in text and in output, whatever it is called', () => {
    expect(maskSecretsInText(`use ${key} now`)).toBe('use [redacted] now');
    expect(maskSecretsInOutput(`+const x = "${key}";`)).toBe('+const x = "[redacted]";');
  });
});

describe('maskSecretsInText leaves alone', () => {
  it.each([
    'basic configuration steps', 'bearer authentication explained', 'token authentication guide', 'Write a basic introduction for the page', 'Reset the password for Ann', "Don't share the password with anyone",
    'Design tokens: color and spacing', 'Pat: call the client on Friday', 'Auth: OAuth and passkeys', 'Secret: a story', 'Password: must be 8 characters or more', 'Cookie: a short history', 'Authorization: ask the admin first', 'pin: Berlin office',
    'sk-learn-something-very-long-name', 'npm_config_registry', 'mcp_server_configuration',
    'https://x.dev/a?page=3&sort=name', 'https://x.dev/?key=home&code=typescript', 'https://x.dev/?id=1b4e28ba-2fa1-11d2-883f-0016d3cca427', `https://x.dev/?sha=${'a1b2'.repeat(10)}`, 'https://registry.dev:4873/@scope/pkg', 'ssh://git@github.com/a/b.git',
    'docker run -u 1000:1000 img', 'docker run -p 8080:80 img', 'mkdir -p src/app', 'max_tokens=4000', 'PASSWORD=$DB_PASSWORD', 'token: ${{ secrets.TOKEN }}', 'path: src/token.ts', 'git commit -m "add auth"', 'a@b.dev', 'set the token aside',
  ])('%s', (text) => expect(maskSecretsInText(text)).toBe(text));

  it('what stands around a secret', () => {
    expect(maskSecretsInText(`curl -d "password=${HARD}" -H "Accept: json" https://x.dev`)).toBe('curl -d "password=[redacted]" -H "Accept: json" https://x.dev');
    expect(maskSecretsInText(`{"password":"${S}","page":3`)).toBe('{"password":"[redacted]","page":3');
    expect(maskSecretsInText(`open https://x.dev/a?access_token=${S}&page=3 now`)).toBe('open https://x.dev/a?access_token=[redacted]&page=3 now');
    expect(maskSecretsInText(`Cookie: a=b`)).toBe('Cookie: [redacted]');
  });

  it('text after a mere mention of a private key', () => {
    const code = "const re = '-----BEGIN PRIVATE KEY-----';\nconst next = 1;\n";
    expect(maskSecretsInText(code)).toContain('const next = 1;');
    expect(maskSecretsInOutput(`+${code}diff --git a/y b/y\n+more`)).toContain('diff --git a/y b/y\n+more');
  });
});

it('stays quick on long hostile text', () => {
  const units = ['a="', 'token=', '--a ', '--token "', 'https://a:', '-----BEGIN PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----\n+', 'x-', '?a=b', 'cookie:', 'curl ', 'mysql ', 'docker login ', 'set a ', "password: |\n ", "'", '\\"', 'A_KEY=', 'authorization: a '];
  for (const unit of units) {
    const text = unit.repeat(200_000 / unit.length);
    const started = Date.now();
    maskSecretsInText(text);
    maskSecretsInOutput(text);
    expect(Date.now() - started, unit).toBeLessThan(2_000);
  }
});

describe('maskSecrets', () => {
  it('hides values by the name they sit under, at any depth, and keeps the rest', () => {
    expect(maskSecrets({ a: { apiKey: S, n: 1, ok: true, none: null }, auth: { user: 'x', port: 5 }, list: [{ password: S }], pin: 1234, maxTokens: 50, tokens: { input: 5, output: 7 }, designTokens: { color: 'red' }, signature: 'f(x): y', secretsCount: 4 }))
      .toEqual({ a: { apiKey: '[redacted]', n: 1, ok: true, none: null }, auth: { user: '[redacted]', port: '[redacted]' }, list: [{ password: '[redacted]' }], pin: '[redacted]', maxTokens: 50, tokens: { input: 5, output: 7 }, designTokens: { color: 'red' }, signature: 'f(x): y', secretsCount: 4 });
  });

  it.each([
    [{ name: 'Authorization', value: S }], [{ Name: 'Authorization', Value: S }], [{ key: 'DB_PASSWORD', val: S }], [{ field: 'password', value: S }], [{ variable: 'STRIPE_KEY', content: S }],
    [['Authorization', S]], [['deploy', '--api-key', S]], [['curl', '-u', `me:${S}`]], [['sshpass', '-p', S, 'ssh']], [{ apiKeys: [S] }], [{ [GH]: 1 }],
    [JSON.stringify({ token: S, note: 'x' })], [{ body: JSON.stringify({ nested: { password: S } }) }],
  ])('hides it in %j', (value) => {
    const masked = JSON.stringify(maskSecrets(value));
    expect(masked).not.toContain(S);
    expect(masked).not.toContain(GH);
  });

  it('keeps ordinary lists and records', () => {
    for (const value of [['run', '-u', '1000:1000', '-p', '80:80'], { name: 'color', value: 'red' }, { id: 7, title: 'Secret: a story' }]) expect(maskSecrets(value)).toEqual(value);
  });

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
  it('leaves code about tokens alone', () => {
    const code = '+const token = getToken();\n-  password: string;\n+  apiKey: process.env.API_KEY,\n MAX_TOKENS=100';
    expect(maskSecretsInOutput(code)).toBe(code);
  });

  it('hides environment lines, logins and bearer tokens', () => {
    expect(maskSecretsInOutput(`+DB_PASSWORD=${HARD}\nexport STRIPE_KEY="${S}"\nhttps://me:${S}@x.dev\nAuthorization: Bearer abcdef${S}`))
      .toBe('+DB_PASSWORD=[redacted]\nexport STRIPE_KEY=[redacted]\nhttps://[redacted]@x.dev\nAuthorization: Bearer [redacted]');
  });
});

describe('a tool call title', () => {
  it('hides a secret before it is cut short', () => {
    expect(describeToolCall('bash', { command: `TOKEN=${S} ls` }, 'Run')).toBe('Run: TOKEN=[redacted] ls');
  });

  it.each(['title', 'name', 'query', 'pattern', 'driveSlug', 'channel', 'repo', 'path', 'command', 'url'])('hides one given as %s', (field) => {
    expect(describeToolCall('some_tool', { [field]: `password=${S}` })).not.toContain(S);
    expect(describeToolCall('some_tool', { [field]: GH })).not.toContain('ghp_');
  });

  it('keeps an ordinary one whole', () => {
    expect(describeToolCall('read_page', { title: 'Secret: a story' })).toBe('Read Page: Secret: a story');
    expect(describeToolCall('web_search', { query: 'basic configuration steps' })).toBe('Web Search: basic configuration steps');
  });
});
