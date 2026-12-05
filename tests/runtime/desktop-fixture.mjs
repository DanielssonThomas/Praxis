import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const desktopEnvironmentKeys = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'DISPLAY', 'XAUTHORITY',
  'GDK_BACKEND', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS', 'WEBKIT_DISABLE_COMPOSITING_MODE',
  'WEBKIT_DMABUF_RENDERER_FORCE_SHM', 'LIBGL_ALWAYS_SOFTWARE'];
const elementKey = 'element-6066-11e4-a52e-4f735466cecf';
export const enter = '\uE007';
export const tab = '\uE004';

export async function desktopManagerConnection(t, directory, database, profile = 'praxis-manager') {
  const apiKey = randomUUID();
  const authority = join(directory, 'manager-authority.json');
  await writeFile(authority, JSON.stringify({
    schemaVersion: 1, database,
    grants: [{ principalId: 'principal_desktop_fixture', tokenDigest: 'b'.repeat(64), taskIds: [], sessions: [], actionKinds: [] }],
  }), { mode: 0o600 });
  const gateway = createHttpServer((request, response) => {
    if (request.method !== 'GET' || request.url !== `/p/${profile}/v1/capabilities` ||
        request.headers.authorization !== `Bearer ${apiKey}`) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
      platform: 'hermes-agent', auth: { type: 'bearer', required: true },
      features: { run_submission: true, run_status: true },
    }));
  }).listen(0, '127.0.0.1');
  await once(gateway, 'listening');
  t.after(async () => {
    gateway.closeAllConnections();
    await new Promise((resolve) => gateway.close(resolve));
  });
  return {
    PRAXIS_MCP_CONFIG_FILE: authority,
    PRAXIS_HERMES_ORIGIN: `http://127.0.0.1:${gateway.address().port}/p/${profile}`,
    PRAXIS_HERMES_API_KEY: apiKey,
  };
}

async function loopbackPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  return port;
}

export async function eventually(observe, description, timeout = 12_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const observed = await observe();
    if (observed) return observed;
    await delay(125);
  }
  assert.fail(description);
}

class DriverError extends Error {
  constructor(error, method, pathname, status) {
    super(`WebKitWebDriver ${method} ${pathname}: ${error} (${status})`);
    this.code = error;
  }
}

async function request(origin, method, pathname, payload, timeout = 6_000) {
  const response = await fetch(`${origin}${pathname}`, {
    method,
    signal: AbortSignal.timeout(timeout),
    ...(payload === undefined ? {} : {
      headers: { 'Content-Type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
    }),
  }).catch((error) => {
    if (error.name === 'TimeoutError') throw new Error(`WebKitWebDriver timed out on ${method} ${pathname}`, { cause: error });
    throw error;
  });
  const { value } = await response.json();
  if (!response.ok) throw new DriverError(value?.error ?? 'unknown error', method, pathname, response.status);
  return value;
}

export function desktopPackageRoot(deb, directory) {
  if (process.env.PRAXIS_DESKTOP_USE_INSTALLED === '1') return '/';
  const extracted = join(directory, 'installed');
  execFileSync('dpkg-deb', ['--extract', deb, extracted], { timeout: 20_000 });
  return extracted;
}

export async function startDesktop(binary, { environment = {}, args = [], startupTimeout = 25_000, pageLoadStrategy = 'normal',
  traceNative = false } = {}) {
  const port = await loopbackPort();
  const origin = `http://127.0.0.1:${port}`;
  const hostDesktop = Object.fromEntries(desktopEnvironmentKeys.flatMap((key) =>
    process.env[key] === undefined ? [] : [[key, process.env[key]]]));
  const driver = spawn('WebKitWebDriver', [`--port=${port}`, '--host=127.0.0.1'], {
    env: {
      ...hostDesktop,
      ...environment,
      TAURI_AUTOMATION: 'true',
      TAURI_WEBVIEW_AUTOMATION: 'true',
    },
    stdio: traceNative ? ['ignore', 'ignore', 'pipe'] : 'ignore',
  });
  const nativeErrors = new Set();
  if (traceNative) driver.stderr.on('data', (data) => {
    const text = data.toString('utf8');
    for (const [pattern, category] of [
      [/segmentation fault|sigsegv|segfault/i, 'segmentation fault'], [/web(process|kit).*crash/i, 'WebKit process crash'],
      [/fatal|abort trap|sigabrt/i, 'fatal or abort'], [/gtk.*critical/i, 'GTK critical'], [/glib.*critical/i, 'GLib critical'],
      [/accelerated.*composit|DrawingAreaCoordinated|AcceleratedBackingStore/i, 'WebKit compositing'],
      [/timed out|terminated session|invalid session/i, 'driver session or timeout'],
    ]) if (pattern.test(text)) nativeErrors.add(category);
  });
  const nativeState = () => {
    const rows = execFileSync('ps', ['-eo', 'pid=,ppid=,stat=,comm='], { encoding: 'utf8', timeout: 1_000 })
      .split('\n').map((line) => /^(\d+)\s+(\d+)\s+(\S+)\s+([A-Za-z0-9._-]+)$/.exec(line.trim())).filter(Boolean);
    const owned = new Set([driver.pid]);
    while (true) {
      const before = owned.size;
      for (const [, pid, parent] of rows) if (owned.has(Number(parent))) owned.add(Number(pid));
      if (owned.size === before) break;
    }
    return { exit: driver.exitCode, signal: driver.signalCode, classes: [...nativeErrors],
      processes: rows.filter(([, pid]) => owned.has(Number(pid))).map(([, , , state, program]) => ({ program, state })) };
  };
  let spawnError;
  driver.on('error', (error) => { spawnError = error; });
  let session;
  async function close() {
    try {
      if (session) {
        const closing = session;
        session = undefined;
        try {
          await request(origin, 'DELETE', `/session/${closing}`, undefined, 3_000);
        } catch (error) {
          if (error.code !== 'invalid session id' && error.code !== 'no such window') throw error;
        }
      }
    } finally {
      if (driver.pid && driver.exitCode === null && driver.signalCode === null) {
        const waitForExit = async (ms) => {
          if (driver.exitCode !== null || driver.signalCode !== null) return true;
          try {
            await once(driver, 'exit', { signal: AbortSignal.timeout(ms) });
            return true;
          } catch (error) {
            if (error.name !== 'AbortError') throw error;
            return false;
          }
        };
        driver.kill('SIGTERM');
        if (!await waitForExit(3_000)) {
          driver.kill('SIGKILL');
          if (!await waitForExit(3_000)) {
            driver.unref();
            throw new Error('Owned WebKitWebDriver did not exit after bounded teardown.');
          }
        }
      }
    }
  }
  try {
    await eventually(async () => {
      if (spawnError) throw spawnError;
      if (driver.exitCode !== null) throw new Error('WebKitWebDriver exited during startup.');
      try {
        return (await request(origin, 'GET', '/status'))?.ready;
      } catch (error) {
        if (error.cause?.code === 'ECONNREFUSED') return false;
        throw error;
      }
    }, 'WebKitWebDriver did not become ready.');
    const opened = await request(origin, 'POST', '/session', {
      capabilities: { alwaysMatch: { pageLoadStrategy, 'webkitgtk:browserOptions': { binary, args } } },
    }, startupTimeout);
    session = opened.sessionId;
    assert.equal(typeof session, 'string');
    return new DesktopWindow(opened.capabilities, (method, path, body) =>
      request(origin, method, `/session/${session}${path}`, body), close, traceNative ? nativeState : undefined);
  } catch (error) {
    await close();
    throw error;
  }
}

class DesktopWindow {
  constructor(capabilities, request, close, nativeState) {
    this.capabilities = capabilities;
    this.request = request;
    this.close = close;
    this.nativeState = nativeState;
  }

  execute(script, ...args) {
    return this.request('POST', '/execute/sync', { script, args });
  }

  handles() {
    return this.request('GET', '/window/handles');
  }

  resize(width, height) {
    return this.request('POST', '/window/rect', { width, height });
  }

  async screenshot(file) {
    const encoded = await this.request('GET', '/screenshot');
    await writeFile(file, Buffer.from(encoded, 'base64'));
  }

  async element(selector) {
    const result = await eventually(async () => {
      try {
        return await this.request('POST', '/element', { using: 'css selector', value: selector });
      } catch (error) {
        if (error.code === 'no such element' || error.code === 'stale element reference') return undefined;
        throw error;
      }
    }, `Expected desktop control ${selector} did not appear.`);
    const prefix = `/element/${result[elementKey]}`;
    return {
      text: () => this.request('GET', `${prefix}/text`),
      click: () => this.request('POST', `${prefix}/click`, {}),
      clear: () => this.request('POST', `${prefix}/clear`, {}),
      type: (text) => this.request('POST', `${prefix}/value`, { text }),
    };
  }

  async waitForText(selector, expected) {
    const actual = await eventually(async () => {
      try {
        const text = await (await this.element(selector)).text();
        return (typeof expected === 'string' ? text === expected : expected.test(text)) ? text : undefined;
      } catch (error) {
        if (error.code === 'stale element reference') return undefined;
        throw error;
      }
    }, `Expected visible desktop text did not appear at ${selector}.`);
    return actual;
  }
}
