/**
 * Link and markup detection for user-written text (album names, descriptions, people's names…).
 * Such text is shown to other people and placed in emails, where mail clients turn anything that
 * looks like a web address into a clickable link — so a "name" must not be able to carry one.
 * Pure TypeScript, no Node or DOM APIs: the backend enforces it, the frontend may pre-check.
 */

export const LINK_MESSAGE =
  "Links, web and email addresses aren't allowed here. If this isn't a link, add a space after the full stop.";
export const MARKUP_MESSAGE = "HTML isn't allowed here.";
export const CONTROL_MESSAGE = 'This contains characters that are not allowed.';

/** Zero-width and bidi-control characters: invisible, used to split a domain so filters miss it. */
const INVISIBLE = /[­​-‏‪-‮⁠-⁤﻿]/g;
/** "evil[.]com", "evil (dot) com" → "evil.com". */
const DEFANGED_DOT = /\s*[[({]\s*(?:\.|dot)\s*[\])}]\s*/gi;

/** `scheme://`, `www.`, and the scheme-only forms that need no slashes. */
const EXPLICIT_LINK = /[a-z][a-z0-9+.-]*:\/\/|(?:^|[^a-z0-9])www\.|(?:^|[^a-z])(?:mailto|javascript|vbscript):/i;
/** `label.tld` with an alphabetic TLD: "evil.com", "a.b.co.uk", "bit.ly/x". Not "12.30pm", "e.g.", "U.S.A". */
const BARE_DOMAIN = /[a-z0-9][a-z0-9-]*\.(?:[a-z0-9-]+\.)*[a-z]{2,24}(?![a-z0-9])/i;
const IPV4 = /(?:^|[^0-9.])\d{1,3}(?:\.\d{1,3}){3}(?![0-9.])/;
/** An opening/closing tag or comment. "<3" and "a < b" are left alone. */
const MARKUP = /<\s*[a-z/!]/i;

/** The form the checks run on: compatibility-normalised (full-width "．" → "."), nothing invisible. */
function canonical(value: string): string {
  return value.normalize('NFKC').replace(INVISIBLE, '').replace(DEFANGED_DOT, '.');
}

export function containsLink(value: string): boolean {
  const text = canonical(value);
  return EXPLICIT_LINK.test(text) || BARE_DOMAIN.test(text) || IPV4.test(text);
}

export function containsMarkup(value: string): boolean {
  return MARKUP.test(canonical(value));
}

/**
 * Why `value` may not be stored as display text, or null when it is fine. `multiline` allows
 * newlines and tabs (descriptions); every other control character is always refused.
 */
export function unsafeTextReason(value: string, { multiline = false }: { multiline?: boolean } = {}): string | null {
  const control = multiline ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/ : /[\u0000-\u001f\u007f]/;
  if (control.test(value)) return CONTROL_MESSAGE;
  if (containsMarkup(value)) return MARKUP_MESSAGE;
  if (containsLink(value)) return LINK_MESSAGE;
  return null;
}

/** In a file stem only well-known TLDs count as a domain, since "name.edited" is a normal stem. */
const FILE_STEM_DOMAIN =
  /[a-z0-9][a-z0-9-]*\.(?:com|net|org|info|biz|io|co|me|ly|xyz|top|site|online|shop|store|club|live|link|click|app|dev|ru|cn|tk|ml|ga|cf|gq|cc|ws|su|pw|icu|vip|win|bid|loan|work|website|space|fun|buzz|cyou|sbs|uk|au|us|in|de|fr|br|to|gg|tv)(?![a-z0-9])/i;

/**
 * A file name to store and show. Upload names are not typed by the user and a strange one must
 * never fail an upload, so a name carrying a link is replaced rather than refused. Only the stem
 * is judged, and only for explicit links or a domain before the extension ("www.evil.com.jpg",
 * "evil.com.jpg") — "IMG_1234.jpg" and "DSC001.edited.jpg" are ordinary names.
 */
export function displayFileName(fileName: string, fallbackStem = 'upload'): string {
  const dot = fileName.lastIndexOf('.');
  const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
  const ext = dot > 0 ? fileName.slice(dot) : '';
  const text = canonical(stem);
  const linkLike = EXPLICIT_LINK.test(text) || IPV4.test(text) || FILE_STEM_DOMAIN.test(text) || MARKUP.test(text);
  return linkLike ? `${fallbackStem}${ext}` : fileName;
}
