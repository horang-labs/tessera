'use client';

import { useState } from 'react';
import { PreviewMarkdownImage } from '@/components/chat/preview-markdown-image';
import { useI18n } from '@/lib/i18n';
import type { MasterPicture } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';

/** Pictures side by side, each opening in full size over the app. */
export function MasterPictures({ pictures }: { pictures: MasterPicture[] }) {
  return (
    <ul className="my-1 grid grid-cols-2 gap-2" data-testid="master-pictures">
      {pictures.map((picture) => <Picture key={picture.id} picture={picture} />)}
    </ul>
  );
}

function Picture({ picture }: { picture: MasterPicture }) {
  const { t } = useI18n();
  const [isGone, setIsGone] = useState(false);
  const source = `/api/master/pictures/${picture.id}`;
  return (
    <li className="min-w-0 only:col-span-2">
      {!isGone && (
        // `onErrorCapture`: a picture's failure to load does not bubble.
        <div
          {...telemetryClickAttributes('master.picture.open', 'master')}
          onErrorCapture={() => setIsGone(true)}
          className="overflow-hidden rounded-lg border border-(--divider) bg-(--tool-param-bg)"
        >
          <PreviewMarkdownImage src={source} alt={picture.caption} className="h-56 w-full object-contain" />
        </div>
      )}
      {(picture.caption || isGone) && (
        <p className="mt-1 break-words text-xs text-(--text-secondary)">{picture.caption || t('master.pictureGone')}</p>
      )}
    </li>
  );
}
