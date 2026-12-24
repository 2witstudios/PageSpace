import { describe, test, expect } from 'vitest'
import { DrizzleQueryError } from 'drizzle-orm/errors'
import { describeError } from '../describe-error'

describe('describeError', () => {
  test('given a failed query, should keep the reason but not the values', () => {
    const cause = Object.assign(new Error('duplicate key value violates unique constraint "tenants_slug_unique"'), {
      code: '23505',
      detail: 'Key (owner_email)=(owner@acme.com) already exists.',
    })

    const described = describeError(new DrizzleQueryError('insert into tenants', ['owner@acme.com'], cause))

    expect(described).toMatchObject({ message: expect.stringContaining('tenants_slug_unique'), code: '23505' })
    expect(JSON.stringify(described)).not.toContain('owner@acme.com')
  })

  test('given a failed provisioning step, should name the step', () => {
    expect(describeError(Object.assign(new Error('up failed'), { step: 'compose-up' }))).toEqual({
      name: 'Error', message: 'up failed', step: 'compose-up',
    })
  })
})
