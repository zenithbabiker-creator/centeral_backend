import { query, type DbQueryable } from '../db/pool.ts';

export interface AuditLogInput {
  actorType: 'admin' | 'employee' | 'system';
  actorId: string;
  action: string;
  resourceType: string;
  resourceId?: string | null;
  metadata?: Record<string, unknown>;
  ipAddress?: string | null;
}

export async function recordAuditLog(
  input: AuditLogInput,
  dbClient?: DbQueryable
): Promise<void> {
  const executor = dbClient ?? { query };
  await executor.query(
    `INSERT INTO audit_logs (
       actor_type, actor_id, action, resource_type, resource_id, metadata, ip_address
     ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
    [
      input.actorType,
      input.actorId,
      input.action,
      input.resourceType,
      input.resourceId ?? null,
      JSON.stringify(input.metadata ?? {}),
      input.ipAddress ?? null,
    ]
  );
}
