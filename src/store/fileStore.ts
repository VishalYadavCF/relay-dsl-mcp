import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Workflow, WorkflowDsl, emptyDsl } from "../dsl/types.js";
import { StoreError, WorkflowStore, withPrefix } from "./store.js";

export class FileStore implements WorkflowStore {
  constructor(readonly dir: string) {}

  private path(id: string) {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new StoreError(`Invalid workflow id '${id}'`);
    return join(this.dir, `${id}.json`);
  }

  async get(id: string): Promise<Workflow> {
    try {
      return JSON.parse(await readFile(this.path(id), "utf8"));
    } catch (e: any) {
      if (e?.code === "ENOENT") throw new StoreError(`Workflow '${id}' not found`);
      throw e;
    }
  }

  async save(wf: Workflow) {
    await mkdir(this.dir, { recursive: true });
    await writeFile(this.path(wf.id), JSON.stringify(wf, null, 2));
    return { ok: true };
  }

  async saveRaw(id: string, dsl: WorkflowDsl) {
    const wf = await this.get(id);
    await this.save({ ...wf, dsl });
    return { ok: true };
  }

  async create(name: string, description = "", dsl?: WorkflowDsl): Promise<Workflow> {
    const displayName = withPrefix(name);
    const base = dsl ?? emptyDsl(displayName, description);
    const wf: Workflow = { id: `wf_${randomUUID().slice(0, 8)}`, displayName, description, dsl: { ...base, metadata: { ...(base.metadata ?? {}), displayName, description } } };
    await this.save(wf);
    return wf;
  }

  async delete(id: string) {
    await rm(this.path(id), { force: true });
  }
}
