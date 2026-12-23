import { describe, test, expect, vi } from 'vitest'
import { createTenantLifecycle, UpgradeError, type LifecycleDeps } from '../tenant-lifecycle'

function makeTenant(overrides: Record<string, unknown> = {}) {
  return {
    id: 'tenant-123',
    slug: 'acme',
    name: 'acme',
    status: 'active' as const,
    tier: 'business',
    ownerEmail: 'owner@acme.com',
    ...overrides,
  }
}

function makeMockRepo(tenant = makeTenant()) {
  return {
    getTenantBySlug: vi.fn().mockResolvedValue(tenant),
    updateTenantStatus: vi.fn().mockResolvedValue({ ...tenant, status: 'suspended' }),
    recordEvent: vi.fn().mockResolvedValue(undefined),
  }
}

function makeMockExecutor() {
  return {
    exec: vi.fn().mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 }),
    history: [] as Array<{ command: string; exitCode: number }>,
  }
}

function makeMockHealthPoller() {
  return vi.fn().mockResolvedValue({ healthy: true })
}

function makeDeps(overrides: Partial<LifecycleDeps> = {}): LifecycleDeps {
  return {
    repo: makeMockRepo(),
    executor: makeMockExecutor(),
    pollHealth: makeMockHealthPoller(),
    composePath: '/opt/infrastructure/docker-compose.tenant.yml',
    basePath: '/data/tenants',
    ...overrides,
  }
}

describe('TenantLifecycle', () => {
  describe('suspend', () => {
    test('given an active tenant, should stop web, realtime, processor, and cron containers', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.suspend('acme')

      const stopCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('stop')
      )
      expect(stopCall).toBeDefined()
      expect(stopCall![0]).toContain('ps-acme')
      for (const svc of ['web', 'realtime', 'processor', 'cron']) {
        expect(stopCall![0]).toContain(svc)
      }
    })

    test('given an active tenant, should keep postgres running', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.suspend('acme')

      const stopCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('stop')
      )
      expect(stopCall![0]).not.toMatch(/\bpostgres\b/)
    })

    test('given an active tenant, should update status to suspended', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.suspend('acme')

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'suspended')
    })

    test('given an active tenant, should record a suspended event', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.suspend('acme')

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123', 'suspended', expect.any(Object)
      )
    })

    test('given an already suspended tenant, should throw transition error', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.suspend('acme')).rejects.toThrow('Cannot transition')
      expect(deps.executor.exec).not.toHaveBeenCalled()
    })

    test('given a nonexistent tenant, should throw not found error', async () => {
      const deps = makeDeps({
        repo: {
          ...makeMockRepo(),
          getTenantBySlug: vi.fn().mockResolvedValue(null),
        },
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.suspend('ghost')).rejects.toThrow('not found')
    })

    test('given an invalid slug, should reject without calling shell', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.suspend('INVALID!')).rejects.toThrow('Invalid slug')
      expect(deps.executor.exec).not.toHaveBeenCalled()
      expect(deps.repo.getTenantBySlug).not.toHaveBeenCalled()
    })

    test('given docker compose stop fails, should throw error', async () => {
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockResolvedValue({
        stdout: '', stderr: 'compose error', exitCode: 1,
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.suspend('acme')).rejects.toThrow('suspend failed')
    })
  })

  describe('resume', () => {
    test('given a suspended tenant, should start stopped containers', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.resume('acme')

      const startCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('start')
      )
      expect(startCall).toBeDefined()
      expect(startCall![0]).toContain('ps-acme')
    })

    test('given a suspended tenant, should poll health after starting', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.resume('acme')

      expect(deps.pollHealth).toHaveBeenCalledWith('acme')
    })

    test('given a suspended tenant, should update status to active', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.resume('acme')

      expect(deps.repo.updateTenantStatus).toHaveBeenCalledWith('tenant-123', 'active')
    })

    test('given a suspended tenant, should record a resumed event', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.resume('acme')

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123', 'resumed', expect.any(Object)
      )
    })

    test('given health poll returns unhealthy, should throw and not mark active', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      ;(deps.pollHealth as ReturnType<typeof vi.fn>).mockResolvedValue({ healthy: false })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.resume('acme')).rejects.toThrow()
      expect(deps.repo.updateTenantStatus).not.toHaveBeenCalled()
    })

    test('given an active tenant, should throw transition error', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'active' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.resume('acme')).rejects.toThrow('Cannot transition')
      expect(deps.executor.exec).not.toHaveBeenCalled()
    })

    test('given docker compose start fails, should throw error', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockResolvedValue({
        stdout: '', stderr: 'start error', exitCode: 1,
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.resume('acme')).rejects.toThrow('resume failed')
    })
  })

  describe('upgrade', () => {
    test('given an active tenant and image tag, should pull new images including cron', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.upgrade('acme', 'v1.2.3')

      const pullCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('pull')
      )
      expect(pullCall).toBeDefined()
      expect(pullCall![0]).toContain('cron')
    })

    test('given an active tenant, should recreate all 4 app services with rolling deploy', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.upgrade('acme', 'v1.2.3')

      const upCalls = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.filter(
        (call: unknown[]) => (call[0] as string).includes('up -d') && (call[0] as string).includes('--no-deps')
      )
      expect(upCalls).toHaveLength(4)
    })

    test('given an upgrade, should pass IMAGE_TAG env to all exec calls', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.upgrade('acme', 'v1.2.3')

      const calls = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls
      for (const call of calls) {
        expect(call[1]).toEqual(expect.objectContaining({ env: { IMAGE_TAG: 'v1.2.3' } }))
      }
    })

    test('given an upgrade, should record an upgraded event', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.upgrade('acme', 'v1.2.3')

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123', 'upgraded', expect.objectContaining({ imageTag: 'v1.2.3' })
      )
    })

    const OK = { stdout: '', stderr: '', exitCode: 0 }
    // As bun prints it: the failing script's error is on stdout
    const STOPPED_ON_0411 = {
      stdout: '@pagespace/db db:migrate: error: agent_workspaces drive backfill (0411): 1 agent_workspaces row(s)',
      stderr: 'error: script "db:migrate" exited with code 1',
      exitCode: 1,
    }

    /** Answers each compose action in turn; records them without the common prefix. */
    function runUpgrade(answer: (action: string, seen: string[]) => typeof OK) {
      const deps = makeDeps()
      const seen: string[] = []
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        const action = cmd.split('--env-file /data/tenants/acme/.env ')[1]
        const result = answer(action, seen)
        seen.push(action)
        return result
      })
      return { deps, seen, upgrade: createTenantLifecycle(deps).upgrade('acme', 'v1.2.3') }
    }

    const MIGRATE = 'run --rm -T migrate'
    const PULL = 'pull migrate web realtime processor cron'
    const RECREATE = ['processor', 'web', 'realtime', 'cron'].map((s) => `up -d --no-deps ${s}`)

    test('given an upgrade, should pull the migrate image and migrate before recreating any service', async () => {
      const { seen, upgrade } = runUpgrade(() => OK)

      await upgrade

      expect(seen).toEqual([PULL, MIGRATE, ...RECREATE])
    })

    test('given a failed migration, should recreate nothing and record why', async () => {
      const { deps, seen, upgrade } = runUpgrade((action) =>
        action === MIGRATE ? { stdout: 'column already exists', stderr: 'exited with code 1', exitCode: 1 } : OK
      )

      const error = await upgrade.catch((e: unknown) => e)

      expect(error).toBeInstanceOf(UpgradeError)
      expect((error as UpgradeError).publicMessage).toContain('No service was recreated')
      expect(seen).toEqual([PULL, MIGRATE])
      expect(deps.repo.recordEvent).toHaveBeenCalledTimes(1)
      expect(deps.repo.recordEvent).toHaveBeenCalledWith('tenant-123', 'upgrade_failed', {
        slug: 'acme', imageTag: 'v1.2.3', step: 'migrate', error: expect.stringContaining('column already exists'),
      })
    })

    test('given a tenant migration 0411 stops on, should create the Home drives, migrate again and finish', async () => {
      const { seen, upgrade } = runUpgrade((action, before) =>
        action === MIGRATE && !before.includes(MIGRATE) ? STOPPED_ON_0411 : OK
      )

      await upgrade

      expect(seen).toEqual([
        PULL, MIGRATE, expect.stringContaining('exec bun scripts/backfill-imago-agents.ts'), MIGRATE, ...RECREATE,
      ])
      expect(seen[2]).toContain('[ -n "$ENCRYPTION_KEY" ] ||')
    })

    test('given the Home drive backfill fails, should not migrate again or recreate anything', async () => {
      const { seen, upgrade } = runUpgrade((action) => {
        if (action === MIGRATE) return STOPPED_ON_0411
        return action.includes('backfill') ? { stdout: 'failed: 1', stderr: '', exitCode: 1 } : OK
      })

      await expect(upgrade).rejects.toThrow('upgrade-backfill-home-drives failed (exit 1): failed: 1')
      expect(seen).toHaveLength(3)
    })

    test('given 0411 still stops after the backfill, should stop instead of looping', async () => {
      const { seen, upgrade } = runUpgrade((action) => (action === MIGRATE ? STOPPED_ON_0411 : OK))

      await expect(upgrade).rejects.toThrow('upgrade-migrate failed')
      expect(seen).toHaveLength(4)
    })

    test('given a service cannot be recreated, should not claim the running services are unchanged', async () => {
      const { seen, upgrade } = runUpgrade((action) =>
        action === RECREATE[1] ? { stdout: '', stderr: 'boom', exitCode: 1 } : OK
      )

      const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError

      expect(error.step).toBe('recreate-web')
      expect(error.publicMessage).toContain('mix of old and new')
      expect(seen).toHaveLength(4)
    })

    test('given the failure cannot be recorded, should still report the upgrade error', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { deps, upgrade } = runUpgrade((action) =>
        action === MIGRATE ? { stdout: '', stderr: 'bad sql', exitCode: 1 } : OK
      )
      ;(deps.repo.recordEvent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db down'))

      await expect(upgrade).rejects.toThrow('bad sql')
      expect(log).toHaveBeenCalledWith(expect.stringContaining('acme'), expect.any(Error))
      log.mockRestore()
    })

    test('given docker compose pull fails, should throw error', async () => {
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockResolvedValue({
        stdout: '', stderr: 'pull error', exitCode: 1,
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.upgrade('acme', 'v1.2.3')).rejects.toThrow('upgrade-pull failed')
    })

    test('given a destroyed tenant, should throw not found', async () => {
      const deps = makeDeps({
        repo: {
          ...makeMockRepo(),
          getTenantBySlug: vi.fn().mockResolvedValue(null),
        },
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.upgrade('ghost', 'v1.0.0')).rejects.toThrow('not found')
    })
  })

  describe('destroy', () => {
    test('given an active tenant, should run backup before destroying', async () => {
      const deps = makeDeps()
      const callOrder: string[] = []
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        if (cmd.includes('pg_dump')) callOrder.push('backup')
        if (cmd.includes('down --volumes')) callOrder.push('down')
        return { stdout: '', stderr: '', exitCode: 0 }
      })
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.destroy('acme')

      expect(callOrder[0]).toBe('backup')
      expect(callOrder).toContain('down')
    })

    test('given an active tenant, should use composePath and pagespace user for backup', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.destroy('acme')

      const backupCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('pg_dump')
      )
      expect(backupCall![0]).toContain('-f /opt/infrastructure/docker-compose.tenant.yml')
      expect(backupCall![0]).toContain('-U pagespace')
      expect(backupCall![0]).toContain('-d pagespace')
    })

    test('given an active tenant, should stop all containers and remove volumes', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.destroy('acme')

      const downCall = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.find(
        (call: unknown[]) => (call[0] as string).includes('down --volumes')
      )
      expect(downCall).toBeDefined()
      expect(downCall![0]).toContain('ps-acme')
    })

    test('given an active tenant, should transition through destroying to destroyed', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.destroy('acme')

      const statusCalls = (deps.repo.updateTenantStatus as ReturnType<typeof vi.fn>).mock.calls
      expect(statusCalls[0]).toEqual(['tenant-123', 'destroying'])
      expect(statusCalls[1]).toEqual(['tenant-123', 'destroyed'])
    })

    test('given an active tenant, should record a destroyed event', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      await lifecycle.destroy('acme')

      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123', 'destroyed', expect.any(Object)
      )
    })

    test('given a nonexistent tenant, should throw not found error', async () => {
      const deps = makeDeps({
        repo: {
          ...makeMockRepo(),
          getTenantBySlug: vi.fn().mockResolvedValue(null),
        },
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.destroy('ghost')).rejects.toThrow('not found')
    })

    test('given backup failure, should throw and NOT proceed to down --volumes', async () => {
      const deps = makeDeps()
      const callOrder: string[] = []
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        if (cmd.includes('pg_dump')) {
          callOrder.push('backup')
          return { stdout: '', stderr: 'pg_dump: error', exitCode: 1 }
        }
        if (cmd.includes('down --volumes')) callOrder.push('down')
        return { stdout: '', stderr: '', exitCode: 0 }
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.destroy('acme')).rejects.toThrow('backup failed')
      expect(callOrder).not.toContain('down')
    })

    test('given docker compose down fails, should throw error', async () => {
      const deps = makeDeps()
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        if (cmd.includes('down --volumes')) {
          return { stdout: '', stderr: 'down error', exitCode: 1 }
        }
        return { stdout: '', stderr: '', exitCode: 0 }
      })
      const lifecycle = createTenantLifecycle(deps)

      await expect(lifecycle.destroy('acme')).rejects.toThrow('destroy failed')
    })

    test('given a suspended tenant, should be destroyable', async () => {
      const deps = makeDeps({
        repo: makeMockRepo(makeTenant({ status: 'suspended' })),
      })
      const lifecycle = createTenantLifecycle(deps)

      // suspended -> destroying is a valid transition (suspended -> destroying via active path)
      // Actually: suspended -> destroying is valid per the transition matrix
      await lifecycle.destroy('acme')

      const statusCalls = (deps.repo.updateTenantStatus as ReturnType<typeof vi.fn>).mock.calls
      expect(statusCalls[0]).toEqual(['tenant-123', 'destroying'])
    })
  })
})
