/**
 * IMX-3.1 / 3.2 / 3.10: Imago ships inside the web image. There is no imago service, image or
 * proxy; self-host and tenants turn it on with IMAGO_ENABLED on web, read per request.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { parse } from 'yaml';

const ROOT = join(__dirname, '../../..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf-8');

interface ComposeService {
  env_file?: string;
  build?: { args?: string[] };
  environment?: string[] | Record<string, string>;
  labels?: string[];
}

interface Workflow {
  on: Record<string, { branches?: string[] } | null>;
}

const services = (file: string) => (parse(read(file)) as { services: Record<string, ComposeService> }).services;

describe('the retired imago service (IMX-3.2)', () => {
  it('should leave no app, image workflow or compose service', () => {
    expect(existsSync(join(ROOT, 'apps/imago/package.json'))).toBe(false);
    expect(existsSync(join(ROOT, '.github/workflows/imago-image.yml'))).toBe(false);
    expect(Object.keys(services('docker-compose.yml'))).not.toContain('imago');
  });

  it.each([
    'docker-compose.yml',
    'apps/web/Dockerfile',
    'apps/web/next.config.ts',
    '.github/workflows/ci.yml',
    '.github/workflows/docker-images.yml',
    '.env.example',
    'apps/web/.env.example',
    'apps/realtime/.env.example',
  ])('given %s, should not name its app, port, proxy or Fly app', (file) => {
    expect(read(file)).not.toMatch(/apps\/imago|3006|IMAGO_(API_)?PROXY_ORIGIN|pagespace-imago/);
  });
});

describe('apps/web/Dockerfile', () => {
  const web = read('apps/web/Dockerfile');
  const builder = web.slice(web.indexOf(' AS builder'), web.indexOf(' AS runner'));

  it('given IMX-4.5 removed "Try Imago", should pass its build-time switch nowhere', () => {
    for (const file of ['apps/web/Dockerfile', 'docker-compose.yml', '.github/workflows/docker-images.yml', '.env.example', '.env.onprem.example']) {
      expect(read(file), file).not.toContain('NEXT_PUBLIC_IMAGO_ENABLED');
    }
  });

  it('given no NEXT_PUBLIC_DEPLOYMENT_MODE, should build with it unset: inlining an empty value would hide the runtime mode tenants set (IMX-3.10)', () => {
    expect(builder).toMatch(/^ARG NEXT_PUBLIC_DEPLOYMENT_MODE$/m);
    expect(builder).not.toMatch(/^ENV NEXT_PUBLIC_DEPLOYMENT_MODE/m);
    expect(builder).toMatch(/^RUN .*\{ \[ -n "\$NEXT_PUBLIC_DEPLOYMENT_MODE" \] \|\| unset NEXT_PUBLIC_DEPLOYMENT_MODE; \} && .*bun run build$/m);
    expect(read('.github/workflows/docker-images.yml')).not.toContain('NEXT_PUBLIC_DEPLOYMENT_MODE');
  });
});

describe('self-host (docker-compose.yml web)', () => {
  const web = services('docker-compose.yml').web;

  it('should serve Imago by default, switched by IMAGO_ENABLED in .env (IMX-2.4)', () => {
    expect(web.environment).toContain('IMAGO_ENABLED=${IMAGO_ENABLED:-true}');
    expect(web.build?.args).toContain('NEXT_PUBLIC_IMAGO_V3_AUTH=${NEXT_PUBLIC_IMAGO_V3_AUTH:-true}');
  });

  it("should build the browser code for the .env's deployment mode, so on-prem shows no cloud billing", () => {
    expect(web.build?.args).toContain('NEXT_PUBLIC_DEPLOYMENT_MODE=${DEPLOYMENT_MODE:-}');
    expect(web.env_file).toBe('.env');
  });
});

describe('tenants (IMX-3.10)', () => {
  const tenant = services('infrastructure/docker-compose.tenant.yml');

  it('should serve Imago from the published web image by default, with an off switch in .env', () => {
    expect(tenant.web.environment).toMatchObject({ IMAGO_ENABLED: '${IMAGO_ENABLED:-true}', DEPLOYMENT_MODE: 'tenant' });
    expect(read('infrastructure/env.tenant.template').split('\n')).toContain('IMAGO_ENABLED=true');
    expect(Object.keys(tenant)).not.toContain('imago');
  });

  it("should reach web at /imago: web's Traefik rule takes every path on the host and only realtime takes one away", () => {
    const rules = Object.values(tenant)
      .flatMap((service) => service.labels ?? [])
      .filter((label) => /routers\..*\.rule=/.test(label));
    expect(rules.find((rule) => rule.includes('-web.rule='))).toMatch(/\.rule=Host\(`[^`]+`\)$/);
    const paths = rules.flatMap((rule) => [...rule.matchAll(/Path(?:Prefix)?\(`([^`]+)`\)/g)].map(([, path]) => path));
    expect(paths).toEqual(['/socket.io']);
  });

  it("given the published web image, should bake in no socket address: tenants run it on their own host, and an unset one means the page's own", () => {
    expect(read('.github/workflows/docker-images.yml')).not.toMatch(/^\s*NEXT_PUBLIC_REALTIME_URL=/m);
  });

  it('should tell web where realtime is: with no address, web sends no live updates and no access-removed disconnects', () => {
    expect(tenant.web.environment).toMatchObject({ INTERNAL_REALTIME_URL: 'http://realtime:3001' });
  });

  it.each(['web', 'realtime', 'processor'])("given %s, should take its Sentry DSN from TENANT_SENTRY_DSN and refuse to start without one, never the control plane's own SENTRY_DSN", (service) => {
    // The control plane runs docker compose with its own environment, which beats --env-file.
    expect(tenant[service].environment).toMatchObject({ SENTRY_DSN: expect.stringMatching(/^\$\{TENANT_SENTRY_DSN:\?.*UPGRADE\.md.*\}$/) });
    expect(read('infrastructure/docker-compose.tenant.yml')).not.toMatch(/\$\{SENTRY_DSN/);
  });

  it('given TENANT_SENTRY_DSN where the env file is generated, should copy it in, and say in UPGRADE.md that it is needed', () => {
    expect(read('infrastructure/scripts/generate-tenant-env.sh')).toContain('TENANT_SENTRY_DSN=${TENANT_SENTRY_DSN:-}');
    expect(read('infrastructure/UPGRADE.md')).toContain('Append `TENANT_SENTRY_DSN=');
  });

  it('given UPGRADE.md, should have tenants run the agent backfill before Imago goes live', () => {
    const doc = read('infrastructure/UPGRADE.md');
    const section = doc.slice(doc.indexOf('Imago ships in the web image'), doc.indexOf('Imago is the default'));
    expect(section).toContain('docker-compose.tenant.yml');
    expect(section).toContain('--remove-orphans');
    expect(section).toContain('IMAGO_ENABLED=false');
    const backfill = section.indexOf('backfill-imago-agents.ts');
    expect(backfill).toBeGreaterThan(-1);
    expect(backfill).toBeLessThan(section.indexOf('up -d --remove-orphans web'));
  });
});

describe('on-prem env template and upgrade note (IMX-2.4)', () => {
  it.each(['IMAGO_ENABLED=true', 'NEXT_PUBLIC_IMAGO_V3_AUTH=true'])(
    'given .env.onprem.example, should have the line %s',
    (line) => {
      expect(read('.env.onprem.example').split('\n')).toContain(line);
    },
  );

  it('given UPGRADE.md, should say how to upgrade and how to stay on classic', () => {
    const doc = read('infrastructure/UPGRADE.md');
    const section = doc.slice(doc.indexOf('Imago is the default'), doc.indexOf('## Personal billing final cutover'));
    expect(section).toContain('docker compose up -d');
    expect(section).toContain('IMAGO_ENABLED=false');
    expect(section).toContain('WEB_APP_URL');
    expect(section).toContain('run --rm migrate bun scripts/backfill-imago-agents.ts');
    // Imago must not be live before accounts have their agent.
    expect(section.indexOf('backfill-imago-agents.ts')).toBeLessThan(section.indexOf('4. Start:'));
  });
});

const readWorkflow = (file: string): Workflow => parse(read(`.github/workflows/${file}`)) as Workflow;

describe('test.yml after pu/imago merges (IMG-10.7)', () => {
  const workflow = readWorkflow('test.yml');

  it('should name no branch that is deleted at the final merge', () => {
    expect(workflow.on.push?.branches).not.toContain('pu/imago');
    expect(workflow.on.pull_request?.branches).not.toContain('pu/imago');
  });

  it('given a PR into any pu/* integration branch (pu/imago until it merges), should still run the full suite', () => {
    expect(workflow.on.pull_request?.branches).toContain('pu/**');
  });
});
