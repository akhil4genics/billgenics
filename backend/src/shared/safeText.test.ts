import { describe, expect, it } from 'vitest';
import { CONTROL_MESSAGE, LINK_MESSAGE, MARKUP_MESSAGE, containsLink, displayFileName, unsafeTextReason } from './safeText';

describe('containsLink', () => {
  it.each([
    'http://evil.com',
    'Free prizes https://bit.ly/x',
    'hxxp://evil.com',
    'ftp://files.example',
    'www.evil.com',
    'visit WWW.Evil.Com now',
    'evil.com',
    'Win at evil.xyz/claim',
    'sub.domain.co.uk',
    'mailto:someone',
    'javascript:alert(1)',
    'me@example.com',
    'evil[.]com',
    'evil (dot) com',
    'evil．com', // full-width dot
    'evil​.​com', // zero-width split
    'go to 192.168.1.10',
    'Mr.Smith', // accepted cost of the strict bare-domain rule
  ])('flags %j', (text) => {
    expect(containsLink(text)).toBe(true);
  });

  it.each([
    'Sarah & Tom — Wedding',
    'Summer 2026',
    'Trip 12.10.2026',
    'Ceremony at 12.30pm',
    'St. Kilda beach',
    'e.g. the ceremony, i.e. the good part',
    'U.S.A. road trip',
    'Version 2.0',
    'No. 5',
    'Great day. We loved it...',
    'Reception: Hotel Grand',
    "O'Brien-Smith",
    'José Ñandú',
    '結婚式',
    '👨‍👩‍👧 Family', // ZWJ emoji sequence
    'I <3 this',
    '5 < 6 and 7 > 2',
  ])('allows %j', (text) => {
    expect(unsafeTextReason(text)).toBeNull();
  });
});

describe('unsafeTextReason', () => {
  it('names the problem', () => {
    expect(unsafeTextReason('see evil.com')).toBe(LINK_MESSAGE);
    expect(unsafeTextReason('<a href="x">hi</a>')).toBe(MARKUP_MESSAGE);
    expect(unsafeTextReason('<script>')).toBe(MARKUP_MESSAGE);
    expect(unsafeTextReason('</b>')).toBe(MARKUP_MESSAGE);
    expect(unsafeTextReason('a\u0000b')).toBe(CONTROL_MESSAGE);
  });

  it('allows newlines and tabs only in multiline text', () => {
    expect(unsafeTextReason('line one\nline two')).toBe(CONTROL_MESSAGE);
    expect(unsafeTextReason('line one\r\n\tline two', { multiline: true })).toBeNull();
    expect(unsafeTextReason('line one\nevil.com', { multiline: true })).toBe(LINK_MESSAGE);
    expect(unsafeTextReason('a\u001bb', { multiline: true })).toBe(CONTROL_MESSAGE);
  });
});

describe('displayFileName', () => {
  it.each(['IMG_1234.jpg', 'DSC001.edited.jpg', 'Sarah & Tom 12.10.2026.png', 'clip.final.v2.mp4', 'noextension'])(
    'keeps %j',
    (name) => {
      expect(displayFileName(name)).toBe(name);
    }
  );

  it.each([
    ['www.evil.com.jpg', 'upload.jpg'],
    ['evil.com.jpg', 'upload.jpg'],
    ['visit evil.xyz now.png', 'upload.png'],
    ['<b>x</b>.jpg', 'upload.jpg'],
    ['https:evil.mp4', 'https:evil.mp4'],
  ])('%j → %j', (name, expected) => {
    expect(displayFileName(name)).toBe(expected);
  });
});
