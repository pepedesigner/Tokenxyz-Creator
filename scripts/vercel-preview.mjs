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
} finally {
  server.kill();
  await rm(tmpOut, { recursive: true, force: true }).catch(() => {});
}

await writeFile(join(out, "config.json"), JSON.stringify({
  version: 3,
  routes: [
    { src: "^/api/apps$", dest: "/api/apps.json" },
    { src: "^/api/flags$", dest: "/api/flags.json" },
    { src: "^/api/gpu$", dest: "/api/gpu.json" },
    { src: "^/api/history$", dest: "/api/history.json" },
    { src: "^/api/apps/([^/]+)/workflow$", dest: "/api/workflows/$1.json" },
    { handle: "filesystem" },
  ],
}, null, 2));

console.log(`built ${staticDir}`);
