import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { SWITCH_NOTICE, WHATS_NEW_URL, WHERE_DID_IT_GO_URL, showsNotice } from './switch-notice-model';

describe('showsNotice', () => {
  test('the server says show', () => {
    assert({
      given: 'GET /api/onboarding/switch-notice answering show: true',
      should: 'show the card',
      actual: showsNotice({ show: true }),
      expected: true,
    });
  });

  test('anything else', () => {
    assert({
      given: 'a dismissal, nothing loaded yet, or an error body',
      should: 'show nothing rather than flash the card at someone who dismissed it',
      actual: [showsNotice({ show: false }), showsNotice(undefined), showsNotice({ error: 'x' }), showsNotice({ show: 'yes' })],
      expected: [false, false, false, false],
    });
  });
});

describe('switch notice addresses', () => {
  test('the route and the two pages it links', () => {
    assert({
      given: 'the card',
      should: "read apps/web's route and link the public blog post and the Where did X go? page",
      actual: [SWITCH_NOTICE, WHATS_NEW_URL, WHERE_DID_IT_GO_URL],
      expected: [
        '/api/onboarding/switch-notice',
        'https://pagespace.ai/blog/the-new-pagespace',
        'https://pagespace.ai/docs/where-did-it-go',
      ],
    });
  });
});
