import { findChromium, grab } from "../../src/tools/shotRunner";
import { mkdir } from "node:fs/promises";

const here = import.meta.dir;
const bundle = await Bun.build({ entrypoints: [here + "/scene.ts"], target: "browser", format: "esm" });
if (!bundle.success) throw new Error(bundle.logs.join("\n"));
const js = await bundle.outputs[0].text();
const realBundle = await Bun.build({ entrypoints: [here + "/real.ts"], target: "browser", format: "esm" });
if (!realBundle.success) throw new Error(realBundle.logs.join("\n"));
const realJs = await realBundle.outputs[0].text();
const server = Bun.serve({
  hostname: "127.0.0.1", port: Number(process.env.MOSS_PORT ?? 4399),
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/scene.js") return new Response(js, { headers: { "content-type": "text/javascript" } });
    if (path === "/") return new Response(Bun.file(here + "/index.html"));
    if (path === "/real") return new Response(Bun.file(here + "/real.html"));
    if (path === "/real.js") return new Response(realJs, { headers: { "content-type": "text/javascript" } });
    if (["/fold-before.glb", "/fold-after.glb", "/fold-report.json", "/jagged-before.glb", "/jagged-after.glb", "/contour-before.glb", "/contour-after.glb"].includes(path)) return new Response(Bun.file(here + "/out/real" + path));
    if (["/edge-before.glb", "/edge-after.glb", "/edge-report.json"].includes(path)) return new Response(Bun.file(here + "/out/real" + path));
    if (["/before.glb", "/after.glb", "/blended.glb", "/benchmark.json", "/reference-normal.png", "/reference-normal-2.png", "/moss-normal-clean.png"].includes(path)) return new Response(Bun.file(here + "/out/real" + path));
    return new Response("Not found", { status: 404 });
  },
});
console.log(`Moss prototype: http://127.0.0.1:${server.port}`);
if (process.argv.includes("--shot") || process.argv.includes("--real-shot")) {
  const real = process.argv.includes("--real-shot");
  const chromium = findChromium();
  if (!chromium) throw new Error("Chromium is required for a screenshot");
  await mkdir(here + "/out", { recursive: true });
  try {
    const contour = process.argv.includes("--contour");
    const folds = process.argv.includes("--folds");
    const edge = folds || contour || process.argv.includes("--edge");
    const repair = process.argv.includes("--repair");
    const referenceNumber = edge || process.argv.includes("--reference2") ? 2 : 1;
    const reference = process.argv.includes("--reference") || referenceNumber === 2;
    const detail = reference || process.argv.includes("--detail");
    for (const view of folds ? ["pinch", "split", "edge"] : contour ? ["edge", "surface"] : edge ? ["surface", "rim"] : detail ? ["close", "surface"] : ["hero", "close"]) {
      const blend = process.argv.includes("--blend");
      const result = await grab(chromium, { url: `http://127.0.0.1:${server.port}/${real ? "real" : ""}?view=${view}${folds ? "&folds=1" : contour ? "&contour=1" : repair ? "&repair=1" : ""}${edge ? "&edge=1" : reference ? `&reference=${referenceNumber}` : detail ? "&detail=1" : blend ? "&blend=1" : ""}${view === "hero" ? "&check=1" : ""}`, out: `${here}/out/${folds ? "fold-" : contour ? "contour-" : repair ? "repair-" : edge ? "edge-" : reference ? `reference${referenceNumber === 2 ? "2" : ""}-` : detail ? "detail-" : blend ? "blend-" : real ? "real-" : ""}${view}.png`, gpu: true, width: 1600, height: 1000, timeoutMs: 45000 });
      for (const log of result.log) console.log(log.level, log.text);
      if (result.log.some(log => log.level === "error" || /THREE.*Error|VALIDATE_STATUS.*false/.test(log.text))) throw new Error("Prototype reported a browser or shader error");
    }
  } finally { server.stop(true); }
}
