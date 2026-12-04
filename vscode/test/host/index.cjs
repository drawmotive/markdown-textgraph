const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const vscode = require('vscode');
const { chromium } = require('playwright');
const { PNG } = require('pngjs');
const { captureSourceHash, capturePreviewReady } = require('./capture.cjs');
let activeBrowser;

// Capture uses ordinary development-host mode to retain actual window bounds.
// Normal host tests remain owned by extensionTestsPath, avoiding duplicate runs.
exports.activate = function () {
  if (process.env.TEXTGRAPH_EXAMPLE_CAPTURE) exports.run().then(
    () => vscode.commands.executeCommand('workbench.action.quit'),
    error => { console.error(error); return vscode.commands.executeCommand('workbench.action.quit'); },
  );
};

// The driver is a separate development extension; the product must be loaded
// from the installed VSIX in this launch's isolated extensions directory.
exports.run = async function run() {
  const evidence = { vscode: vscode.version, node: process.versions.node, trust: vscode.workspace.isTrusted, checks: [] };
  const artifacts = process.env.TEXTGRAPH_TEST_ARTIFACTS;
  const expectedTrust = process.env.TEXTGRAPH_TEST_TRUST === 'trusted';
  let browser;
  let preview;
  try {
    assert.equal(vscode.workspace.isTrusted, expectedTrust, 'Actual Workspace Trust must match requested profile');
    assert.ok(Number(process.versions.node.split('.')[0]) >= 22, 'Actual Extension Host must satisfy SDK Node >=22');
    const extension = vscode.extensions.getExtension('drawmotive.textgraph-markdown');
    assert.ok(extension, 'Product must be installed from VSIX');
    const installedRoot = path.resolve(process.env.TEXTGRAPH_TEST_EXTENSIONS);
    assert.ok(path.resolve(extension.extensionPath).startsWith(installedRoot + path.sep), 'Product loaded outside installed VSIX directory: ' + extension.extensionPath);
    evidence.extension = { id: extension.id, version: extension.packageJSON.version, path: extension.extensionPath };
    browser = await retry(() => chromium.connectOverCDP(process.env.TEXTGRAPH_TEST_CDP), 15000, 'connect to actual VS Code Chromium');
    activeBrowser = browser;
    if (process.env.TEXTGRAPH_EXAMPLE_CAPTURE) {
      const page = browser.contexts().flatMap(context => context.pages()).find(page => page.url().includes('workbench'));
      assert.ok(page, 'Capture requires the actual VS Code workbench');
      await page.waitForFunction(() => innerWidth >= 1599 && innerHeight >= 1399);
    }
    const uri = vscode.Uri.file(path.join(process.env.TEXTGRAPH_TEST_WORKSPACE, process.env.TEXTGRAPH_EXAMPLE_CAPTURE ? 'online-order.md' : 'preview.md'));
    const document = await vscode.workspace.openTextDocument(uri);
    const original = document.getText();
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
    preview = await findPreview(browser);
    if (process.env.TEXTGRAPH_EXAMPLE_CAPTURE) {
      const source = await fs.readFile(path.join(process.env.TEXTGRAPH_EXAMPLE_CAPTURE, 'examples/online-order.textgraph'), 'utf8');
      const sourceHash = captureSourceHash(original, source);
      preview = await waitFor(preview, capturePreviewReady, 'canonical example in actual Markdown Preview', 90000, { sourceHash });
      const page = preview.page();
      for (const selector of ['.part.titlebar', '.part.activitybar', '.part.sidebar', '.part.statusbar', '.tabs-container']) {
        await page.locator(selector).first().waitFor({ state: 'visible' });
      }
      const image = path.join(process.env.TEXTGRAPH_EXAMPLE_CAPTURE, 'media/online-order-demo.png');
      const bytes = await page.screenshot({ path: image });
      const bounds = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      await fs.writeFile(image.replace('.png', '.capture.json'), JSON.stringify({
        application: 'Visual Studio Code', version: vscode.version,
        extension: extension.packageJSON.version, ...bounds,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        sourceSha256: sourceHash, source: 'online-order.textgraph',
      }, null, 2) + '\n');
      evidence.checks.push('canonical source and rendered output inside actual VS Code workbench');
      await fs.writeFile(path.join(artifacts, 'result.json'), JSON.stringify(evidence, null, 2));
      return;
    }
    preview = await waitFor(preview, () => document.querySelectorAll('.textgraph-preview').length === 2, 'two TextGraph fences');
    if (!expectedTrust) {
      preview = await waitFor(preview, () => document.querySelectorAll('.textgraph-preview[data-state="untrusted"]').length === 2, 'restricted mode source fallback');
      assert.equal(await preview.locator('.textgraph-preview img').count(), 0);
      assert.match(await preview.locator('.textgraph-preview').first().textContent(), /A -> B/);
      await replaceText(document, original.replace('A -> B', 'A -> RestrictedUpdate'));
      preview = await waitFor(preview, () => document.querySelector('.textgraph-preview')?.textContent.includes('RestrictedUpdate'), 'restricted mode automatic source update');
      assert.equal(await preview.locator('.textgraph-preview img').count(), 0);
      evidence.checks.push('untrusted workspace preserves source without rendering, including unsaved edits');
    } else {
      preview = await waitFor(preview, imagesReady, 'two rendered PNG diagrams', 90000);
      const initial = await getImages(preview);
      verifyPngs(initial);
      assert.notEqual(initial[0], initial[1], 'Different diagrams must produce different images');
      evidence.checks.push('multiple public SDK diagrams decoded as nonempty PNG images');

      await replaceText(document, original.replace('A -> B', 'A -> EditedNode'));
      assert.equal(document.isDirty, true, 'Edit must remain unsaved');
      preview = await waitFor(preview, ({ old }) => {
        const images = [...document.querySelectorAll('.textgraph-preview[data-state="ready"] img')];
        return images.length === 2 && images.every(image => image.complete && image.naturalWidth > 0) && images[0].src !== old;
      }, 'automatic refresh after unsaved edit', 90000, { old: initial[0] });
      const edited = await getImages(preview);
      assert.equal(edited[1], initial[1], 'Editing one fence preserves the other diagram');
      evidence.checks.push('unsaved edits automatically replace changed diagram image');

      for (const label of ['RapidOne', 'RapidTwo', 'FinalNode']) {
        await replaceText(document, original.replace('A -> B', 'A -> ' + label));
      }
      preview = await waitFor(preview, ({ sourceHash }) => {
        const containers = [...document.querySelectorAll('.textgraph-preview[data-state="ready"]')];
        const image = containers[0]?.querySelector('img');
        return containers.length === 2 && containers[0].dataset.source === sourceHash && image.complete && image.naturalWidth > 0;
      }, 'rapid edit recovery', 90000, { sourceHash: createHash('sha256').update('A -> FinalNode\n').digest('hex') });
      const rapid = await getImages(preview);
      await replaceText(document, original.replace('A -> B', 'A ->'));
      preview = await waitFor(preview, () => document.querySelectorAll('.textgraph-preview[data-state="error"]').length === 1 && document.querySelectorAll('.textgraph-preview[data-state="ready"] img').length === 1, 'invalid source diagnostics');
      const diagnostic = await preview.locator('.textgraph-preview[data-state="error"]').textContent();
      assert.ok(diagnostic.trim().length > 5, 'Invalid source should explain its diagnostic');
      evidence.diagnostic = diagnostic;
      evidence.checks.push('invalid source displays diagnostic while independent diagram remains rendered');

      await replaceText(document, original.replace('A -> B', 'A -> FinalNode'));
      preview = await waitFor(preview, imagesReady, 'valid source recovers after invalid source', 90000);
      const recovered = await getImages(preview);
      assert.equal(recovered[0], rapid[0], 'Rapid edits and recovery converge to final source image');
      evidence.checks.push('rapid edits converge and valid source recovers after diagnostics');

      for (const source of ['A -> {}', 'A -> {{x}}']) {
        await replaceText(document, original.replace('A -> B', source));
        preview = await waitFor(preview, ({ sourceHash }) => {
          const containers = [...document.querySelectorAll('.textgraph-preview[data-state="ready"]')];
          return containers.length === 2 && containers[0].dataset.source === sourceHash
            && containers.every(container => { const image = container.querySelector('img'); return image?.complete && image.naturalWidth > 0; });
        }, 'inline group renders with the public SDK', 35000, { sourceHash: createHash('sha256').update(source + String.fromCharCode(10)).digest('hex') });
        const groups = await getImages(preview);
        verifyPngs(groups);
        assert.equal(groups[1], initial[1], 'Group edits preserve the independent diagram');
      }
      evidence.checks.push('empty and nested inline group targets render successfully with the bundled public SDK');

      await replaceText(document, original.replace('A -> B', 'A ->\n<script>globalThis.__textgraphInjected = true</script>'));
      preview = await waitFor(preview, () => document.querySelectorAll('.textgraph-preview[data-state="error"]').length === 1, 'HTML-looking invalid source');
      assert.equal(await preview.evaluate(() => globalThis.__textgraphInjected), undefined);
      assert.equal(await preview.locator('.textgraph-preview script, .textgraph-preview [onerror], .textgraph-preview [onload]').count(), 0);
      await replaceText(document, original);
      preview = await waitFor(preview, imagesReady, 'restore before screenshot', 90000);
      evidence.checks.push('HTML-looking fence content cannot inject script or event handlers');
    }
    const csp = await preview.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content');
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    assert.doesNotMatch(csp, /unsafe-eval|wasm-unsafe-eval/);
    assert.match(csp, /img-src[^;]*data:/);
    evidence.csp = csp.replace(/nonce-[^']+/g, 'nonce-REDACTED');
    evidence.checks.push('strict built-in Webview CSP retained and data images permitted');
    await verifyOrdinaryMarkdown(preview);
    evidence.checks.push('ordinary headings, emphasis, link, list, JavaScript fence and local image');
    await preview.page().screenshot({ path: path.join(artifacts, 'markdown-preview.png') });
    await replaceText(document, original);
    await document.save();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.window.showTextDocument(document);
    await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
    preview = await findPreview(browser);
    preview = await waitFor(preview, expectedTrust ? imagesReady : () => document.querySelectorAll('.textgraph-preview[data-state="untrusted"]').length === 2, 'preview reopen lifecycle', 90000);
    evidence.checks.push('closing and reopening Markdown Preview remains functional');
    await verifySourceHighlighting(preview.page(), artifacts);
    evidence.checks.push('recognized styles and valid and invalid TextGraph arrows are colored in Markdown source');
    // shortcut: the trusted PNG fixture runs only for development VSIXes, enable it for release VSIXes after upgrading the pinned SDK.
    if (!expectedTrust || extension.packageJSON.private) await verifyLocalPng(browser, expectedTrust, artifacts, evidence);
    await fs.writeFile(path.join(artifacts, 'result.json'), JSON.stringify(evidence, null, 2));
    console.log('Verified installed VSIX: ' + JSON.stringify(evidence));
  } catch (error) {
    evidence.error = error.stack || String(error);
    await fs.writeFile(path.join(artifacts, 'result.json'), JSON.stringify(evidence, null, 2));
    if (browser) {
      for (const [index, page] of browser.contexts().flatMap(context => context.pages()).entries()) {
        await page.screenshot({ path: path.join(artifacts, 'failure-' + index + '.png') }).catch(() => {});
      }
    }
    throw error;
  } finally {
    // Disconnect the CDP client; the extension test host owns product shutdown.
    await browser?.close();
  }
};

async function verifyLocalPng(browser, trusted, artifacts, evidence) {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  const uri = vscode.Uri.file(path.join(process.env.TEXTGRAPH_TEST_WORKSPACE, 'nested docs', 'local-png.md'));
  const document = await vscode.workspace.openTextDocument(uri);
  const source = document.getText();
  await vscode.window.showTextDocument(document);
  await vscode.commands.executeCommand('markdown.showPreviewToSide', uri);
  let frame = await findPreview(browser);
  frame = await waitFor(frame, () => document.querySelector('h1')?.textContent === 'Local PNG in TextGraph', 'nested Markdown preview');
  if (!trusted) {
    frame = await waitFor(frame, () => document.querySelector('.textgraph-preview')?.dataset.state === 'untrusted', 'restricted local PNG source');
    const diagram = frame.locator('.textgraph-preview');
    assert.match(await diagram.textContent(), /A\(\.\/img\/card\.png\)/);
    assert.match(await diagram.locator('figcaption').textContent(), /Workspace Trust/);
    assert.equal(await diagram.locator('img').count(), 0);
    evidence.checks.push('Restricted Mode shows the local PNG declaration and trust notice without rendering');
    return;
  }
  frame = await waitFor(frame, () => {
    const image = document.querySelector('.textgraph-preview[data-state="ready"] img');
    return image?.complete && image.naturalWidth > 0;
  }, 'document-relative PNG diagram', 90000);
  const [dataUrl] = await getImages(frame);
  const { data } = PNG.sync.read(Buffer.from(dataUrl.split(',')[1], 'base64'));
  const hasCardColor = data.some((red, index) => index % 4 === 0 && red === 232 && data[index + 1] === 59 && data[index + 2] === 136);
  assert.ok(hasCardColor, 'The rendered diagram must include the nested PNG pixels');
  await frame.page().screenshot({ path: path.join(artifacts, 'local-png-preview.png') });
  evidence.checks.push('trusted Markdown in a subdirectory renders the PNG relative to the document');

  await replaceText(document, source.replace('card.png', 'missing.png'));
  frame = await waitFor(frame, () => document.querySelector('.textgraph-preview')?.dataset.state === 'error', 'missing PNG diagnostic');
  const diagnostic = await frame.locator('.textgraph-preview figcaption').textContent();
  assert.match(diagnostic, /Line 4, column 1: .*missing\.png/);
  evidence.localPngDiagnostic = diagnostic;
  evidence.checks.push('missing local PNG reports the declaration position in the Markdown document');
  await replaceText(document, source);
}

async function verifyOrdinaryMarkdown(frame) {
  assert.equal(await frame.locator('h1').textContent(), 'Ordinary Markdown survives');
  assert.equal(await frame.locator('strong').textContent(), 'bold');
  assert.equal(await frame.locator('a[href="https://example.com"]').count(), 1);
  assert.equal(await frame.locator('li').count(), 2);
  assert.match(await frame.locator('pre code.language-javascript').textContent(), /ordinaryCode = 42/);
  await waitFor(frame, () => {
    const image = document.querySelector('img[alt="Ordinary local image"]');
    return image?.complete && image.naturalWidth > 0;
  }, 'normal Markdown local image');
}

async function verifySourceHighlighting(page, artifacts) {
  const content = [
    '# Before the diagram --> prose',
    '',
    '```textgraph',
    'A(fill primary) -> B',
    'A --> B',
    'browse: Browse Products',
    'browse(ordinary)',
    '<!-- Unclosed TextGraph comment',
    '```',
    '',
    '# After the diagram --> prose',
  ].join('\n');
  const source = await vscode.workspace.openTextDocument({ language: 'markdown', content });
  await vscode.window.showTextDocument(source, vscode.ViewColumn.One);
  await retry(async () => {
    const lines = await page.locator('.monaco-editor .view-line').evaluateAll(elements => elements.map(line => ({
      text: line.textContent.replaceAll(String.fromCharCode(160), ' '),
      parts: [...line.querySelectorAll('span > span')].map(part => {
        const { color, fontWeight } = getComputedStyle(part);
        return { text: part.textContent, color, fontWeight };
      }),
    })));
    const tokenStyle = (lineText, tokenText) => {
      const line = lines.find(candidate => candidate.text === lineText);
      assert.ok(line, 'VS Code must show the source line ' + lineText);
      const token = line.parts.find(part => part.text.includes(tokenText));
      assert.ok(token, 'VS Code must show ' + tokenText + ' on ' + lineText);
      return token;
    };
    const colors = (line, token) => tokenStyle(line, token).color;
    const styledEdge = 'A(fill primary) -> B';
    const arrow = colors(styledEdge, '->');
    const node = colors(styledEdge, 'A');
    const style = colors(styledEdge, 'fill');
    const displayText = colors('browse: Browse Products', 'Products');
    assert.notEqual(style, node);
    const invalid = colors('A --> B', '-->');
    const [red, green, blue] = invalid.match(/\d+/g).map(Number);
    assert.ok(red > 2 * green && red > 2 * blue, 'A malformed arrow needs a vivid red foreground. Received ' + invalid);
    assert.equal(tokenStyle(styledEdge, '->').fontWeight, '700', 'A legal arrow needs bold weight');
    for (const other of [node, style, displayText, invalid]) {
      assert.notEqual(arrow, other, 'A legal arrow needs its own foreground color');
    }
    assert.equal(displayText, colors('browse(ordinary)', 'ordinary'));
    assert.notEqual(displayText, colors('browse: Browse Products', 'browse'));
    assert.equal(colors('# Before the diagram --> prose', 'prose'), colors('# After the diagram --> prose', 'prose'));
  }, 30000, 'TextGraph source tokenization in the installed VSIX');
  await vscode.commands.executeCommand('workbench.action.closeEditorsInOtherGroups');
  await page.screenshot({ path: path.join(artifacts, 'markdown-source-highlighting.png') });
}

async function getImages(frame) {
  return frame.locator('.textgraph-preview[data-state="ready"] img').evaluateAll(images => images.map(image => image.src));
}

function verifyPngs(images) {
  for (const image of images) {
    assert.match(image, /^data:image\/png;base64,/);
    const decoded = PNG.sync.read(Buffer.from(image.split(',')[1], 'base64'));
    assert.ok(decoded.width > 1 && decoded.height > 1);
    assert.ok(new Set(decoded.data).size > 2, 'PNG must contain actual diagram pixels');
  }
}

function imagesReady() {
  const containers = [...document.querySelectorAll('.textgraph-preview')];
  return containers.length === 2 && containers.every(container => {
    const image = container.querySelector('img');
    return container.dataset.state === 'ready' && image?.complete && image.naturalWidth > 0;
  });
}

async function replaceText(document, text) {
  const edit = new vscode.WorkspaceEdit();
  edit.replace(document.uri, new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length)), text);
  assert.equal(await vscode.workspace.applyEdit(edit), true);
}

async function findPreview(browser) {
  return retry(async () => {
    for (const page of browser.contexts().flatMap(context => context.pages())) {
      for (const frame of page.frames()) {
        if (await frame.locator('.markdown-body').count().catch(() => 0)) return frame;
      }
    }
    throw new Error('No real Markdown Preview webview frame found');
  }, 30000, 'find Markdown Preview');
}

async function waitFor(frame, predicate, label, timeout = 30000, argument) {
  const end = Date.now() + timeout;
  let last;
  // The official refresh command reloads the webview, replacing its inner frame.
  // Reacquire it rather than accidentally asserting against detached HTML.
  while (Date.now() < end) {
    try {
      if (frame.isDetached()) frame = await findPreview(activeBrowser);
      if (await frame.evaluate(predicate, argument)) return frame;
    } catch (error) {
      last = error;
      if (frame.isDetached()) frame = await findPreview(activeBrowser);
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const states = await frame.locator('.textgraph-preview').evaluateAll(elements => elements.map(element => ({ state: element.dataset.state, text: element.textContent }))).catch(() => []);
  throw new Error(label + ': timed out; ' + (last?.message || '') + '; preview states=' + JSON.stringify(states));
}

async function retry(action, timeout, label) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    try { return await action(); } catch (error) { last = error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(label + ': ' + last?.message, { cause: last });
}
