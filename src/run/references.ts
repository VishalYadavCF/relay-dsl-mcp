// Fills ${...} references in a step's config from sample data before the step is run on its own, the way the
// Relay builder's "Test step" does (commonwebapp workflow-builder resolveInputVariables). Unlike the builder, a
// reference with no sample data is reported instead of being sent through literally.

export interface ReferenceSources {
  /** Sample output of earlier steps by node id: a trigger's event payload, or the `output` run_node returned. */
  outputs?: Record<string, unknown>;
  /** Workflow variables, read as ${workflow.variables.<name>}. */
  variables?: Record<string, unknown>;
}

const TOKEN = /\$\{([^}]+)\}/g;
const WHOLE = /^\$\{([^}]+)\}$/;

function lookup(expr: string, src: ReferenceSources): unknown {
  const [head, source, ...path] = expr.trim().replace(/\[(\d+)\]/g, ".$1").split(".");
  let base: unknown;
  if (head === "workflow" && source === "variables") base = src.variables;
  else if (source === "output" && head && src.outputs && Object.hasOwn(src.outputs, head)) base = src.outputs[head];
  else return undefined;
  return path.reduce<unknown>((cur, key) => (cur !== null && typeof cur === "object" && Object.hasOwn(cur, key) ? (cur as Record<string, unknown>)[key] : undefined), base);
}

/** Resolves every reference in `value` (strings, arrays and objects, recursively); `unresolved` lists what had no data. */
export function resolveReferences(value: unknown, src: ReferenceSources): { value: unknown; unresolved: string[] } {
  const unresolved = new Set<string>();

  const resolveString = (s: string): unknown => {
    const whole = s.match(WHOLE);
    if (whole) {
      // A field that is exactly one reference takes the referenced value as is (object, number, ...).
      const r = lookup(whole[1]!, src);
      if (r === undefined) unresolved.add(whole[0]);
      return r === undefined ? s : r;
    }
    if (!s.includes("${")) return s;
    const jsonTemplate = /^\s*[[{]/.test(s);
    let missing = false;
    const out = s.replace(TOKEN, (orig, expr: string, offset: number) => {
      const r = lookup(expr, src);
      if (r === undefined) {
        unresolved.add(orig);
        missing = true;
        return orig;
      }
      if (!jsonTemplate) return typeof r === "string" ? r : r !== null && typeof r === "object" ? JSON.stringify(r) : String(r);
      // In a JSON template: escaped text inside a JSON string, a JSON value outside one.
      const insideString = (s.slice(0, offset).match(/(?<!\\)"/g) ?? []).length % 2 === 1;
      return insideString ? JSON.stringify(typeof r === "string" ? r : JSON.stringify(r)).slice(1, -1) : JSON.stringify(r);
    });
    if (jsonTemplate && !missing) {
      try {
        return JSON.parse(out);
      } catch {
        /* not valid JSON after filling: send the text */
      }
    }
    return out;
  };

  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return resolveString(v);
    if (Array.isArray(v)) return v.map(walk);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
    return v;
  };

  return { value: walk(value), unresolved: [...unresolved] };
}
