import type { HistoryMessage } from '@aicc/contracts';

const endings = {
  failed: 'odpowiedź nie powstała',
  cancelled: 'odpowiedź anulowana przez użytkownika, mogła być niepełna',
  interrupted: 'odpowiedź przerwana, mogła być niepełna',
} as const;

/** A history message as text: an answer that did not succeed says so, an empty one is marked. */
export function historyNote(message: HistoryMessage): string {
  if (message.role === 'user') return message.text;
  const text = message.text.trim() || '(brak treści)';
  return message.status ? `${text}\n[AICC: ${endings[message.status]}]` : text;
}

/**
 * The prompt for a CLI agent (Codex, Claude Code) that starts without the chat: the earlier messages,
 * with the agent that wrote each answer, then the new message. A standalone task is passed unchanged.
 */
export function chatPrompt(history: HistoryMessage[], prompt: string): string {
  if (history.length === 0) return prompt;
  const lines = history.map((message) => message.role === 'user'
    ? `### Użytkownik\n${historyNote(message)}`
    : `### ${message.agent ?? 'Agent'}\n${historyNote(message)}`);
  return [
    'Kontynuujesz rozmowę prowadzoną w AI Command Center. Wcześniejsze odpowiedzi mogły pochodzić od innych agentów.',
    'Poniżej historia rozmowy, a na końcu nowa wiadomość użytkownika, na którą odpowiadasz.',
    '',
    '<historia>',
    lines.join('\n\n'),
    '</historia>',
    '',
    '### Nowa wiadomość użytkownika',
    prompt,
  ].join('\n');
}
