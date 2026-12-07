import { parentPort, workerData } from 'node:worker_threads';
import { importOpenApi } from '@relay/openapi-import';

const port = parentPort;
if (port === null) throw new Error('The OpenAPI import entry point requires a worker thread');
if (typeof workerData !== 'string')
  throw new Error('The OpenAPI import worker takes the spec text');

// The result is plain JSON, so it crosses the thread boundary by structured clone as it is.
port.postMessage(importOpenApi(workerData));
