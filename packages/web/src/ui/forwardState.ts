/** Message currently being forwarded, kept in a leaf so Forward.tsx (and markdown.ts) stay out of the startup chunk. */
import { signal } from '@preact/signals';
import type * as P from '@dither-chat/protocol';

export const forwarding = signal<P.MessageView | null>(null);
