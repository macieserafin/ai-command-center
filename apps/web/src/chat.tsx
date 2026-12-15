import { conversationPath, CONVERSATIONS_PATH, MAXIMUM_PROMPT_LENGTH, RUNS_PATH } from '@aicc/contracts';
import type { ChatMessage, Conversation, ConversationDetail, ProviderId, Run, Workspace } from '@aicc/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import type { FormEvent, KeyboardEvent } from 'react';
import { AGENT_NAMES, AgentPicker, agentChoice, notifyChange, useAgentSelection, useChanges, useProviders } from './agents';
import { api } from './api';
import { loadWorkspaces, openAddProject } from './projects';
import { ProviderBadge, UsageFacts } from './providers';
import { Empty, ErrorNotice, Loading, useResource } from './resource';
import { formatTime, isActive, StatusBadge } from './status';
import { CancelButton, pollMs, streamText, Timeline, useRunEvents } from './tasks';
import { usePageTitle } from './title';

export function listConversations(workspaceId?: string) {
  return api<Conversation[]>(workspaceId ? `${CONVERSATIONS_PATH}?workspaceId=${encodeURIComponent(workspaceId)}` : CONVERSATIONS_PATH);
}

export const chatName = (conversation: Conversation) => conversation.title || 'Nowy czat';

/** Creates an empty chat in the project and opens it. */
export async function startChat(workspaceId: string): Promise<void> {
  const conversation = await api<Conversation>(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId }) });
  notifyChange();
  location.hash = `#/czaty/${conversation.id}`;
}

function sendMessage(workspaceId: string, conversationId: string, prompt: string, provider: ProviderId, model: string) {
  return api<Run>(RUNS_PATH, {
    method: 'POST',
    headers: { 'idempotency-key': crypto.randomUUID() },
    body: JSON.stringify({ workspaceId, conversationId, prompt, provider, ...(provider !== 'demo' && model ? { model } : {}) }),
  });
}

/** The "Czaty" tab of a project. */
export function ChatList({ workspace }: { workspace: Workspace }) {
  const { resource, reload } = useResource(() => listConversations(workspace.id), `chats-${workspace.id}`);
  useChanges(reload);
  const [error, setError] = useState<string | null>(null);
  const start = () => startChat(workspace.id).catch((caught: unknown) => setError(caught instanceof Error ? caught.message : 'Nieznany błąd.'));

  return (
    <section aria-labelledby="chats-heading" className="stack">
      <div className="card-head">
        <h2 id="chats-heading">Czaty</h2>
        <button type="button" className="primary" onClick={start}>Nowy czat</button>
      </div>
      {error && <ErrorNotice message={error} />}
      {resource.state === 'loading' && <Loading label="Ładowanie czatów…" />}
      {resource.state === 'error' && <ErrorNotice message={resource.message} onRetry={reload} />}
      {resource.state === 'ready' && resource.data.length === 0 && (
        <Empty>
          <p>Ten projekt nie ma jeszcze czatów. W czacie agent pamięta rozmowę, a agenta możesz zmienić przy każdej wiadomości.</p>
          <button type="button" className="primary" onClick={start}>Rozpocznij pierwszy czat</button>
        </Empty>
      )}
      {resource.state === 'ready' && resource.data.length > 0 && (
        <ul className="rows" aria-label="Lista czatów">
          {resource.data.map((conversation) => (
            <li key={conversation.id}>
              <span className="grow">
                <a className="title" href={`#/czaty/${conversation.id}`}>{chatName(conversation)}</a>
                <span className="muted small">Ostatnia aktywność {formatTime(conversation.updatedAt)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** The answer of the message still in progress, streamed live. */
function LiveReply({ message, onDone }: { message: ChatMessage; onDone: () => void }) {
  const { events, stream } = useRunEvents(message.run.id);
  const reply = events.filter((event) => event.kind === 'output').map((event) => event.message).join('');
  const thinking = events.filter((event) => event.kind === 'thinking').map((event) => event.message).join('');
  const last = [...events].reverse().find((event) => event.kind === 'log');
  // A stage without visible text (loading, thinking) gets a running timer, so a long wait does not look stuck.
  const since = Date.parse(last?.at ?? message.run.createdAt);
  const finished = useRef(onDone);
  finished.current = onDone;
  useEffect(() => {
    if (stream === 'closed') finished.current();
  }, [stream]);
  return (
    <>
      {thinking && <Thought text={thinking} open={!reply} />}
      {reply ? <div className="answer">{reply}</div>
        : <p className="muted typing">{last?.message ?? 'Agent pracuje…'}{stream !== 'closed' && <Elapsed since={since} />}</p>}
      {stream !== 'open' && stream !== 'closed' && <p className="muted small" role="status">{streamText[stream]}</p>}
      {stream !== 'closed' && <div><CancelButton runId={message.run.id} label="Zatrzymaj odpowiedź" /></div>}
    </>
  );
}

/** The agent's reasoning above its answer: open while it thinks, folded once the answer is there. */
function Thought({ text, open = false, seconds = null }: { text: string; open?: boolean; seconds?: number | null }) {
  return (
    <details className="thought" open={open}>
      <summary className="muted small">Proces myślowy{seconds !== null && ` · ${seconds} s`}</summary>
      <div className="thought-text">{text}</div>
    </details>
  );
}

/** Seconds since `since`, updated every second; hidden for the first second. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.floor((now - since) / 1000);
  if (!Number.isFinite(seconds) || seconds < 1) return null;
  return <span className="elapsed" aria-label={`od ${seconds} s`}> · {seconds} s</span>;
}

function Message({ message, live, onDone }: { message: ChatMessage; live: boolean; onDone: () => void }) {
  const { run } = message;
  return (
    <li className="exchange">
      <div className="bubble-user" aria-label="Twoja wiadomość">
        <div className="answer">{message.prompt}</div>
      </div>
      <article className="reply" aria-label={`Odpowiedź: ${AGENT_NAMES[run.provider]}`}>
        <header className="reply-head">
          <ProviderBadge provider={run.provider} model={run.model} />
          {run.status !== 'succeeded' && <StatusBadge status={run.status} />}
          <a className="muted small" href={`#/runy/${run.id}`}>Szczegóły</a>
        </header>
        {!live && message.thinking && <Thought text={message.thinking} seconds={message.thinkingSeconds} />}
        {live ? <LiveReply message={message} onDone={onDone} />
          : message.reply ? <div className="answer">{message.reply}</div>
            : <p className="muted">{run.status === 'failed' ? 'Odpowiedź nie powstała. Szczegóły pokazują przyczynę.' : 'Brak treści odpowiedzi.'}</p>}
        {run.status === 'interrupted' && <p className="muted small">Przerwane bez potwierdzenia skutku. Odpowiedź może być niepełna.</p>}
        {!live && <Steps run={run} />}
      </article>
    </li>
  );
}

/** The agent's steps (commands, tools, logs) and usage, folded under the answer and loaded when opened. */
function Steps({ run }: { run: Run }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="steps-fold" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="muted small">Kroki i użycie</summary>
      {open && <StepsBody run={run} />}
    </details>
  );
}

function StepsBody({ run }: { run: Run }) {
  const { events, stream } = useRunEvents(run.id);
  return (
    <div className="stack">
      <dl className="facts"><UsageFacts run={run} /></dl>
      {stream === 'connecting' && events.length === 0 ? <Loading label="Wczytuję kroki…" /> : <Timeline events={events} />}
    </div>
  );
}

interface ComposerProps {
  onSend: (prompt: string, provider: ProviderId, model: string) => Promise<void>;
  busy?: boolean;
  /** The agent that answered last, to say when the next message goes to another one. */
  lastAgent?: ProviderId;
  label?: string;
  submitLabel?: string;
  autoFocus?: boolean;
}

/** Message box with the agent and model for the next message. Enter sends, Shift+Enter adds a line. */
export function Composer({ onSend, busy = false, lastAgent, label = 'Wiadomość', submitLabel = 'Wyślij', autoFocus = false }: ComposerProps) {
  const providers = useProviders();
  const { provider, model, setProvider, setModel } = useAgentSelection(providers.resource);
  const choice = agentChoice(providers.resource, provider, model);
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const id = useId();
  const form = useRef<HTMLFormElement>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!prompt.trim()) return setError('Wpisz wiadomość.');
    // The picker shows the check in progress; sending before it ends would call a ready agent unavailable.
    if (provider !== 'demo' && providers.resource.state === 'loading') return;
    if (!choice.ready) return setError(`${choice.name} nie jest gotowy. Sprawdź połączenie w ustawieniach.`);
    setSending(true);
    setError(null);
    try {
      await onSend(prompt, provider, choice.selectedModel);
      setPrompt('');
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'Nieznany błąd.');
    } finally {
      setSending(false);
    }
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      form.current?.requestSubmit();
    }
  }

  const disabled = busy || sending || (provider !== 'demo' && providers.resource.state === 'loading');
  return (
    <form ref={form} className="composer" onSubmit={submit} noValidate>
      <label className="visually-hidden" htmlFor={id}>{label}</label>
      <textarea
        id={id}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        onKeyDown={keys}
        maxLength={MAXIMUM_PROMPT_LENGTH}
        rows={2}
        placeholder={busy ? 'Agent odpowiada…' : 'Napisz wiadomość… (Enter wysyła, Shift+Enter nowa linia)'}
        autoFocus={autoFocus}
      />
      <div className="composer-bar">
        <AgentPicker providers={providers} provider={provider} model={model} onProvider={setProvider} onModel={setModel} notes={false} />
        <button type="submit" className="primary" disabled={disabled}>{sending ? 'Wysyłanie…' : submitLabel}</button>
      </div>
      {lastAgent && lastAgent !== provider && (
        <p className="picker-note" role="note">Następną odpowiedź da {choice.name}. Dostanie całą dotychczasową rozmowę.</p>
      )}
      {error && <p className="field-error" role="alert">{error}</p>}
    </form>
  );
}

function Rename({ conversation, onDone }: { conversation: Conversation; onDone: () => void }) {
  const [title, setTitle] = useState(chatName(conversation));
  const id = useId();
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!title.trim()) return;
    await api<Conversation>(conversationPath(conversation.id), { method: 'PATCH', body: JSON.stringify({ title }) }).catch(() => undefined);
    notifyChange();
    onDone();
  }
  return (
    <form className="rename" onSubmit={save}>
      <label className="visually-hidden" htmlFor={id}>Nazwa czatu</label>
      <input id={id} value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} autoFocus />
      <button type="submit">Zapisz</button>
      <button type="button" className="ghost" onClick={onDone}>Anuluj</button>
    </form>
  );
}

export function ChatView({ conversationId }: { conversationId: string }) {
  const { resource, reload } = useResource(
    () => api<ConversationDetail>(conversationPath(conversationId)),
    `chat-${conversationId}`,
    // The live stream shows the answer; polling keeps the status right even if the stream drops.
    (detail) => (detail.messages.some((message) => isActive(message.run.status)) ? pollMs : null),
  );
  const [renaming, setRenaming] = useState(false);
  const end = useRef<HTMLDivElement>(null);
  const detail = resource.state === 'ready' ? resource.data : undefined;
  usePageTitle(detail ? chatName(detail.conversation) : null);
  const count = detail?.messages.length ?? 0;
  const lastStatus = detail?.messages.at(-1)?.run.status;

  useEffect(() => {
    end.current?.scrollIntoView?.({ block: 'end' });
  }, [count, lastStatus]);

  if (resource.state === 'loading') return <Loading label="Ładowanie czatu…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  const { conversation, messages } = resource.data;
  const busy = messages.some((message) => isActive(message.run.status));
  const done = () => {
    reload();
    notifyChange();
  };

  return (
    <div className="chat">
      <div className="chat-head">
        <p className="crumbs"><a href={`#/projekty/${conversation.workspaceId}`}>← Projekt</a></p>
        {renaming ? <Rename conversation={conversation} onDone={() => {
          setRenaming(false);
          reload();
        }} /> : <button type="button" className="ghost small" onClick={() => setRenaming(true)}>Zmień nazwę</button>}
      </div>
      {messages.length === 0 ? (
        <Empty><p>Napisz pierwszą wiadomość. Agent dostanie katalog projektu, a każdą kolejną wiadomość razem z historią rozmowy.</p></Empty>
      ) : (
        <ol className="thread" aria-label="Wiadomości">
          {messages.map((message) => <Message key={message.run.id} message={message} live={message.run.status === 'running'} onDone={done} />)}
        </ol>
      )}
      <div ref={end} />
      <div className="composer-dock">
        <Composer
          busy={busy}
          lastAgent={messages.at(-1)?.run.provider}
          autoFocus
          onSend={async (prompt, provider, model) => {
            await sendMessage(conversation.workspaceId, conversation.id, prompt, provider, model);
            reload();
            notifyChange();
          }}
        />
      </div>
    </div>
  );
}

/** Start page box: pick a project and start a chat with the first message. */
export function NewChat() {
  const projects = useResource(loadWorkspaces, 'new-chat-projects');
  useChanges(projects.reload);
  const [workspaceId, setWorkspaceId] = useState('');
  const id = useId();
  if (projects.resource.state !== 'ready' || projects.resource.data.length === 0) return null;
  const selected = projects.resource.data.some((workspace) => workspace.id === workspaceId) ? workspaceId : projects.resource.data[0].id;

  return (
    <section className="new-chat" aria-labelledby={`${id}-heading`}>
      <h2 id={`${id}-heading`} className="visually-hidden">Nowy czat</h2>
      <div className="picker">
        <label className="small muted" htmlFor={`${id}-project`}>Projekt</label>
        <select id={`${id}-project`} value={selected} onChange={(event) => setWorkspaceId(event.target.value)}>
          {projects.resource.data.map((workspace) => <option key={workspace.id} value={workspace.id}>{workspace.name}</option>)}
        </select>
        <button type="button" className="ghost small" onClick={openAddProject}>+ Projekt</button>
      </div>
      <Composer
        label="Pierwsza wiadomość"
        submitLabel="Rozpocznij czat"
        onSend={async (prompt, provider, model) => {
          const conversation = await api<Conversation>(CONVERSATIONS_PATH, { method: 'POST', body: JSON.stringify({ workspaceId: selected }) });
          await sendMessage(selected, conversation.id, prompt, provider, model);
          notifyChange();
          location.hash = `#/czaty/${conversation.id}`;
        }}
      />
    </section>
  );
}
