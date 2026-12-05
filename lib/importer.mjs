import { existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_APP_ARTIFACTS_DIR, nfc } from './paths.mjs';
import { ingestFile, reindexArtifact } from './collector.mjs';
import { claudeProjectDocumentOrigin } from './claude-project-document.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '.build', 'target', 'dist', '.next', '__pycache__', '.venv']);
const MAX_IMPORT_FILES = 5000;

function walk(root, out) {
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (out.length >= MAX_IMPORT_FILES) return;
    if (entry.name.startsWith('.')) continue;
    const path = join(root, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      walk(path, out);
    } else if (entry.isFile()) {
      out.push(path);
    }
  }
}

/**
 * 브라우저는 절대 경로를 주지 않고 <input type="file"> 은 바이트를 복사한다. 그래서
 * 가져오기는 CLI 와 서버측 탐색기 두 경로만 쓴다 — 원본은 참조만 하고 복사하지 않는다.
 */
export async function importPath(store, rawPath, { claudeOutputDir = CLAUDE_APP_ARTIFACTS_DIR } = {}) {
  const target = nfc(rawPath);
  if (!target || !existsSync(target)) throw new Error(`경로가 없습니다: ${target}`);

  const stat = statSync(target);
  const files = [];
  if (stat.isDirectory()) walk(target, files);
  else if (stat.isFile()) files.push(target);
  else throw new Error('파일이나 디렉터리가 아닙니다');

  const workspace = stat.isDirectory() ? target : null;
  const stats = { scanned: 0, inserted: 0, updated: 0, touched: 0, relocated: 0, skipped: 0, truncated: files.length >= MAX_IMPORT_FILES };

  for (const absPath of files) {
    stats.scanned++;
    const captured = claudeProjectDocumentOrigin(absPath, claudeOutputDir);
    const origin = captured ?? { collector: 'import', workspace };
    let oldPath;
    if (captured?.workspace && !store.byPathKey(absPath)) {
      const previous = store.db.query(`SELECT a.id, a.abs_path FROM artifacts a JOIN artifact_origins o ON o.artifact_id = a.id
        WHERE o.collector = 'claude-app' AND o.session_ref = ? AND a.file_name = 'document.md'`).all(captured.sessionRef)
        .find((row) => row.abs_path.startsWith(join(claudeOutputDir, 'project-documents') + '/'));
      const legacyPath = join(claudeOutputDir, 'project-documents', captured.sessionRef, 'document.md');
      const row = previous ?? store.byPathKey(legacyPath);
      if (row) {
        oldPath = row.abs_path;
        const stat = statSync(absPath);
        store.relocate(row.id, { pathKey: absPath, absPath, fileName: 'document.md', mtime: Math.floor(stat.mtimeMs / 1000), sizeBytes: stat.size });
      }
    }
    const result = await ingestFile(store, absPath, { ...origin, createdAt: Math.floor(statSync(absPath).mtimeMs / 1000) });
    if (result.rule in stats) stats[result.rule]++;
    else stats.skipped++;
    if (result.id) {
      if (captured) store.db.query("DELETE FROM artifact_origins WHERE artifact_id = ? AND collector = 'import' AND session_ref = ''").run(result.id);
      await reindexArtifact(store, result.id);
      if (oldPath && oldPath !== absPath) rmSync(oldPath, { force: true });
    }
  }
  return stats;
}
