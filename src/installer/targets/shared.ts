/**
 * Helpers shared across `AgentTarget` implementations.
 *
 * Lifted from the original `config-writer.ts` so each target can
 * compose them without inheritance. Kept deliberately small — the
 * targets are different enough (JSON vs TOML vs Markdown, varying
 * idempotency markers) that a base class would force the awkward
 * shape onto everyone.
 */

import * as fs from 'fs';
import * as path from 'path';

/**
 * Resolve the (command, args) pair the agent host should spawn to launch
 * the codegraph MCP server.
 *
 * On Windows, both install paths (`npm install -g @colbymchenry/codegraph`
 * and `install.ps1`) put a `codegraph.cmd` batch wrapper on PATH. Spawning
 * a `.cmd` from a console-less host (e.g. Claude Code's Electron process)
 * makes Windows briefly attach a visible `cmd.exe` to interpret the batch
 * script — the launch-side flash users report on every MCP reconnect (#533).
 * (Node 24's CVE-2024-27980 hardening even forces hosts to use `shell:true`
 * to spawn `.cmd`, which makes the flash unavoidable for hosts that aren't
 * ours to patch.)
 *
 * The fix: write something that isn't a `.cmd` into the MCP config. Two
 * Windows install layouts get two flavors of fix:
 *
 *   - **npm install** (`npm install -g @colbymchenry/codegraph`):
 *     `npm-shim.js` is a plain `.js` that the user's own Node can run —
 *     no console allocation. The shim sets `CODEGRAPH_NPM_SHIM_PATH` when
 *     it spawns the bundle process this installer is running inside, so
 *     we have its absolute path here.
 *
 *   - **install.ps1 / install.sh** (`%LocalAppData%/codegraph/current/`):
 *     no npm-shim layer — the bundled `node.exe` runs `lib/dist/bin/
 *     codegraph.js` directly via `--liftoff-only`. `process.execPath` is
 *     that bundled `node.exe`, `process.argv[1]` is that dist entrypoint
 *     — both absolute, both stable across upgrades (the `current/` dir
 *     is what the installer updates). Write them directly.
 *
 * Fall back to bare `codegraph` on macOS / Linux (no `.cmd` wrapper, no
 * flash) and for dev installs that don't go through either real launcher
 * (`npm link`, source checkouts, `node src/bin/codegraph.ts`).
 */
export function getCodegraphLaunchCommand(): { command: string; args: string[] } {
  if (process.platform === 'win32') {
    // Path 1 — npm install: shim layer exists.
    const shim = process.env.CODEGRAPH_NPM_SHIM_PATH;
    if (shim && fs.existsSync(shim)) {
      return { command: 'node', args: [shim, 'serve', '--mcp'] };
    }
    // Path 2 — install.ps1 bundle: we're running on the bundled node.exe,
    // with argv[1] pointing to the dist entrypoint. The path-shape regex
    // is specific to our bundle layout (`<install-root>/lib/dist/bin/
    // codegraph.js`) to avoid false-positives from arbitrary dev runs.
    const execPath = process.execPath;
    const entry = process.argv[1];
    if (
      execPath &&
      entry &&
      /[/\\]lib[/\\]dist[/\\]bin[/\\]codegraph\.js$/i.test(entry) &&
      fs.existsSync(execPath) &&
      fs.existsSync(entry)
    ) {
      return {
        command: execPath,
        args: ['--liftoff-only', entry, 'serve', '--mcp'],
      };
    }
  }
  return { command: 'codegraph', args: ['serve', '--mcp'] };
}

/**
 * The MCP-server config block codegraph injects. Same shape across
 * all JSON-shaped agent configs (Claude, Cursor, opencode), only the
 * surrounding wrapper differs. Codex (TOML) builds its own block.
 */
export function getMcpServerConfig(): { type: string; command: string; args: string[] } {
  const { command, args } = getCodegraphLaunchCommand();
  return { type: 'stdio', command, args };
}

/**
 * Permissions list for Claude `settings.json`. Other targets that
 * have a permissions concept can compose this list directly. The
 * permission strings follow Claude's `mcp__<server>__<tool>` format.
 */
export function getCodeGraphPermissions(): string[] {
  return [
    'mcp__codegraph__codegraph_search',
    'mcp__codegraph__codegraph_context',
    'mcp__codegraph__codegraph_callers',
    'mcp__codegraph__codegraph_callees',
    'mcp__codegraph__codegraph_impact',
    'mcp__codegraph__codegraph_node',
    'mcp__codegraph__codegraph_status',
  ];
}

/**
 * Read a JSON file, returning `{}` when missing or unparseable.
 *
 * Unparseable files are backed up to `<path>.backup` BEFORE we return
 * `{}` — so an idempotent re-run never silently deletes a user's
 * existing config that happened to break JSON parse temporarily.
 */
export function readJsonFile(filePath: string): Record<string, any> {
  if (!fs.existsSync(filePath)) {
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`  Warning: Could not parse ${path.basename(filePath)}: ${msg}`);
    console.warn(`  A backup will be created before overwriting.`);
    try {
      fs.copyFileSync(filePath, filePath + '.backup');
    } catch { /* ignore backup failure */ }
    return {};
  }
}

/**
 * Write a file atomically: write to `<path>.tmp.<pid>`, then rename.
 *
 * Prevents corruption if the process crashes mid-write. The temp
 * file is cleaned up on rename failure.
 */
export function atomicWriteFileSync(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tmpPath = filePath + '.tmp.' + process.pid;
  try {
    fs.writeFileSync(tmpPath, content);
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmpPath); } catch { /* ignore */ }
    throw err;
  }
}

/**
 * Atomic JSON write. Trailing newline matches the convention every
 * existing target had — preserves diff-friendly file shape.
 */
export function writeJsonFile(filePath: string, data: Record<string, any>): void {
  atomicWriteFileSync(filePath, JSON.stringify(data, null, 2) + '\n');
}

/**
 * Compare two JSON values for deep equality, ignoring key order.
 *
 * Used for idempotency: when the on-disk config already exactly
 * matches what we'd write, return action=`unchanged` instead of
 * re-writing (and emitting a confusing "Updated" log line).
 */
export function jsonDeepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((v, i) => jsonDeepEqual(v, b[i]));
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao).sort();
  const bk = Object.keys(bo).sort();
  if (ak.length !== bk.length) return false;
  if (!ak.every((k, i) => k === bk[i])) return false;
  return ak.every((k) => jsonDeepEqual(ao[k], bo[k]));
}

/**
 * Replace or append a marker-delimited section in a markdown-ish file.
 *
 * Used by Claude / Codex for the `<!-- CODEGRAPH_START --> ... <!--
 * CODEGRAPH_END -->` block. Preserves all content outside the
 * markers verbatim.
 *
 * Returns `created` when the file didn't exist; `updated` when
 * markers were found and content swapped; `appended` when markers
 * weren't found and section was added at end. `unchanged` when the
 * existing block already matches `body`.
 */
export function replaceOrAppendMarkedSection(
  filePath: string,
  body: string,
  startMarker: string,
  endMarker: string,
): 'created' | 'updated' | 'appended' | 'unchanged' {
  if (!fs.existsSync(filePath)) {
    atomicWriteFileSync(filePath, body + '\n');
    return 'created';
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const startIdx = content.indexOf(startMarker);
  const endIdx = content.indexOf(endMarker);

  if (startIdx !== -1 && endIdx > startIdx) {
    const existingBlock = content.substring(startIdx, endIdx + endMarker.length);
    if (existingBlock === body) {
      return 'unchanged';
    }
    const before = content.substring(0, startIdx);
    const after = content.substring(endIdx + endMarker.length);
    atomicWriteFileSync(filePath, before + body + after);
    return 'updated';
  }

  // No markers — append. Preserve existing content with a separating
  // blank line.
  const trimmed = content.trimEnd();
  const sep = trimmed.length > 0 ? '\n\n' : '';
  atomicWriteFileSync(filePath, trimmed + sep + body + '\n');
  return 'appended';
}

/**
 * Inverse of `replaceOrAppendMarkedSection`. Strips the marker
 * block from `filePath` if present. If the file becomes empty after
 * removal, deletes the file entirely (matches the existing Claude
 * uninstall behavior).
 *
 * Returns `removed` when content was stripped, `not-found` when
 * the markers weren't present, `kept` when the file didn't exist.
 */
export function removeMarkedSection(
  filePath: string,
  startMarker: string,
  endMarker: string,
): 'removed' | 'not-found' | 'kept' {
  if (!fs.existsSync(filePath)) return 'kept';

  let content: string;
  try {
    content = fs.readFileSync(filePath, 'utf-8');
  } catch {
    return 'kept';
  }

  const startIdx = content.indexOf(startMarker);
  const endIdx = content.indexOf(endMarker);
  if (startIdx === -1 || endIdx <= startIdx) return 'not-found';

  const before = content.substring(0, startIdx).trimEnd();
  const after = content.substring(endIdx + endMarker.length).trimStart();
  const joined = before + (before && after ? '\n\n' : '') + after;

  if (joined.trim() === '') {
    try { fs.unlinkSync(filePath); } catch { /* ignore */ }
  } else {
    atomicWriteFileSync(filePath, joined.trim() + '\n');
  }
  return 'removed';
}
