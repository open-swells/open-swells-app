import { describe, expect, it } from 'vitest';
import { withViewParams } from './share';

describe('withViewParams', () => {
  it('keeps the model and day the viewer is on', () => {
    expect(withViewParams('https://openswells.com/surf-spots/pipeline', { model: 'sfno', day: '2026-12-12' })).toBe(
      'https://openswells.com/surf-spots/pipeline?model=sfno&day=2026-12-12',
    );
  });

  it('leaves out the default model, no day, and malformed days', () => {
    expect(withViewParams('https://openswells.com/forecast/46221?model=sfno&day=2026-12-12', { model: 'noaa', day: null })).toBe(
      'https://openswells.com/forecast/46221',
    );
    expect(withViewParams('https://openswells.com/surf-spots/pipeline', { model: null, day: 'tomorrow' })).toBe(
      'https://openswells.com/surf-spots/pipeline',
    );
  });
});
