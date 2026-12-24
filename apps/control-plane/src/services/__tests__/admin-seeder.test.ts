import { describe, test, expect, vi } from 'vitest'
import { createAdminSeeder } from '../admin-seeder'

function setup(inserted = '1') {
  const runSql = vi.fn().mockResolvedValue(inserted)
  return { runSql, seeder: createAdminSeeder({ runSql }) }
}

describe('AdminSeeder', () => {
  test('given a new tenant, should create its admin in that tenant and say so', async () => {
    const { runSql, seeder } = setup()

    const result = await seeder.seed({ slug: 'acme', ownerEmail: ' Owner@ACME.com ' })

    expect(result).toEqual({ email: 'owner@acme.com', alreadyExisted: false })
    expect(runSql).toHaveBeenCalledTimes(1)
    const [slug, , values] = runSql.mock.calls[0]
    expect(slug).toBe('acme')
    expect(values).toEqual({ id: expect.stringMatching(/^[a-z0-9]{24}$/), email: 'owner@acme.com' })
  })

  test('given a new admin, should be pre-verified, with no password and no cross-key emailBidx', async () => {
    const { runSql, seeder } = setup()

    await seeder.seed({ slug: 'acme', ownerEmail: 'owner@acme.com' })

    // The control plane does not hold the tenant's key, so it cannot compute the blind index
    const sql = runSql.mock.calls[0][1] as string
    expect(sql).toContain('emailVerified')
    expect(sql).not.toContain('emailBidx')
    expect(sql).not.toContain('password')
    expect(sql).not.toContain('owner@acme.com')
  })

  test('given an admin whose email may have been stored in mixed case, should match it in any case', async () => {
    const { runSql, seeder } = setup('0')

    const result = await seeder.seed({ slug: 'acme', ownerEmail: 'Owner@ACME.com' })

    expect(runSql.mock.calls[0][1]).toContain("WHERE NOT EXISTS (SELECT 1 FROM users WHERE lower(email) = :'email')")
    expect(result).toEqual({ email: 'owner@acme.com', alreadyExisted: true })
  })

  test('given an answer that is not a count, should fail instead of reporting an admin', async () => {
    const { seeder } = setup('')

    await expect(seeder.seed({ slug: 'acme', ownerEmail: 'owner@acme.com' })).rejects.toThrow('unexpected answer')
  })

  test('given the database cannot be reached, should fail', async () => {
    const { runSql, seeder } = setup()
    runSql.mockRejectedValue(new Error('connection refused'))

    await expect(seeder.seed({ slug: 'acme', ownerEmail: 'owner@acme.com' })).rejects.toThrow('connection refused')
  })
})
