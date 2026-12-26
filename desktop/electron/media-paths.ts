/** Path containment helper with no Electron dependency (unit-testable). */
import * as path from "node:path";

export function isInside(child: string, parent: string): boolean {
  const resolvedChild = path.resolve(child);
  const resolvedParent = path.resolve(parent);
  const rel = path.relative(resolvedParent, resolvedChild);
  return rel === "" || (rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel));
}
