import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as mode from '@/lib/deployment-mode';

describe('client deployment mode', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_DEPLOYMENT_MODE', undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.deploymentMode;
  });

  it('given an image built with no mode and run as a tenant, should read the mode the server put on <html>', () => {
    document.documentElement.dataset.deploymentMode = 'tenant';
    expect(mode.getDeploymentMode()).toBe('tenant');
    expect(mode.isBillingEnabled()).toBe(false);
    expect(mode.isOnPrem()).toBe(false);
  });

  it('given a mode baked in at build time, should keep it', () => {
    vi.stubEnv('NEXT_PUBLIC_DEPLOYMENT_MODE', 'onprem');
    document.documentElement.dataset.deploymentMode = 'cloud';
    expect(mode.getDeploymentMode()).toBe('onprem');
  });

  it('given neither, should be cloud', () => {
    expect(mode.getDeploymentMode()).toBe('cloud');
    expect(mode.isBillingEnabled()).toBe(true);
  });

  it("given a server render, should use the server's own mode, so hydration agrees with <html>", () => {
    vi.stubGlobal('document', undefined);
    vi.stubEnv('DEPLOYMENT_MODE', 'tenant');
    expect(mode.getDeploymentMode()).toBe('tenant');
  });
});
