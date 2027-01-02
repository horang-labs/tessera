import { NextResponse, type NextRequest } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import logger from '@/lib/logger';
import { getAgentEnvironment } from '@/lib/cli/spawn-cli';
import { formatPathForAgentDisplay } from '@/lib/filesystem/path-environment';
import { getMasterHost, type MasterHost } from '@/lib/master/host';
import { getKeptPicturePath, keepPicture, readSentPicture, type Picture } from '@/lib/master/pictures';
import { MAX_MESSAGE_CHARS, MAX_MESSAGE_PICTURES } from '@/lib/master/types';

const MAX_FILES = 20;
const MAX_PATH_CHARS = 1_000;

function readText(body: Record<string, unknown>, key: string): string {
  return typeof body[key] === 'string' ? body[key].trim() : '';
}

async function handle(
  request: NextRequest,
  action: (host: MasterHost) => object | null | Promise<object | null>,
): Promise<NextResponse> {
  const auth = await requireAuthenticatedUserId(request);
  if ('response' in auth) return auth.response;
  try {
    const host = await getMasterHost(auth.userId);
    if (!host) return NextResponse.json({ error: 'The Master is not running' }, { status: 503 });
    const result = await action(host);
    return result
      ? NextResponse.json(result)
      : NextResponse.json({ error: 'Invalid request' }, { status: 400 });
  } catch (error) {
    logger.error({ error }, 'Master request failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export function GET(request: NextRequest) {
  return handle(request, ({ master }) => master.snapshot());
}

export function POST(request: NextRequest) {
  return handle(request, async ({ master, telegram }) => {
    const body = await request.json().catch(() => null) as Record<string, unknown> | null;
    switch (body?.action) {
      case 'send': {
        const text = readText(body, 'text');
        const given = Array.isArray(body.pictures) ? body.pictures : [];
        const files = (Array.isArray(body.files) ? body.files : []).filter((file): file is string => (
          typeof file === 'string' && file.length <= MAX_PATH_CHARS && !/[\r\n]/.test(file)
        )).slice(0, MAX_FILES);
        if ((!text && !given.length && !files.length) || text.length > MAX_MESSAGE_CHARS) return null;
        const pictures = given.length <= MAX_MESSAGE_PICTURES ? given.map(readSentPicture) : [null];
        if (!pictures.every((picture): picture is Picture => picture !== null)) return null;
        const environment = await getAgentEnvironment(master.userId);
        const ids: string[] = [];
        for (const picture of pictures) ids.push(await keepPicture(picture));
        await master.send(
          text,
          'app',
          pictures.map(({ mimeType }, index) => ({ path: getKeptPicturePath(ids[index]!), mimeType })),
          {
            jobId: readText(body, 'jobId'),
            sessionId: readText(body, 'sessionId'),
            pictures: ids.map((id) => ({ id, caption: '' })),
            files: [...ids.map((id) => formatPathForAgentDisplay(getKeptPicturePath(id), environment)), ...files],
          },
        );
        return { ok: true };
      }
      case 'decide': {
        const text = readText(body, 'text');
        if (text.length > MAX_MESSAGE_CHARS || (!text && typeof body.option !== 'number')) return null;
        return {
          ok: await master.decide(
            readText(body, 'decisionId'), text ? { text } : { option: Number(body.option) }, 'app',
          ),
        };
      }
      case 'stop':
        master.stop();
        return { ok: true };
      case 'new':
        await master.newConversation();
        return { ok: true };
      case 'configure':
        master.configure(body.config);
        return { ok: true };
      case 'permission':
        if (typeof body.requestId !== 'string' || typeof body.allow !== 'boolean') return null;
        return { ok: await master.answerPermission(body.requestId, body.allow) };
      case 'put_away':
      case 'bring_back': {
        const job = master.jobs.get(readText(body, 'jobId'));
        if (!job || job.state === 'active') return null;
        master.jobs.update(job, { putAway: body.action === 'put_away' });
        return { ok: true };
      }
      case 'note_save': {
        const text = readText(body, 'text');
        const current = master.notes.list().find((note) => note.id === body.noteId);
        if (!text || (body.noteId && !current)) return null;
        master.saveNote({ kind: 'rule', ...current, text });
        return { ok: true };
      }
      case 'note_remove':
        master.removeNote(readText(body, 'noteId'));
        return { ok: true };
      case 'note_undo':
        return { ok: master.undoNote(readText(body, 'entryId')) };
      case 'pair':
        telegram.startPairing();
        return { ok: true };
      case 'unpair':
        telegram.unpair();
        return { ok: true };
      default:
        return null;
    }
  });
}
