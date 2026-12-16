import { workspaceChangesPath, workspaceFilePath, workspaceFilesPath } from '@aicc/contracts';
import type { ChangedFile, ChangesState, FilePreview, FileTree, ProjectFile, Workspace } from '@aicc/contracts';
import { parsePatch } from 'diff';
import { useMemo, useState } from 'react';
import { api } from './api';
import { Empty, ErrorNotice, Loading, useResource } from './resource';

interface Folder {
  name: string;
  path: string;
  folders: Folder[];
  files: ProjectFile[];
}

function buildTree(files: ProjectFile[]): Folder {
  const root: Folder = { name: '', path: '', folders: [], files: [] };
  for (const file of files) {
    const parts = file.path.split('/');
    let folder = root;
    for (const part of parts.slice(0, -1)) {
      let next = folder.folders.find((candidate) => candidate.name === part);
      if (!next) {
        next = { name: part, path: folder.path ? `${folder.path}/${part}` : part, folders: [], files: [] };
        folder.folders.push(next);
      }
      folder = next;
    }
    folder.files.push(file);
  }
  return root;
}

function FolderView({ folder, selected, onSelect }: { folder: Folder; selected: string | null; onSelect: (path: string) => void }) {
  return (
    <ul className="file-tree">
      {folder.folders.map((child) => (
        <li key={child.path}>
          <details open={selected?.startsWith(`${child.path}/`) || undefined}>
            <summary>📁 {child.name}</summary>
            <FolderView folder={child} selected={selected} onSelect={onSelect} />
          </details>
        </li>
      ))}
      {folder.files.map((file) => {
        const name = file.path.split('/').pop();
        return (
          <li key={file.path}>
            {file.locked
              ? <span className="file locked" title="Plik może zawierać sekrety: AICC go nie otwiera">🔒 {name}</span>
              : <button type="button" className="file" aria-current={selected === file.path ? 'true' : undefined} onClick={() => onSelect(file.path)}>{name}</button>}
          </li>
        );
      })}
    </ul>
  );
}

function Preview({ workspaceId, path }: { workspaceId: string; path: string }) {
  const { resource, reload } = useResource(
    () => api<FilePreview>(`${workspaceFilePath(workspaceId)}?path=${encodeURIComponent(path)}`),
    `file-${workspaceId}-${path}`,
  );
  if (resource.state === 'loading') return <Loading label="Wczytywanie pliku…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  const file = resource.data;
  return (
    <section className="file-preview" aria-label={`Podgląd ${file.path}`}>
      <p className="muted small"><code>{file.path}</code> · {file.size.toLocaleString('pl-PL')} B · tylko do odczytu</p>
      {file.kind === 'text' && <pre className="file-content">{file.content}</pre>}
      {file.kind === 'binary' && <p>To plik binarny. AICC pokazuje tylko tekst.</p>}
      {file.kind === 'too-large' && <p>Plik ma ponad 1 MB. AICC nie pokazuje tak dużych plików.</p>}
    </section>
  );
}

export function Files({ workspace }: { workspace: Workspace }) {
  const { resource, reload } = useResource(() => api<FileTree>(workspaceFilesPath(workspace.id)), `files-${workspace.id}`);
  const [selected, setSelected] = useState<string | null>(null);
  const tree = useMemo(() => (resource.state === 'ready' ? buildTree(resource.data.files) : null), [resource]);
  if (resource.state === 'loading') return <Loading label="Wczytywanie plików…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  if (!tree || resource.data.files.length === 0) return <Empty><p>W projekcie nie ma plików do pokazania.</p></Empty>;
  return (
    <div className="files-layout">
      <nav className="card files-nav" aria-label="Pliki projektu">
        <div className="card-head">
          <p className="muted small">{resource.data.git ? 'Pliki z Gita, bez ignorowanych' : 'Pliki z katalogu, bez zależności'}{resource.data.truncated ? ' · lista skrócona' : ''}</p>
          <button type="button" className="ghost small" onClick={reload}>Odśwież</button>
        </div>
        <FolderView folder={tree} selected={selected} onSelect={setSelected} />
      </nav>
      <div className="card files-main">
        {selected ? <Preview workspaceId={workspace.id} path={selected} /> : <p className="muted">Wybierz plik, aby zobaczyć jego treść.</p>}
      </div>
    </div>
  );
}

const statusText: Record<ChangedFile['status'], string> = {
  modified: 'zmieniony', added: 'dodany', deleted: 'usunięty', untracked: 'nowy', conflict: 'konflikt',
};

function Patch({ patch }: { patch: string }) {
  const hunks = parsePatch(patch).flatMap((file) => file.hunks);
  return (
    <div className="diff" role="table" aria-label="Różnice">
      {hunks.map((hunk, index) => (
        <div key={index} role="rowgroup">
          <div className="diff-hunk" role="row"><span role="cell">@@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@</span></div>
          {hunk.lines.filter((line) => !line.startsWith('\\')).map((line, lineIndex) => (
            <div key={lineIndex} role="row" className={line.startsWith('+') ? 'diff-add' : line.startsWith('-') ? 'diff-del' : 'diff-ctx'}>
              <span role="cell">{line}</span>
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

function ChangeView({ file }: { file: ChangedFile }) {
  return (
    <li className="card change">
      <details open={!file.locked && file.patch !== null}>
        <summary>
          <code>{file.path}</code> <span className={`tag change-${file.status}`}>{statusText[file.status]}</span>{' '}
          {!file.locked && (file.added === null || file.removed === null
            ? <span className="small muted">bez liczby linii</span>
            : <span className="small"><span className="diff-count-add">+{file.added}</span> <span className="diff-count-del">−{file.removed}</span></span>)}
        </summary>
        {file.locked ? <p className="muted small">🔒 Plik może zawierać sekrety. AICC nie pokazuje jego treści.</p>
          : file.patch ? <Patch patch={file.patch} />
            : <p className="muted small">Brak podglądu: plik binarny, za duży albo zmiany są zbyt obszerne.</p>}
      </details>
    </li>
  );
}

export function useProjectChanges(workspaceId: string, visible: boolean) {
  return useResource(() => api<ChangesState>(workspaceChangesPath(workspaceId)), visible ? `changes-${workspaceId}` : null, () => 5000);
}

export function Changes({ changes }: { changes: ReturnType<typeof useProjectChanges> }) {
  const { resource, reload } = changes;
  if (resource.state === 'loading') return <Loading label="Sprawdzanie zmian…" />;
  if (resource.state === 'error') return <ErrorNotice message={resource.message} onRetry={reload} />;
  const { git, files, truncated } = resource.data;
  return (
    <section aria-label="Zmiany w projekcie">
      <div className="card-head">
        <p className="muted small">{git ? 'Zmiany względem ostatniego commita (HEAD), tylko do odczytu.' : ''}</p>
        <button type="button" onClick={reload}>Odśwież</button>
      </div>
      {!git && <Empty><p>Projekt nie jest repozytorium Git.</p></Empty>}
      {git && files.length === 0 && <Empty><p>Brak zmian względem ostatniego commita.</p></Empty>}
      {truncated && <p className="small" role="status">Zmian jest bardzo dużo: część różnic pominięto.</p>}
      {files.length > 0 && <ul className="changes">{files.map((file) => <ChangeView key={file.path} file={file} />)}</ul>}
    </section>
  );
}
