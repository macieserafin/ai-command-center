import type { ChatMessage, Conversation, ConversationDetail } from '@aicc/contracts';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { runFrom } from './runs.js';

type Row = Record<string, SQLOutputValue>;

function conversationFrom(row: Row): Conversation {
  return {
    id: String(row.id), workspaceId: String(row.workspace_id), title: String(row.title),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  };
}

export function createConversationStore(db: DatabaseSync) {
  const byId = db.prepare('SELECT * FROM conversations WHERE id = ?');
  const messages = db.prepare(`
    SELECT runs.*, (SELECT group_concat(message, '' ORDER BY id) FROM run_events WHERE run_id = runs.id AND kind = 'output') AS reply,
      (SELECT group_concat(message, '' ORDER BY id) FROM run_events WHERE run_id = runs.id AND kind = 'thinking') AS thinking,
      (SELECT (julianday(coalesce(
          (SELECT min(answer.at) FROM run_events AS answer WHERE answer.run_id = runs.id AND answer.kind = 'output' AND answer.id > first.id),
          (SELECT max(last.at) FROM run_events AS last WHERE last.run_id = runs.id AND last.kind = 'thinking')
        )) - julianday(first.at)) * 86400
        FROM run_events AS first WHERE first.run_id = runs.id AND first.kind = 'thinking' ORDER BY first.id LIMIT 1) AS thinking_seconds
    FROM runs WHERE conversation_id = ? ORDER BY created_at, id
  `);

  return {
    /** Chats, most recently active first; all workspaces when none is given. */
    list(workspaceId?: string): Conversation[] {
      const rows = workspaceId
        ? db.prepare('SELECT * FROM conversations WHERE workspace_id = ? ORDER BY updated_at DESC, id LIMIT 200').all(workspaceId)
        : db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC, id LIMIT 200').all();
      return rows.map(conversationFrom);
    },

    create(workspaceId: string, title: string, now: number): Conversation | null {
      if (!db.prepare('SELECT 1 FROM workspaces WHERE id = ?').get(workspaceId)) return null;
      const at = new Date(now).toISOString();
      const conversation: Conversation = { id: randomUUID(), workspaceId, title, createdAt: at, updatedAt: at };
      db.prepare('INSERT INTO conversations (id, workspace_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run(conversation.id, workspaceId, title, at, at);
      return conversation;
    },

    rename(id: string, title: string): Conversation | null {
      db.prepare('UPDATE conversations SET title = ? WHERE id = ?').run(title, id);
      const row = byId.get(id);
      return row ? conversationFrom(row) : null;
    },

    get(id: string): ConversationDetail | null {
      const row = byId.get(id);
      if (!row) return null;
      const list: ChatMessage[] = messages.all(id).map((message) => ({
        run: runFrom(message), prompt: String(message.prompt), reply: message.reply === null ? '' : String(message.reply),
        thinking: message.thinking === null ? '' : String(message.thinking),
        // No span between the first reasoning and the answer means the duration is unknown, not "1 s".
        thinkingSeconds: message.thinking_seconds === null || Number(message.thinking_seconds) < 0.001 ? null : Math.max(1, Math.round(Number(message.thinking_seconds))),
      }));
      return { conversation: conversationFrom(row), messages: list };
    },
  };
}
