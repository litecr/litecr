// Self-hosted provider: a long-running process that holds a WebSocket to the Worker and reviews the
// tasks it is handed, up to RUNNER_CAPACITY at a time. Needs outbound HTTPS only.
import { runTask } from '../core/review.js';

export function startSelfHosted({ workerUrl, runnerToken, capacity = 1, name = '', config, notify, log = console.log }) {
  const url = workerUrl.replace(/^http/, 'ws').replace(/\/$/, '') + '/connect';
  let sock = null, lastPong = 0, backoff = 1000, stopped = false, refusedNotified = false;
  const running = new Map(); // task id -> promise

  function send(msg) { if (sock && sock.readyState === 1) { sock.send(JSON.stringify(msg)); return true; } return false; }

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
      send({ type: 'result', id: m.id, attempt: m.attempt, ...res });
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
      if (m.type === 'ready') { lastPong = Date.now(); backoff = 1000; refusedNotified = false; log('connected', url, 'as', m.runnerId); return; }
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
