import { rmSync, statSync } from 'node:fs';
import { basename } from 'node:path';

const PREFIX = 'claude.relocation.';
const keyOf = (id) => PREFIX + id;

export function relocateClaudeCapture(store, row, path) {
  const stat = statSync(path);
  store.transaction(() => {
    const key = keyOf(row.id);
    const pending = JSON.parse(store.getState(key) ?? '[]');
    store.setState(key, JSON.stringify([...new Set([...pending, row.abs_path])]));
    store.relocate(row.id, {
      pathKey: path,
      absPath: path,
      fileName: basename(path),
      mtime: Math.floor(stat.mtimeMs / 1000),
      sizeBytes: stat.size,
    });
  });
}

export function finishClaudeRelocation(store, id) {
  const key = keyOf(id);
  const state = store.getState(key);
  if (!state || !store.db.query("SELECT 1 FROM search_docs WHERE artifact_id = ? AND body_state IN ('indexed', 'skipped')").get(id)) return;
  for (const path of JSON.parse(state)) {
    if (!store.byPathKey(path)) rmSync(path, { force: true });
  }
  store.db.query('DELETE FROM collector_state WHERE key = ?').run(key);
}

export function pendingClaudeRelocations(store, outputDir) {
  return store.db.query(`SELECT a.id, a.abs_path FROM collector_state s JOIN artifacts a
    ON s.key = ?1 || a.id WHERE s.key GLOB ?1 || '*'
      AND substr(a.abs_path, 1, length(?2)) = ?2`).all(PREFIX, outputDir + '/');
}
