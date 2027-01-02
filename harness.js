'use strict';

const http = require('node:http');

const DEFAULT_TIMEOUT = 15000;

function createHarnessClient(options = {}) {
  const socketPath = options.socketPath ?? process.env.RELAY_HARNESS_SOCKET ?? '';
  const token = options.token ?? process.env.RELAY_HARNESS_TOKEN ?? '';
  const enabled = Boolean(socketPath);

  function request(method, pathname, body, timeoutMs = DEFAULT_TIMEOUT) {
    if (!enabled) return Promise.reject(new Error('harness_not_installed'));
    const payload = body === undefined || body === null ? null : Buffer.from(JSON.stringify(body));
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath,
          path: pathname,
          method,
          headers: {
            Accept: 'application/json',
            ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': String(payload.length) } : {}),
            ...(token ? { 'X-Harness-Token': token } : {}),
          },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks = [];
          let size = 0;
          res.on('data', (chunk) => {
            size += chunk.length;
            if (size <= 4 * 1024 * 1024) chunks.push(chunk);
          });
          res.on('end', () => {
            let data = null;
            try {
              data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            } catch {
              data = { ok: false, error: 'invalid_harness_response' };
            }
            if (res.statusCode >= 200 && res.statusCode < 300) resolve(data);
            else {
              const error = new Error(data.error || `harness_http_${res.statusCode}`);
              error.status = res.statusCode;
              error.data = data;
              reject(error);
            }
          });
        },
      );
      req.on('timeout', () => {
        req.destroy(Object.assign(new Error('harness_timeout'), { code: 'ETIMEDOUT' }));
      });
      req.on('error', (error) => {
        if (error.code === 'ENOENT' || error.code === 'ECONNREFUSED') {
          const unavailable = new Error('harness_unavailable');
          unavailable.unavailable = true;
          reject(unavailable);
          return;
        }
        reject(error);
      });
      if (payload) req.write(payload);
      req.end();
    });
  }

  async function health(timeoutMs = 1200) {
    if (!enabled) return { installed: false, reachable: false, error: 'not_installed' };
    try {
      const data = await request('GET', '/health', null, timeoutMs);
      return { installed: true, reachable: true, ...data };
    } catch (error) {
      return {
        installed: true,
        reachable: false,
        unavailable: Boolean(error.unavailable),
        error: error.message || 'harness_unavailable',
      };
    }
  }

  return {
    available: enabled,
    socketPath,
    request,
    health,
    listAgents: (ownerId) => request('GET', `/agents${ownerId ? `?owner_id=${encodeURIComponent(ownerId)}` : ''}`),
    getAgent: (id) => request('GET', `/agents/${encodeURIComponent(id)}`),
    createAgent: (payload) => request('POST', '/agents', payload, 200000),
    updateAgent: (id, payload) => request('PATCH', `/agents/${encodeURIComponent(id)}`, payload),
    deleteAgent: (id) => request('DELETE', `/agents/${encodeURIComponent(id)}`),
    testAgent: (id) => request('POST', `/agents/${encodeURIComponent(id)}/test`, {}, 200000),
    memory: (id) => request('GET', `/agents/${encodeURIComponent(id)}/memory`, null, 20000),
    saveMemory: (id, file, content) => request('POST', `/agents/${encodeURIComponent(id)}/memory`, { file, content }),
    updateMemoryEntry: (id, payload) => request('POST', `/agents/${encodeURIComponent(id)}/memory-entry`, payload),
    reindexAgent: (id) => request('POST', `/agents/${encodeURIComponent(id)}/reindex`, {}, 20000),
    exportAgent: (id) => request('GET', `/agents/${encodeURIComponent(id)}/export`),
    backup: (id) => request('POST', `/agents/${encodeURIComponent(id)}/backup`, {}),
    getManagedProvider: () => request('GET', '/managed-provider'),
    saveManagedProvider: (payload) => request('POST', '/managed-provider', payload),
    testManagedProvider: (payload) => request('POST', '/managed-provider/test', payload, 200000),
    setEntitlement: (payload) => request('POST', '/entitlements', payload),
    usageByOwner: () => request('GET', '/usage/by-owner'),
    ownerUsage: (ownerId, { since = '', until = '' } = {}) =>
      request('GET', `/usage/owner?owner_id=${encodeURIComponent(ownerId)}&since=${encodeURIComponent(since)}&until=${encodeURIComponent(until)}`),
  };
}

module.exports = { createHarnessClient };
