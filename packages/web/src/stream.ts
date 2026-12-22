import { createStream } from './client/stream.ts';
import { db, pref, route, setPrefs } from './state.ts';

export { type ChannelView, takesOwn, headBefore, chipDefault } from './client/stream.ts';
export const {
  channelViews, channelView, setChannelView, showCardsOnce, showOwnOnce, viewLabel, streamConvIds, pickedThread, pickThread,
} = createStream({ db, pref, route, setPrefs });
