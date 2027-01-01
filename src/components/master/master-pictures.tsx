'use client';

import { useState } from 'react';
import type { MasterPicture } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';

/** Screenshots side by side, each opening in full size. */
export function MasterPictures({ pictures }: { pictures: MasterPicture[] }) {
  return (
    <ul className="my-1 grid grid-cols-2 gap-2" data-testid="master-pictures">
      {pictures.map((picture) => <Picture key={picture.id} picture={picture} />)}
    </ul>
  );
}

function Picture({ picture }: { picture: MasterPicture }) {
  const [isGone, setIsGone] = useState(false);
  const source = `/api/master/pictures/${picture.id}`;
  return (
    <li className="min-w-0 only:col-span-2">
      {!isGone && (
        <a
          {...telemetryClickAttributes('master.picture.open', 'master')}
          href={source}
          target="_blank"
          rel="noreferrer"
          className="block overflow-hidden rounded-lg border border-(--divider) bg-(--tool-param-bg)"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img
            src={source}
            alt={picture.caption}
            onError={() => setIsGone(true)}
            className="h-56 w-full object-contain"
          />
        </a>
      )}
      <p className="mt-1 break-words text-xs text-(--text-secondary)">{picture.caption}</p>
    </li>
  );
}
