import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';
import { parse } from 'yaml';

const WORKFLOW_PATH = resolve(__dirname, '../../../.github/workflows/docker-images.yml');

interface MatrixEntry {
  service: string;
  dockerfile: string;
  context: string;
  build_args?: string;
}

interface Workflow {
  name: string;
  on: {
    push: {
      branches: string[];
      tags: string[];
    };
  };
  env: Record<string, string>;
  jobs: {
    'build-and-push': {
      strategy: {
        matrix: {
          include: MatrixEntry[];
        };
      };
      steps: Array<{ uses?: string; with?: Record<string, string>; name?: string; id?: string }>;
    };
  };
}

function loadWorkflow(): Workflow {
  const raw = readFileSync(WORKFLOW_PATH, 'utf-8');
  return parse(raw) as Workflow;
}

/**
 * The published-image inventory. `admin` and `marketing` were added to the
 * workflow matrix while this file still asserted a hard-coded five — nothing ran
 * it, because `infrastructure/` is not a workspace and no job invoked its vitest.
 * The count assertion below is now derived from this map in BOTH directions, so
 * the next service added to (or dropped from) the matrix without updating this
 * inventory fails here instead of drifting silently.
 */
const EXPECTED_SERVICES: Record<string, { dockerfile: string; context: string }> = {
  web: { dockerfile: 'apps/web/Dockerfile', context: '.' },
  migrate: { dockerfile: 'apps/web/Dockerfile.migrate', context: '.' },
  realtime: { dockerfile: 'apps/realtime/Dockerfile', context: '.' },
  processor: { dockerfile: 'apps/processor/Dockerfile', context: '.' },
  cron: { dockerfile: 'docker/cron/Dockerfile', context: 'docker/cron' },
  admin: { dockerfile: 'apps/admin/Dockerfile', context: '.' },
  marketing: { dockerfile: 'apps/marketing/Dockerfile', context: '.' },
  imago: { dockerfile: 'apps/imago/Dockerfile', context: '.' },
  'credential-plane': { dockerfile: 'apps/web/Dockerfile.credential-plane', context: '.' },
};

describe('Docker Images CI workflow', () => {
  const workflow = loadWorkflow();
  const matrix = workflow.jobs['build-and-push'].strategy.matrix.include;
  const serviceNames = matrix.map((e) => e.service);

  describe('service matrix', () => {
    it('should build exactly the services in the expected inventory — no more, no fewer', () => {
      expect([...serviceNames].sort()).toEqual(Object.keys(EXPECTED_SERVICES).sort());
    });

    it.each(Object.entries(EXPECTED_SERVICES))(
      '%s should reference the correct Dockerfile',
      (service, expected) => {
        const entry = matrix.find((e) => e.service === service);
        expect(entry).toBeDefined();
        expect(entry!.dockerfile).toBe(expected.dockerfile);
      },
    );

    it.each(Object.entries(EXPECTED_SERVICES))(
      '%s should use the correct build context',
      (service, expected) => {
        const entry = matrix.find((e) => e.service === service);
        expect(entry).toBeDefined();
        expect(entry!.context).toBe(expected.context);
      },
    );
  });

  describe('shared cookie domain', () => {
    const buildArgs = (service: string): string[] =>
      (matrix.find((e) => e.service === service)?.build_args ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    const cookieDomainArg = (service: string): string | undefined =>
      buildArgs(service).find((arg) => arg.startsWith('NEXT_PUBLIC_COOKIE_DOMAIN='));

    it('given web bakes NEXT_PUBLIC_COOKIE_DOMAIN, should bake the same value into imago (IMG-1.7a)', () => {
      // Both apps write the `theme` cookie; a different (or missing) domain in
      // imago would leave a host-only cookie beside classic's shared one.
      expect(cookieDomainArg('web')).toBe('NEXT_PUBLIC_COOKIE_DOMAIN=.pagespace.ai');
      expect(cookieDomainArg('imago')).toBe(cookieDomainArg('web'));
    });
  });

  describe('shared publish edge', () => {
    const buildArgs = (service: string): string[] =>
      (matrix.find((e) => e.service === service)?.build_args ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
    const edgeArg = (service: string, name: string): string | undefined =>
      buildArgs(service).find((arg) => arg.startsWith(`${name}=`));

    it.each([
      'NEXT_PUBLIC_PUBLISH_EDGE_IPV4',
      'NEXT_PUBLIC_PUBLISH_EDGE_IPV6',
      'NEXT_PUBLIC_PUBLISH_EDGE_CNAME_TARGET',
    ])('given web bakes %s, should bake the same value into imago', (name) => {
      // Both apps' settings/domains show these as the DNS records a custom
      // domain points at; an edge change made only in web would leave imago
      // telling customers to point at a stale address.
      const web = edgeArg('web', name);
      expect(web).toMatch(new RegExp(`^${name}=.+`));
      expect(edgeArg('imago', name)).toBe(web);
    });
  });

  describe('imago rollout flag', () => {
    const buildArgs = (service: string): string[] =>
      (matrix.find((e) => e.service === service)?.build_args ?? '')
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);

    it('given NEXT_PUBLIC_IMAGO_ENABLED is inlined at build time, should pass it to web explicitly, on since the IMG-11.2 flip', () => {
      // A Fly runtime env cannot reach a NEXT_PUBLIC_* value: the "Try Imago"
      // link only appears from a web image built with this arg set to true.
      const args = buildArgs('web').filter((arg) => arg.startsWith('NEXT_PUBLIC_IMAGO_ENABLED='));
      expect(args).toEqual(['NEXT_PUBLIC_IMAGO_ENABLED=true']);
    });
  });

  describe('trigger configuration', () => {
    it('should trigger on master branch push', () => {
      expect(workflow.on.push.branches).toContain('master');
    });

    it('should trigger on semver tag push', () => {
      const tags = workflow.on.push.tags;
      expect(tags).toBeDefined();
      expect(tags.length).toBeGreaterThan(0);
      // Should have a v*.*.* pattern
      const hasSemverPattern = tags.some((t: string) => /^v\*/.test(t));
      expect(hasSemverPattern).toBe(true);
    });
  });

  describe('tag patterns', () => {
    const steps = workflow.jobs['build-and-push'].steps;
    const metaStep = steps.find((s) => s.id === 'meta');
    const tagsConfig = metaStep?.with?.tags ?? '';

    it('should produce a latest tag', () => {
      expect(tagsConfig).toContain('type=raw,value=latest');
    });

    it('should produce a sha-prefixed tag', () => {
      expect(tagsConfig).toMatch(/type=sha,prefix=sha-/);
    });

    it('should produce a semver tag on version pushes', () => {
      expect(tagsConfig).toMatch(/type=semver/);
    });
  });

  describe('image naming', () => {
    it('should target GHCR registry', () => {
      expect(workflow.env.REGISTRY).toBe('ghcr.io');
    });

    it('should use the correct image prefix', () => {
      expect(workflow.env.IMAGE_PREFIX).toMatch(/^ghcr\.io\/.+\/pagespace$/);
    });
  });

  describe('GHCR authentication', () => {
    const steps = workflow.jobs['build-and-push'].steps;
    const loginStep = steps.find((s) => s.uses?.startsWith('docker/login-action'));

    it('should authenticate to GHCR using GITHUB_TOKEN', () => {
      expect(loginStep).toBeDefined();
      // The registry value references the env var that resolves to ghcr.io
      const registry = loginStep!.with?.registry ?? '';
      expect(registry === 'ghcr.io' || registry.includes('REGISTRY')).toBe(true);
      expect(loginStep!.with?.password).toContain('GITHUB_TOKEN');
    });
  });

  describe('build configuration', () => {
    const steps = workflow.jobs['build-and-push'].steps;
    const buildStep = steps.find((s) => s.uses?.startsWith('docker/build-push-action'));

    it('should enable layer caching', () => {
      expect(buildStep?.with?.['cache-from']).toBeDefined();
      expect(buildStep?.with?.['cache-to']).toBeDefined();
    });

    it('should push images', () => {
      expect(String(buildStep?.with?.push)).toBe('true');
    });
  });
});
