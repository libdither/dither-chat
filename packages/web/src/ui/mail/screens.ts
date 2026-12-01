/** Mail's screens, as one chunk loaded the first time mail is drawn in a chat or a mail list opens (lazy.tsx). */
export { MailSidebar } from './MailSidebar.tsx';
export { MailSearchGroup } from './MailSearch.tsx';
export { ComposerLayer, DraftPill, InPlaceComposer } from './Composer.tsx';
export { MailKeepSection } from './MailKeep.tsx';
export { MailSenderBar } from './SenderBar.tsx';
export { ChatMailBody, MailThreadActions, loadMailPictures, mailMessageItems, threadFiling } from './ChatMail.tsx';
export { editFromChat, sendFromChat } from '../../mail/chatsend.ts';
export { deleteDraft, dismissSend, sendNow, undoSend } from '../../mail/drafts.ts';
