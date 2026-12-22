/** Derived views share the synchronous versions in model/cache.ts. Keep existing imports stable. */
export * from './model/identity.ts';
export * from './model/conversation.ts';
export {
  frozenPlaceOf,
  communityOfSpace,
  rootCommunity,
  placeConv,
  communitiesOf,
  attachmentLimitFor,
  crumbs,
  spaceChildren,
  firstChannel,
  placesAbove,
  placePref,
  type RailEntry,
  railEntries,
  allCommunities,
  convsUnder,
  channelsUnder,
  activityOfSpace,
  memberOf,
  categoriesOf,
  parentFolder,
  folderLeaves,
  folderConvs,
} from './model/places.ts';
export * from './model/links.ts';
export * from './model/rules.ts';
export * from './model/unread.ts';
export * from './model/inbox.ts';
