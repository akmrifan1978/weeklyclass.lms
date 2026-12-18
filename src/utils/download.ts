import { Platform } from 'react-native';

/**
 * Handing a generated file to the person who asked for it.
 *
 * Two different acts wearing one name. On the web the browser owns the
 * filesystem, so the file is offered as a download. On a phone there is no file
 * picker without another dependency, so it is shared instead — which puts it
 * wherever the person actually wants it, usually WhatsApp or Drive.
 */
export async function saveTextFile(
  filename: string,
  contents: string,
  mimeType = 'text/csv;charset=utf-8;'
): Promise<void> {
  if (Platform.OS === 'web') {
    const blob = new Blob([contents], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.click();
    URL.revokeObjectURL(url);
    return;
  }

  const { File, Paths } = await import('expo-file-system');
  const Sharing = await import('expo-sharing');
  const file = new File(Paths.cache, filename);
  // Rewritten each time rather than appended to: an export is a snapshot of the
  // list as it stands now, not an accumulating log.
  if (file.exists) file.delete();
  file.create();
  file.write(contents);
  await Sharing.shareAsync(file.uri, { mimeType: mimeType.split(';')[0] });
}

/**
 * Putting a generated document in front of the print dialog, where every
 * browser offers Save as PDF.
 *
 * NO PDF LIBRARY. The browser already carries one, and 400-900 KB of
 * dependency to reproduce what Ctrl+P does is not a trade worth making in an
 * app that is already slow to start. The cost is one extra choice: the person
 * picks "Save as PDF" in the dialog rather than being handed a file.
 *
 * It prints from a hidden iframe rather than a new window. A popup blocker
 * stops window.open often enough to matter, and an iframe on the same origin
 * is never blocked.
 */
export async function printDocument(filename: string, html: string): Promise<void> {
  if (Platform.OS !== 'web') {
    // No print dialog on a phone without another dependency. The document is
    // handed over as a file instead, which lands wherever the person shares it
    // and opens in a browser that does have one.
    await saveTextFile(filename, html, 'text/html;charset=utf-8;');
    return;
  }

  const frame = document.createElement('iframe');
  frame.setAttribute('aria-hidden', 'true');
  frame.style.position = 'fixed';
  frame.style.right = '0';
  frame.style.bottom = '0';
  frame.style.width = '0';
  frame.style.height = '0';
  frame.style.border = '0';
  document.body.appendChild(frame);

  const view = frame.contentWindow;
  if (!view) {
    frame.remove();
    throw new Error('Could not open the print view.');
  }

  view.document.open();
  view.document.write(html);
  view.document.close();

  // Taking the frame away while the dialog is still open cancels the job in
  // some browsers, so it goes when printing ends - or after a minute, for the
  // browsers that never fire the event.
  let gone = false;
  const cleanUp = (): void => {
    if (gone) return;
    gone = true;
    frame.remove();
  };
  view.addEventListener('afterprint', cleanUp);
  setTimeout(cleanUp, 60000);

  view.focus();
  view.print();
}

/**
 * A filename that survives every filesystem it might land on.
 *
 * Arabic and Tamil are kept — an organiser naming an event in Tamil should get
 * a Tamil filename — while the punctuation Windows refuses is not.
 */
export function safeFilename(name: string, extension: string): string {
  const base = name
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80);
  return `${base || 'export'}.${extension}`;
}
