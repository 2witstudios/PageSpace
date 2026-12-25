import { describe, expect, it } from 'vitest';
import { parseContextRef } from '../buildContextRef';

describe('parseContextRef', () => {
  it('given a body contextRef in a ContextRef\'s shape, should keep the route type and its string ids only', () => {
    expect(parseContextRef({ routeType: 'page', pageId: 'p1', driveId: 'd1' })).toEqual({ routeType: 'page', pageId: 'p1', driveId: 'd1' });
    expect(parseContextRef({ routeType: 'drive', driveId: 'd1', pageId: 7 })).toEqual({ routeType: 'drive', driveId: 'd1' });
  });

  it('given anything else, should be no reference at all', () => {
    expect(parseContextRef(undefined)).toBeUndefined();
    expect(parseContextRef('drive')).toBeUndefined();
    expect(parseContextRef({ routeType: 'admin', driveId: 'd1' })).toBeUndefined();
  });
});
