import { describe, test, expect, vi } from 'vitest'
import { createProvisioningEngine, type ProvisioningDeps } from '../provisioning-engine'

const REALISTIC_ENV = [
  'TENANT_SLUG=acme',
  'POSTGRES_DB=pagespace',
  'POSTGRES_USER=pagespace',
  'POSTGRES_PASSWORD=abc123secret',
  'DEPLOYMENT_MODE=tenant',
].join('\n')

const NO_STACK = { stdout: '', stderr: '', exitCode: 0 }

function makeMockRepo() {
  return {
    getTenantBySlug: vi.fn().mockResolvedValue(null),
    createTenant: vi.fn().mockResolvedValue({
      id: 'tenant-123',
      slug: 'acme',
      name: 'acme',
      status: 'provisioning',
      ownerEmail: 'owner@acme.com',
      tier: 'business',
    }),
    updateTenantStatus: vi.fn().mockResolvedValue({ status: 'active' }),
    recordEvent: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockExecutor() {
  return {
    exec: vi.fn(async (command: string) => ({
      stdout: command.startsWith('docker ps') ? '' : REALISTIC_ENV, stderr: '', exitCode: 0,
    })),
    history: [] as Array<{ command: string; exitCode: number }>,
  }
}

function makeMockFs() {
  return {
    mkdir: vi.fn().mockResolvedValue(undefined),
    writeFile: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockSeeder() {
  return {
    seed: vi.fn().mockResolvedValue({
      email: 'owner@acme.com',
      alreadyExisted: false,
    }),
  }
}

function makeMockHealthPoller() {
  return vi.fn().mockResolvedValue({ healthy: true })
}

function makeMockEmailSender() {
  return vi.fn().mockResolvedValue(undefined)
}

function makeDeps(overrides: Partial<ProvisioningDeps> = {}): ProvisioningDeps {
  return {
    repo: makeMockRepo(),
    executor: makeMockExecutor(),
    fs: makeMockFs(),
    seeder: makeMockSeeder(),
    pollHealth: makeMockHealthPoller(),
    sendProvisioningEmail: makeMockEmailSender(),
    cleanupSettleMs: 0,
    basePath: '/data/tenants',
    scriptsPath: '/opt/infrastructure/scripts',
    composePath: '/opt/infrastructure/docker-compose.tenant.yml',
    ...overrides,
  }
}

describe('ProvisioningEngine', () => {
  describe('provision', () => {
    test('given a valid request, should create tenant with provisioning status', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.repo.createTenant).toHaveBeenCalledWith({
        slug: 'acme',
        name: 'acme',
        ownerEmail: 'owner@acme.com',
        tier: 'business',
      })
    })

    test('given a valid request, should generate env file via shell script', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.executor.exec).toHaveBeenCalledWith(
        expect.stringContaining('generate-tenant-env.sh acme'),
        expect.any(Object)
      )
    })

    test('given a valid request, should write env to tenants/{slug}/.env', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.fs.mkdir).toHaveBeenCalledWith('/data/tenants/acme', { recursive: true })
      expect(deps.fs.writeFile).toHaveBeenCalledWith(
        '/data/tenants/acme/.env',
        expect.any(String)
      )
    })

    test('given a valid request, should run docker compose up with correct project name', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      const composeCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).startsWith('exec docker compose')
      )
      expect(composeCall).toBeDefined()
      expect(composeCall![0]).toContain('-p ps-acme')
      expect(composeCall![0]).toContain('up -d')
      expect(composeCall![0]).toContain('--env-file /data/tenants/acme/.env')
    })

    test('given a valid request, should poll health after docker compose up', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.pollHealth).toHaveBeenCalledWith('acme')
    })

    test('given a valid request, should seed admin user after health check passes', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.seeder.seed).toHaveBeenCalledWith(
        expect.objectContaining({
          slug: 'acme',
          ownerEmail: 'owner@acme.com',
        })
      )
    })

    test('given a valid request, should update status to active at the end', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'active')
    })

    test('given a valid request, should record a provisioned event', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123',
        'provisioned',
        expect.any(Object)
      )
    })

    test('given a valid request, should return seed result with email', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      const result = await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(result.email).toBe('owner@acme.com')
    })
  })

  describe('slug validation', () => {
    test('given an invalid slug, should reject without calling shell', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: '; rm -rf /', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('Invalid slug')

      expect(deps.executor.exec).not.toHaveBeenCalled()
      expect(deps.repo.getTenantBySlug).not.toHaveBeenCalled()
    })

    test('given a reserved slug, should reject', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'admin', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('Invalid slug')
    })
  })

  describe('duplicate slug rejection', () => {
    test('given a slug that already exists, should reject with conflict error', async () => {
      const deps = makeDeps()
      ;(deps.repo.getTenantBySlug as ReturnType<typeof vi.fn>).mockResolvedValue({
        id: 'existing',
        slug: 'acme',
        status: 'active',
      })
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('conflict')

      expect(deps.executor.exec).not.toHaveBeenCalled()
    })
  })

  describe('failure handling', () => {
    test('given env generation failure, should update status to failed with step info', async () => {
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce(NO_STACK).mockResolvedValueOnce({
        stdout: '', stderr: 'script error', exitCode: 1,
      })
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow()

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'failed')
      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123',
        'provisioning_failed',
        expect.objectContaining({ step: expect.any(String) })
      )
    })

    test('given docker compose up failure, should attempt cleanup with docker compose down', async () => {
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(NO_STACK)
        .mockResolvedValueOnce({ stdout: REALISTIC_ENV, stderr: '', exitCode: 0 }) // env gen
        .mockResolvedValueOnce({ stdout: '', stderr: 'compose error', exitCode: 1 }) // compose up fails
        .mockResolvedValueOnce({ stdout: '', stderr: '', exitCode: 0 }) // compose down cleanup
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow()

      const downCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('down --volumes')
      )
      expect(downCall![0]).toBe(
        'docker compose -p ps-acme -f /opt/infrastructure/docker-compose.tenant.yml ' +
        '--env-file /data/tenants/acme/.env down --volumes'
      )
      expect(deps.repo.recordEvent).not.toHaveBeenCalledWith(
        'tenant-123', 'provisioning_cleanup_failed', expect.anything()
      )
    })

    test.each([
      ['has a stack nobody recorded', { stdout: 'ps-acme_postgres_data\n', stderr: '', exitCode: 0 }],
      ['cannot be asked', { stdout: '', stderr: 'daemon down', exitCode: 1 }],
    ])('given Docker %s, should change and clean up nothing', async (_case, answer) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockResolvedValueOnce(answer)
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow()

      log.mockRestore()
      expect(deps.executor.exec).toHaveBeenCalledTimes(1)
      expect(deps.fs.writeFile).not.toHaveBeenCalled()
      // A record would let DELETE /api/tenants/:slug remove a stack this engine never created
      expect(deps.repo.createTenant).not.toHaveBeenCalled()
    })

    test('given the working tenant cannot be recorded, should not delete its stack', async () => {
      const deps = makeDeps()
      ;(deps.repo.updateTenantStatus as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db blip'))
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('db blip')

      const commands = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string)
      expect(commands.some((c) => c.includes('down'))).toBe(false)
    })

    test.each([
      ['one container that appeared late', 1, false],
      ['something that never goes away', Infinity, true],
    ])('given the cleanup leaves %s, should take it down again and record only a real leftover', async (_case, leftovers, recorded) => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deps = makeDeps()
      let downs = 0
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        if (cmd.startsWith('docker ps')) return { ...NO_STACK, stdout: downs > 0 && downs <= leftovers ? 'abc123' : '' }
        if (cmd.includes('up -d')) return { stdout: '', stderr: 'compose error', exitCode: 1 }
        if (cmd.includes('down --volumes')) downs++
        return { stdout: REALISTIC_ENV, stderr: '', exitCode: 0 }
      })

      await expect(
        createProvisioningEngine(deps).provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('compose error')

      expect(downs).toBe(2)
      const events = (deps.repo.recordEvent as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1])
      expect(events.includes('provisioning_cleanup_failed')).toBe(recorded)
      log.mockRestore()
    })

    test('given a provision, should know its own slug from before the record until it ends', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)
      const request = { slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'pro' }
      const tenant = await deps.repo.createTenant({ ...request, name: 'acme' })
      ;(deps.repo.createTenant as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        expect(engine.provisioningSlugs()).toEqual(['acme'])
        return tenant
      })

      const { finished } = await engine.start(request)
      expect(engine.provisioningSlugs()).toEqual(['acme'])
      await expect(engine.start(request)).rejects.toThrow('conflict')
      await finished
      expect(engine.provisioningSlugs()).toEqual([])

      ;(deps.repo.createTenant as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db down'))
      await expect(engine.start(request)).rejects.toThrow('db down')
      expect(engine.provisioningSlugs()).toEqual([])
    })

    test('given the same slug again before the first is recorded, should refuse it only once it is', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)
      const request = { slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'pro' }
      const events: string[] = []
      const tenant = await deps.repo.createTenant({ ...request, name: 'acme' })
      ;(deps.repo.createTenant as ReturnType<typeof vi.fn>).mockImplementation(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10))
        events.push('recorded')
        return tenant
      })

      await Promise.all([
        engine.start(request).then(({ finished }) => finished),
        engine.start(request).catch(() => events.push('refused')),
      ])

      expect(events).toEqual(['recorded', 'refused'])
    })

    test('given Docker stalls while starting the tenant, should have a limit on every command and fail', async () => {
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string, options) => {
        // Without a limit the real command would never return
        expect(options.timeout, cmd).toBeGreaterThan(0)
        if (cmd.includes('up -d')) return { stdout: '', stderr: 'timed out after 1800000 ms', exitCode: 1 }
        return cmd.startsWith('docker ps') ? NO_STACK : { stdout: REALISTIC_ENV, stderr: '', exitCode: 0 }
      })

      await expect(
        createProvisioningEngine(deps).provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'pro' })
      ).rejects.toThrow('timed out')

      expect(deps.repo.updateTenantStatus).toHaveBeenLastCalledWith(expect.anything(), 'failed')
    })

    test('given a tenant that is up but whose history cannot be written, should not count as failed', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deps = makeDeps()
      ;(deps.repo.recordEvent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db blip'))

      await expect(
        createProvisioningEngine(deps).provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'pro' })
      ).resolves.toBeTruthy()

      expect(deps.repo.updateTenantStatus).toHaveBeenLastCalledWith(expect.anything(), 'active')
      log.mockRestore()
    })

    test('given start(), should record the payment and resolve before the provision ends', async () => {
      const deps = makeDeps()
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockReturnValue(new Promise(() => {}))

      const { tenantId } = await createProvisioningEngine(deps).start({
        slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'pro',
        stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1',
      })

      expect(tenantId).toBeTruthy()
      expect(deps.repo.createTenant).toHaveBeenCalledWith(
        expect.objectContaining({ stripeCustomerId: 'cus_1', stripeSubscriptionId: 'sub_1' })
      )
      expect(deps.repo.updateTenantStatus).not.toHaveBeenCalled()
    })

    test('given a failed provision, should mark it failed only after the cleanup, so it cannot be deleted meanwhile', async () => {
      const deps = makeDeps()
      const order: string[] = []
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockResolvedValue({ healthy: false })
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        if (cmd.includes('down --volumes')) order.push('cleanup')
        return cmd.startsWith('docker ps') ? NO_STACK : { stdout: REALISTIC_ENV, stderr: '', exitCode: 0 }
      })
      ;(deps.repo.updateTenantStatus as ReturnType<typeof vi.fn>).mockImplementation(async (_id, status) => {
        order.push(status)
      })

      await expect(
        createProvisioningEngine(deps).provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow()

      expect(order).toEqual(['cleanup', 'failed'])
    })

    test('given Docker stops answering during the cleanup, should give up and still mark the tenant failed', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deps = makeDeps()
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockResolvedValue({ healthy: false })
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string, options) => {
        if (cmd.includes('down --volumes')) {
          // Without a limit the real command would never return
          expect(options.timeout).toBeGreaterThan(0)
          return { stdout: '', stderr: 'timed out', exitCode: 1 }
        }
        return cmd.startsWith('docker ps') ? NO_STACK : { stdout: REALISTIC_ENV, stderr: '', exitCode: 0 }
      })

      await expect(
        createProvisioningEngine(deps).provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow()

      const exec = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls
      for (const [, options] of exec.filter(([cmd]) => cmd.startsWith('docker ps'))) {
        expect(options.timeout).toBeGreaterThan(0)
      }
      expect(deps.repo.recordEvent).toHaveBeenCalledWith(expect.anything(), 'provisioning_cleanup_failed', {
        error: 'exit 1: timed out',
      })
      expect(deps.repo.updateTenantStatus).toHaveBeenLastCalledWith(expect.anything(), 'failed')
      log.mockRestore()
    })

    test('given the cleanup exits non-zero, should record and log it and keep the provisioning error', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(NO_STACK)
        .mockResolvedValueOnce({ stdout: REALISTIC_ENV, stderr: '', exitCode: 0 })
        .mockResolvedValueOnce({ stdout: '', stderr: 'compose error', exitCode: 1 })
        .mockResolvedValueOnce({ stdout: '', stderr: 'volume is in use', exitCode: 1 })
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('Docker compose up failed: compose error')

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123', 'provisioning_cleanup_failed', { error: 'exit 1: volume is in use' }
      )
      expect(log).toHaveBeenCalledWith(expect.stringContaining('acme'), expect.any(Error))
      log.mockRestore()
    })

    test('given the cleanup throws and cannot be recorded, should log each and keep the provisioning error', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce(NO_STACK)
        .mockResolvedValueOnce({ stdout: REALISTIC_ENV, stderr: '', exitCode: 0 })
        .mockResolvedValueOnce({ stdout: '', stderr: 'compose error', exitCode: 1 })
        .mockRejectedValueOnce(new Error('spawn failed'))
      ;(deps.repo.recordEvent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db down'))
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('compose error')

      // the failed provision, the cleanup itself, and the cleanup's own record
      expect(log).toHaveBeenCalledTimes(3)
      expect(deps.repo.updateTenantStatus).toHaveBeenLastCalledWith(expect.anything(), 'failed')
      log.mockRestore()
    })

    test('given health poll timeout, should update status to failed', async () => {
      const deps = makeDeps()
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('health check timeout')
      )
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('health check timeout')

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'failed')
    })

    test('given health poll timeout after compose up, should attempt cleanup', async () => {
      const deps = makeDeps()
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('health check timeout')
      )
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow()

      const downCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('down --volumes')
      )
      expect(downCall).toBeDefined()
    })

    test('given health poll returns unhealthy, should update status to failed and not seed', async () => {
      const deps = makeDeps()
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockResolvedValue({ healthy: false, reason: 'HTTP 503' })
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('Health check failed: HTTP 503')

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'failed')
      expect(deps.seeder.seed).not.toHaveBeenCalled()
    })

    test('given seeder failure, should update status to failed', async () => {
      const deps = makeDeps()
      ;(deps.seeder.seed as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('seeder failed')
      )
      const engine = createProvisioningEngine(deps)

      await expect(
        engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })
      ).rejects.toThrow('seeder failed')

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'failed')
    })
  })

  describe('provisioning email', () => {
    test('given no sendProvisioningEmail dep, should provision successfully without sending email', async () => {
      const { sendProvisioningEmail: _, ...depsWithoutEmail } = makeDeps()
      const engine = createProvisioningEngine(depsWithoutEmail)

      const result = await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(result.tenantId).toBe('tenant-123')
    })

    test('given a new admin user, should send provisioning email', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.sendProvisioningEmail).toHaveBeenCalledWith({
        loginUrl: 'https://acme.pagespace.ai',
        adminEmail: 'owner@acme.com',
      })
    })

    test('given a custom tenantBaseDomain, should use it in the login URL', async () => {
      const deps = makeDeps()
      const engine = createProvisioningEngine({ ...deps, tenantBaseDomain: 'example.com' })

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.sendProvisioningEmail).toHaveBeenCalledWith(
        expect.objectContaining({ loginUrl: 'https://acme.example.com' })
      )
    })

    test('given an existing admin user, should still send provisioning email', async () => {
      const deps = makeDeps()
      ;(deps.seeder.seed as ReturnType<typeof vi.fn>).mockResolvedValue({
        email: 'owner@acme.com',
        alreadyExisted: true,
      })
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.sendProvisioningEmail).toHaveBeenCalledWith({
        loginUrl: 'https://acme.pagespace.ai',
        adminEmail: 'owner@acme.com',
      })
    })

    test('given email send failure, should not fail provisioning', async () => {
      const deps = makeDeps()
      ;(deps.sendProvisioningEmail as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('SMTP connection refused')
      )
      const engine = createProvisioningEngine(deps)

      const result = await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(result.tenantId).toBe('tenant-123')
      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'active')
    })

    test('given email send failure, should still record provisioned event', async () => {
      const deps = makeDeps()
      ;(deps.sendProvisioningEmail as ReturnType<typeof vi.fn>).mockRejectedValue(
        new Error('SMTP connection refused')
      )
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123',
        'provisioned',
        expect.any(Object)
      )
    })
  })

  describe('step ordering', () => {
    test('given a valid request, should execute steps in the correct order', async () => {
      const callOrder: string[] = []

      const repo = {
        getTenantBySlug: vi.fn().mockImplementation(async () => {
          callOrder.push('check-slug')
          return null
        }),
        createTenant: vi.fn().mockImplementation(async () => {
          callOrder.push('create-tenant')
          return { id: 'tenant-123', slug: 'acme' }
        }),
        updateTenantStatus: vi.fn().mockImplementation(async () => {
          callOrder.push('update-status')
          return { status: 'active' }
        }),
        recordEvent: vi.fn().mockImplementation(async () => {
          callOrder.push('record-event')
        }),
      }

      const executor = {
        exec: vi.fn().mockImplementation(async (cmd: string) => {
          if (cmd.startsWith('docker ps')) return NO_STACK
          if (cmd.includes('generate-tenant-env')) callOrder.push('generate-env')
          if (cmd.includes('up -d')) callOrder.push('compose-up')
          return { stdout: REALISTIC_ENV, stderr: '', exitCode: 0 }
        }),
        history: [],
      }

      const fs = {
        mkdir: vi.fn().mockImplementation(async () => { callOrder.push('mkdir') }),
        writeFile: vi.fn().mockImplementation(async () => { callOrder.push('write-env') }),
      }

      const seeder = {
        seed: vi.fn().mockImplementation(async () => {
          callOrder.push('seed-admin')
          return { email: 'owner@acme.com', alreadyExisted: false }
        }),
      }

      const pollHealth = vi.fn().mockImplementation(async () => {
        callOrder.push('poll-health')
        return { healthy: true }
      })

      const sendProvisioningEmail = vi.fn().mockImplementation(async () => {
        callOrder.push('send-email')
      })

      const deps = makeDeps({ repo, executor, fs, seeder, pollHealth, sendProvisioningEmail })
      const engine = createProvisioningEngine(deps)

      await engine.provision({ slug: 'acme', ownerEmail: 'owner@acme.com', tier: 'business' })

      expect(callOrder).toEqual([
        'check-slug',
        'create-tenant',
        'generate-env',
        'mkdir',
        'write-env',
        'compose-up',
        'poll-health',
        'seed-admin',
        'send-email',
        'update-status',
        'record-event',
      ])
    })
  })
})
