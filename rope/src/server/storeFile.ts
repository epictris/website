// Serving a file of the dev server's own stores (the formation store under
// `/generated`, the models under `/models`) so a reload asks before it
// downloads: `no-cache` with a validator, rather than `no-store`.
//
// `no-store` (until 2026-11-30) was there because those files can change
// under one address - a bake adds tiers and rewrites `meta.json` under its
// hash, a Generate of a rock built by an older generator rewrites its
// `geometry.glb`, `just model` re-exports a model. But it also meant every
// reload of the editor downloaded all of it again: ~130 MB on `ball`, a few
// seconds of every restart. `no-cache` keeps the first property (the browser
// asks every time, so a changed file is never served stale) and drops the
// second (an unchanged one is answered 304, nothing sent).
//
// The validator is the file's size and modification time, as vite's own
// static server makes it: a rewrite changes the time, whatever the content.

import { createReadStream, type Stats } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";

export function serveStoreFile(req: IncomingMessage, res: ServerResponse, path: string, info: Stats, type: string): void {
  const etag = `W/"${info.size.toString(16)}-${Math.floor(info.mtimeMs).toString(16)}"`;
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("ETag", etag);
  res.setHeader("Last-Modified", info.mtime.toUTCString());
  const asked = req.headers["if-none-match"];
  if (asked && asked.split(",").some((t) => t.trim() === etag)) {
    res.statusCode = 304;
    res.end();
    return;
  }
  res.setHeader("Content-Type", type);
  res.setHeader("Content-Length", info.size);
  if (req.method === "HEAD") res.end();
  else createReadStream(path).on("error", () => res.destroy()).pipe(res);
}
