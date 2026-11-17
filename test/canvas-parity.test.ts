import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fixtureCatalog } from "./fixtures/snapshotCatalog.js";
import { DslNode, emptyDsl } from "../src/dsl/types.js";
import { applyOperations } from "../src/engine.js";
import { validate } from "../src/validate/validate.js";

// Workflow 28001 was built by hand in the Relay canvas on gamma (2026-09-27).
const canvas = JSON.parse(readFileSync(new URL("./fixtures/canvas/manual-28001.json", import.meta.url), "utf8"));
const catalog = fixtureCatalog();

const shape = (n: DslNode) => ({
  type: n.type,
  data: { id: n.data.id, name: String(n.data.name).replace(/ \d+$/, ""), displayName: n.data.displayName, description: n.data.description, type: n.data.type, icon: n.data.icon, label: n.data.label },
  metaKeys: Object.keys(n.data.parameters?._meta ?? {}).sort(),
  eiKeys: Object.keys(n.executionInfo ?? {}).filter((k) => k !== "config").sort(),
  owner: n._ownerRouterId ?? n._ownerLoopId ?? null,
  stamps: [n.parentRouterId ?? null, n.parentBranchId ?? null, n.parentBranchNodeType ?? null],
});

describe("canvas parity (workflow 28001)", () => {
  it("the canvas-built DSL validates with zero errors", () => {
    expect(validate(canvas, catalog).errors).toEqual([]);
  });

  it("rebuilding the same workflow with operations yields canvas-identical nodes", () => {
    const r = applyOperations(
      emptyDsl("parity"),
      [
        { op: "set_trigger", nodeType: "event_refund_status_001" },
        { op: "add_router", anchor: { after: "node_1" }, as: "r", branches: [{ name: "High", conditions: { match: "all", rules: [{ field: "${node_1.output.data.refund.refund_amount}", operator: "greater_than", value: "5000" }] } }, { name: "Otherwise", isDefault: true }] },
        { op: "insert_node", nodeType: "gmail.send_email", anchor: { inBlock: { blockId: "$r", branchId: "branch-1" } }, config: { receiver: "someemail@gmail.com", subject: "Test", body_type: "plain_text", body: "some body", draft: false, sender_name: "test", from: "test@gmail.com", connectionId: "335" } },
        { op: "add_loop", anchor: { after: "$r.merge" }, items: "${node_1.output.data.refund.refund_splits}", as: "l" },
        { op: "insert_node", nodeType: "wait-node", anchor: { inBlock: { blockId: "$l" } } },
      ],
      catalog,
    );
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    const byKind = (nodes: DslNode[]) => Object.fromEntries(nodes.map((n) => [`${n.type}:${n.data.id}`, shape(n)]));
    const ours = byKind(r.dsl.nodes);
    const theirs = byKind(canvas.nodes);
    // Same node kinds; node ids differ only because the canvas skipped node_5.
    expect(Object.keys(ours).sort()).toEqual(Object.keys(theirs).sort());
    const idMap: Record<string, string> = { node_5: "node_6", node_6: "node_7", node_7: "node_8" };
    for (const k of Object.keys(theirs)) {
      const o = { ...ours[k], owner: ours[k].owner && (idMap[ours[k].owner!] ?? ours[k].owner), stamps: ours[k].stamps.map((s) => (s && idMap[s]) ?? s) };
      expect(o, k).toEqual(theirs[k]);
    }
    const gmail = r.dsl.nodes.find((n) => n.data.id === "gmail-send_email")!;
    const canvasGmail = canvas.nodes.find((n: DslNode) => n.data.id === "gmail-send_email");
    expect(gmail.executionInfo).toEqual(canvasGmail.executionInfo);
    expect(gmail.data.parameters).toEqual(canvasGmail.data.parameters);
    const loop = r.dsl.nodes.find((n) => n.type === "loop")!;
    const body = r.dsl.nodes.find((n) => n.type === "action.wait")!;
    expect(body.position.x - loop.position.x).toBe(150);
  });
});

describe("entry node must be nodes[0] (canvas IconNode treats index 0 as start)", () => {
  it("set_trigger puts the trigger first and the validator rejects any other order", () => {
    const r = applyOperations(emptyDsl("t"), [{ op: "set_trigger", nodeType: "event_payment_success_001" }, { op: "insert_node", nodeType: "wait-node", anchor: { before: "end" } }], catalog);
    if (!r.ok) throw new Error(JSON.stringify(r.errors));
    expect(r.dsl.nodes[0].type).toBe("trigger");
    const endFirst = { ...r.dsl, nodes: [r.dsl.nodes.find((n) => n.id === "end")!, ...r.dsl.nodes.filter((n) => n.id !== "end")] };
    expect(validate(endFirst, catalog).errors.map((e) => e.code)).toContain("ENTRY_NOT_FIRST");
  });
});
