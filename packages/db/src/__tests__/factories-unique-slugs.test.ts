import { describe, it, expect } from 'vitest'
import { faker } from '@faker-js/faker'
import { buildDriveIdentity } from '../test/factories'

describe('buildDriveIdentity', () => {
  it('gives every drive a distinct slug even when faker repeats the company name', () => {
    const identities = Array.from({ length: 500 }, () => {
      // Re-seeding before each draw forces the SAME company name every time,
      // the worst case of the pool repeat that produced `kulas-and-sons` twice.
      faker.seed(42)
      return buildDriveIdentity()
    })

    const names = new Set(identities.map((d) => d.name))
    const slugs = new Set(identities.map((d) => d.slug))

    expect(names.size).toBe(1)
    expect(slugs.size).toBe(identities.length)
  })

  it('keeps the readable faker base and a slug-safe suffix', () => {
    faker.seed(7)
    const { id, name, slug } = buildDriveIdentity()

    expect(slug).toBe(`${faker.helpers.slugify(name).toLowerCase()}-${id}`)
    expect(slug).toMatch(/^[a-z0-9-]+$/)
  })
})
