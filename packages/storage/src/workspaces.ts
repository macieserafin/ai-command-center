import type { Workspace } from '@aicc/contracts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';

export function createWorkspaceStore(db: DatabaseSync) {
  const list = db.prepare('SELECT id, name, directory, created_at FROM workspaces ORDER BY created_at, id');
  const insert = db.prepare(`
    INSERT INTO workspaces (id, name, directory, created_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(directory) DO NOTHING
  `);

  return {
    list(): Workspace[] {
      return list.all().map((row) => ({
        id: String(row.id),
        name: String(row.name),
        directory: String(row.directory),
        createdAt: String(row.created_at),
      }));
    },

    add(name: string, directory: string): Workspace | null {
      const workspace = { id: randomUUID(), name, directory, createdAt: new Date().toISOString() };
      const result = insert.run(workspace.id, workspace.name, workspace.directory, workspace.createdAt);
      return result.changes ? workspace : null;
    },
  };
}
