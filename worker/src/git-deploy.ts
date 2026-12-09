// Synthetic Dumb HTTP Git repository served directly by the Cloudflare Worker so
// Google Cloud Run's "Deploy to Cloud Run" button (deploy.cloud.run/?git_repo=...)
// can clone a minimal prebuilt-image bundle and auto-pair back to /admin without
// prompting the user for WORKER_URL or RUNNER_TOKEN.
//
// Uses only standard Web APIs (crypto.subtle SHA-1 + CompressionStream('deflate'))
// so it runs identically in Cloudflare Workers and Node.js tests with zero deps.

export const CLOUD_RUN_DOCKERFILE = 'FROM ghcr.io/litecr/litecr:latest\n';

export const CLOUD_RUN_PAIR_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail

# Allow long-running reviews (up to 60 min; Cloud Run defaults to 300s).
gcloud run services update "$K_SERVICE" \\
  --platform=managed \\
  --project="$GOOGLE_CLOUD_PROJECT" \\
  --region="$GOOGLE_CLOUD_REGION" \\
  --timeout=3600 \\
  --quiet

SERVICE_URL="\${SERVICE_URL:-}"
if [[ -z "$SERVICE_URL" ]]; then
  SERVICE_URL="$(gcloud run services describe "$K_SERVICE" \\
    --platform=managed \\
    --project="$GOOGLE_CLOUD_PROJECT" \\
    --region="$GOOGLE_CLOUD_REGION" \\
    --format="value(status.url)")"
fi
SERVICE_URL="\${SERVICE_URL%/}"

ORIGIN_URL="$(git config --get remote.origin.url 2>/dev/null || true)"
PAIR_REGEX='^(https://[^/]+)/deploy/cloudrun/(p-[0-9a-f]{32})\\.git/?$'

print_manual_fallback() {
  echo ""
  echo "========================================================================"
  echo "  LiteCR Cloud Run Runner is deployed!"
  echo "  Copy & paste this line into LiteCR /admin -> Cloud Run:"
  echo ""
  echo "  \${SERVICE_URL}#\${RUNNER_TOKEN}"
  echo "========================================================================"
  echo ""
}

if [[ "$ORIGIN_URL" =~ $PAIR_REGEX ]]; then
  WORKER_ORIGIN="\${BASH_REMATCH[1]}"
  PAIR_ID="\${BASH_REMATCH[2]}"
  CALLBACK_URL="\${WORKER_ORIGIN}/deploy/cloudrun/\${PAIR_ID}/complete"

  echo "Connecting Cloud Run runner to \${WORKER_ORIGIN}..."
  if command -v python3 >/dev/null 2>&1; then
    PAYLOAD="$(SERVICE_URL="$SERVICE_URL" RUNNER_TOKEN="$RUNNER_TOKEN" python3 -c 'import json, os; print(json.dumps({"serviceUrl": os.environ["SERVICE_URL"], "runnerToken": os.environ["RUNNER_TOKEN"]}))')"
  else
    ESC_URL="\${SERVICE_URL//\\\\/\\\\\\\\}"
    ESC_URL="\${ESC_URL//\\"/\\\\\\"}"
    ESC_TOK="\${RUNNER_TOKEN//\\\\/\\\\\\\\}"
    ESC_TOK="\${ESC_TOK//\\"/\\\\\\"}"
    PAYLOAD="{\\"serviceUrl\\":\\"\${ESC_URL}\\",\\"runnerToken\\":\\"\${ESC_TOK}\\"}"
  fi

  HTTP_CODE="$(printf '%s' "$PAYLOAD" | curl -sS -o /tmp/litecr-pair-resp.txt -w '%{http_code}' \\
    --max-time 30 \\
    -X POST \\
    -H 'Content-Type: application/json' \\
    --data-binary @- \\
    "$CALLBACK_URL" || true)"

  if [[ "$HTTP_CODE" == "200" ]]; then
    rm -f /tmp/litecr-pair-resp.txt
    echo ""
    echo "========================================================================"
    echo "  LiteCR Cloud Run Runner is deployed & connected!"
    echo "  Service URL: \${SERVICE_URL}"
    echo "  Return to your LiteCR /admin tab — it is ready to save."
    echo "========================================================================"
    echo ""
    exit 0
  fi

  echo "Auto-pairing returned HTTP \${HTTP_CODE:-error}: $(cat /tmp/litecr-pair-resp.txt 2>/dev/null || true)"
  rm -f /tmp/litecr-pair-resp.txt
  print_manual_fallback
  exit 0
fi

print_manual_fallback
`;

export const CLOUD_RUN_APP_JSON = {
  name: 'litecr-runner',
  description: 'LiteCR HTTP Serverless Runner for full-repo AI pull request reviews on Google Cloud Run',
  env: {
    RUNNER_TOKEN: {
      description: 'Auto-generated runner secret used to authenticate dispatches from your LiteCR Worker.',
      generator: 'secret',
      required: true,
    },
  },
  options: {
    'allow-unauthenticated': true,
    memory: '1Gi',
    cpu: '1',
    concurrency: 2,
    'max-instances': 5,
  },
  hooks: {
    postcreate: {
      commands: ['bash pair.sh'],
    },
  },
} as const;

interface SyntheticGitRepo {
  commitSha: string;
  objects: Map<string, Uint8Array>;
}

const enc = new TextEncoder();

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.length;
  }
  return out;
}

function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i]!.toString(16).padStart(2, '0');
  return out;
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

async function zlibDeflate(data: Uint8Array): Promise<Uint8Array> {
  const cs = new CompressionStream('deflate');
  const writer = cs.writable.getWriter();
  const copy = new Uint8Array(new ArrayBuffer(data.byteLength));
  copy.set(data);
  const writeDone = writer.write(copy).then(() => writer.close());
  const chunks: Uint8Array[] = [];
  const reader = cs.readable.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  await writeDone;
  return concatBytes(...chunks);
}

async function createGitObject(type: 'blob' | 'tree' | 'commit', body: Uint8Array): Promise<{ sha: string; packed: Uint8Array }> {
  const header = enc.encode(`${type} ${body.byteLength}\0`);
  const raw = concatBytes(header, body);
  const rawBuf = new Uint8Array(new ArrayBuffer(raw.byteLength));
  rawBuf.set(raw);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-1', rawBuf));
  const sha = toHex(hash);
  const packed = await zlibDeflate(raw);
  return { sha, packed };
}

let cachedRepoPromise: Promise<SyntheticGitRepo> | null = null;

export function getCloudRunGitRepo(): Promise<SyntheticGitRepo> {
  if (!cachedRepoPromise) {
    cachedRepoPromise = buildCloudRunGitRepo().catch(err => {
      cachedRepoPromise = null;
      throw err;
    });
  }
  return cachedRepoPromise;
}

async function buildCloudRunGitRepo(): Promise<SyntheticGitRepo> {
  const objects = new Map<string, Uint8Array>();

  const files: Array<{ mode: '100644' | '100755'; name: string; content: string }> = [
    { mode: '100644', name: 'Dockerfile', content: CLOUD_RUN_DOCKERFILE },
    { mode: '100644', name: 'app.json', content: `${JSON.stringify(CLOUD_RUN_APP_JSON, null, 2)}\n` },
    { mode: '100755', name: 'pair.sh', content: CLOUD_RUN_PAIR_SCRIPT },
  ];
  // Git tree entries must be sorted by raw UTF-8 byte order (ASCII lexicographical).
  files.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  const treeChunks: Uint8Array[] = [];
  for (const f of files) {
    const blob = await createGitObject('blob', enc.encode(f.content));
    objects.set(blob.sha, blob.packed);
    treeChunks.push(enc.encode(`${f.mode} ${f.name}\0`), hexToBytes(blob.sha));
  }

  const tree = await createGitObject('tree', concatBytes(...treeChunks));
  objects.set(tree.sha, tree.packed);

  const commitText =
    `tree ${tree.sha}\n` +
    `author LiteCR <noreply@litecr.dev> 1700000000 +0000\n` +
    `committer LiteCR <noreply@litecr.dev> 1700000000 +0000\n\n` +
    `Deploy LiteCR Cloud Run runner\n`;
  const commit = await createGitObject('commit', enc.encode(commitText));
  objects.set(commit.sha, commit.packed);

  return { commitSha: commit.sha, objects };
}

export async function serveCloudRunGitRepo(subpath: string): Promise<Response> {
  const repo = await getCloudRunGitRepo();
  const baseHeaders = { 'Cache-Control': 'no-store' };

  if (subpath === '/info/refs') {
    return new Response(`${repo.commitSha}\trefs/heads/main\n`, {
      status: 200,
      headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  if (subpath === '/HEAD') {
    return new Response('ref: refs/heads/main\n', {
      status: 200,
      headers: { ...baseHeaders, 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

  const objMatch = /^\/objects\/([0-9a-f]{2})\/([0-9a-f]{38})$/.exec(subpath);
  if (objMatch) {
    const sha = `${objMatch[1]}${objMatch[2]}`;
    const packed = repo.objects.get(sha);
    if (packed) {
      const body = new Uint8Array(new ArrayBuffer(packed.byteLength));
      body.set(packed);
      return new Response(body, {
        status: 200,
        headers: { ...baseHeaders, 'Content-Type': 'application/x-git-loose-object' },
      });
    }
  }

  return new Response('not found', { status: 404, headers: baseHeaders });
}
