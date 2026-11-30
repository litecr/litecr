import { spawn } from 'node:child_process';

// Problems worth a person's attention: logged, and sent to NOTIFY_WEBHOOK (POST {"text": ...}) and/or
// NOTIFY_COMMAND (run with the message as its last argument) when configured.
export function makeNotify(env = process.env, log = console.log) {
  return async function notify(text) {
    log('NOTIFY', text);
    if (env.NOTIFY_WEBHOOK) {
      await fetch(env.NOTIFY_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
        .catch(e => log('notify webhook failed', e.message));
    }
    if (env.NOTIFY_COMMAND) {
      // On Windows the command may be a .cmd shim, which needs a shell: strip what the shell would act on.
      const win = process.platform === 'win32';
      const safe = String(text).replace(win ? /[\r\n"%^&|<>]+/g : /[\r\n]+/g, ' ').slice(0, 400);
      const p = spawn(env.NOTIFY_COMMAND, [win ? `"${safe}"` : safe], { stdio: 'ignore', shell: win });
      p.on('error', e => log('notify command failed', e.message));
    }
  };
}
