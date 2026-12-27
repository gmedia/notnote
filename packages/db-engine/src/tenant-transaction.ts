import { NotNoteError } from '@notnote/shared';
import type { Pool, PoolClient } from 'pg';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SET_WORKSPACE_SQL = "SELECT set_config('app.workspace_id', $1, true)";

export async function withWorkspaceTransaction<T>(
  pool: Pool,
  workspaceId: string,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  if (!UUID_PATTERN.test(workspaceId)) {
    throw new NotNoteError('invalid_workspace_id', 'Workspace ID must be a valid UUID');
  }
  const client = await pool.connect();
  let destroyClient = false;
  try {
    await client.query('BEGIN');
    await client.query(SET_WORKSPACE_SQL, [workspaceId]);
    const result = await run(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    try {
      await client.query('ROLLBACK');
    } catch {
      destroyClient = true;
    }
    throw error;
  } finally {
    client.release(destroyClient);
  }
}
