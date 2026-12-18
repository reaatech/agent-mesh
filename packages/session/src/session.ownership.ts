import type { SessionRecord } from '@reaatech/agent-mesh';

export interface SessionOwner {
  principalId: string;
  tenantId: string;
}

export interface SessionOwnershipFields {
  principal_id: string;
  tenant_id: string;
}

export type OwnedSessionRecord = SessionRecord & SessionOwnershipFields;

export const DEFAULT_SESSION_OWNER: SessionOwner = {
  principalId: 'default',
  tenantId: 'default',
};

export function resolveSessionOwner(owner?: SessionOwner): SessionOwner {
  return owner ?? DEFAULT_SESSION_OWNER;
}

export function getSessionRecordOwner(record: SessionRecord): SessionOwner {
  const owned = record as SessionRecord & Partial<SessionOwnershipFields>;
  return {
    principalId: owned.principal_id ?? DEFAULT_SESSION_OWNER.principalId,
    tenantId: owned.tenant_id ?? DEFAULT_SESSION_OWNER.tenantId,
  };
}

export function isSessionOwnedBy(record: SessionRecord, owner: SessionOwner): boolean {
  const recordOwner = getSessionRecordOwner(record);
  return recordOwner.principalId === owner.principalId && recordOwner.tenantId === owner.tenantId;
}
