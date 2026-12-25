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
    // 'f' is psql's answer to the upgrade's database check
    exec: vi.fn().mockResolvedValue({ stdout: 'f', stderr: '', exitCode: 0 }),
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

    const ALL_RUN = { ...OK, stdout: 'cron\nprocessor\nrealtime\nweb\n' }

    /** Answers each compose action in turn; records them without the common prefix, and without the question what runs. */
    function runUpgrade(answer: (action: string, seen: string[]) => typeof OK, running = ALL_RUN) {
      const deps = makeDeps()
      const seen: string[] = []
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        const action = cmd.split('--env-file /data/tenants/acme/.env ')[1]
        if (action.startsWith('ps --services')) return running
        let result = answer(action, seen)
        if (result === OK && action === 'config migrate') result = { ...OK, stdout: 'command: MOVE_CHATS_DURING_MIGRATE=1 bun run db:migrate\n' }
        if (result === OK && action.startsWith('exec -T postgres')) result = { ...OK, stdout: 'f\n' }
        seen.push(action)
        return result
      })
      return { deps, seen, upgrade: createTenantLifecycle(deps).upgrade('acme', 'v1.2.3') }
    }

    const MIGRATE = 'run --rm --no-deps -T migrate'
    const CHECK = expect.stringContaining('exec -T postgres sh -c')
    const ASK = `run --rm --no-deps -T migrate sh -c '[ ! -f scripts/chats-to-move.ts ] || exec bun scripts/chats-to-move.ts'`
    const READY = [
      'pull migrate web realtime processor cron',
      'up -d --no-recreate --wait postgres postgres-admin',
      CHECK,
      ASK,
    ]
    const RECREATE = ['processor', 'web', 'realtime', 'cron'].map((s) => `up -d --no-deps ${s}`)

    test('given an upgrade, should pull the migrate image and migrate before recreating any service', async () => {
      const { seen, upgrade } = runUpgrade(() => OK)

      await upgrade

      expect(seen).toEqual([...READY, MIGRATE, ...RECREATE])
    })

    test('given a failed migration, should recreate nothing and record why', async () => {
      const { deps, seen, upgrade } = runUpgrade((action) =>
        action === MIGRATE ? { 
          stdout: "Applying: abc12345... (1766000000000)\nError: Gave up waiting for the migration lock \"pagespace-migrations\" after 600 s\nerror: duplicate\n code: '23505',\n detail: 'Key (email)=(person@example.com) is duplicated.',\n constraint: 'users_email_unique'",
          stderr: 'exited with code 1',
          exitCode: 1,
        } : OK
      )

      const error = await upgrade.catch((e: unknown) => e)

      expect(error).toBeInstanceOf(UpgradeError)
      expect((error as UpgradeError).publicMessage).toContain('No service was recreated')
      expect(seen).toEqual([...READY, MIGRATE])
      expect(deps.repo.recordEvent).toHaveBeenCalledTimes(1)
      expect(deps.repo.recordEvent).toHaveBeenCalledWith('tenant-123', 'upgrade_failed', {
        slug: 'acme', imageTag: 'v1.2.3', step: 'migrate', error: expect.any(String),
      })
      const { message } = error as UpgradeError
      expect(message).toContain('abc12345')
      expect(message).toContain("code: '23505'; constraint: 'users_email_unique'")
      expect(message).toContain('Gave up waiting for the migration lock "pagespace-migrations" after 600 s')
      expect(message).not.toContain('person@example.com')
    })

    test('given a tenant migration 0411 stops on, should create the Home drives, migrate again and finish', async () => {
      const { seen, upgrade } = runUpgrade((action, before) =>
        action === MIGRATE && !before.includes(MIGRATE) ? STOPPED_ON_0411 : OK
      )

      await upgrade

      expect(seen).toEqual([
        ...READY, MIGRATE, expect.stringContaining('exec bun scripts/backfill-imago-agents.ts'), MIGRATE, ...RECREATE,
      ])
      expect(seen[5]).toContain('[ -n "$ENCRYPTION_KEY" ] ||')
    })

    test('given the Home drive backfill fails, should not migrate again or recreate anything', async () => {
      const { seen, upgrade } = runUpgrade((action) => {
        if (action === MIGRATE) return STOPPED_ON_0411
        return action.includes('backfill') ? { stdout: '', stderr: 'user u1: FAILED — Error 40001', exitCode: 1 } : OK
      })

      await expect(upgrade).rejects.toThrow('upgrade-backfill-home-drives failed (exit 1): user u1: FAILED — Error 40001')
      expect(seen).toHaveLength(6)
    })

    const WARNING = 'Imago backfill warning: 1 account(s) have no working Imago agent yet: u1. Everyone else can use PageSpace.'
    const WARNED = { stdout: 'person@example.com\nMigrations complete\n', stderr: `Container started\n${WARNING}\n`, exitCode: 0 }

    test('given some accounts did not get their agent, should finish the upgrade and record the warning only', async () => {
      const { deps, seen, upgrade } = runUpgrade((action) => (action === MIGRATE ? WARNED : OK))

      await upgrade

      expect(seen).toEqual([...READY, MIGRATE, ...RECREATE])
      expect(deps.repo.recordEvent).toHaveBeenCalledWith('tenant-123', 'upgraded', {
        slug: 'acme', imageTag: 'v1.2.3', warning: WARNING,
      })
    })

    test('given no account failed, should record no warning', async () => {
      const { deps, upgrade } = runUpgrade(() => OK)

      await upgrade

      expect(deps.repo.recordEvent).toHaveBeenCalledWith('tenant-123', 'upgraded', { slug: 'acme', imageTag: 'v1.2.3' })
    })

    test('given a warning and then a service that cannot be recreated, should keep the warning with the failure', async () => {
      const { deps, upgrade } = runUpgrade((action) => {
        if (action === MIGRATE) return WARNED
        return action === RECREATE[1] ? { stdout: '', stderr: 'boom', exitCode: 1 } : OK
      })

      await expect(upgrade).rejects.toThrow('boom')
      expect(deps.repo.recordEvent).toHaveBeenCalledWith(
        'tenant-123', 'upgrade_failed', expect.objectContaining({ step: 'recreate-web', warning: WARNING })
      )
    })

    test('given a service that cannot be recreated, should say which are down', async () => {
      const { deps, upgrade } = runUpgrade(
        (action) => (action === RECREATE[1] ? { stdout: '', stderr: 'boom', exitCode: 1 } : OK),
        { ...OK, stdout: 'cron\nprocessor\n' },
      )
      const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
      expect(error.publicMessage).toBe('Upgrade stopped at recreate-web. Not running now: web, realtime. The databases are migrated: run the upgrade again.')
      expect(deps.repo.recordEvent).toHaveBeenCalledWith('tenant-123', 'upgrade_failed', expect.objectContaining({ down: ['web', 'realtime'] }))
    })

    test('given a failure and no answer about what runs, should not claim that anything does', async () => {
      const { upgrade } = runUpgrade((action) => (action === MIGRATE ? { ...OK, exitCode: 1 } : OK), { ...OK, exitCode: 1 })
      const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
      expect(error.publicMessage).toContain('could not be read')
      expect(error.publicMessage).not.toContain('still is')
    })

    test('given the backfill inside migrate cannot run, should say why and recreate nothing', async () => {
      const reason = 'ENCRYPTION_KEY does not reach the migrate service, or is shorter than 32 characters'
      const { seen, upgrade } = runUpgrade((action) =>
        action === MIGRATE ? { stdout: '', stderr: `Migrations applied\nBackfill failed: ${reason}`, exitCode: 1 } : OK
      )

      await expect(upgrade).rejects.toThrow(reason)
      expect(seen).toEqual([...READY, MIGRATE])
    })

    describe('given a release that moves chats', () => {
      const YES = { ...OK, stdout: 'CHATS_TO_MOVE=yes\n' }
      const STOP = 'stop cron web realtime processor'
      const COMPOSE_FILE = 'config migrate'

      test('should stop the app before migrating, and start the new one after', async () => {
        const { seen, upgrade } = runUpgrade((action) => (action === ASK ? YES : OK))
        await upgrade
        expect(seen).toEqual([...READY, COMPOSE_FILE, STOP, MIGRATE, ...RECREATE])
      })

      test('and a Compose file from before it, should leave the app running', async () => {
        const { seen, upgrade } = runUpgrade((action) => (action === ASK ? YES : action === COMPOSE_FILE ? { ...OK, stdout: 'POSTGRES_PASSWORD: hidden\n' } : OK))
        const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
        expect(error.message).toContain('Update that file first')
        expect(error.message).not.toContain('hidden')
        expect(error.publicMessage).toContain('what was running still is')
        expect(seen).toEqual([...READY, COMPOSE_FILE])
      })

      test('and a Compose file that cannot be read, should say that without its output', async () => {
        const { deps, seen, upgrade } = runUpgrade((action) => (action === ASK ? YES : action === COMPOSE_FILE ? { stdout: 'PASSWORD: hidden', stderr: 'invalid value hidden', exitCode: 15 } : OK))
        const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
        expect(error.message).toBe('docker compose config failed (exit 15): run it by hand to see why')
        expect(JSON.stringify((deps.repo.recordEvent as ReturnType<typeof vi.fn>).mock.calls)).not.toContain('hidden')
        expect(seen).toEqual([...READY, COMPOSE_FILE])
      })

      test('and a second run with no chat left and the app still stopped, should not say that it runs', async () => {
        const { seen, upgrade } = runUpgrade(
          (action) => (action === ASK ? { ...OK, stdout: 'CHATS_TO_MOVE=no\n' } : action === MIGRATE ? { ...OK, exitCode: 1 } : OK), OK)
        const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
        expect(error.publicMessage).toContain('Not running now: web, realtime, processor, cron.')
        expect(error.publicMessage).not.toContain('still is')
        expect(seen).toEqual([...READY, MIGRATE])
      })

      test('and none to move, should not stop it', async () => {
        const { seen, upgrade } = runUpgrade((action) => (action === ASK ? { ...OK, stdout: 'CHATS_TO_MOVE=no\n' } : OK))
        await upgrade
        expect(seen).toEqual([...READY, MIGRATE, ...RECREATE])
      })

      test('and a move that fails, should say that the app is stopped and how to go on', async () => {
        const { seen, upgrade } = runUpgrade((action) => (action === ASK ? YES : action === MIGRATE ? { stdout: 'Moving chats stopped: 1 chat(s) are left', stderr: '', exitCode: 1 } : OK), OK)
        const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
        expect(error.publicMessage).toMatch(/Not running now: web.*Run the upgrade again\. Or go back.*already recreated a service.*"Deleted chats stay out of lists" \(25 December 2026\) must not be started/)
        expect(error.message).toContain('1 chat(s) are left')
        expect(seen).toEqual([...READY, COMPOSE_FILE, STOP, MIGRATE])
      })

      test('and an answer that cannot be had, should change nothing', async () => {
        const { seen, upgrade } = runUpgrade((action) => (action === ASK ? { stdout: '', stderr: 'boom', exitCode: 1 } : OK))
        const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError
        expect(error.publicMessage).toContain('what was running still is')
        expect(seen).toEqual(READY)
      })
    })

    test('given chats that could not be moved, should say how many and why, and recreate nothing', async () => {
      const reason = 'Moving chats stopped: 2 chat(s) are left (failed 0, replying 2, recent 0, wakeup_firing 0, locked 0). Each is as it was.'
      const { seen, upgrade } = runUpgrade((action) =>
        // Bun puts the package's name before every line of a script it runs with --filter.
        action === MIGRATE ? { stdout: `@pagespace/db db:migrate: ${reason}\n@pagespace/db db:migrate:   user u1: x@example.com`, stderr: '', exitCode: 1 } : OK
      )

      const error = await upgrade.catch((e: unknown) => e as Error)
      expect((error as Error).message).toContain(reason)
      expect((error as Error).message).not.toContain('x@example.com')
      expect(seen).toEqual([...READY, MIGRATE])
    })

    test('given 0411 still stops after the backfill, should stop instead of looping', async () => {
      const { seen, upgrade } = runUpgrade((action) => (action === MIGRATE ? STOPPED_ON_0411 : OK))

      await expect(upgrade).rejects.toThrow('upgrade-migrate failed')
      expect(seen).toHaveLength(7)
    })

    test('given another failure that prints the SQL of 0411, should not run the backfill', async () => {
      const { seen, upgrade } = runUpgrade((action) =>
        action === MIGRATE
          ? { stdout: 'agent_workspaces drive backfill (0411): % agent_workspaces row(s)', stderr: '', exitCode: 1 }
          : OK
      )

      await expect(upgrade).rejects.toThrow('upgrade-migrate failed')
      expect(seen).toEqual([...READY, MIGRATE])
    })

    test('given a service cannot be recreated, should not claim the running services are unchanged', async () => {
      const { seen, upgrade } = runUpgrade((action) =>
        action === RECREATE[1] ? { stdout: '', stderr: 'boom', exitCode: 1 } : OK
      )

      const error = (await upgrade.catch((e: unknown) => e)) as UpgradeError

      expect(error.step).toBe('recreate-web')
      expect(error.publicMessage).toContain('mix of old and new')
      expect(seen).toHaveLength(7)
    })

    test('given migration 0256 is still pending, should refuse before migrating', async () => {
      const { seen, upgrade } = runUpgrade((action) =>
        action.startsWith('exec -T postgres') ? { ...OK, stdout: 't\n' } : OK
      )

      await expect(upgrade).rejects.toThrow('0256 is pending')
      expect(seen).toEqual(READY.slice(0, -1))
    })

    test('given an upgrade is already running, should refuse a second one and allow one afterwards', async () => {
      const { deps } = runUpgrade(() => OK)
      const lifecycle = createTenantLifecycle(deps)

      const first = lifecycle.upgrade('acme', 'v1.2.3')
      await expect(lifecycle.upgrade('acme', 'v1.2.3')).rejects.toThrow('conflict')
      await first

      await expect(lifecycle.upgrade('acme', 'v1.2.3')).resolves.toBeUndefined()
    })

    test('given the failure cannot be recorded, should still report the upgrade error', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      const { deps, upgrade } = runUpgrade((action) =>
        action === MIGRATE ? { stdout: '', stderr: "code: '42601'", exitCode: 1 } : OK
      )
      ;(deps.repo.recordEvent as ReturnType<typeof vi.fn>).mockRejectedValue(new Error('db down'))

      await expect(upgrade).rejects.toThrow('42601')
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

    test.each(['destroyed', 'destroying', 'suspended', 'failed', 'provisioning'])(
      'given a %s tenant, should refuse without starting anything',
      async (status) => {
        const deps = makeDeps({ repo: makeMockRepo(makeTenant({ status })) })

        await expect(createTenantLifecycle(deps).upgrade('acme', 'v1.2.3')).rejects.toThrow(`is ${status}, not active`)
        expect(deps.executor.exec).not.toHaveBeenCalled()
      }
    )

    test('given a nonexistent tenant, should throw not found', async () => {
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

    test.each([
      ['nothing left in Docker', '', false],
      ['containers or volumes left', 'ps-acme_postgres_data\n', true],
    ])('given a failed tenant with %s, should back up only what exists', async (_case, stdout, backsUp) => {
      const deps = makeDeps({ repo: makeMockRepo(makeTenant({ status: 'failed' })) })
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockResolvedValue({ stdout, stderr: '', exitCode: 0 })

      await createTenantLifecycle(deps).destroy('acme')

      const commands = (deps.executor.exec as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0] as string)
      expect(commands.some((c) => c.includes('pg_dump'))).toBe(backsUp)
      expect(commands.some((c) => c.includes('down --volumes'))).toBe(backsUp)
      expect(deps.repo.updateTenantStatus).toHaveBeenLastCalledWith('tenant-123', 'destroyed')
    })

    test('given a failed tenant with volumes but no running database, should remove them without a backup', async () => {
      const deps = makeDeps({ repo: makeMockRepo(makeTenant({ status: 'failed' })) })
      const commands: string[] = []
      ;(deps.executor.exec as ReturnType<typeof vi.fn>).mockImplementation(async (cmd: string) => {
        commands.push(cmd)
        if (cmd.includes('pg_dump')) return { stdout: '', stderr: 'not running', exitCode: 1 }
        return { stdout: cmd.startsWith('docker ps') ? 'ps-acme_file_storage' : '', stderr: '', exitCode: 0 }
      })

      await createTenantLifecycle(deps).destroy('acme')

      expect(commands.some((c) => c.includes('pg_dump'))).toBe(false)
      expect(commands.at(-1)).toContain('down --volumes')
      expect(deps.repo.updateTenantStatus).toHaveBeenLastCalledWith('tenant-123', 'destroyed')
    })

    test('given an upgrade is running, should refuse to destroy the tenant under it', async () => {
      const deps = makeDeps()
      const lifecycle = createTenantLifecycle(deps)

      const upgrade = lifecycle.upgrade('acme', 'v1.2.3')
      expect(lifecycle.isBusy('acme')).toBe(true)
      await expect(lifecycle.destroy('acme')).rejects.toThrow('conflict')
      await upgrade
      expect(lifecycle.isBusy('acme')).toBe(false)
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
