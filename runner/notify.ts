import { spawn } from 'node:child_process';
import type { LogFn } from '../core/types.ts';

export type NotifyFn = (text: string) => void | Promise<void>;

// Problems worth a person's attention: logged, and sent to NOTIFY_WEBHOOK (POST {"text": ...}) and/or
// NOTIFY_COMMAND (run with the message as its last argument) when configured.
export function makeNotify(
  env: NodeJS.ProcessEnv | Record<string, string | undefined> = process.env,
  log: LogFn = console.log,
): NotifyFn {
  return async function notify(text: string): Promise<void> {
    log('NOTIFY', text);
    if (env.NOTIFY_WEBHOOK) {
      await fetch(env.NOTIFY_WEBHOOK, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ text }) })
        .catch(e => log('notify webhook failed', e instanceof Error ? e.message : String(e)));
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
