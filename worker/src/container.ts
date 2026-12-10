// Cloudflare Containers Durable Object (`ReviewContainer`) for full-repo code review.
// Runs the standard LiteCR HTTP runner image (`Dockerfile`, port 8080) inside a Cloudflare
// Container with git + ripgrep + full toolchain, sleeping automatically when idle.
// Only bound when deployed with `wrangler.containers.jsonc` (Workers Paid); Free Plan
// deploys using `wrangler.jsonc` simply omit the `REVIEWER_CONTAINER` binding.
import { DurableObject } from 'cloudflare:workers';
import type { WorkerEnv } from './hub.ts';
import { handleContainerFetch, type ContainerLike } from './container-logic.ts';

export class ReviewContainer extends DurableObject<WorkerEnv> {
  declare env: WorkerEnv;

  override async fetch(req: Request): Promise<Response> {
    return handleContainerFetch(
      this.ctx.container as unknown as ContainerLike | undefined,
      this.env,
      req,
    );
  }
}
