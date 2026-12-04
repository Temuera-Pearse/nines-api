import { Pool, type PoolConfig } from 'pg'

export function createDatabasePool(
  connectionString: string,
  onPoolError: (error: Error) => void = () => {},
): Pool {
  const config: PoolConfig = {
    connectionString,
    max: 10,
    connectionTimeoutMillis: 3_000,
    idleTimeoutMillis: 30_000,
    application_name: 'nines-api',
  }
  const pool = new Pool(config)
  // Pool errors cover idle clients. A checked-out client can also emit an
  // error directly while PostgreSQL is restarting, so retain a listener on
  // every physical connection for its entire lifetime.
  pool.on('error', onPoolError)
  pool.on('connect', (client) => client.on('error', onPoolError))
  return pool
}

export async function closeDatabasePool(pool: Pool): Promise<void> {
  await pool.end()
}
