import type { RepoRef } from './pull-request';

export type UnknownRecord = Readonly<Record<string, unknown>>;

export function recordOf(value: unknown): UnknownRecord | null {
  return typeof value === 'object' && value !== null ? (value as UnknownRecord) : null;
}

export function stringField(record: UnknownRecord, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' ? value : null;
}

export function numberField(record: UnknownRecord, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isInteger(value) ? value : null;
}

export function parseRepo(value: unknown): RepoRef | null {
  const record = recordOf(value);
  if (record == null) return null;

  const ownerRecord = recordOf(record['owner']);
  const owner = ownerRecord == null ? null : stringField(ownerRecord, 'login');
  const repo = stringField(record, 'name');

  return owner != null && repo != null ? { owner, repo } : null;
}
