import { Worker } from 'node:worker_threads';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolveUnpackedPath } from './providers/drivers.mjs';

const workerScriptPath = resolveUnpackedPath(fileURLToPath(new URL('./mastra-turn-worker.mjs', import.meta.url)));

let workerInstance = null;
const pendingRequests = new Map();
const pendingSteers = new Map();

function syncWorkerRef() {
  if (!workerInstance) return;
  try {
    if (pendingRequests.size > 0) workerInstance.ref();
    else workerInstance.unref();
  } catch {}
}

function serializeError(err) {
  return {
    message: err?.message || String(err || 'UNKNOWN_ERROR'),
    code: err?.code || null,
    name: err?.name || 'Error',
  };
}

function deserializeError(info, fallbackMessage = 'Mastra worker failure') {
  const err = new Error(info?.message || fallbackMessage);
  if (info?.code) err.code = info.code;
  if (info?.name) err.name = info.name;
  return err;
}

function rejectAllInFlight(reason) {
  const err = reason instanceof Error ? reason : new Error(String(reason || 'Mastra worker stopped'));
  for (const [, entry] of pendingSteers.entries()) {
    entry.reject(err);
  }
  pendingSteers.clear();
  for (const [, entry] of pendingRequests.entries()) {
    try { entry.unregisterLive?.(); } catch {}
    entry.reject(err);
  }
  pendingRequests.clear();
}

function ensureWorker() {
  if (workerInstance) return workerInstance;
  const worker = new Worker(workerScriptPath);

  worker.on('message', async msg => {
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'progress') {
      const entry = pendingRequests.get(msg.reqId);
      entry?.onProgress?.(msg.evt);
      return;
    }

    if (msg.type === 'live_registered') {
      const entry = pendingRequests.get(msg.reqId);
      if (!entry || typeof entry.onRegisterLive !== 'function') return;
      const steerFn = steerText => new Promise((resolve, reject) => {
        if (!pendingRequests.has(msg.reqId)) {
          const err = new Error('目标协调会话已结束，无法即时投递引导');
          err.code = 'STEER_TARGET_ENDED';
          reject(err);
          return;
        }
        const callId = randomUUID();
        pendingSteers.set(callId, { resolve, reject });
        try {
          worker.postMessage({ type: 'steer', reqId: msg.reqId, callId, text: steerText });
        } catch (err) {
          pendingSteers.delete(callId);
          reject(err);
        }
      });
      const abortFn = () => {
        try {
          if (pendingRequests.has(msg.reqId)) {
            worker.postMessage({ type: 'abort', reqId: msg.reqId });
          }
        } catch {}
      };
      entry.unregisterLive = entry.onRegisterLive({
        driverKind: 'mastra-coordinator',
        targetAgentId: 'super-agent',
        targetAgentName: '协调 Agent (Orca)',
        supportsLiveDelivery: true,
        steerFn,
        abortFn,
      });
      return;
    }

    if (msg.type === 'live_unregistered') {
      const entry = pendingRequests.get(msg.reqId);
      if (entry?.unregisterLive) {
        try { entry.unregisterLive(); } catch {}
        entry.unregisterLive = null;
      }
      return;
    }

    if (msg.type === 'steer_result') {
      const pending = pendingSteers.get(msg.callId);
      if (!pending) return;
      pendingSteers.delete(msg.callId);
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(deserializeError(msg.error));
      return;
    }

    if (msg.type === 'tool_call') {
      const entry = pendingRequests.get(msg.reqId);
      const handler = entry?.toolHandlers?.[msg.name];
      if (!handler) {
        try {
          worker.postMessage({
            type: 'tool_result',
            callId: msg.callId,
            ok: false,
            error: { message: `Unknown host tool: ${msg.name}`, code: 'UNKNOWN_TOOL', name: 'Error' },
          });
        } catch {}
        return;
      }
      try {
        const result = await handler(msg.input ?? {});
        if (workerInstance === worker) {
          worker.postMessage({ type: 'tool_result', callId: msg.callId, ok: true, result });
        }
      } catch (err) {
        if (workerInstance === worker) {
          worker.postMessage({ type: 'tool_result', callId: msg.callId, ok: false, error: serializeError(err) });
        }
      }
      return;
    }

    if (msg.type === 'result' || msg.type === 'error') {
      const entry = pendingRequests.get(msg.reqId);
      if (!entry) return;
      pendingRequests.delete(msg.reqId);
      syncWorkerRef();
      if (entry.unregisterLive) {
        try { entry.unregisterLive(); } catch {}
        entry.unregisterLive = null;
      }
      if (msg.type === 'result') entry.resolve(msg.result);
      else entry.reject(deserializeError(msg.error));
    }
  });

  worker.on('error', err => {
    if (workerInstance === worker) workerInstance = null;
    rejectAllInFlight(err);
  });

  worker.on('exit', code => {
    if (workerInstance === worker) workerInstance = null;
    if (pendingRequests.size > 0) {
      rejectAllInFlight(new Error(`Mastra worker exited unexpectedly (code=${code})`));
    }
  });

  workerInstance = worker;
  syncWorkerRef();
  return worker;
}

export function isSerializableHttpModel(model) {
  return Boolean(
    model &&
    typeof model === 'object' &&
    model.transport !== 'acp' &&
    typeof model.doStream !== 'function' &&
    typeof model.doGenerate !== 'function' &&
    typeof model.modelId === 'string' &&
    typeof model.url === 'string',
  );
}

function toPlainModel(model) {
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    url: model.url,
    apiKey: model.apiKey,
    api: model.api,
  };
}

export function runMastraWorkerRequest(op, payload, { toolHandlers = {}, onProgress = null, onRegisterLive = null } = {}) {
  const worker = ensureWorker();
  const reqId = randomUUID();
  const cleanPayload = {
    ...payload,
    model: payload?.model ? toPlainModel(payload.model) : undefined,
  };

  return new Promise((resolve, reject) => {
    pendingRequests.set(reqId, {
      resolve,
      reject,
      toolHandlers,
      onProgress,
      onRegisterLive,
      unregisterLive: null,
    });
    syncWorkerRef();
    try {
      worker.postMessage({ type: 'run', reqId, op, payload: cleanPayload });
    } catch (err) {
      pendingRequests.delete(reqId);
      syncWorkerRef();
      reject(err);
    }
  });
}

export function prewarmMastraWorker() {
  try {
    const worker = ensureWorker();
    worker.postMessage({ type: 'prewarm' });
    syncWorkerRef();
  } catch {}
}

export function shutdownMastraWorker() {
  const worker = workerInstance;
  workerInstance = null;
  if (worker) {
    rejectAllInFlight(new Error('Mastra worker shutdown'));
    try { void worker.terminate(); } catch {}
  }
}
