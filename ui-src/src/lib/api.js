// API client — talks to the FastAPI backend.
// Uses relative URLs so it works when FastAPI serves the UI from the same port.

async function json(res) {
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text}`);
  }
  return res.json();
}

export const api = {
  info: () => fetch('/api/info').then(json),
  pages: () => fetch('/api/pages').then(json),
  page: (key) => fetch(`/api/pages/${key}`).then(json),
  search: (q, limit = 20) =>
    fetch(`/api/search?q=${encodeURIComponent(q)}&limit=${limit}`).then(json),
  categories: () => fetch('/api/categories').then(json),
  aliases: () => fetch('/api/aliases').then(json),
  graph: () => fetch('/api/graph').then(json),

  sessions: () => fetch('/api/sessions').then(json),
  session: (name) => fetch(`/api/sessions/${name}`).then(json),
  deleteSession: (name) =>
    fetch(`/api/sessions/${name}`, { method: 'DELETE' }).then(json),

  upload: (files) => {
    const form = new FormData();
    for (const f of files) form.append('files', f);
    return fetch('/api/upload', { method: 'POST', body: form }).then(json);
  },

  clip: (url, download_images = false) =>
    fetch('/api/clip', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, download_images }),
    }).then(json),

  compile: () => fetch('/api/admin/compile', { method: 'POST' }).then(json),
  stubs: (min_refs = 2, limit = 10) =>
    fetch(`/api/admin/stubs?min_refs=${min_refs}&limit=${limit}`, {
      method: 'POST',
    }).then(json),
  lint: () => fetch('/api/admin/lint', { method: 'POST' }).then(json),
  linkRepair: (min_refs = 1) =>
    fetch(`/api/admin/link-repair?min_refs=${min_refs}`, { method: 'POST' }).then(json),
  backfillAliases: (only_uncovered = false) =>
    fetch(`/api/admin/backfill-aliases?only_uncovered=${only_uncovered}`, {
      method: 'POST',
    }).then(json),
  aliasSet: (target, page_key) =>
    fetch('/api/admin/alias/set', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ target, page_key }),
    }).then(json),
  aliasUnset: (target) =>
    fetch(`/api/admin/alias/${encodeURIComponent(target)}`, {
      method: 'DELETE',
    }).then(json),
};

/**
 * Stream a chat turn via SSE (POST-based, so we use fetch + ReadableStream).
 *
 * @param {string} session  session name
 * @param {string} question user message
 * @param {object} handlers { onChunk, onDone, onError }
 */
export async function streamChat(session, question, { onChunk, onDone, onError }) {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session, question }),
  });

  if (!res.ok) {
    onError?.(new Error(`chat failed: ${res.status}`));
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });

      // SSE frames are separated by double newlines.
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        parseFrame(frame, { onChunk, onDone, onError });
      }
    }
    if (buf.trim()) parseFrame(buf, { onChunk, onDone, onError });
  } catch (err) {
    onError?.(err);
  }
}

function parseFrame(frame, { onChunk, onDone, onError }) {
  const lines = frame.split('\n');
  let event = 'message';
  let data = '';
  for (const line of lines) {
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) data += line.slice(5).trim();
  }
  if (!data) return;
  let payload;
  try {
    payload = JSON.parse(data);
  } catch {
    return;
  }
  if (event === 'chunk') onChunk?.(payload.text || '');
  else if (event === 'done') onDone?.(payload);
  else if (event === 'error') onError?.(new Error(payload.message || 'unknown error'));
}
