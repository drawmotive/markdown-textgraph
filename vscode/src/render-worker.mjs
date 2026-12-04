import { parentPort } from 'node:worker_threads';
import * as textGraph from '@drawmotive/textgraph/node';

// The host sends one request at a time. Only this thread owns the native VM.
let sdk;
parentPort.on('message', async ({ source, documentDirectory }) => {
  try {
    sdk ??= textGraph.initializeTextGraph();
    // The pinned registry SDK predates local PNG support.
    const resolveImage = textGraph.createLocalPngResolver?.(documentDirectory);
    const result = await (await sdk).renderPng(source, { maxWidth: 2048, resolveImage });
    if (!result.success) {
      parentPort.postMessage({ result });
      return;
    }
    // The preview embeds a data URL. Encode the SDK's PNG bytes at this boundary.
    const { buffer, byteOffset, byteLength } = result.png;
    const png = Buffer.from(buffer, byteOffset, byteLength).toString('base64');
    parentPort.postMessage({ result: { ...result, png } });
  } catch (error) {
    parentPort.postMessage({ error: { message: error?.message ?? String(error), code: error?.code } });
  }
});
