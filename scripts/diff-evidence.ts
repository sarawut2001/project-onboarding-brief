import type { Evidence, EvidenceDiff } from "./schema.js";

function diffSets(previous: readonly string[], current: readonly string[]) {
  const prevSet = new Set(previous);
  const currSet = new Set(current);
  return {
    added: current.filter((item) => !prevSet.has(item)).sort(),
    removed: previous.filter((item) => !currSet.has(item)).sort(),
  };
}

function multisetDiff<T>(
  previous: readonly T[],
  current: readonly T[],
  keyOf: (item: T) => string,
): { added: T[]; removed: T[] } {
  const prevCounts = new Map<string, number>();
  for (const item of previous) {
    const key = keyOf(item);
    prevCounts.set(key, (prevCounts.get(key) ?? 0) + 1);
  }
  const currCounts = new Map<string, number>();
  for (const item of current) {
    const key = keyOf(item);
    currCounts.set(key, (currCounts.get(key) ?? 0) + 1);
  }

  const remainingPrev = new Map(currCounts);
  const removed: T[] = [];
  for (const item of previous) {
    const key = keyOf(item);
    const left = remainingPrev.get(key) ?? 0;
    if (left > 0) remainingPrev.set(key, left - 1);
    else removed.push(item);
  }

  const remainingCurr = new Map(prevCounts);
  const added: T[] = [];
  for (const item of current) {
    const key = keyOf(item);
    const left = remainingCurr.get(key) ?? 0;
    if (left > 0) remainingCurr.set(key, left - 1);
    else added.push(item);
  }

  return { added, removed };
}

/** Compare two evidence inventories to report structural changes in packages, routes, and declarations. */
export function diffEvidence(oldEvidence: Evidence, newEvidence: Evidence): EvidenceDiff {
  const comparablePackages = oldEvidence.packages !== undefined && newEvidence.packages !== undefined;
  const comparableBoundaries = oldEvidence.httpBoundaries !== undefined && newEvidence.httpBoundaries !== undefined;

  const addedPackages: EvidenceDiff["addedPackages"] = [];
  const removedPackages: EvidenceDiff["removedPackages"] = [];
  const changedPackages: EvidenceDiff["changedPackages"] = [];

  if (comparablePackages) {
    const oldMap = new Map(oldEvidence.packages!.map((pkg) => [pkg.path, pkg]));
    const newMap = new Map(newEvidence.packages!.map((pkg) => [pkg.path, pkg]));
    for (const [pkgPath, currPkg] of newMap) {
      const oldPkg = oldMap.get(pkgPath);
      if (!oldPkg) {
        addedPackages.push(pkgPath);
        continue;
      }
      const scriptDiff = diffSets(oldPkg.scriptNames, currPkg.scriptNames);
      const changedScripts: Array<{ name: string; before: string; after: string }> = [];
      if (oldPkg.scripts && currPkg.scripts) {
        for (const name of Object.keys(currPkg.scripts).sort()) {
          if (!Object.hasOwn(oldPkg.scripts, name)) continue;
          const before = oldPkg.scripts[name];
          const after = currPkg.scripts[name];
          if (before !== after) changedScripts.push({ name, before, after });
        }
      }
      const fwDiff = diffSets(oldPkg.frameworks, currPkg.frameworks);
      const managersChanged = oldPkg.detectedManagers.join(",") !== currPkg.detectedManagers.join(",");
      if (scriptDiff.added.length || scriptDiff.removed.length || changedScripts.length ||
          fwDiff.added.length || fwDiff.removed.length || managersChanged) {
        changedPackages.push({
          path: pkgPath,
          addedScripts: scriptDiff.added,
          removedScripts: scriptDiff.removed,
          changedScripts,
          addedFrameworks: fwDiff.added,
          removedFrameworks: fwDiff.removed,
          managersChanged,
        });
      }
    }
    for (const pkgPath of oldMap.keys()) {
      if (!newMap.has(pkgPath)) removedPackages.push(pkgPath);
    }
    addedPackages.sort();
    removedPackages.sort();
    changedPackages.sort((a, b) => a.path.localeCompare(b.path));
  }

  const oldBounds = oldEvidence.httpBoundaries;
  const newBounds = newEvidence.httpBoundaries;

  const proxyDiff = comparableBoundaries
    ? multisetDiff(
        oldBounds!.proxies,
        newBounds!.proxies,
        (p) => `${p.framework}|${p.sourcePath}|${p.destination}`,
      )
    : { added: [], removed: [] };

  const prefixDiff = comparableBoundaries
    ? multisetDiff(
        oldBounds!.appPrefixes,
        newBounds!.appPrefixes,
        (p) => `${p.framework}|${p.directory}|${p.globalPrefix ?? ""}|${p.versionType ?? ""}|${p.defaultVersion ?? ""}`,
      )
    : { added: [], removed: [] };

  const routeDiff = comparableBoundaries
    ? multisetDiff(
        oldBounds!.routes,
        newBounds!.routes,
        (r) => `${r.framework}|${r.method}|${r.fullPathHint ?? r.localPath}|${r.source.path}`,
      )
    : { added: [], removed: [] };

  const baseUrlDiff = comparableBoundaries
    ? multisetDiff(
        oldBounds!.clientBaseUrls,
        newBounds!.clientBaseUrls,
        (c) => `${c.source.path}|${c.clientName}|${c.baseUrl}`,
      )
    : { added: [], removed: [] };

  const declDiff = multisetDiff(
    oldEvidence.declarations,
    newEvidence.declarations,
    (d) => `${d.source.path}|${d.kind}|${d.name}`,
  );

  return {
    comparablePackages,
    comparableBoundaries,
    addedPackages,
    removedPackages,
    changedPackages,
    addedProxies: proxyDiff.added.map((p) => ({
      framework: p.framework,
      sourcePath: p.sourcePath,
      destination: p.destination,
      source: p.source,
    })),
    removedProxies: proxyDiff.removed.map((p) => ({
      framework: p.framework,
      sourcePath: p.sourcePath,
      destination: p.destination,
      source: p.source,
    })),
    addedPrefixes: prefixDiff.added,
    removedPrefixes: prefixDiff.removed,
    addedRoutes: routeDiff.added.map((r) => ({
      framework: r.framework,
      method: r.method,
      path: r.fullPathHint ?? r.localPath,
      source: r.source,
    })),
    removedRoutes: routeDiff.removed.map((r) => ({
      framework: r.framework,
      method: r.method,
      path: r.fullPathHint ?? r.localPath,
      source: r.source,
    })),
    addedClientBaseUrls: baseUrlDiff.added,
    removedClientBaseUrls: baseUrlDiff.removed,
    addedDeclarations: declDiff.added.map((d) => ({
      path: d.source.path,
      name: d.name,
      kind: d.kind,
      source: d.source,
    })),
    removedDeclarations: declDiff.removed.map((d) => ({
      path: d.source.path,
      name: d.name,
      kind: d.kind,
      source: d.source,
    })),
  };
}
