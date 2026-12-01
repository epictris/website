import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Document, NodeIO } from "@gltf-transform/core";
import { ALL_EXTENSIONS } from "@gltf-transform/extensions";
import { mergeDocuments, unpartition } from "@gltf-transform/functions";
import { MeshoptDecoder, MeshoptEncoder } from "meshoptimizer";
import { decorationHash, type DecorationRequest } from "../src/formation/decoration";
import type { ExportNodeMeta } from "../src/render3d/exportFiles";

export function mossBuildFingerprint(root: string): string {
  const hash = createHash("sha256");
  const add = (file: string) => { hash.update(relative(root, file)); hash.update(readFileSync(file)); };
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory() && e.name !== "__pycache__" && e.name !== "build") walk(join(dir, e.name));
      else if (/\.(py|cpp|h|hpp)$/.test(e.name)) add(join(dir, e.name));
    }
  };
  for (const dir of ["moss", "stampbrush", "native"]) walk(join(root, "tools/blender", dir));
  for (const file of ["tools/blender/scene_export.py", "tools/blender/decoration_prepare.py",
    "scripts/decoration-build.ts", "scripts/mossPatchBuild.ts", "scripts/blendExport.ts",
    "src/formation/mossPatches.ts"]) add(join(root, file));
  return hash.digest("hex");
}

type PatchMeta = { nodes: ExportNodeMeta[]; warnings: string[]; mossSource?: string };
export function currentMossBuild(dir: string, source: string): boolean {
  try {
    return existsSync(join(dir, "decoration.glb"))
      && (JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as PatchMeta).mossSource === source;
  } catch { return false; }
}

export async function combineMossPatches(files: string[], output: string): Promise<void> {
  await Promise.all([MeshoptDecoder.ready, MeshoptEncoder.ready]);
  const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
    .registerDependencies({ "meshopt.decoder": MeshoptDecoder, "meshopt.encoder": MeshoptEncoder });
  const doc = new Document();
  const scene = doc.createScene("Moss patches");
  doc.getRoot().setDefaultScene(scene);
  for (let i = 0; i < files.length; ++i) {
    const part = await io.read(files[i]);
    for (const node of part.getRoot().listNodes()) node.setName(`patch-${i + 1}.${node.getName()}`);
    const imported = mergeDocuments(doc, part);
    for (const source of part.getRoot().listScenes()) {
      const merged = imported.get(source)! as typeof scene;
      for (const node of merged.listChildren()) scene.addChild(node);
      merged.dispose();
    }
  }
  await doc.transform(unpartition());
  await io.write(output, doc);
}

/** Complete, independently cached GLBs. Changing one region leaves all other
 * regions' mesh, atlas and seed untouched. Two workers bound CPU/memory use. */
export async function buildMossPatches(root: string, store: string, request: DecorationRequest,
  parts: DecorationRequest[], source: string, force: boolean): Promise<void> {
  const hash = decorationHash(request), target = join(store, hash);
  const scratch = mkdtempSync(join(root, ".cache", "moss-patches-"));
  const started = performance.now();
  const jobs = parts.map((part, i) => ({ part, i, hash: decorationHash(part) }));
  const metas: PatchMeta[] = new Array(parts.length);
  let next = 0, built = 0, failed = false;
  const children = new Set<ReturnType<typeof spawn>>();
  const stop = () => { for (const child of children) child.kill("SIGTERM"); };
  const interrupted = () => { stop(); process.exit(143); };
  process.once("SIGTERM", interrupted); process.once("SIGINT", interrupted);
  try {
    await Promise.all(Array.from({ length: Math.min(2, parts.length) }, async () => {
      while (next < jobs.length && !failed) {
        const job = jobs[next++], dir = join(store, job.hash);
        const cached = !force && currentMossBuild(dir, source);
        console.log(`[decoration] patch ${job.i + 1}/${parts.length}: ${cached ? "reused" : "building"} (${job.part.stamps!.length} stamps)`);
        if (!cached) {
          ++built;
          const file = join(scratch, `${job.i}.json`);
          writeFileSync(file, JSON.stringify(job.part));
          await new Promise<void>((resolve, reject) => {
            const child = spawn(process.execPath, [join(root, "scripts/decoration-build.ts"), file, "--store", store, "--force"],
              { cwd: root, env: { ...process.env, OMP_NUM_THREADS: process.env.OMP_NUM_THREADS ?? "4" } });
            children.add(child);
            let log = "";
            child.stdout.on("data", c => { log += c; }); child.stderr.on("data", c => { log += c; });
            child.on("error", error => { failed = true; reject(error); });
            child.on("close", code => {
              children.delete(child);
              writeFileSync(join(scratch, `${job.i}.log`), log);
              if (code !== 0 || !currentMossBuild(dir, source)) {
                failed = true;
                reject(new Error(`Moss patch ${job.i + 1} failed; see ${relative(root, scratch)}/${job.i}.log\n${log.slice(-1500)}`));
              }
              else { console.log(`[decoration] patch ${job.i + 1}/${parts.length}: ready`); resolve(); }
            });
          });
        }
        metas[job.i] = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
      }
    }));
    await combineMossPatches(jobs.map(j => join(store, j.hash, "decoration.glb")), join(scratch, "decoration.glb"));
    const nodes = metas.flatMap((m, i) => m.nodes.map(n => ({ ...n, name: `patch-${i + 1}.${n.name}` })));
    const warnings = metas.flatMap((m, i) => m.warnings.map(w => `patch ${i + 1}: ${w}`));
    const seconds = (performance.now() - started) / 1000;
    writeFileSync(join(scratch, "meta.json"), JSON.stringify({ hash, request, landed: null, nodes, warnings,
      mossSource: source, patches: jobs.map(j => j.hash), times: { patches: seconds }, builtAt: new Date().toISOString() }, null, 2) + "\n");
    mkdirSync(store, { recursive: true });
    // Both files exist before the old aggregate is replaced. Child assets
    // remain in the store even if another child fails, for the next retry.
    const staging = join(store, `.${hash}.${process.pid}`);
    rmSync(staging, { recursive: true, force: true });
    renameSync(scratch, staging);
    rmSync(target, { recursive: true, force: true }); renameSync(staging, target);
    console.log(`[decoration] ${built} patches built, ${parts.length - built} reused; ${seconds.toFixed(1)}s total`);
    for (const w of warnings) console.log(`[decoration] WARNING ${w}`);
    console.log(`DECORATION_BUILT ${JSON.stringify({ hash, landed: null })}`);
  } catch (e) { failed = true; stop(); throw e; }
  finally { process.removeListener("SIGTERM", interrupted); process.removeListener("SIGINT", interrupted); }
}
