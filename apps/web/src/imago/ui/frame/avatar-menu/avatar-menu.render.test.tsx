import { renderToStaticMarkup } from 'react-dom/server';
import { describe, test } from 'vitest';
import { assert } from 'riteway/vitest';
import { findElement } from '../../test-support/find-element';
import { renderAvatarMenu, type AvatarMenuRenderProps } from './avatar-menu.render';
import type { CreditsCard } from './avatar-menu-model';

const card: CreditsCard = { plan: 'Pro', total: 1240, nextGrant: { amount: 900, on: 'Dec 3' }, billedTo: null };

const props = (overrides: Partial<AvatarMenuRenderProps> = {}): AvatarMenuRenderProps => ({
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  image: null,
  open: true,
  onToggle: () => {},
  onPick: () => {},
  theme: <div role="radiogroup" aria-label="Theme" />,
  textSize: <div role="group" aria-label="Text size" />,
  onSignOut: () => {},
  signingOut: false,
  credits: card,
  canBuyCredits: true,
  stripeBilling: true,
  onFeedback: () => {},
  verifyEmail: null,
  ...overrides,
});

const markup = (overrides: Partial<AvatarMenuRenderProps> = {}) => renderToStaticMarkup(renderAvatarMenu(props(overrides)));

/** The menu's rows in order: links by href, the theme and text-size groups and buttons by text. */
const rows = (html: string) =>
  [...html.matchAll(/<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>|<div role="(?:radiogroup|group)" aria-label="(Theme|Text size)"|<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(
    ([, href, anchor, theme, button]) => (theme ?? (button ? button.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() : `${anchor.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()} → ${href}`)),
  );

describe('renderAvatarMenu()', () => {
  test('the account rows, in the board order', () => {
    assert({
      given: 'the menu open for Ada Lovelace with billing on',
      should: 'offer Account, Personalization, Usage, Billing (Pro), Settings, Feedback, the theme, the text size and Log out, in that order',
      actual: rows(markup()),
      expected: [
        'Buy credits → /account/usage',
        'Account → /account/profile',
        'Personalization → /account/personalization',
        'Usage → /account/usage',
        'Billing (Pro) → /account/billing',
        'Settings → /account',
        'Feedback',
        'Theme',
        'Text size',
        'Log out',
      ],
    });
  });

  test('the iOS app with StoreKit', () => {
    const shown = rows(markup({ canBuyCredits: true, stripeBilling: false }));
    assert({
      given: 'the Apple billing channel (App Store guideline 3.1.1)',
      should: 'keep Buy credits (it sells App Store packs on Usage) and drop the Stripe Billing row',
      actual: [shown.includes('Buy credits → /account/usage'), shown.some((row) => row.includes('/account/billing'))],
      expected: [true, false],
    });
  });

  test('an iOS binary without StoreKit', () => {
    const html = markup({ canBuyCredits: false, stripeBilling: false });
    const shown = rows(html);
    assert({
      given: 'a cloud build where no store may sell',
      should: 'keep the balance and Usage but offer no Buy credits and no Billing row',
      actual: [
        html.includes('1,240 credits'),
        shown.includes('Usage → /account/usage'),
        shown.includes('Buy credits → /account/usage'),
        shown.some((row) => row.includes('/account/billing')),
      ],
      expected: [true, true, false, false],
    });
  });

  test('the name, the email and the credits card', () => {
    const html = markup();

    assert({
      given: 'the menu open for Ada Lovelace with a credit balance',
      should: 'name the avatar control and show the name and email',
      actual: [/<summary[^>]*aria-label="Account menu"/.test(html), html.includes('>Ada Lovelace<'), html.includes('ada@example.com')],
      expected: [true, true, true],
    });
  });

  test('the credits card tells the rollover truth', () => {
    const cardText = (credits: CreditsCard) =>
      /<li[^>]*data-credits-card=""[^>]*>([\s\S]*?)<\/li>/
        .exec(markup({ credits }))?.[1]
        ?.replace(/<[^>]+>/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();

    assert({
      given: 'a Pro balance of 1,240 credits with 900 more arriving on Dec 3',
      should: 'head it Credits · Pro, show the one total, the next grant and Buy credits, and nothing else',
      actual: cardText(card),
      expected: 'Credits Pro 1,240 credits 900 more on Dec 3 Buy credits',
    });
  });

  test('no meter, no reset and no per-bucket lines', () => {
    const html = markup();

    assert({
      given: 'the balance card',
      should: 'draw no progress meter and no reset wording, nor split out bonus or reserved lines',
      actual: [html.includes('progressbar'), /reset/i.test(html), html.includes('bonus'), html.includes('reserved')],
      expected: [false, false, false, false],
    });
  });

  test('credits billed to an agent’s owner', () => {
    const html = markup({ credits: { ...card, billedTo: 'Grace Hopper' } });
    assert({
      given: 'a claimed agent, where purchases are allowed',
      should: 'name who pays, and offer neither Buy credits nor Billing: the wallet is not its own',
      actual: [html.includes('Billed to Grace Hopper'), html.includes('Buy credits'), html.includes('Billing')],
      expected: [true, false, false],
    });
  });

  test('a one-time grant', () => {
    assert({
      given: 'a free balance with no next grant',
      should: 'show the total with no "more on" line',
      actual: markup({ credits: { plan: 'Free', total: 40, nextGrant: null, billedTo: null } }).includes('more on'),
      expected: false,
    });
  });

  test('no Billing row and no card without billing', () => {
    const html = markup({ credits: null });

    assert({
      given: 'billing off or the balance not loaded',
      should: 'leave out the card, the Billing row and the Usage figure',
      actual: [html.includes('data-credits-card'), html.includes('Billing'), rows(html).includes('Usage → /account/usage')],
      expected: [false, false, true],
    });
  });

  test('the Verify Email row first while the email is unverified', () => {
    const html = markup({ verifyEmail: { onVerify: () => {} } });

    assert({
      given: 'an unverified email',
      should: 'put a Verify Email row with an Unverified tag at the top of the menu',
      actual: [rows(html)[0], html.includes('>Unverified<')],
      expected: ['Verify Email Unverified', true],
    });
  });

  test('no organizations group yet, and no way back to classic (IMX-4.5)', () => {
    const html = markup();

    assert({
      given: 'the menu for an account with no organization rows yet',
      should: 'leave out the Organizations group and any link to classic',
      actual: [html.includes('Organizations'), html.includes('Classic')],
      expected: [false, false],
    });
  });

  test('before the profile loads', () => {
    const html = markup({ name: null, email: null });

    assert({
      given: 'no name yet',
      should: 'keep the menu and its rows, with no name line',
      actual: [html.includes('data-account-name'), rows(html).length],
      expected: [false, 10],
    });
  });

  test('Log out is disabled while signing out', () => {
    assert({
      given: 'Log out pressed, so the menu is signing out',
      should: 'disable the Log out button',
      actual: /<button[^>]*disabled=""[^>]*>\s*Log out/.test(markup({ signingOut: true })),
      expected: true,
    });
  });

  test('Show me around', () => {
    let started = 0;
    let picked = 0;
    const row = (over: Partial<Parameters<typeof props>[0]>) => findElement<{ onClick?: () => void }>(
      renderAvatarMenu(props(over)),
      (element) => element.type === 'button' && element.props.children === 'Show me around',
    );
    const shown = row({ onShowAround: () => (started += 1), onPick: () => (picked += 1) });
    shown?.props.onClick?.();
    assert({
      given: 'the first conversation on for the person, and off',
      should: 'offer the tour, closing the menu as it starts, and otherwise not mention it',
      actual: [started, picked, row({})],
      expected: [1, 1, undefined],
    });
  });

  test('picking Feedback runs the feedback action', () => {
    let opened = 0;
    let picked = 0;
    const button = findElement<{ onClick?: () => void }>(
      renderAvatarMenu(props({ onFeedback: () => (opened += 1), onPick: () => (picked += 1) })),
      (element) => element.type === 'button' && element.props.children === 'Feedback',
    );
    button?.props.onClick?.();

    assert({
      given: 'the Feedback row pressed',
      should: 'close the menu and open the feedback dialog once',
      actual: [opened, picked],
      expected: [1, 1],
    });
  });
});

describe('the text-size control', () => {
  test('right after the theme, in the rail menu and the phone drawer\u2019s alike', () => {
    const after = (html: string) => {
      const listed = rows(html);
      return listed[listed.indexOf('Theme') + 1];
    };

    assert({
      given: 'the menu behind the rail avatar and behind the phone drawer\u2019s account',
      should: 'hold the text-size control in the row after the theme switcher in both',
      actual: [after(markup()), after(markup({ drawer: true }))],
      expected: ['Text size', 'Text size'],
    });
  });
});

describe('the phone drawer\u2019s account', () => {
  test('the avatar beside the name, opening upwards', () => {
    const html = markup({ drawer: true });
    assert({
      given: 'the menu in the drawer footer',
      should: 'draw the avatar and the name in the summary named Account menu, with no rail tooltip',
      actual: [html.includes('aria-label="Account menu"'), html.includes('data-rail-tooltip'), html.includes('bottom-full')],
      expected: [true, false, true],
    });
  });
});

describe('avatar menu without optional account details', () => {
  test('a name without an email shows no email line', () => {
    const html = markup({ email: null });
    assert({
      given: 'a profile with a name but no email',
      should: 'show the name and no email',
      actual: [html.includes('Ada Lovelace'), html.includes('ada@example.com')],
      expected: [true, false],
    });
  });

  test('credits with no plan show no plan line and a bare Billing row', () => {
    const html = markup({ credits: { ...card, plan: null } });
    assert({
      given: 'credits with no plan name',
      should: 'label the billing row "Billing" with no plan in brackets',
      actual: [html.includes('Billing ('), rows(html).some((row) => row.startsWith('Billing →'))],
      expected: [false, true],
    });
  });
});
