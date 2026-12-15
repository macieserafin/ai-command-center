// Deterministic stand-in for the Ollama HTTP API used by tests. Models:
// - demo-model:latest  answers in a stream split across arbitrary byte boundaries, with usage
// - no-usage:latest    answers without usage counters
// - slow:latest        sends one chunk and then waits until the client disconnects
// - broken:latest      sends one chunk and closes the connection without `done`
// - thinker:latest     streams reasoning (`message.thinking`) for over a second, then the answer
// - tagged:latest      writes its reasoning as <think>…</think> inside the answer text, split across chunks
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';

const models = ['demo-model:latest', 'no-usage:latest', 'slow:latest', 'broken:latest', 'thinker:latest', 'tagged:latest'];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function startFakeOllama(port = 0, { extraModels = [] } = {}) {
  const state = { closedStreams: 0, chats: 0 };
  const server = createServer(async (request, response) => {
    if (request.method === 'GET' && request.url === '/api/version') {
      return json(response, 200, { version: '0.0.0-fixture' });
    }
    if (request.method === 'GET' && request.url === '/api/tags') {
      return json(response, 200, {
        models: [...models.map((name) => ({ name, size: 1024 })), ...extraModels]
          .map(({ name, size }) => ({ name, model: name, size, digest: 'fixture', details: { family: 'fixture', parameter_size: '1B' } })),
      });
    }
    if (request.method === 'POST' && request.url === '/api/chat') {
      let body = '';
      for await (const chunk of request) body += chunk;
      const { model, messages } = JSON.parse(body);
      if (!models.includes(model)) return json(response, 404, { error: `model "${model}" not found, try pulling it first` });
      state.chats += 1;
      state.lastMessages = messages;
      const prompt = messages.at(-1)?.content ?? '';
      response.writeHead(200, { 'content-type': 'application/x-ndjson' });
      response.on('close', () => { if (!response.writableFinished) state.closedStreams += 1; });
      const line = (value) => `${JSON.stringify(value)}\n`;
      const chunk = (content) => line({ model, created_at: new Date().toISOString(), message: { role: 'assistant', content }, done: false });

      if (model === 'slow:latest') {
        response.write(chunk('Zaczynam… '));
        await new Promise((resolve) => response.once('close', resolve));
        return;
      }
      if (model === 'thinker:latest') {
        for (const thinking of ['Użytkownik ', 'pyta, ', 'odpowiem.']) {
          response.write(line({ model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '', thinking }, done: false }));
          await sleep(600);
        }
      }
      if (model === 'tagged:latest') {
        for (const part of ['<thi', 'nk>Rozważam', ' pytanie.</th', 'ink>', 'Odpowiedź.']) response.write(chunk(part));
        response.end(line({ model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' }));
        return;
      }
      if (model === 'broken:latest') {
        response.write(chunk('Niepełna '));
        await sleep(20);
        response.socket?.destroy();
        return;
      }
      const done = { model, created_at: new Date().toISOString(), message: { role: 'assistant', content: '' }, done: true, done_reason: 'stop' };
      if (model === 'demo-model:latest') Object.assign(done, { prompt_eval_count: 12, eval_count: 3, total_duration: 42_000_000 });
      const stream = chunk('Echo: ') + chunk(prompt) + chunk('.') + line(done);
      for (let index = 0; index < stream.length; index += 7) {
        response.write(stream.slice(index, index + 7));
        await new Promise((resolve) => setImmediate(resolve));
      }
      response.end();
      return;
    }
    json(response, 404, { error: 'not found' });
  });

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const { port: actual } = server.address();
      resolve({ host: `http://127.0.0.1:${actual}`, state, close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }) });
    });
  });
}

function json(response, status, value) {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(JSON.stringify(value));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // One catalogue model is installed, so the Uncensored page shows both states.
  const { host } = await startFakeOllama(Number(process.argv[2] ?? 11439), { extraModels: [{ name: 'huihui_ai/qwen3.5-abliterated:9b', size: 6_600_000_000 }] });
  console.log(`Fake Ollama listening on ${host}`);
}
