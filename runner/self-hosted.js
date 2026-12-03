// Self-hosted provider: a long-running process that holds a WebSocket to the Worker and reviews the
// tasks it is handed, up to RUNNER_CAPACITY at a time. Needs outbound HTTPS only.
import { runTask } from '../core/review.js';

// Cloudflare Durable Object WebSockets cap individual messages at 1 MiB; results larger than this
// (for example multi-view SVG diagram bundles) are delivered over authenticated HTTP POST instead.
export const WS_RESULT_MAX_BYTES = 256 * 1024;

export function startSelfHosted({ workerUrl, runnerToken, capacity = 1, name = '', config, notify, log = console.log, wsResultMaxBytes = WS_RESULT_MAX_BYTES }) {
  const baseUrl = workerUrl.replace(/\/$/, '');
  const url = baseUrl.replace(/^http/, 'ws') + '/connect';
  let sock = null, runnerId = '', lastPong = 0, backoff = 1000, stopped = false, refusedNotified = false;
  const running = new Map(); // task id -> promise

  function send(msg) { if (sock && sock.readyState === 1) { sock.send(JSON.stringify(msg)); return true; } return false; }

  async function postResultHttp(id, attempt, res) {
    const r = await fetch(`${baseUrl}/tasks/${id}/result`, {
      method: 'POST',
      headers: { authorization: `Bearer ${runnerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ attempt, runnerId, ...res }),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status} posting result for task ${id}`);
  }

  async function deliverResult(id, attempt, res) {
    const payload = JSON.stringify({ type: 'result', id, attempt, ...res });
    const bytes = Buffer.byteLength(payload, 'utf8');
    if (bytes <= wsResultMaxBytes && sock && sock.readyState === 1) {
      try { sock.send(payload); return; } catch {}
    }
    if (runnerId) {
      try {
        await postResultHttp(id, attempt, res);
        log('task', id, `delivered result via HTTP (${bytes} B)`);
        return;
      } catch (e) {
        log('task', id, 'HTTP result delivery failed:', e.message);
      }
    }
    // Fall back to WS only if it fits; otherwise the Worker lease will retry if needed.
    if (bytes <= wsResultMaxBytes) send({ type: 'result', id, attempt, ...res });
  }

  async function work(m) {
    if (running.has(m.id)) return;
    const p = (async () => {
      let res;
      try { res = await runTask({ ...m.task, id: m.id }, { token: m.token, config: { ...config, via: 'self-hosted' }, log, attempt: `${m.id}.${m.attempt}` }); }
      catch (e) {
        res = { status: 'failed', reason: e.message };
        notify(`review of ${m.task.repo}#${m.task.pr} failed: ${e.message}`);
      }
      log('task', m.id, res.status, res.reason || res.reviewId || '');
      // If the socket is down, the Worker reassigns the task after reconnecting; the review core
      // then finds the head already reviewed and skips it.
      await deliverResult(m.id, m.attempt, res);
    })().finally(() => running.delete(m.id));
    running.set(m.id, p);
  }

  function connect() {
    if (stopped) return;
    const ws = new WebSocket(url);
    sock = ws;
    ws.onopen = () => { lastPong = Date.now(); ws.send(JSON.stringify({ type: 'hello', token: runnerToken, capacity, name, running: [...running.keys()] })); };
    ws.onmessage = e => {
      let m; try { m = JSON.parse(String(e.data)); } catch { return; }
      if (m.type === 'pong') { lastPong = Date.now(); return; }
      if (m.type === 'ready') { runnerId = String(m.runnerId || ''); lastPong = Date.now(); backoff = 1000; refusedNotified = false; log('connected', url, 'as', runnerId); return; }
      if (m.type === 'notify') { notify(String(m.text)); return; }
      if (m.type === 'task') { log('task', m.id, m.task.trigger, `${m.task.repo}#${m.task.pr}`); work(m); }
    };
    ws.onclose = e => {
      if (sock === ws) sock = null;
      log('socket closed', e.code, e.reason || '');
      if (e.code === 4001 && !refusedNotified) { refusedNotified = true; notify('the Worker refused RUNNER_TOKEN'); }
      if (stopped) return;
      setTimeout(connect, backoff); backoff = Math.min(backoff * 2, 60000);
    };
    ws.onerror = () => {}; // onclose follows
  }

  const beat = setInterval(() => {
    if (!sock || sock.readyState !== 1) return;
    if (Date.now() - lastPong > 75000) { log('socket silent, reconnecting'); try { sock.close(); } catch {} return; }
    sock.send('{"type":"ping"}');
  }, 30000);

  connect();
  return {
    async stop() { stopped = true; clearInterval(beat); try { sock?.close(1000, 'stopping'); } catch {} await Promise.allSettled(running.values()); },
    get connected() { return !!sock && sock.readyState === 1; },
  };
}
