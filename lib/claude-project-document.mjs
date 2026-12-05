import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const CAPTURE_STATUS = {
  2: 'permission_required',
  3: 'app_closed',
  4: 'no_document',
};

export async function captureClaudeProjectDocuments(outputDir, { limit = Infinity } = {}) {
  if (process.platform !== 'darwin') return { status: 'unsupported', documents: [], message: 'Claude Desktop project document capture requires macOS.' };
  const script = fileURLToPath(new URL('./claude-project-document.swift', import.meta.url));
  const processResult = Bun.spawn(['/usr/bin/swift', script], { stdout: 'pipe', stderr: 'pipe' });
  const timeout = setTimeout(() => processResult.kill('SIGKILL'), 10_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(processResult.stdout).text(),
    new Response(processResult.stderr).text(),
    processResult.exited,
  ]).finally(() => clearTimeout(timeout));
  if (CAPTURE_STATUS[code]) return { status: CAPTURE_STATUS[code], documents: [], message: stderr.trim() };
  if (code !== 0) throw new Error(stderr.trim() || 'Could not read Claude Desktop project documents.');
  const documents = JSON.parse(stdout).slice(0, limit).map((document) => saveDocument(outputDir, document));
  return { status: 'ok', documents };
}

export async function captureClaudeProjectDocument(outputDir) {
  const { documents, message } = await captureClaudeProjectDocuments(outputDir, { limit: 1 });
  if (!documents.length) throw new Error(message);
  return documents[0];
}

function saveDocument(outputDir, { id, title, text, projectID, projectTitle }) {
  if (!/^[a-f0-9-]{36}$/.test(id) || typeof title !== 'string' || typeof text !== 'string' || !/^chan_[a-zA-Z0-9]{1,64}$/.test(projectID) || typeof projectTitle !== 'string') {
    throw new Error('Invalid Claude Desktop project document.');
  }
  const project = projectTitle.replace(/[/:\\]/g, ' ').replace(/^\.+/, '').trim().slice(0, 60).normalize('NFC');
  if (!project) throw new Error('Missing Claude Desktop project name.');
  const dir = join(outputDir, 'project-documents', projectID, project, id);
  const path = join(dir, 'document.md');
  const sourceUrl = 'https://claude.ai/code/artifact/' + id;
  const body = '# ' + title + '\n\n' + text.slice(title.length).trimStart()
    + '\n\n[Claude Desktop 원본](' + sourceUrl + ')\n';
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let previous;
  try { previous = readFileSync(path, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (previous !== body) {
    const temporary = join(dir, '.' + randomUUID() + '.tmp');
    try {
      writeFileSync(temporary, body, { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
  return { path, title, changed: previous !== body };
}

export function claudeProjectDocumentOrigin(path, outputDir) {
  const parts = relative(outputDir, path).split('/');
  const legacy = parts.length === 3;
  if (parts[0] !== 'project-documents' || parts.at(-1) !== 'document.md') return null;
  if (!legacy && (parts.length !== 5 || !/^chan_[a-zA-Z0-9]{1,64}$/.test(parts[1]))) return null;
  const sessionRef = parts.at(-2);
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(sessionRef)) return null;
  const text = readFileSync(path, 'utf8');
  const title = text.match(/^# ([^\r\n]+)\r?\n/)?.[1];
  if (!title || !text.endsWith(`[Claude Desktop 원본](https://claude.ai/code/artifact/${sessionRef})\n`)) return null;
  return { collector: 'claude-app', provider: 'claude-app', sessionRef, sessionTitle: title, workspace: legacy ? null : dirname(dirname(path)) };
}
