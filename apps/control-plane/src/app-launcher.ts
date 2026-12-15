import { openWindow, probe, windowUrl } from './app-window.js';
import { getDatabaseFile, getPort } from './config.js';
import { listen } from './listen.js';

/** `pnpm app`: opens AICC in its own window, starting the server first when it is not running yet. */
const port = getPort();
const url = windowUrl(port);

function open(): void {
  const { browser } = openWindow(url, getDatabaseFile(), (error) => {
    console.error(`Nie udało się otworzyć okna (${error.message}). Otwórz AICC ręcznie: ${url}`);
  });
  if (!browser) process.stdout.write('Nie znaleziono Edge ani Chrome — AICC otwiera się w domyślnej przeglądarce.\n');
}

const state = await probe(url);
if (state === 'other') {
  console.error(`Port ${port} zajmuje inny program. Ustaw AICC_PORT albo zamknij ten program.`);
  process.exitCode = 1;
} else if (state === 'aicc') {
  open();
} else if (await listen()) {
  open();
}
