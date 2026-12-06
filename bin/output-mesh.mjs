#!/usr/bin/env bun
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CatalogStore } from '../lib/store.mjs';
import { Watcher } from '../lib/watcher.mjs';
import { asideReaders, sourcesStatus } from '../lib/sources.mjs';
import { collectOnce } from '../lib/collector.mjs';
import { ClaudeDesktopReader } from '../lib/claude-desktop-reader.mjs';
import { GeminiDesktopReader } from '../lib/gemini-desktop-reader.mjs';
import { importPath } from '../lib/importer.mjs';
import { startServer } from '../lib/server.mjs';
import { surveyCoverage, REASON_LABEL } from '../lib/coverage.mjs';
import { CLAUDE_APP_ARTIFACTS_DIR, CATALOG_DB, COMPACT_HINT_RATIO, DEFAULT_HOST, DEFAULT_PORT, INGEST_ERROR_VISIBLE_S, MEGABYTE } from '../lib/paths.mjs';
import { collectErrorsText, collectProgressText, count, createSpinner } from '../lib/spinner.mjs';
import { NAME, VERSION } from '../lib/version.mjs';
import { isNewer, latestVersion } from '../lib/update-check.mjs';
import { hideRuleCounts } from '../lib/search.mjs';
import { looksEphemeral, serviceCommand, servicePlan } from '../lib/service.mjs';
import { acquireWriterLock, clearRun, readRun, releaseWriterLock, writeRun } from '../lib/running.mjs';

const args = process.argv.slice(2);
const command = args[0] ?? 'serve';

// 버전만 물었는데 카탈로그를 열면 DB 폴더를 만들고 스키마를 고친다. 그 전에 답하고 끝낸다.
if (['--version', '-v', 'version'].includes(command)) {
  console.log(`${NAME} ${VERSION}`);
  process.exit(0);
}

function flag(name, fallback) {
  const at = args.indexOf(name);
  return at >= 0 && args[at + 1] !== undefined ? args[at + 1] : fallback;
}

/**
 * 시작 화면. 무엇이 모였고 무엇을 하면 되는지만 적는다 — 주소를 눈에 띄게 두는 것이 이 화면의
 * 일이다. 볼 것이 있을 때만 줄을 늘린다(빠진 수집기, 회수할 빈 자리, 지난 오류).
 */
function startupLines(store, readers, port, collectStartedAt, latest = null) {
  const counts = store.counts();
  const storage = store.storage();
  const sources = sourcesStatus(store, readers);
  const missing = sources.filter((source) => !source.available).map((source) => source.collector);
  // 지난 오류까지 붙들지 않는다. 화면이 쓰는 것과 같은 창(INGEST_ERROR_VISIBLE_S)으로 자른다.
  const since = Math.floor(Date.now() / 1000) - INGEST_ERROR_VISIBLE_S;
  const errors = collectErrorsText(store.recentIngestErrors({ since }), collectStartedAt);

  const lines = [
    `${NAME} ${VERSION}`,
    '',
    `  Catalog   ${count(counts.artifacts)} artifacts · ${count(counts.final)} final · ${count(counts.origins)} origins`,
  ];
  if (missing.length > 0) lines.push(`  Missing   ${missing.join(', ')} — not installed on this machine`);
  if (storage.freeRatio >= COMPACT_HINT_RATIO) {
    lines.push(`  Storage   ${mb(storage.freeBytes)} of ${mb(storage.bytes)} is reclaimable — run \`${NAME} compact\``);
  }
  if (errors) lines.push(`  Errors    ${errors} — run \`${NAME} doctor\``);
  // 숨긴 것을 시작할 때 말한다. 규칙은 파일이 아니라 카탈로그에 있어서, 알려 주지 않으면 왜 안 보이는지 모른다.
  const hiding = hideRuleCounts(store, '', { view: 'library' });
  const active = store.hideRules().filter((rule) => rule.enabled);
  if (active.length > 0) {
    const names = active.map((rule) => rule.pattern).join(', ');
    lines.push(`  Hidden    ${count(hiding.total)} files by ${count(active.length)} rules (${names}) — change them at http://${DEFAULT_HOST}:${port}/#/rules`);
  }
  if (latest && isNewer(latest, VERSION)) lines.push(`  Update    ${latest} is available — run \`bunx ${NAME}@latest\` (or \`bun update -g ${NAME}\`)`);
  lines.push('', `  Open      http://${DEFAULT_HOST}:${port}`, '  Stop      Ctrl-C', '');
  return lines;
}

const mb = (bytes) => `${(bytes / MEGABYTE).toFixed(1)}MB`;

async function run([program, ...rest]) {
  const proc = Bun.spawn([program, ...rest], { stdout: 'inherit', stderr: 'inherit' });
  return await proc.exited;
}

/**
 * 상시 실행은 운영체제에 맡긴다. 여기서는 설정 파일을 쓰고 그 위의 명령을 부를 뿐이라,
 * 실패하면 운영체제가 낸 말이 그대로 보인다 — 우리가 다시 옮겨 적지 않는다.
 */
async function runService(verb) {
  const script = realpathSync(fileURLToPath(import.meta.url));
  const plan = servicePlan({ command: serviceCommand({ script, args: args.slice(1) }) });
  if (!plan) {
    console.error(`No service manager for ${process.platform}. Run \`${NAME} serve\` yourself.`);
    process.exit(2);
  }

  if (verb === 'install') {
    if (looksEphemeral(script)) {
      console.error(`Refusing to install from a temporary path:\n  ${script}\n`
        + `That path will not exist at the next boot. Install it first:\n  bun install -g ${NAME}`);
      process.exit(2);
    }
    mkdirSync(dirname(plan.path), { recursive: true });
    writeFileSync(plan.path, plan.contents);
    console.log(`Wrote ${plan.path}`);
    for (const step of plan.load) await run(step);
    console.log(`Started. Logs: ${plan.log}`);
    return;
  }

  if (verb === 'uninstall') {
    for (const step of plan.unload) await run(step);
    if (existsSync(plan.path)) {
      rmSync(plan.path);
      console.log(`Removed ${plan.path}`);
    }
    return;
  }

  const installed = existsSync(plan.path);
  const running = readRun(dbPath);

  if (verb === 'status') {
    console.log(installed ? `Service    ${plan.path}` : 'Service    not installed');
    console.log(running
      ? `Running    pid ${running.pid} · http://${DEFAULT_HOST}:${running.port}`
      : 'Running    no');
    if (installed) for (const step of plan.status) await run(step);
    return;
  }

  // 서비스로 띄웠으면 운영체제가 멈춰야 한다 — 그냥 죽이면 KeepAlive 가 곧바로 되살린다.
  // 손으로 띄운 것은 기록해 둔 pid 로 멈춘다. 이게 없으면 pkill 말고 방법이 없었다.
  if (verb === 'stop' || verb === 'restart') {
    if (installed) for (const step of verb === 'stop' ? plan.unload : plan.restart) await run(step);
    else if (running) {
      process.kill(running.pid, 'SIGTERM');
      console.log(`Stopped pid ${running.pid}.`);
      if (verb === 'restart') console.log(`Start it again with \`${NAME} serve\`.`);
    } else console.log('Nothing to stop.');
    return;
  }

  // start
  if (!installed) {
    console.error(running
      ? `Already running (pid ${running.pid}) on http://${DEFAULT_HOST}:${running.port}.`
      : `Not installed. Run \`${NAME} install\` first, or \`${NAME} serve\` to run it here.`);
    process.exit(2);
  }
  for (const step of plan.load) await run(step);
}

const dbPath = flag('--db', CATALOG_DB);
const catalogCommands = new Set(['serve', 'sweep', 'import', 'doctor', 'compact', 'rules']);
const writerCommands = new Set(['serve', 'sweep', 'import', 'doctor', 'compact']);
let catalogLock = null;
let store = null;
if (catalogCommands.has(command)) {
  if (writerCommands.has(command) && command !== 'serve') {
    const running = readRun(dbPath);
    if (running) {
      console.error('Catalog is already in use by pid ' + running.pid + '. Stop it before using this catalog.');
      process.exit(1);
    }
  }
  if (writerCommands.has(command)) {
    try {
      catalogLock = acquireWriterLock(dbPath, { command });
    } catch (error) {
      console.error(error.code === 'CATALOG_LOCKED'
        ? error.message + ' Stop the other process before using this catalog.'
        : 'Could not lock the catalog: ' + error.message);
      process.exit(1);
    }
    process.once('exit', () => releaseWriterLock(catalogLock));
  }
  store = new CatalogStore(dbPath);
}
const readers = asideReaders();

switch (command) {
  case 'serve': {
    const port = Number(flag('--port', DEFAULT_PORT));
    const already = readRun(dbPath);
    if (already) {
      console.error(`Already running (pid ${already.pid}) on http://${DEFAULT_HOST}:${already.port}.\n`
        + `  ${NAME} status    see it\n  ${NAME} stop      stop it`);
      store.close();
      process.exit(1);
    }

    const watcher = new Watcher(store, readers);
    // 수집보다 먼저 자리를 잡는다. 순서가 뒤면 몇 분짜리 로그 파싱을 다 하고 나서야 포트가
    // 막혔다는 걸 알게 된다 — 실제로 그렇게 버렸다.
    try {
      await startServer({ store, watcher, readers }, { port, host: DEFAULT_HOST });
    } catch (error) {
      // 다른 포트로 몰래 옮기지 않는다. 같은 카탈로그에 두 서버가 붙으면 쓰기가 서로 막혀
      // 수집이 'database is locked' 로 죽는다 — 실제로 그렇게 기록됐다.
      console.error(error.code === 'EADDRINUSE'
        ? `Port ${port} is already in use. Stop the other instance, or pick another port:\n  ${NAME} serve --port ${port + 1}`
        : `Could not start the server: ${error.message}`);
      store.close();
      process.exit(1);
    }
    writeRun(dbPath, { port });
    const leave = () => {
      watcher.stop();
      clearRun(dbPath);
      store.close();
      process.exit(0);
    };
    for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, leave);

    const spinner = createSpinner();
    if (store.counts().artifacts === 0) {
      spinner.note('First run: reading every agent log. This can take a few minutes.');
    }
    // 수집과 나란히 조회한다. 수집이 끝나도 안 왔으면 시간 상한까지만 더 기다린다 — 수집이 빠른 시작에서는
    // 조회가 먼저 끝나지 못해 안내가 거의 나오지 않았다(기다리지 않게 했을 때 실제로 그랬다).
    const latest = latestVersion();
    const started = performance.now();
    const collectStartedAt = Math.floor(Date.now() / 1000);
    spinner.start('Preparing to collect');
    await watcher.start({ onProgress: (progress) => spinner.update(...collectProgressText(progress)) });
    const seconds = ((performance.now() - started) / 1000).toFixed(1);
    spinner.stop(`Collected in ${seconds}s`);
    for (const line of startupLines(store, readers, port, collectStartedAt, await latest)) console.log(line);
    break;
  }

  case 'install':
  case 'uninstall':
  case 'start':
  case 'stop':
  case 'restart':
  case 'status': {
    // 카탈로그를 건드리지 않는 명령이다. 서비스가 이미 물고 있는 DB 를 두 번 열지 않는다.
    await runService(command);
    break;
  }

  case 'sweep': {
    // 빈 카탈로그의 첫 수집은 모든 파일이 "새로 생김"이다. 변경 기록을 그걸로 채우지 않는다.
    store.quietEvents = store.isEmpty();
    for (const reader of readers) console.log(await collectOnce(store, reader));
    console.log({ claudeApp: await new ClaudeDesktopReader({ captureProjects: true }).sweep(store) });
    console.log({ geminiApp: await new GeminiDesktopReader().sweep(store) });
    store.quietEvents = false;
    console.log(store.counts());
    store.close();
    break;
  }

  case 'import': {
    const target = args[1];
    if (!target) {
      console.error(`Usage: ${NAME} import <path>`);
      process.exit(2);
    }
    console.log(await importPath(store, target));
    store.close();
    break;
  }

  case 'capture-claude-document':
  case 'capture-claude-project': {
    try {
      const { captureClaudeProjectDocument, captureClaudeProjectDocuments, saveClaudeProjectAttachment } = await import('../lib/claude-project-document.mjs');
      const project = command === 'capture-claude-project';
      const result = project
        ? await captureClaudeProjectDocuments(CLAUDE_APP_ARTIFACTS_DIR, { project: true })
        : { documents: [await captureClaudeProjectDocument(CLAUDE_APP_ARTIFACTS_DIR)] };
      if (result.message) throw new Error(result.message);
      const documents = result.documents;
      const attachments = args.flatMap((arg, index) => arg === '--attachment' ? [args[index + 1]] : []);
      if (attachments.some((path) => !path || path.startsWith('--'))) throw new Error('--attachment requires the path of a downloaded file.');
      const documentId = flag('--document', null);
      const parent = documentId ? documents.find((document) => document.id === documentId) : documents.length === 1 ? documents[0] : null;
      if (attachments.length && !parent) throw new Error('Choose the captured parent document with --document ID for the downloaded attachments.');
      const files = [...documents, ...attachments.map((path) => saveClaudeProjectAttachment(parent, path))];
      const running = readRun(dbPath);
      if (running) {
        for (const file of files) {
          const response = await fetch(`http://${DEFAULT_HOST}:${running.port}/api/import`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ path: file.path }),
            signal: AbortSignal.timeout(30_000),
          });
          if (!response.ok) throw new Error('Catalog import failed: ' + await response.text());
          console.log({ ...file, ...await response.json() });
        }
      } else {
        const lock = acquireWriterLock(dbPath, { command });
        try {
          const catalog = new CatalogStore(dbPath);
          try {
            for (const file of files) console.log({ ...file, ...await importPath(catalog, file.path) });
          } finally { catalog.close(); }
        } finally {
          releaseWriterLock(lock);
        }
      }
      if (result.unreadable?.length) {
        console.error('Unreadable Claude Desktop documents: ' + result.unreadable.join(', '));
        process.exitCode = 1;
      }
    } catch (error) {
      console.error(error.message);
      process.exitCode = 1;
    }
    break;
  }

  case 'coverage': {
    for (const reader of readers) {
      const survey = surveyCoverage(reader.sessionsRoot);
      console.log(reader.sessionsRoot);
      console.log(`  ${count(survey.sessions.total)} sessions — ${count(survey.sessions.withArtifacts)} with artifacts, ${count(survey.sessions.empty)} empty`);
      console.log(`  ${count(survey.collected)} collected · ${count(survey.excludedTotal)} excluded`);
      for (const [reason, n] of Object.entries(survey.excluded).sort((a, b) => b[1] - a[1])) {
        console.log(`    ${String(n).padStart(5)}  ${REASON_LABEL[reason] ?? reason}`);
      }
      for (const group of survey.largestGroups) {
        console.log(`  largest excluded group: ${group.name} (${count(group.files)} files)`);
      }
    }
    break;
  }

  case 'doctor': {
    const { Database } = await import('bun:sqlite');
    const probe = new Database(':memory:');
    let fts5 = false;
    try {
      probe.exec("CREATE VIRTUAL TABLE t USING fts5(x, tokenize='trigram')");
      fts5 = true;
    } catch {}
    probe.close();
    console.log({
      version: VERSION,
      catalogDb: store.db.filename,
      journalMode: store.journalMode(),
      storage: store.storage(),
      fts5Trigram: fts5,
      ftsIntegrity: store.ftsIntegrityOk(),
      counts: store.counts(),
      sources: sourcesStatus(store, readers),
      recentErrors: store.recentIngestErrors({ limit: 5 }),
    });
    store.close();
    break;
  }

  case 'compact': {
    const started = Date.now();
    const { before, after } = store.compact();
    const mb = (bytes) => `${(bytes / MEGABYTE).toFixed(1)}MB`;
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(`${mb(before)} → ${mb(after)}  (${mb(before - after)} reclaimed in ${seconds}s)`);
    store.close();
    break;
  }

  case 'rules': {
    const counts = new Map(hideRuleCounts(store, '', { view: 'library' }).rules.map((rule) => [rule.id, rule.n]));
    for (const rule of store.hideRules()) {
      const where = rule.kind === 'folder' ? `any folder named ${rule.pattern}` : `under ${rule.pattern}`;
      console.log(`${rule.enabled ? 'on ' : 'off'}  ${where}${rule.builtin ? '  (built-in)' : ''}${rule.enabled ? `  — hides ${count(counts.get(rule.id) ?? 0)} files` : ''}`);
    }
    store.close();
    break;
  }

  default:
    console.error(`Unknown command: ${command}\n`
      + `Usage: ${NAME} <command> [--port N] [--db PATH]\n\n`
      + '  serve      run the catalog (default)\n'
      + '  sweep      collect once and exit\n'
      + '  import     add a file or folder by hand\n'
      + '  coverage   what was collected and what was left out\n'
      + '  doctor     health check\n'
      + '  compact    reclaim free pages in the database\n'
      + '  rules      list the hide rules (change them in the web UI)\n\n'
      + '  install    run it as a background service, now and at login\n'
      + '  start · stop · restart · status\n'
      + '  uninstall  remove the service');
    process.exit(2);
}
