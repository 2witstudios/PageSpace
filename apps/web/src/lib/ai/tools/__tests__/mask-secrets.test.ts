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
    'token', 'TOKEN1', 'accessToken', 'GITHUB_TOKEN', '_authToken', 'authtoken', 'AWS_SECRET_ACCESS_KEY', 'client_secret', 'Authorization', 'Cookie', 'privateKey', 'tokens', 'passwordHash', 'token_value', '--api-key', 'key', 'SENTRY_DSN', 'sentryDsn', 'X-Auth-User', 'SSHKey', 'sort_key', 'PassPhrase', 'credentials_file',
  ])('%s', (name) => expect(isSecretName(name)).toBe(true));
  it.each(['signature', 'keyboard', 'keyword', 'author', 'authored', 'path', 'title', 'monkey', 'compass', 'passenger', 'bypass', 'spin', 'pinned', 'tokenizer', 'secretary', ''])(
    'not %s', (name) => expect(isSecretName(name)).toBe(false));
});

const BODY = `${'MIIE'.repeat(15)}REST`;
const keyLines = (before: string, after = '') => ['-----BEGIN PRIVATE KEY-----', BODY, BODY, 'RESTab==', '-----END PRIVATE KEY-----'].map((line) => `${before}${line}${after}`).join('\n');

describe('maskSecretsInText hides', () => {
  it.each([
    // private keys that are indented, quoted, joined or in a diff
    keyLines('      '), keyLines('+        '), keyLines('\t\t\t\t\t'), keyLines('', '  '), keyLines('  "', '\\n" +'), keyLines("    '", "',"), keyLines('> '), keyLines('-'), keyLines('', '\r'),
    ...['# ', '// ', ' * ', '; '].flatMap((mark) => [keyLines(mark), `-----BEGIN PRIVATE KEY-----\n${mark}${BODY}\n${mark}${BODY}`]), keyLines('', ';'), keyLines('').replaceAll('\n', ''), keyLines('').replaceAll('\n', '\\n'), keyLines('').replaceAll('\n', '\\\\n'), `['-----BEGIN PRIVATE KEY-----', '${BODY}', '${BODY}']`, `-----BEGIN PRIVATE KEY-----${BODY}`, `-----BEGIN PRIVATE KEY-----\\\\n${BODY}\\\\n${BODY}`,
    "const apiKey = process.env.API_KEY || 'REST'", 'token = process.env["X"] ?? "REST and more"', 'API_KEY=os.environ.get("X", "REST")', 'api_key = os.getenv("X", "REST")',
    keyLines('').split('\n').slice(0, 3).map((line, i) => `     ${i + 1}\t${line}`).join('\n'), keyLines('').split('\n').slice(0, 3).map((line, i) => `certs/k.pem:${i + 1}:${line}`).join('\n'), `-----BEGIN PRIVATE KEY-----\n${BODY}\n${BODY}…`, `-----BEGIN PRIVATE KEY-----\n${BODY}...`,
    ...['timeout 5', 'xargs', 'nohup', 'ssh host', 'sudo -u root', 'if', 'cd a; then', 'sudo /usr/bin/', 'A=b'].map((before) => `${before}${before.endsWith('/') ? '' : ' '}docker login -p correcthorse`), 'kubectl exec x -- redis-cli -a correcthorse',
    `pwd = os.environ.get('PW') or 'REST'`, `pwd = os.environ['T'] or 'REST'`, "password: process.env.A || process.env.B || 'REST'", "password = process.env.PW! || 'REST'", "secret = (process.env.S || 'REST')",
    // a fallback in a reference, more commands, names run together
    'TOKEN=process.env.X||"REST"', 'API_KEY=os.environ.get("X","REST")', `curl -d '{\n "a": 1\n}' -u me:${S}`, `curl x 2>&1 -u me:${S}`, `curl --cert c.pem:${S} x.dev`, `mongosh -p ${S}`, 'docker login -p correcthorse', 'docker login -u me -p correcthorse', 'git config credential.password REST', 'gh secret set FOO --body REST',
    ...['DBPASS', 'SSHPASS', 'SECRETKEY', 'secretkey', 'accesskey', 'encryptionkey'].map((name) => `${name}=REST`), ':password => "REST"', `password: ${'x'.repeat(600)}REST`, `password="${'x '.repeat(600)}REST"`,
    'https://me:123/REST@x.dev/@scope', 'https://me:1234/REST7Zr9Lm2X@x.dev/a', 'https://me:12/REST@10.0.0.1/a',
    // passwords with @ and / in an address
    'postgres://me:p@REST@db:5432/app', 'https://me@corp.com:REST@host', 'https://me:12/REST@host', 'https://me:p@a/REST@db', 'https://me:a?REST@x.dev/a',
    // names with something after the secret word
    ...['GITHUB_TOKEN_2', 'DB_PASSWORD_PROD', 'PASSWORD_OLD', 'API_KEY_PROD', 'STRIPE_KEY_LIVE', 'SECRET_KEY_BASE', 'TOKEN_GITHUB', 'token_1', 'credentialsJson'].map((name) => `${name}=REST`),
    // commands over several lines, with quotes, with a separator inside a quote
    `curl \\\n  -u me:${S} https://x.dev`, `mysql \\\n  -p${S} app`, 'curl -u "me:a REST" https://x.dev', `curl -H "A: b;c" -u me:${S} x.dev`, `curl -u me:'a REST' x.dev`, `mysql -p'a REST' app`, `mysql "-p${S}" app`, `ssh box "mysql -p${S} app"`, `docker exec db mysql -p${S}`, `"curl -u me:${S}" "x"`, `curl --user=me:${S} x.dev`, `deploy --token \\\n  ${S}`,
    // values that look like something else
    `PASSWORD='$REST'`, 'PASSWORD=$REST9x', 'PASSWORD=${PASS:-REST}', `password          = ${S}`, `password:            ${S}`,
    'token: QwErTyUiOpAsRESTDfGhJk', 'Bearer QwErTyUiOpAsRESTDfGhJkLz', `X-Api-Key ${S}`, `https://discord.com/api/v10/webhooks/123/${S}`,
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
    `password: ${S}`, `password: correcthorse`, `key: ${S}`, `SENTRY_DSN=REST`, `dsn: ${S}`, `API key: ${S}`, `The password: ${S}, then go on`, `db:\n  password: |\n    ${S}\n    REST\n`, `{\\"apiKey\\":\\"${S}\\"}`, `{"password":"a,b REST","x":`,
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

it('hides a password of digits only, and keeps counts', () => {
  expect(maskSecretsInText('DB_PASS=12345678')).toBe('DB_PASS=[redacted]');
  expect(maskSecretsInText('DB_PASSWORD_PROD=12345678')).toBe('DB_PASSWORD_PROD=[redacted]');
  expect(maskSecrets({ pass: 3, fail: 1, tokenLimit: 500, keyLength: 32 })).toEqual({ pass: 3, fail: 1, tokenLimit: 500, keyLength: 32 });
});

const KEYS = [
  `sk-ant-${'a1'.repeat(20)}`, GH, `ASIA${'A1B2'.repeat(4)}`, 'eyJhbGci.eyJzdWIi.c2lnbmF0', `mcp_${'aB3x'.repeat(8)}`, `ps_at_${'aB3x'.repeat(8)}`, `ps_rt_${'aB3x'.repeat(8)}`, `glpat-${'aB3x'.repeat(5)}`, `npm_${'aB3x'.repeat(9)}`,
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
    'https://x.dev/a?page=3&sort=name', 'https://x.dev/?code=typescript', 'Key: the thing to remember', 'Key points: speed and cost', 'https://x.dev/?id=1b4e28ba-2fa1-11d2-883f-0016d3cca427', `https://x.dev/?sha=${'a1b2'.repeat(10)}`, 'https://registry.dev:4873/@scope/pkg', 'ssh://git@github.com/a/b.git',
    'Please set password rules for the team', 'Password: required', 'Forgot password: yes', 'Basic e2e-tests', 'Auth: OAuth2 and passkeys', 'Authorization: basic checks only', 'hf_model_7b_instruct_v2', 'npm_lifecycle_event_2024', 'Passwords:\nReset',
    'https://x.dev/?q=how-to-reset-the-team-calendar-in-2024', 'https://x.dev/?utm_campaign=spring_launch_newsletter_for_teams_v2', 'http://localhost:4873/react@18.2.0', 'https://x.dev:8080/a?email=a@b.dev', 'https://medium.com/@ann/post', 'curl -u $USER:$PASS https://x.dev', 'apiKey: process.env.API_KEY',
    'if (key === "Enter") go()', 'if (key == 1) go()', 'items.map(key => key.id)', 'Use docker login -p for passwords', 'Then you can docker login -p for passwords', "const apiKey = process.env.API_KEY || ''", 'const key = process.env.API_KEY || fallback()', 'mysql -port 3306', 'git commit -m "Fix docker login -p flag; update docs"', 'http://web:3000/u/ann@corp.com', 'http://db:5432/a@b', 'http://web:3000/ann@corp.com', 'http://npm:4873/lodash4@latest', 'http://npm:4873/lodash4@4.17.21', 'BYPASS=on', 'git config user.name Ann',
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

/** How long masking this many characters of a repeated text takes, in milliseconds. */
const timeToMask = (unit: string, chars: number): number => {
  const text = unit.repeat(chars / unit.length);
  const started = performance.now();
  maskSecretsInText(text);
  maskSecretsInOutput(text);
  return performance.now() - started;
};

// Judged by how the time grows, not by a limit that a slow machine exceeds: five times the text takes about 5 times as
// long when the time grows in line with the length, and 25 times when it grows with its square.
it('stays quick on long hostile text', () => {
  const units = ['a="', 'token=', '--a ', '--token "', 'https://a:', '-----BEGIN PRIVATE KEY-----', '-----BEGIN PRIVATE KEY-----\n+', 'x-', '?a=b', 'cookie:', 'curl ', 'mysql ', 'docker login ', 'set a ', "password: |\n ", "'", '\\"', 'A_KEY=', 'authorization: a ', 'mcp_', 'ps_at_', 'sk-', 'ghp_', 'eyJa.', 'curl "', 'mysql -p" ', "curl '\\\n", 'docker login -p ', '-----BEGIN PRIVATE KEY-----\n  ', '"curl -u a:', 'https://a:b@', 'config set key ', 'key=process.env.X || "', 'a key=process.env.X ||', 'ssh a curl ', '-----BEGIN PRIVATE KEY-----\n1:', '-----BEGIN PRIVATE KEY-----\naaaa',  'key:', 'token:', '&key=[redacted]', 'key=process.env.', '"authorization: a ', 'key:"', "curl '\n", 'curl "\n', 'git config a.b ', '-----BEGIN PRIVATE KEY-----\n-----END', 'curl 2>&1 ', 'https://a:1@b/@', 'x-key ', 'password   ', 'QwEr'];
  for (const unit of units) {
    // The best of a few runs: a pause of the machine only ever adds time
    let long = Infinity;
    let short = Infinity;
    for (let run = 0; run < 4; run += 1) {
      long = Math.min(long, timeToMask(unit, 100_000));
      // Too quick to matter, and to compare
      if (long < 100) break;
      short = Math.min(short, timeToMask(unit, 20_000), timeToMask(unit, 20_000));
      if (long < short * 12) break;
    }
    expect(long, unit).toBeLessThan(Math.max(100, short * 12));
  }
}, 60_000);

describe('maskSecrets', () => {
  it('hides values by the name they sit under, at any depth, and keeps the rest', () => {
    expect(maskSecrets({ a: { apiKey: S, n: 1, ok: true, none: null }, auth: { user: 'x', port: 5 }, list: [{ password: S }], pin: 1234, maxTokens: 50, tokens: { input: 5, output: 7 }, tokenCount: 9, signature: 'f(x): y', secretsCount: 4 }))
      .toEqual({ a: { apiKey: '[redacted]', n: 1, ok: true, none: null }, auth: { user: '[redacted]', port: '[redacted]' }, list: [{ password: '[redacted]' }], pin: '[redacted]', maxTokens: 50, tokens: { input: 5, output: 7 }, tokenCount: 9, signature: 'f(x): y', secretsCount: 4 });
  });

  it.each([
    [{ name: 'Authorization', value: S }], [{ Name: 'Authorization', Value: S }], [{ key: 'DB_PASSWORD', val: S }], [{ name: 'API key', value: S }], [{ name: 'API_KEY', content: S }], [{ field: 'password', value: S }], [{ variable: 'STRIPE_KEY', content: S }],
    [['mysql', `-p${S}`]], [{ type: 'password', value: S }], [{ name: 'password', defaultValue: S }],
    [['Authorization', S]], [['deploy', '--api-key', S]], [['curl', '-u', `me:${S}`]], [['sshpass', '-p', S, 'ssh']], [{ apiKeys: [S] }], [{ [GH]: 1 }],
    [JSON.stringify({ token: S, note: 'x' })], [{ body: JSON.stringify({ nested: { password: S } }) }],
  ])('hides it in %j', (value) => {
    const masked = JSON.stringify(maskSecrets(value));
    expect(masked).not.toContain(S);
    expect(masked).not.toContain(GH);
  });

  it('keeps ordinary lists and records', () => {
    for (const value of [['run', '-u', '1000:1000', '-p', '80:80'], { name: 'color', value: 'red' }, { key: 'theme', value: 'dark' }, { name: 'API keys guide', content: 'Hello' }, { id: 7, title: 'Secret: a story' }]) expect(maskSecrets(value)).toEqual(value);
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

  it('leaves constants and references in source code alone', () => {
    const code = '+STORAGE_KEY = "sidebar"\n API_KEY = process.env.API_KEY\nAPI_KEY = os.environ["API_KEY"]\nTOKEN = getToken("x")';
    expect(maskSecretsInOutput(code)).toBe(code);
  });

  it('hides indented keys, passwords with @ and names with an ending', () => {
    const masked = maskSecretsInOutput(`${keyLines('+        ')}\npostgres://me:p@REST@db:5432/app\nDB_PASSWORD_PROD=REST\nSECRET_KEY_BASE      = REST\nDB_PASS=12345678\nAPI_KEY = "REST"\nPASSWORD=a(REST)\nTOKEN = process.env.X || "REST"\nafter`);
    expect(masked).not.toMatch(/REST|1234/);
    expect(masked).toContain('@db:5432/app');
    expect(masked).toMatch(/\nafter$/);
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
