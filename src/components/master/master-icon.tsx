import type { ReactNode } from 'react';

const DRAWINGS = {
  /** Someone to talk to: a solid face with two eyes. */
  face: (
    <path
      fillRule="evenodd"
      d="M12 2c6.9 0 10 3.1 10 10s-3.1 10-10 10S2 18.9 2 12 5.1 2 12 2ZM9 8a1.4 1.4 0 0 0-1.4 1.4v2.7a1.4 1.4 0 0 0 2.8 0V9.4A1.4 1.4 0 0 0 9 8Zm6 0a1.4 1.4 0 0 0-1.4 1.4v2.7a1.4 1.4 0 0 0 2.8 0V9.4A1.4 1.4 0 0 0 15 8Z"
    />
  ),
  /** One in the middle, the work going around it. */
  orbit: (
    <>
      <circle cx="12" cy="12" r="3.6" />
      <path
        d="M9.1 3.48A9 9 0 0 1 20.8 13.9M14.9 20.52A9 9 0 0 1 3.2 10.1"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
      <circle cx="18.9" cy="17.8" r="2.2" />
      <circle cx="5.1" cy="6.2" r="2.2" />
    </>
  ),
  /** Tessera's mosaic, with one tile leading the others. */
  tiles: (
    <g transform="rotate(45 12 12)">
      <rect x="4" y="4" width="7.2" height="7.2" rx="1.6" />
      <g opacity="0.45">
        <rect x="12.8" y="4" width="7.2" height="7.2" rx="1.6" />
        <rect x="4" y="12.8" width="7.2" height="7.2" rx="1.6" />
        <rect x="12.8" y="12.8" width="7.2" height="7.2" rx="1.6" />
      </g>
    </g>
  ),
} satisfies Record<string, ReactNode>;

/** The Master's mark everywhere in the app. Name another drawing to change it. */
const MASTER_ICON: keyof typeof DRAWINGS = 'face';

export function MasterIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" className={className} data-icon={MASTER_ICON}>
      {DRAWINGS[MASTER_ICON]}
    </svg>
  );
}
