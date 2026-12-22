// Static Vercel preview: web/ goes to the CDN, and the read-only API answers (catalog, flags, GPU state, history,
// workflow downloads) are snapshotted from the local server at build time. Generation itself needs a GPU backend
// (COMFY_BASE_URL), which this preview does not have.
import { spawn } from "node:child_process";
import { cp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(root, ".vercel", "output");
const staticDir = join(out, "static");
const tmpOut = join(root, ".vercel", "tmp-out");
const port = 42917;
const base = `http://127.0.0.1:${port}`;

await rm(out, { recursive: true, force: true });
await rm(tmpOut, { recursive: true, force: true });
await mkdir(staticDir, { recursive: true });
await cp(join(root, "web"), staticDir, { recursive: true });

const server = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts"], {
  cwd: root,
  env: { ...process.env, PORT: String(port), TOKENXYZ_CREATOR_HOST: "127.0.0.1", TOKENXYZ_CREATOR_OUT: tmpOut },
  stdio: ["ignore", "pipe", "pipe"],
});
let serverErr = "";
server.stderr.on("data", (c) => { serverErr += c; });

const ready = new Promise((resolveReady, rejectReady) => {
  const timer = setTimeout(() => rejectReady(new Error(`local server did not start: ${serverErr}`)), 30_000);
  server.stdout.on("data", (c) => {
    if (c.toString().includes(" on http://")) { clearTimeout(timer); resolveReady(); }
  });
  server.on("exit", (code) => {
    clearTimeout(timer);
    rejectReady(new Error(`local server exited ${code}: ${serverErr}`));
  });
});

async function snapshot(path, file) {
  const r = await fetch(`${base}${path}`);
  if (!r.ok) throw new Error(`${path} answered ${r.status}`);
  await mkdir(join(staticDir, "api"), { recursive: true });
  await writeFile(join(staticDir, "api", file), await r.text());
}

try {
  await ready;
  await Promise.all([
    snapshot("/api/apps", "apps.json"),
    snapshot("/api/flags", "flags.json"),
    snapshot("/api/gpu", "gpu.json"),
    snapshot("/api/history", "history.json"),
  ]);
  await mkdir(join(staticDir, "api", "workflows"), { recursive: true });
  for (const entry of await readdir(join(root, "apps"), { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const src = join(root, "apps", entry.name, "workflow.api.json");
    if (existsSync(src)) await cp(src, join(staticDir, "api", "workflows", `${entry.name}.json`));
  }
  await writeFile(join(staticDir, "api", "preview-readonly.json"), JSON.stringify({
    error: "This Vercel preview is read-only: generation needs a GPU backend. Run the server with COMFY_BASE_URL on a machine with a GPU (or deploy the backend) to generate.",
  }));
  await writeFile(join(staticDir, "api", "preview-flags.json"), JSON.stringify({
    error: "Lab marks are read-only in this static preview.",
  }));
  await writeFile(join(staticDir, "api", "preview-notfound.json"), JSON.stringify({
    error: "Not available in this static preview (the full API runs with the local server).",
  }));
} finally {
  server.kill();
  await rm(tmpOut, { recursive: true, force: true }).catch(() => {});
}

const GET = ["GET", "HEAD"];
const CACHE_DAY = "public, max-age=86400, stale-while-revalidate=604800";
const CACHE_HOUR = "public, max-age=3600, stale-while-revalidate=86400";
await writeFile(join(out, "config.json"), JSON.stringify({
  version: 3,
  routes: [
    { src: "^/examples/.*", headers: { "cache-control": CACHE_DAY }, continue: true },
    { src: "^/fonts/.*", headers: { "cache-control": CACHE_DAY }, continue: true },
    { src: "^/(js/.*|app\\.css)$", headers: { "cache-control": CACHE_HOUR }, continue: true },
    { src: "^/api/apps$", methods: GET, dest: "/api/apps.json" },
    { src: "^/api/flags$", methods: GET, dest: "/api/flags.json" },
    { src: "^/api/gpu$", methods: GET, dest: "/api/gpu.json" },
    { src: "^/api/history$", methods: GET, dest: "/api/history.json" },
    { src: "^/api/apps/([^/]+)/workflow$", methods: GET, dest: "/api/workflows/$1.json" },
    { src: "^/api/apps/[^/]+/run$", methods: ["POST"], dest: "/api/preview-readonly.json", status: 503 },
    { src: "^/api/flags$", methods: ["POST"], dest: "/api/preview-flags.json", status: 403 },
    { src: "^/api/.*", methods: ["POST", "PUT", "PATCH", "DELETE"], dest: "/api/preview-readonly.json", status: 403 },
    { src: "^/api/.*", dest: "/api/preview-notfound.json", status: 404 },
    { handle: "filesystem" },
    { src: "^/.*$", dest: "/index.html", status: 404 },
  ],
}, null, 2));

console.log(`built ${staticDir}`);
