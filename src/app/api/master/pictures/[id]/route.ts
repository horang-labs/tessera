import { NextResponse, type NextRequest } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import { getMasterHost } from '@/lib/master/host';
import { readKeptPicture } from '@/lib/master/pictures';

/** A picture the Master showed the user. */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const auth = await requireAuthenticatedUserId(request);
  if ('response' in auth) return auth.response;
  const picture = await getMasterHost(auth.userId) && await readKeptPicture((await params).id);
  if (!picture) return NextResponse.json({ error: 'Not found' }, { status: 404 });
  return new NextResponse(new Uint8Array(picture.data), {
    headers: {
      'content-type': picture.mimeType,
      'cache-control': 'private, max-age=86400, immutable',
      'x-content-type-options': 'nosniff',
    },
  });
}
