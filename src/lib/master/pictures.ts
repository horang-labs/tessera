import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveAgentReportedPath } from '@/lib/filesystem/path-environment';
import type { AgentEnvironment } from '@/lib/settings/types';
import { getTesseraDataPath } from '@/lib/tessera-data-dir';
import { MAX_PICTURE_BYTES } from './types';

/** What Telegram accepts as a photo. */
const MAX_BYTES = 10_000_000;
const MAX_SIDES = 10_000;
const MAX_KEPT = 200;
const LIFETIME_MS = 14 * 24 * 60 * 60_000;
const EXTENSIONS = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' } as const;
const ID_PATTERN = /^[0-9a-f-]{36}\.(png|jpg|gif|webp)$/;

type PictureType = keyof typeof EXTENSIONS;
export interface Picture { data: Buffer; mimeType: PictureType }

/** Read a picture an agent saved. The path is in the agent's own style. */
export async function readAgentPicture(
  agentPath: string,
  environment: AgentEnvironment,
): Promise<Picture> {
  if (!/^(\/|[A-Za-z]:[\\/]|\\\\)/.test(agentPath)) throw new Error(`${agentPath} is not an absolute path.`);
  const file = await resolveAgentReportedPath(agentPath, environment);
  const info = await stat(file).catch(() => null);
  if (!info?.isFile()) throw new Error(`There is no file ${agentPath}.`);
  if (info.size > MAX_BYTES) {
    throw new Error(`${agentPath} is too large (${Math.round(info.size / 1_000)} KB). Have it saved again under ${MAX_BYTES / 1_000} KB.`);
  }
  const data = await readFile(file);
  const shape = readShape(data);
  if (!shape) throw new Error(`${agentPath} is not a PNG or JPEG picture.`);
  if (shape.width + shape.height > MAX_SIDES) {
    throw new Error(`${agentPath} is too long (${shape.width}×${shape.height}). Have only the affected part captured.`);
  }
  return { data, mimeType: shape.mimeType };
}

/** A picture the user sent as base64, or null when it is none the model can look at. */
export function readSentPicture(base64: unknown): Picture | null {
  if (typeof base64 !== 'string' || base64.length > MAX_PICTURE_BYTES * 1.4) return null;
  const data = Buffer.from(base64, 'base64');
  const mimeType = readType(data);
  return mimeType && data.length <= MAX_PICTURE_BYTES ? { data, mimeType } : null;
}

/** Keep a copy, because agents save to temporary folders. Returns its ID. */
export async function keepPicture(picture: Picture): Promise<string> {
  const folder = getTesseraDataPath('master', 'pictures');
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await prune(folder);
  const id = `${randomUUID()}.${EXTENSIONS[picture.mimeType]}`;
  await writeFile(path.join(folder, id), picture.data, { mode: 0o600 });
  return id;
}

export function getKeptPicturePath(id: string): string {
  return getTesseraDataPath('master', 'pictures', id);
}

export async function readKeptPicture(id: string): Promise<Picture | null> {
  if (!ID_PATTERN.test(id)) return null;
  const data = await readFile(getKeptPicturePath(id)).catch(() => null);
  const mimeType = data && readType(data);
  return mimeType ? { data, mimeType } : null;
}

async function prune(folder: string): Promise<void> {
  const kept = (await Promise.all((await readdir(folder)).map(async (name) => {
    const file = path.join(folder, name);
    const info = await stat(file).catch(() => null);
    return info?.isFile() ? [{ file, at: info.mtimeMs }] : [];
  }))).flat().sort((a, b) => b.at - a.at);
  const oldest = Date.now() - LIFETIME_MS;
  await Promise.all(kept
    .filter(({ at }, index) => index >= MAX_KEPT - 1 || at < oldest)
    .map(({ file }) => unlink(file).catch(() => undefined)));
}

function readType(data: Buffer): PictureType | null {
  if (data.length < 12) return null;
  if (data.readUInt32BE(0) === 0x89504e47) return 'image/png';
  if (data.readUInt16BE(0) === 0xffd8) return 'image/jpeg';
  if (data.toString('latin1', 0, 4) === 'GIF8') return 'image/gif';
  return data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP'
    ? 'image/webp' : null;
}

function readShape(data: Buffer): { width: number; height: number; mimeType: PictureType } | null {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20), mimeType: 'image/png' };
  }
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8) return null;
  for (let at = 2; at + 9 < data.length && data[at] === 0xff;) {
    const marker = data[at + 1]!;
    // The frame header; C4, C8 and CC are other segments in the same range.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: data.readUInt16BE(at + 5), width: data.readUInt16BE(at + 7), mimeType: 'image/jpeg' };
    }
    at += marker === 0xff ? 1 : 2 + data.readUInt16BE(at + 2);
  }
  return null;
}
