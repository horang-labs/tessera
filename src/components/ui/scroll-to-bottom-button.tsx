'use client';

import { ArrowDown } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Button } from './button';
import { telemetryTargetAttributes } from '@/lib/telemetry/ui-click';
import type { TelemetryTarget } from '@/lib/telemetry/ui-click';

interface ScrollToBottomButtonProps {
  onClick: () => void;
  title: string;
  showLabel?: boolean;
  className?: string;
  testId?: string;
  telemetryTarget?: TelemetryTarget;
}

export function ScrollToBottomButton({
  onClick,
  title,
  showLabel = false,
  className,
  testId = 'scroll-to-bottom-button',
  telemetryTarget,
}: ScrollToBottomButtonProps) {
  return (
    <Button
      {...telemetryTargetAttributes(telemetryTarget)}
      type="button"
      variant="outline"
      size={showLabel ? 'default' : 'icon'}
      className={cn(
        'absolute bottom-4 left-1/2 z-10 h-9 w-9 -translate-x-1/2 rounded-full border-(--divider) bg-(--chat-bg)/95 text-(--text-secondary) shadow-[0_10px_24px_rgba(0,0,0,0.14),0_1px_4px_rgba(0,0,0,0.10)] backdrop-blur transition-[background-color,color,opacity,transform] duration-200 hover:bg-(--sidebar-hover) hover:text-(--text-primary)',
        showLabel && 'left-auto right-3 h-11 w-auto translate-x-0 px-4',
        className,
      )}
      onClick={onClick}
      title={title}
      aria-label={title}
      data-testid={testId}
    >
      {showLabel ? title : <ArrowDown className="h-4 w-4" />}
    </Button>
  );
}
