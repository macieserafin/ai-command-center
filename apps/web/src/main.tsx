import { HEALTH_PATH, isControlPlaneHealth } from '@aicc/contracts';
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import './style.css';

const statusText = {
  checking: 'Sprawdzanie połączenia…',
  online: 'Połączono z lokalnym serwerem',
  unavailable: 'Lokalny serwer jest niedostępny',
};

function App() {
  const [status, setStatus] = useState<keyof typeof statusText>('checking');

  useEffect(() => {
    const request = new AbortController();
    const timeout = setTimeout(() => request.abort('timeout'), 5000);

    async function checkConnection() {
      try {
        const response = await fetch(HEALTH_PATH, { signal: request.signal });
        const body: unknown = response.ok ? await response.json() : null;
        if (!request.signal.aborted) {
          setStatus(isControlPlaneHealth(body) ? 'online' : 'unavailable');
        }
      } catch {
        if (request.signal.reason !== 'unmounted') setStatus('unavailable');
      } finally {
        clearTimeout(timeout);
      }
    }

    void checkConnection();
    return () => {
      clearTimeout(timeout);
      request.abort('unmounted');
    };
  }, []);

  return (
    <main>
      <h1>AI Command Center</h1>
      <section aria-labelledby="connection-heading">
        <h2 id="connection-heading">Połączenie</h2>
        <p role="status">{statusText[status]}</p>
      </section>
    </main>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('Missing application root');
createRoot(root).render(<App />);
