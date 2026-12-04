const { createHash } = require('node:crypto');
const { dirname } = require('node:path');

const installed = Symbol('textgraph.preview');
const documentColumns = Symbol('textgraph.documentColumns');
const isTextGraphFence = token => token.info.trim().split(/\s/, 1)[0] === 'textgraph';
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
const sourceFigure = (state, source, message) => `<figure class="textgraph-preview" data-state="${state}"><pre><code>${escapeHtml(source)}</code></pre><figcaption>${escapeHtml(message)}</figcaption></figure>\n`;

function formatDiagnostic({ code, message, location }, token) {
  const detail = `${code}: ${message}`;
  if (!location || !token.map) return detail;
  const line = token.map[0] + location.line + 2;
  const offset = token[documentColumns]?.[location.line];
  const column = offset === undefined ? '' : `, column ${offset + location.column + 1}`;
  return `Line ${line}${column}: ${detail}`;
}

/** Adapts synchronous Markdown rendering to asynchronous native results. A
 * document render owns exactly the sources it saw; completion only invalidates
 * the preview if that ownership still holds, so old edits cannot win races. */
class Preview {
  constructor({ renderer, refresh, isTrusted, now = Date.now }) {
    this.renderer = renderer;
    this.refresh = refresh;
    this.isTrusted = isTrusted;
    this.now = now;
    this.documents = new Map();
  }

  extendMarkdownIt(md) {
    if (md[installed]) return md;
    md[installed] = true;
    const originalRender = md.renderer.render;
    const originalFence = md.renderer.rules.fence;
    const contexts = [];
    const session = this;
    md.core.ruler.push('textgraph_document_positions', state => {
      let lines;
      for (const token of state.tokens) {
        if (token.type !== 'fence' || !isTextGraphFence(token) || !token.map) continue;
        lines ??= state.src.split('\n');
        // Cache removed Markdown prefixes on each token, where the source is available.
        token[documentColumns] = token.content.split('\n').map((line, index) => {
          const original = lines[token.map[0] + 1 + index];
          return original?.endsWith(line) ? original.length - line.length : undefined;
        });
      }
    });
    // VS Code caches parsed tokens. Capture at renderer.render, not a parser
    // core rule, so each preview refresh still reconciles document ownership.
    md.renderer.render = function (tokens, options, env = {}) {
      const currentDocument = env.currentDocument;
      const key = currentDocument?.toString() ?? '<markdown-string>';
      let document = session.documents.get(key);
      if (!document) {
        document = { entries: new Map() };
        session.documents.set(key, document);
      }
      document.lastUsed = session.now();
      const context = { currentDocument, document, seen: new Set() };
      contexts.push(context);
      try { return originalRender.call(this, tokens, options, env); }
      finally {
        contexts.pop();
        for (const [source, entry] of document.entries) {
          if (!context.seen.has(source)) { document.entries.delete(source); entry.abort.abort(); }
        }
        if (!document.entries.size) session.documents.delete(key);
      }
    };
    md.renderer.rules.fence = function (tokens, index, options, env, self) {
      const token = tokens[index];
      const context = contexts.at(-1);
      if (!context || !isTextGraphFence(token)) {
        return originalFence.call(this, tokens, index, options, env, self);
      }
      // Restricted Mode never starts a render job or resolves local images.
      if (!session.isTrusted()) return sourceFigure('untrusted', token.content, 'Use Workspace Trust to enable TextGraph rendering and local PNG images.');
      if (session.disposed) return sourceFigure('error', token.content, 'TextGraph preview is closed.');
      return session.figure(context, token);
    };
    return md;
  }

  figure({ currentDocument, document, seen }, token) {
    const source = token.content;
    const line = token.map?.[0];
    seen.add(source);
    let entry = document.entries.get(source);
    if (!entry) {
      entry = { state: 'loading', abort: new AbortController() };
      document.entries.set(source, entry);
      // Bound individual Markdown input independently of its grammar. The SDK
      // is the only TextGraph parser; no source is rewritten or pre-parsed.
      const documentDirectory = currentDocument?.scheme === 'file' ? dirname(currentDocument.fsPath) : undefined;
      const work = Buffer.byteLength(source) > 65536
        ? Promise.reject(new Error('TextGraph diagram exceeds the 64 KiB preview input limit.'))
        : this.renderer.render(source, entry.abort.signal, documentDirectory);
      work.then(result => {
        if (!result.success) {
          entry.state = 'error';
          entry.diagnostics = result.diagnostics;
          entry.message = 'TextGraph rendering failed.';
        } else {
          entry.state = 'ready';
          entry.png = result.png;
          entry.width = result.width;
          entry.height = result.height;
        }
      }, error => { entry.state = 'error'; entry.message = `${error.code ? `${error.code}: ` : ''}${error.message}`; }).then(() => {
        if (!this.disposed && document.entries.get(source) === entry && !entry.abort.signal.aborted) this.scheduleRefresh();
      });
    }
    const marker = Number.isInteger(line) ? ` class="code-line textgraph-preview" data-line="${line}"` : ' class="textgraph-preview"';
    if (entry.state === 'ready') {
      const dimensions = Number.isFinite(entry.width) && Number.isFinite(entry.height) ? ` width="${entry.width}" height="${entry.height}"` : '';
      // PNG data URIs are allowed by Markdown Preview's strict CSP. No webview
      // scripts, temporary files, remote requests, or private resource API.
      return `<figure${marker} data-state="ready" data-source="${createHash('sha256').update(source).digest('hex')}"><img src="data:image/png;base64,${escapeHtml(entry.png)}" alt="TextGraph diagram"${dimensions}></figure>\n`;
    }
    const message = entry.diagnostics?.map(item => formatDiagnostic(item, token)).join('\n') || entry.message || 'Rendering TextGraph…';
    return sourceFigure(entry.state, source, message).replace(' class="textgraph-preview"', marker);
  }

  scheduleRefresh() {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      if (!this.disposed) Promise.resolve(this.refresh()).catch(() => {});
    }, 50);
  }

  close(key) {
    const document = this.documents.get(key);
    this.documents.delete(key);
    for (const entry of document?.entries.values() ?? []) entry.abort.abort();
    document?.entries.clear();
  }

  prune() {
    // The Markdown extension exposes no preview-close event. Release retained
    // PNGs for inactive previews even when their source editor remains open.
    for (const [key, document] of this.documents) if (this.now() - document.lastUsed > 300000) this.close(key);
  }

  async dispose() {
    this.disposed = true;
    clearTimeout(this.refreshTimer);
    for (const key of this.documents.keys()) this.close(key);
    await this.renderer.dispose();
  }
}

module.exports = { Preview };
