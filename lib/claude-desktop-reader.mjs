import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readdir, readFile, stat } from 'node:fs/promises';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { basename, dirname, join, sep } from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { CLAUDE_APP_ARTIFACTS_DIR, CLAUDE_CACHE_MAX_BODY_BYTES, CLAUDE_CACHE_MAX_ENTRIES, CLAUDE_CACHE_MAX_METADATA_BYTES, CLAUDE_CACHE_MAX_SCAN_BYTES, CLAUDE_DESKTOP_CACHE_DATA, CLAUDE_OUTPUTS_PREFIX, CLAUDE_OUTPUT_MAX_DEPTH, CLAUDE_WIDGETS_DIR, CLAUDE_WIDGET_NAME_MAX_CHARS, nfc } from './paths.mjs';

import { isIndexablePath } from './session-logs.mjs';
import { finishClaudeRelocation, pendingClaudeRelocations, relocateClaudeCapture } from './claude-managed-relocation.mjs';
import { captureClaudeProjectDocuments, claudeProjectDocumentOrigin } from './claude-project-document.mjs';
import { importPath } from './importer.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HTML = /<\s*(?:!doctype\b|html\b|head\b|body\b)/i;
const decoder = new TextDecoder();
const encoder = new TextEncoder();
const uuidOf = (value) => { const match = String(value || '').match(UUID); return match ? match[0].toLowerCase() : null; };
const safe = (value, max) => { const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(); return text ? text.slice(0, max || 160) : null; };
const versionCompare = (a, b) => { const aa = String(a || '').split(/[^0-9]+/).filter(Boolean).map(Number); const bb = String(b || '').split(/[^0-9]+/).filter(Boolean).map(Number); for (let i = 0; i < Math.max(aa.length, bb.length); i++) { const n = (aa[i] || 0) - (bb[i] || 0); if (n) return n; } return String(a || '').localeCompare(String(b || '')); };
function publicUrl(uuid, value) {
  try {
    const parsed = new URL(String(value || ''));
    if (parsed.protocol === 'https:' && parsed.hostname === 'claude.ai' && new RegExp('^/artifacts/' + uuid + '$', 'i').test(parsed.pathname)) return parsed.toString().split('?')[0].split('#')[0];
  } catch {}
  return null;
}

function cacheUrl(bytes) {
  if (bytes.length < 28) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
  if (!length || length > 16 * 1024 || 24 + length > bytes.length) return null;
  const key = decoder.decode(bytes.subarray(24, 24 + length)).split('\0')[0];
  // 사이트별로 나눈 캐시는 키 앞에 `_dk_<최상위 사이트> <프레임 사이트> ` 를 붙인다. 요청 주소는 늘 마지막 조각이다.
  const last = key.slice(key.lastIndexOf(' ') + 1);
  const at = last.indexOf('https://');
  return at >= 0 ? last.slice(at) : last;
}

function isCandidate(path) {
  const fd = openSync(path, 'r');
  try {
    const head = Buffer.alloc(24);
    const read = readSync(fd, head, 0, head.length, 0);
    if (head[0] === 0x7b || head[0] === 0x5b) return true;
    if (read !== head.length) return false;
    const length = head.readUInt32LE(12);
    if (!length || length > 16 * 1024) return false;
    const key = Buffer.alloc(24 + length);
    head.copy(key);
    return readSync(fd, key, 24, length, 24) === length && Boolean(classify(cacheUrl(key) || ''));
  } finally {
    closeSync(fd);
  }
}

function entryUrl(bytes) {
  const cached = cacheUrl(bytes);
  if (cached) return cached;
  if (bytes[0] !== 0x7b && bytes[0] !== 0x5b) return null;
  try {
    const value = JSON.parse(decoder.decode(bytes));
    return value.url || value.requestUrl || null;
  } catch { return null; }
}

// /home/claude 는 채팅의 작업 폴더라 Claude Code 의 세션 임시 폴더처럼 모으지 않는다. 사람에게 건넨 파일은 outputs 에 있다.
function outputsRelative(value) {
  const path = String(value || '');
  if (!path.startsWith(CLAUDE_OUTPUTS_PREFIX)) return null;
  const parts = path.slice(CLAUDE_OUTPUTS_PREFIX.length).split('/');
  if (parts.length > CLAUDE_OUTPUT_MAX_DEPTH || parts.some((part) => !part || part.startsWith('.') || /[\u0000-\u001f\\]/.test(part))) return null;
  return parts.map(nfc).join('/');
}

function classify(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.hostname === 'claude.ai') {
      const code = parsed.pathname.match(/^\/v1\/(?:code\/)?sessions\/((?:cse|session)_[a-zA-Z0-9]{1,64})(\/events)?$/);
      if (code) return { kind: code[2] ? 'code-events' : 'code-session', uuid: code[1] };
      if (/(?:^|\/)user_artifacts$/.test(parsed.pathname)) return { kind: 'metadata' };
      const conversation = uuidOf(parsed.pathname.match(/^\/api\/organizations\/[^/]+\/chat_conversations\/([^/]+)$/)?.[1]);
      if (conversation) return { kind: 'conversation', uuid: conversation };
      const download = uuidOf(parsed.pathname.match(/^\/api\/organizations\/[^/]+\/conversations\/([^/]+)\/wiggle\/download-file$/)?.[1]);
      if (download) { const path = outputsRelative(parsed.searchParams.get('path')); return path ? { kind: 'download', uuid: download, path } : null; }
      const frame = uuidOf(parsed.pathname.match(/^\/api\/frame\/([^/]+)/)?.[1]);
      return frame ? { kind: 'frame', uuid: frame, version: safe(parsed.searchParams.get('version'), 80) || '0' } : null;
    }
    // 프레임 호스트는 _runtime/*.js 같은 하위 리소스도 내려준다. 아티팩트 본문은 /_f/<버전>/ 뿐이다.
    const frame = uuidOf(parsed.hostname.match(/^([0-9a-f-]+)\.frame\.claudeusercontent\.com$/i)?.[1]);
    const version = parsed.pathname.match(/^\/_f\/([^/]+)/)?.[1];
    return frame && version ? { kind: 'frame', uuid: frame, version: safe(version, 80) || '0' } : null;
  } catch { return null; }
}

// Chromium Simple Cache 의 엔트리 파일은 헤더 24바이트, 키, 본문(stream 1), EOF, HTTP 헤더(stream 0), EOF 순이다.
const SIMPLE_EOF_MAGIC = Buffer.from('d8410d97456ffaf4', 'hex');
function simpleCacheParts(bytes) {
  const keyLength = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
  const start = 24 + keyLength;
  const eof = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).indexOf(SIMPLE_EOF_MAGIC, start);
  if (eof < 0) return null;
  const tail = decoder.decode(bytes.subarray(eof + SIMPLE_EOF_MAGIC.length));
  const headers = {};
  for (const part of tail.split('\0')) { const at = part.indexOf(':'); if (at > 0 && /^[a-z0-9-]+$/i.test(part.slice(0, at))) headers[part.slice(0, at).toLowerCase()] = part.slice(at + 1).trim(); }
  return { status: tail.match(/HTTP\/[\d.]+ (\d{3})/)?.[1] ?? null, headers, body: bytes.subarray(start, eof) };
}

const seconds = (value) => { const ms = Date.parse(value); return Number.isFinite(ms) ? Math.floor(ms / 1000) : null; };
const fileSafe = (value) => nfc(String(value)).replace(/[/\\:\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '').slice(0, CLAUDE_WIDGET_NAME_MAX_CHARS).trim() || 'widget';
const escapeHtml = (value) => value.replace(/[&<>"]/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]);
// 위젯은 앱의 스타일시트를 전제로 쓰인다(실측 27개: sr-only 25번, --font-sans·--font-mono 167번, SVG 의 node·c-*·th·ts).
// 그 스타일이 없으면 숨긴 제목이 글자로 드러나고, fill 없는 SVG 상자가 검게 칠해져 글자를 가린다.
// fill 을 직접 적은 도형은 그대로 둔다. CSS 는 속성보다 강해서 :not([fill]) 이 없으면 덮어쓴다.
const WIDGET_STYLE = `:root { color-scheme: light dark; --font-sans: system-ui, -apple-system, "Apple SD Gothic Neo", sans-serif; --font-mono: ui-monospace, Menlo, monospace; }
body { margin: 16px; font-family: var(--font-sans); line-height: 1.5; }
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; border: 0; }
svg text:not([fill]) { fill: CanvasText; font-family: var(--font-sans); font-size: 12px; }
svg .th { font-size: 14px; font-weight: 600; }
svg .ts { opacity: .75; }
svg rect:not([fill]) { fill: Canvas; stroke: GrayText; }
svg line:not([stroke]) { stroke: GrayText; }
svg rect.c-purple:not([fill]), svg .c-purple > rect:not([fill]) { fill: color-mix(in srgb, #7c5cff 14%, Canvas); stroke: #7c5cff; }
svg rect.c-teal:not([fill]), svg .c-teal > rect:not([fill]) { fill: color-mix(in srgb, #0f9b8e 14%, Canvas); stroke: #0f9b8e; }
svg rect.c-gray:not([fill]), svg .c-gray > rect:not([fill]) { fill: color-mix(in srgb, GrayText 14%, Canvas); stroke: GrayText; }`;
const widgetDocument = (title, code) => encoder.encode(`<!doctype html>\n<html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>\n${WIDGET_STYLE}\n</style></head><body>\n${code}\n</body></html>\n`);
const contentToken = (bytes) => createHash('sha256').update(bytes).digest('hex');

function conversationOf(value) {
  const uuid = uuidOf(value?.uuid);
  if (!uuid || !Array.isArray(value.chat_messages)) return null;
  const byId = new Map(value.chat_messages.map((message) => [message.uuid, message]));
  // tree=True 응답은 버린 분기까지 담는다. 다시 쓴 답의 파일이 섞이지 않게 보이는 분기만 따라간다.
  const chain = [];
  for (let id = value.current_leaf_message_uuid; byId.has(id) && chain.length < byId.size; id = byId.get(id).parent_message_uuid) chain.unshift(byId.get(id));
  const files = new Map(); const widgets = new Map();
  for (const message of chain) {
    const at = seconds(message.created_at);
    for (const block of message.content ?? []) {
      if (block?.type !== 'tool_use' || !block.input) continue;
      const { input } = block;
      if (block.name === 'create_file' || block.name === 'str_replace') {
        const path = outputsRelative(input.path);
        if (!path) continue;
        if (block.name === 'create_file') { if (typeof input.file_text === 'string') files.set(path, { text: input.file_text, at }); continue; }
        // str_replace 는 정확히 한 곳이 맞을 때만 바꾼다. 그 밖의 경우에는 원래 도구도 파일을 그대로 두었다.
        const file = files.get(path);
        const first = file && typeof input.old_str === 'string' && input.old_str ? file.text.indexOf(input.old_str) : -1;
        if (first >= 0 && file.text.indexOf(input.old_str, first + 1) < 0) files.set(path, { text: file.text.slice(0, first) + String(input.new_str ?? '') + file.text.slice(first + input.old_str.length), at });
      } else if (block.name === 'visualize:show_widget' && typeof input.widget_code === 'string') {
        const title = safe(input.title) || 'widget';
        widgets.set(fileSafe(title), { title, code: input.widget_code, at });
      }
    }
  }
  return { kind: 'conversation', uuid, name: safe(value.name), updatedAt: seconds(value.updated_at), messages: chain.length, files: [...files].map(([path, file]) => ({ path, ...file })), widgets: [...widgets].map(([name, widget]) => ({ name, ...widget })) };
}

function codeEventsOf(uuid, value, maxBodyBytes) {
  if (!Array.isArray(value?.data)) return null;
  const files = [];
  for (const event of value.data) {
    const message = event?.payload ?? event;
    const result = message?.tool_use_result;
    const path = result?.filePath;
    if (typeof path !== 'string' || !isIndexablePath(path) || path.split('/').some((part) => part.startsWith('.'))) continue;
    if (!Array.isArray(message.message?.content) || !message.message.content.some((block) => block?.type === 'tool_result' && !block.is_error)) continue;
    const at = Date.parse(event.created_at ?? message.timestamp);
    if (!Number.isFinite(at)) continue;

    let text;
    if (result.type === 'create' || result.type === 'update') text = result.content;
    else if (typeof result.originalFile === 'string' && typeof result.newString === 'string' && typeof result.oldString === 'string' && result.oldString) {
      const first = result.originalFile.indexOf(result.oldString);
      if (first < 0 || (!result.replaceAll && result.originalFile.indexOf(result.oldString, first + 1) >= 0)) continue;
      text = result.replaceAll ? result.originalFile.replaceAll(result.oldString, () => result.newString) : result.originalFile.replace(result.oldString, () => result.newString);
    }
    if (typeof text !== 'string') continue;
    const name = basename(path);
    if (!name || name.includes('\\') || [...name].some((char) => char.charCodeAt(0) < 32)) continue;
    const body = encoder.encode(text);
    if (body.length <= maxBodyBytes) files.push({ path, name: nfc(name), at, body });
  }
  return { kind: 'code-events', uuid, files };
}

function parseResponse(info, raw, headers, maxBodyBytes) {
  const encoding = headers['content-encoding'];
  if (info.kind === 'download') {
    // 받는 도중에 캐시된 응답은 잘려 있다. 길이를 확인할 수 없으면 잘린 파일을 사본으로 남기게 된다.
    if (Number(headers['content-length']) !== raw.length) return null;
    const body = encoding ? decodeBody(raw, encoding, maxBodyBytes) : raw;
    return body && body.length <= maxBodyBytes ? { kind: 'download', uuid: info.uuid, path: info.path, body: Uint8Array.from(body) } : null;
  }
  const payload = decodeBody(raw, encoding, maxBodyBytes);
  if (!payload) return null;
  try {
    const value = JSON.parse(decoder.decode(payload));
    if (info.kind === 'code-events') return codeEventsOf(info.uuid, value, maxBodyBytes);
    if (info.kind === 'code-session') return { ...info, title: safe(value?.title), updatedAt: seconds(value?.updated_at) };
    return conversationOf(value);
  } catch { return null; }
}

function decodeBody(bytes, encoding, maxBytes = CLAUDE_CACHE_MAX_BODY_BYTES) {
  try {
    const name = String(encoding || '').toLowerCase();
    let decoded;
    if (name === 'gzip' || (bytes[0] === 0x1f && bytes[1] === 0x8b)) {
      if (bytes.length < 18) return null;
      const declaredSize = new DataView(bytes.buffer, bytes.byteOffset + bytes.byteLength - 4, 4).getUint32(0, true);
      if (declaredSize > maxBytes) return null;
      decoded = new Uint8Array((typeof Bun.gunzipSync === 'function' ? Bun.gunzipSync : gunzipSync)(bytes));
    }
    else if (name === 'br') decoded = new Uint8Array(brotliDecompressSync(bytes));
    else if (name === 'zstd' || (bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd)) decoded = typeof Bun.zstdDecompressSync === 'function' ? new Uint8Array(Bun.zstdDecompressSync(bytes)) : null;
    else decoded = bytes;
    return decoded && decoded.length <= maxBytes ? decoded : null;
  } catch { return null; }
}

function redact(bytes) {
  let text = decoder.decode(bytes);
  text = text.replace(/(<(?:input|meta)[^>]*(?:token|cookie|authorization|secret)[^>]*>)/gi, '');
  text = text.replace(/(["'](?:authorization|cookie|set-cookie|access[_-]?token|refresh[_-]?token)["']\s*[:=]\s*["'])[^"']+(["'])/gi, '$1$2');
  return encoder.encode(text);
}

function titleFromHtml(bytes) {
  const match = decoder.decode(bytes).match(/<title[^>]*>\s*([^<]{1,160})\s*<\/title>/i);
  return match ? safe(match[1]) : null;
}

function records(value) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (!Array.isArray(node)) {
      // artifact_identifier 는 UUID 가 아닌 이름일 때가 많다. || 로 고르면 그 뒤의 uuid 까지 가지 못한다.
      const uuid = [node.latest_published_artifact_uuid, node.artifact_uuid, node.artifact_identifier, node.artifactUuid, node.uuid].map(uuidOf).find(Boolean);
      if (uuid) out.push({ uuid, title: safe(node.title || node.name), slug: safe(node.slug, 120), version: safe(node.version || node.published_version || node.latest_version || node.cursor, 80), pageUrl: safe(node.url || node.page_url || node.public_url, 240), createdAt: node.created_at || node.createdAt, updatedAt: node.updated_at || node.updatedAt });
    }
    Object.values(node).forEach(visit);
  };
  visit(value);
  return out;
}

function parsePayload(info, raw, headers, { maxBodyBytes, maxMetadataBytes }) {
  if (info.kind === 'conversation' || info.kind === 'download' || info.kind === 'code-events' || info.kind === 'code-session') return parseResponse(info, raw, headers, maxBodyBytes);
  const payload = decodeBody(raw, headers['content-encoding'], info.kind === 'metadata' ? maxMetadataBytes : maxBodyBytes);
  if (!payload) return null;
  if (info.kind === 'metadata') { try { return { kind: 'metadata', records: records(JSON.parse(decoder.decode(payload))), headers: {} }; } catch { return null; } }
  const body = redact(payload);
  const text = decoder.decode(body);
  return body.length && HTML.test(text) && /<\/html\s*>/i.test(text) ? { kind: 'frame', uuid: info.uuid, version: info.version, body, headers: {} } : null;
}

export function parseClaudeCacheEntry(input, { maxBodyBytes = CLAUDE_CACHE_MAX_BODY_BYTES, maxMetadataBytes = CLAUDE_CACHE_MAX_METADATA_BYTES } = {}) {
  const limits = { maxBodyBytes, maxMetadataBytes };
  const bytes = input instanceof Uint8Array ? input : encoder.encode(String(input));
  if (bytes[0] === 0x7b || bytes[0] === 0x5b) {
    try {
      const envelope = JSON.parse(decoder.decode(bytes));
      const info = classify(envelope.url || envelope.requestUrl || '');
      if (!info) return null;
      const headers = Object.fromEntries(Object.entries(envelope.headers || envelope.responseHeaders || {}).map(([key, value]) => [key.toLowerCase(), String(value)]));
      const raw = typeof envelope.body === 'string' && envelope.body.startsWith('base64:')
        ? Uint8Array.from(Buffer.from(envelope.body.slice(7), 'base64'))
        : encoder.encode(String(envelope.body || ''));
      return parsePayload(info, raw, headers, limits);
    } catch { return null; }
  }
  const url = cacheUrl(bytes);
  const info = url ? classify(url) : null;
  if (!info) return null;
  const parts = simpleCacheParts(bytes);
  if (!parts?.status) return null;
  // 지운 대화의 404 도 캐시에 남는다. 깨진 항목이 아니라 서버의 답이라 오류로 세지 않는다.
  return parts.status === '200' ? parsePayload(info, parts.body, parts.headers, limits) : { kind: 'unavailable', status: parts.status };
}

export function parseSimpleCacheEntry(input, options) { return parseClaudeCacheEntry(input, options); }

function normalize(item) {
  const uuid = uuidOf(item.uuid);
  if (!uuid || !item.body || item.body.length > CLAUDE_CACHE_MAX_BODY_BYTES) return null;
  const body = redact(item.body);
  const version = safe(item.version, 80) || '0';
  const createdAt = seconds(item.createdAt); const updatedAt = seconds(item.updatedAt);
  return { kind: 'frame', uuid, body, version, title: safe(item.title) || titleFromHtml(body), slug: safe(item.slug, 120), pageUrl: publicUrl(uuid, item.pageUrl), createdAt, updatedAt, sourceMtime: item.sourceMtime || 0, relPath: uuid + '.html', stateKey: 'claude.version.' + uuid, token: version, sessionRef: uuid, prompt: 'version ' + version, occurredAt: updatedAt || createdAt };
}

/** 대화에서 되짚은 파일과 위젯, 그리고 내려받은 파일. 같은 자리면 더 새것이 이긴다. */
function conversationArtifacts(conversations, downloads) {
  // APFS 는 대소문자를 가리지 않는다. Plan.md 와 plan.md 를 따로 두면 한 파일을 번갈아 덮어써 수집마다 바뀜이 남는다. 나중 것이 이긴다.
  const files = new Map();
  const put = (relPath, file) => files.set(relPath.toLowerCase(), { ...file, relPath });
  for (const conversation of conversations.values()) {
    const origin = { sessionRef: conversation.uuid, title: conversation.name };
    for (const file of conversation.files) put(conversation.uuid + '/' + file.path, { ...origin, kind: 'file', body: encoder.encode(file.text), occurredAt: file.at ?? conversation.updatedAt });
    for (const widget of conversation.widgets) put(conversation.uuid + '/' + CLAUDE_WIDGETS_DIR + '/' + widget.name + '.html', { ...origin, kind: 'widget', body: widgetDocument(widget.title, widget.code), occurredAt: widget.at ?? conversation.updatedAt });
  }
  // 대화에서 되짚은 본문은 bash 로 고친 내용을 모른다. 내려받은 파일은 서버가 준 그대로다.
  // 다만 내려받은 뒤에 대화가 그 파일을 또 고쳤다면 되짚은 본문이 더 새것이다.
  for (const [relPath, download] of downloads) {
    const conversation = conversations.get(download.uuid);
    const rebuilt = files.get(relPath.toLowerCase()); const downloadedAt = Math.floor(download.sourceMtime / 1000);
    if (rebuilt?.occurredAt > downloadedAt) continue;
    put(relPath, { freshAt: download.sourceMtime, kind: 'download', sessionRef: download.uuid, title: conversation?.name ?? null, body: download.body, occurredAt: rebuilt?.occurredAt ?? conversation?.updatedAt ?? downloadedAt });
  }
  return [...files.values()].map((file) => {
    const freshAt = file.freshAt ?? (file.occurredAt ?? 0) * 1000;
    const rank = Number(file.kind === 'download');
    return { ...file, freshAt, rank, stateKey: 'claude.file.' + file.relPath.toLowerCase(), token: freshAt + ':' + rank + ':' + contentToken(file.body), prompt: null };
  });
}

export class ClaudeDesktopReader {
  constructor({ cacheDataRoot = CLAUDE_DESKTOP_CACHE_DATA, outputDir = CLAUDE_APP_ARTIFACTS_DIR, maxEntries = CLAUDE_CACHE_MAX_ENTRIES, maxScanBytes = CLAUDE_CACHE_MAX_SCAN_BYTES, batchSize = 64, captureProjects = false, readProjectDocuments = captureClaudeProjectDocuments } = {}) {
    this.cacheDataRoot = cacheDataRoot;
    this.outputDir = outputDir;
    this.maxEntries = maxEntries;
    this.maxScanBytes = maxScanBytes;
    this.batchSize = batchSize;
    this.captureProjects = captureProjects;
    this.readProjectDocuments = readProjectDocuments;
    this.entryCache = new Map();
  }
  available() { return existsSync(this.cacheDataRoot); }
  async scan() {
    const metadata = new Map(); const frames = new Map(); const conversations = new Map(); const downloads = new Map(); const codeSessions = new Map(); const codeFiles = new Map(); const stats = { scanned: 0, bytes: 0, metadata: 0, bodies: 0, conversations: 0, downloads: 0, skipped: 0, errors: 0 };
    const noteError = () => { stats.errors = 1; };
    if (!this.available()) return { metadata, frames, conversations, downloads, codeSessions, codeFiles, stats, available: false };
    let entries;
    try { entries = await readdir(this.cacheDataRoot, { withFileTypes: true }); } catch { noteError(); return { metadata, frames, conversations, downloads, codeSessions, codeFiles, stats, available: true }; }
    const candidates = [];
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const path = join(this.cacheDataRoot, entry.name);
      try { candidates.push({ path, current: statSync(path) }); } catch { noteError(); }
      if (candidates.length % this.batchSize === 0) await new Promise((resolve) => setImmediate(resolve));
    }
    candidates.sort((a, b) => b.current.mtimeMs - a.current.mtimeMs || a.path.localeCompare(b.path));
    const seen = new Set();
    let selected = 0;
    for (const { path, current } of candidates) {
      seen.add(path);
      const signature = String(current.ino) + ':' + current.size + ':' + current.mtimeMs;
      const cached = this.entryCache.get(path);
      if (seen.size % this.batchSize === 0) await new Promise((resolve) => setImmediate(resolve));
      if (selected >= this.maxEntries || (cached?.signature === signature && cached.ignored)) continue;
      let parsed;
      if (cached?.signature === signature) { parsed = cached.parsed; if (cached.invalid) noteError(); stats.skipped++; }
      else {
        try {
          if (!isCandidate(path)) {
            this.entryCache.set(path, { signature, ignored: true });
            continue;
          }
          if (stats.bytes + current.size > this.maxScanBytes) continue;
          const bytes = await readFile(path); stats.scanned++; stats.bytes += bytes.length;
          const after = await stat(path);
          if (after.size !== current.size || after.mtimeMs !== current.mtimeMs) { noteError(); this.entryCache.delete(path); continue; }
          parsed = parseClaudeCacheEntry(bytes);
          const invalid = !parsed && Boolean(classify(entryUrl(bytes) || ''));
          if (invalid) noteError();
          this.entryCache.set(path, { signature, parsed, invalid });
        } catch { noteError(); this.entryCache.delete(path); continue; }
      }
      selected++;
      if (!parsed) continue;
      if (parsed.kind === 'metadata') {
        for (const record of parsed.records) {
          const known = metadata.get(record.uuid);
          const fields = Object.fromEntries(Object.entries(record).filter(([, value]) => value != null));
          metadata.set(record.uuid, { ...fields, ...known, titleMtime: known?.titleMtime ?? (record.title ? current.mtimeMs : undefined) });
        }
        stats.metadata += parsed.records.length;
      }
      else if (parsed.kind === 'conversation') {
        // 같은 대화가 질의 문자열만 다른 응답으로 여럿 캐시된다(consistency=strong/eventual). 가장 새 것을 쓴다.
        const known = conversations.get(parsed.uuid);
        if (!known || (parsed.updatedAt ?? 0) > (known.updatedAt ?? 0) || ((parsed.updatedAt ?? 0) === (known.updatedAt ?? 0) && parsed.messages > known.messages)) conversations.set(parsed.uuid, parsed);
        stats.conversations++;
      }
      else if (parsed.kind === 'download') {
        const relPath = parsed.uuid + '/' + parsed.path; const known = downloads.get(relPath);
        if (!known || current.mtimeMs > known.sourceMtime) downloads.set(relPath, { ...parsed, sourceMtime: current.mtimeMs });
        stats.downloads++;
      }
      else if (parsed.kind === 'frame') { frames.set(parsed.uuid, [...(frames.get(parsed.uuid) || []), { ...parsed, sourceMtime: current.mtimeMs }]); stats.bodies++; }
      else if (parsed.kind === 'code-session') {
        const known = codeSessions.get(parsed.uuid);
        if (parsed.title && (!known || (parsed.updatedAt ?? 0) > (known.updatedAt ?? 0))) codeSessions.set(parsed.uuid, parsed);
      } else if (parsed.kind === 'code-events') {
        for (const file of parsed.files) {
          const prefix = 'code/' + parsed.uuid + '/';
          const relPath = prefix + 'paths/' + contentToken(encoder.encode(file.path)) + '/' + file.name;
          const legacyRelPath = prefix + contentToken(encoder.encode(file.path.toLowerCase())) + '/' + file.name;
          if ((codeFiles.get(relPath)?.at ?? -Infinity) >= file.at) continue;
          codeFiles.set(relPath, { ...file, relPath, legacyRelPath, sessionRef: parsed.uuid });
        }
      }
    }
    for (const path of this.entryCache.keys()) if (!seen.has(path)) this.entryCache.delete(path);
    return { metadata, frames, conversations, downloads, codeSessions, codeFiles, stats, available: true };
  }
  async artifacts() {
    const result = await this.scan(); const artifacts = [];
    for (const [uuid, versions] of result.frames) { const body = versions.sort((a, b) => versionCompare(b.version, a.version) || b.sourceMtime - a.sourceMtime)[0]; const item = normalize({ ...(result.metadata.get(uuid) || {}), ...body, uuid }); if (item) artifacts.push({ ...item, titleMtime: result.metadata.get(uuid)?.titleMtime }); }
    artifacts.push(...conversationArtifacts(result.conversations, result.downloads));
    for (const file of result.codeFiles.values()) {
      artifacts.push({ ...file, kind: 'code-file', title: result.codeSessions.get(file.sessionRef)?.title, occurredAt: Math.floor(file.at / 1000), stateKey: 'claude.code.' + file.relPath, token: file.at + ':' + contentToken(file.body) + ':' + contentToken(encoder.encode(result.codeSessions.get(file.sessionRef)?.title ?? '')) });
    }
    const kinds = {}; for (const artifact of artifacts) kinds[artifact.kind] = (kinds[artifact.kind] || 0) + 1;
    return { artifacts, stats: { ...result.stats, found: artifacts.length, kinds }, available: result.available };
  }
  async sweep(store) {
    const collector = await import('./collector.mjs');
    for (const { id, abs_path: path } of pendingClaudeRelocations(store, this.outputDir)) {
      try {
        if (!existsSync(path)) continue;
        if (claudeProjectDocumentOrigin(path, this.outputDir)) {
          await importPath(store, path, { claudeOutputDir: this.outputDir });
        } else {
          const result = await collector.ingestFile(store, path, null);
          if (result.id !== id) continue;
          await collector.reindexArtifact(store, id);
          finishClaudeRelocation(store, id);
        }
      } catch (error) {
        store.logIngest({ path, level: 'warn', code: 'claude_relocation_pending', message: String(error.message ?? error) });
      }
    }
    if (this.captureProjects) {
      try {
        const { status, documents } = await this.readProjectDocuments(this.outputDir);
        for (const document of documents) {
          const row = store.byPathKey(document.path);
          if (document.changed || !row || row.missing_at !== null) {
            await importPath(store, document.path, { claudeOutputDir: this.outputDir });
          }
        }
        store.setState('claude.projects.status', status);
        store.setState('claude.projects.open_count', documents.length);
      } catch (error) {
        store.setState('claude.projects.status', 'failed');
        store.setState('claude.projects.open_count', 0);
        store.logIngest({ level: 'warn', code: 'claude_project_capture_failed', message: String(error.message ?? error) });
      }
    }
    const legacyDocuments = store.db.query(`SELECT a.abs_path FROM artifacts a JOIN artifact_origins o ON o.artifact_id = a.id
      WHERE o.collector = 'import' AND o.session_ref = '' AND a.missing_at IS NULL
        AND substr(a.abs_path, 1, length(?1)) = ?1 AND a.file_name = 'document.md'`)
      .all(join(this.outputDir, 'project-documents') + sep);
    for (const { abs_path: path } of legacyDocuments) {
      if (existsSync(path)) await importPath(store, path, { claudeOutputDir: this.outputDir });
    }
    const found = await this.artifacts(); const stats = { ...found.stats, inserted: 0, updated: 0, unchanged: 0, failed: 0 };
    store.setState('claude.last_sweep_at', Math.floor(Date.now() / 1000));
    if (!found.available) { store.setState('claude.last_sweep_code', 'unavailable'); return { ...stats, available: false }; }
    if (!found.artifacts.length) { store.setState('claude.last_sweep_code', found.stats.errors ? 'entry_invalid' : 'ok'); return { ...stats, available: true }; }
    try { mkdirSync(this.outputDir, { recursive: true }); } catch { store.setState('claude.last_sweep_code', 'output_unavailable'); return { ...stats, failed: found.artifacts.length, available: true }; }
    for (const artifact of found.artifacts) {
      const path = join(this.outputDir, ...artifact.relPath.split('/'));
      if (!path.startsWith(this.outputDir + sep)) { stats.failed++; continue; }
      const previous = store.getState(artifact.stateKey);
      if (artifact.kind === 'frame' && previous && versionCompare(artifact.token, previous) < 0) { stats.unchanged++; continue; }
      const legacyPath = artifact.kind === 'code-file'
        ? join(this.outputDir, artifact.legacyRelPath) : null;
      const legacy = legacyPath && !store.byPathKey(path) ? store.byPathKey(legacyPath) : null;
      const past = previous ?? (legacy ? store.getState('claude.code.' + artifact.legacyRelPath) : null);
      if (artifact.kind === 'code-file' && past && Number(past.split(':')[0]) > artifact.at) { stats.unchanged++; continue; }
      if (artifact.freshAt != null) {
        const oldToken = past ?? store.getState('claude.file.' + artifact.relPath);
        const [time, rank] = oldToken?.split(':') ?? [];
        const row = store.byPathKey(path);
        const origin = row && store.originsOf(row.id).find((item) => item.collector === 'claude-app' && item.session_ref === artifact.sessionRef);
        const recorded = rank === undefined ? (origin?.occurred_at ?? 0) * 1000 : Number(time);
        if (recorded > artifact.freshAt || (recorded === artifact.freshAt && Number(rank) > artifact.rank)) {
          stats.unchanged++;
          continue;
        }
      }
      const titleKey = artifact.kind === 'frame' ? artifact.stateKey + '.title_mtime' : null;
      const knownTitleAt = titleKey ? Number(store.getState(titleKey) ?? 0) : 0;
      const metadataChanged = artifact.titleMtime != null && artifact.titleMtime > knownTitleAt;
      const title = knownTitleAt && !metadataChanged ? null : artifact.title;
      const temp = join(dirname(path), '.claude-' + process.pid + '-' + randomBytes(6).toString('hex') + '.tmp');
      try {
        mkdirSync(dirname(path), { recursive: true });
        const old = existsSync(path) ? readFileSync(path) : null;
        const onDisk = Boolean(old) && Buffer.from(old).equals(Buffer.from(artifact.body));
        // 사본은 카탈로그를 다시 만들어도 남는다. 사본만 보고 건너뛰면 새 카탈로그가 이 아티팩트를 영영 받지 못한다.
        if (onDisk && previous === artifact.token && !metadataChanged) { stats.unchanged++; continue; }
        if (!onDisk) { writeFileSync(temp, artifact.body, { mode: 0o600 }); renameSync(temp, path); }
        if (legacy) relocateClaudeCapture(store, legacy, path);
        const ingested = await collector.ingestFile(store, path, { collector: 'claude-app', provider: 'claude-app', sessionRef: artifact.sessionRef, sessionTitle: title, prompt: artifact.prompt, createdAt: artifact.occurredAt || Math.floor(Date.now() / 1000) });
        if (ingested.id) await collector.reindexArtifact(store, ingested.id); if (ingested.rule === 'inserted') stats.inserted++; else if (ingested.rule === 'updated') stats.updated++; else stats.unchanged++;
        if (ingested.id) {
          if (artifact.kind === 'code-file') finishClaudeRelocation(store, ingested.id);
          store.setState(artifact.stateKey, artifact.token);
          if (metadataChanged) store.setState(titleKey, artifact.titleMtime);
        }
      } catch { stats.failed++; try { unlinkSync(temp); } catch {} }
    }
    store.setState('claude.last_sweep_code', stats.failed ? 'partial' : found.stats.errors ? 'entry_invalid' : 'ok'); return { ...stats, available: true };
  }
}

export function claudeArtifactPath(uuid, outputDir = CLAUDE_APP_ARTIFACTS_DIR) { const safeUuid = uuidOf(uuid); return safeUuid ? join(outputDir, safeUuid + '.html') : null; }
