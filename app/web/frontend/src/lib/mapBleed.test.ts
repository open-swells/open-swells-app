import { describe, expect, it } from 'vitest';
import { shouldBleed, type BleedEnvironment } from './mapBleed';

const iphoneSafari: BleedEnvironment = {
  iosWebKit: true,
  standalone: false,
  framed: false,
  portrait: true,
  screenWidth: 402,
};

describe('shouldBleed', () => {
  it('runs the map behind the bars in portrait iPhone Safari', () => {
    expect(shouldBleed(iphoneSafari)).toBe(true);
  });

  it.each<[string, Partial<BleedEnvironment>]>([
    ['other browsers', { iosWebKit: false }],
    ['the installed app', { standalone: true }],
    ['an iframe', { framed: true }],
    ['landscape', { portrait: false }],
    ['an iPad', { screenWidth: 820 }],
  ])('leaves %s alone', (_name, change) => {
    expect(shouldBleed({ ...iphoneSafari, ...change })).toBe(false);
  });
});
