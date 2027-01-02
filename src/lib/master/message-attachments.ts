import {
  buildMessageInputDisplayContent,
  dropAttachmentPlaceholders,
  type AttachmentContentItem,
  type FileAttachmentContent,
  type ImageAttachmentContent,
} from '@/lib/chat/attachment-content';

export interface OutgoingMessage {
  text: string;
  pictures: string[];
  files: string[];
}

/** What the message box holds, as the Master receives it. */
export function buildMasterMessage(text: string, attachments: AttachmentContentItem[]): OutgoingMessage {
  const images = attachments.filter((item): item is ImageAttachmentContent => item.kind === 'image');
  const files = attachments.filter((item): item is FileAttachmentContent => item.kind === 'file');
  const named = buildMessageInputDisplayContent(text, files) as string;
  // One picture needs no number. Several are counted in the order they are shown.
  const numbered = images.length === 1
    ? dropAttachmentPlaceholders(named, images)
    : named.replace(/\[📷 (\d+)\]/gu, (marker, id) => {
        const index = images.findIndex((image) => image.id === Number(id));
        return index < 0 ? marker : `[📷 ${index + 1}]`;
      });
  return {
    text: numbered.trim(),
    pictures: images.map((image) => image.base64),
    files: files.map((file) => file.serverPath),
  };
}
