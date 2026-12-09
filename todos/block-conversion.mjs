import {photoWrapTargets} from './photo-conversion.mjs';
export const conversionTypes = [
  'page','paragraph','heading1','heading2','heading3','bullet','number','todo',
  'quote','code','divider','photo','toggle','toggleHeading1','toggleHeading2','toggleHeading3',
];
const known = new Set(conversionTypes);
const atom = new Set(['page','divider','photo']);
const allowed = reason => ({allowed:true, reason});
const blocked = reason => ({allowed:false, reason});
export function blockConversion(from, to, {
  text = '', hasChildren = false, hasStoredMedia = false, hasDiscussion = false,
  group = false, safePageInverse = false,
} = {}) {
  if (!known.has(from) || !known.has(to)) return blocked('Unknown block type.');
  if (from === to) return allowed('same');
  if (group && (atom.has(from) || atom.has(to)))
    return blocked('Convert this block individually.');
  if (from === 'page' && !safePageInverse)
    return blocked('Keep this page to preserve its links, conversations, and sharing.');
  if (from === 'photo' && hasStoredMedia) return photoWrapTargets.has(to)
    ? allowed('image-wrap') : blocked('Choose a block type that can contain the photo.');
  if (to === 'page' && text.length > 500)
    return blocked('Shorten the page title to at most 500 characters first.');
  if (to === 'divider' || to === 'photo') {
    if (hasChildren) return blocked('Move the child blocks before changing this block type.');
    if (text.trim()) return blocked('Move the text to another block before changing this block type.');
    if (hasStoredMedia) return blocked('This block already has an image. Keep it to preserve the image.');
    if (hasDiscussion) return blocked('Keep this block to preserve its conversation.');
  }
  return allowed('in-place');
}
