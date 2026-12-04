import { EventEmitter } from 'node:events'
import type { PoolClient } from 'pg'
import { describe, expect, it, vi } from 'vitest'

import { closeDatabasePool, createDatabasePool } from './pool.js'

describe('database pool outage handling', () => {
  it('handles idle-client errors without allowing EventEmitter to terminate the process',
    async () => {
      const onError = vi.fn()
      const pool = createDatabasePool('postgresql://localhost/nines_pool_error_test', onError)
      const error = new Error('temporary PostgreSQL outage')

      expect(() => pool.emit('error', error, {} as never)).not.toThrow()
      expect(onError).toHaveBeenCalledWith(error, expect.anything())
      await closeDatabasePool(pool)
    })

  it('handles checked-out client errors during a PostgreSQL restart', async () => {
    const onError = vi.fn()
    const pool = createDatabasePool('postgresql://localhost/nines_client_error_test', onError)
    const client = new EventEmitter() as PoolClient
    const error = new Error('checked-out connection terminated')

    pool.emit('connect', client)
    expect(() => client.emit('error', error)).not.toThrow()
    expect(onError).toHaveBeenCalledWith(error)
    await closeDatabasePool(pool)
  })
})
