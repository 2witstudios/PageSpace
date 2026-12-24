import { describe, expect, it } from 'vitest';
import { renderApprovalMail, type ApprovalMail } from '../render-approval-mail';

const origin = 'https://gmail.googleapis.com:443';
const send = '/gmail/v1/users/me/messages/send';
const json = { 'Content-Type': 'application/json' };
const bytes = (text: string) => new TextEncoder().encode(text);
const encoded = (message: string) => Buffer.from(message, 'utf8').toString('base64url');
const lines = (...given: string[]) => given.join('\r\n');

const render = (body: string, over: Partial<Parameters<typeof renderApprovalMail>[0]> = {}) =>
  renderApprovalMail({ method: 'POST', origin, path: send, headers: json, body: bytes(body), ...over });
const read = (message: string) => render(JSON.stringify({ raw: encoded(message) }));
const opened = (mail: ApprovalMail | undefined) => {
  if (mail?.kind !== 'message') throw new Error(`not a message: ${mail?.kind}`);
  return { ...mail, fields: mail.fields.map(({ name, value }) => [name, value.text]), text: mail.text?.text ?? null, html: mail.html?.text ?? null,
    otherHeaders: mail.otherHeaders?.text ?? null, attachments: mail.attachments.map(({ name, type, bytes: size }) => ({ name: name?.text ?? null, type: type.text, bytes: size })) };
};
const multipart = (kind: string, ...parts: string[]) =>
  lines('To: a@example.com', `Content-Type: multipart/${kind}; boundary="b1"`, '', ...parts.flatMap((part) => ['--b1', part]), '--b1--', '');
const plain = lines('Content-Type: text/plain; charset=utf-8', '', 'Hello there');
const html = (source: string) => lines('Content-Type: text/html; charset=utf-8', '', source);

describe('renderApprovalMail', () => {
  it('should show every recipient, the subject and the text', () => {
    const mail = opened(read(lines('Bcc: c@example.com', 'To: a@example.com,', ' z@example.com', 'Cc: b@example.com', 'Subject: Hi', 'MIME-Version: 1.0', '', 'Hello', 'there')));
    expect(mail).toEqual({
      kind: 'message', draft: false, text: 'Hello\nthere', html: null, attachments: [], otherHeaders: null, notes: [],
      fields: [['To', 'a@example.com, z@example.com'], ['Cc', 'b@example.com'], ['Bcc', 'c@example.com'], ['Subject', 'Hi']],
    });
  });

  it.each([
    ['another site', { origin: 'https://example.com:443' }],
    ['another Gmail call', { path: '/gmail/v1/users/me/messages/m1/trash' }],
    ['a read', { method: 'GET' }],
    ['a POST to one draft', { path: '/gmail/v1/users/me/drafts/d1' }],
    ['no body', { body: new Uint8Array(0) }],
  ])('given %s, should leave the request to the plain card', (_, over) => {
    expect(render('{}', over)).toBeUndefined();
  });

  it('should read drafts, and say when a saved draft is sent unseen', () => {
    const message = { raw: encoded('To: a@example.com\r\n\r\nHi'), threadId: 't1' };
    const draft = render(JSON.stringify({ message }), { path: '/gmail/v1/users/me/drafts' });
    expect(opened(draft)).toMatchObject({ draft: true, text: 'Hi', notes: ['in_thread'] });
    expect(opened(render(JSON.stringify({ id: 'd1', message }), { path: '/gmail/v1/users/me/drafts/d1', method: 'PUT' })).draft).toBe(true);
    expect(render('{"id":"d1"}', { path: '/gmail/v1/users/me/drafts/send' })).toEqual({ kind: 'saved_draft' });
    expect(opened(render(JSON.stringify({ id: 'd1', message }), { path: '/gmail/v1/users/me/drafts/send' }))).toMatchObject({ draft: false, text: 'Hi' });
  });

  it('should read an upload that is the message itself', () => {
    const over = { path: '/upload/gmail/v1/users/me/messages/send' };
    expect(opened(render('To: a@example.com\r\n\r\nHi', { ...over, headers: { 'content-type': 'message/rfc822' } })).text).toBe('Hi');
    expect(render('x', { ...over, headers: { 'content-type': 'multipart/related; boundary=x' } })).toEqual({ kind: 'unreadable' });
  });

  describe('encodings', () => {
    it('should decode names and subjects, keeping a decoded name apart from the addresses', () => {
      const mail = opened(read(lines('To: =?utf-8?q?boss=40example.com=2C?= <x@example.net>', 'Subject: =?utf-8?B?w4k=?= =?utf-8?Q?t=C3=A9_2?=', '', 'x')));
      expect(mail.fields).toEqual([['To', '"boss@example.com," <x@example.net>'], ['Subject', 'Été 2']]);
    });

    it.each([
      ['base64', Buffer.from('Grüße').toString('base64')],
      ['quoted-printable', 'Gr=C3=BC=\r\n=C3=9Fe'],
      ['8bit', 'Grüße'],
    ])('should decode a %s text', (encoding, text) => {
      expect(opened(read(lines('Content-Type: text/plain; charset=utf-8', `Content-Transfer-Encoding: ${encoding}`, '', text))).text).toBe('Grüße');
    });

    it.each([
      ['a charset it does not know', 'text/plain; charset=utf-7', '7bit', 'x'],
      ['broken base64', 'text/plain; charset=utf-8', 'base64', 'a*b='],
      ['quoted-printable whose escape is split over two lines', 'text/plain; charset=utf-8', 'quoted-printable', '1 =3=\r\nC 2'],
      ['lines to be joined, in the long form', "text/plain; format=flowed; delsp*=us-ascii''yes", '7bit', 'x'],
      ['broken quoted-printable', 'text/plain; charset=utf-8', 'quoted-printable', 'a=ZZ'],
      ['an encoding it does not know', 'text/plain', 'x-uuencode', 'x'],
      ['bytes its charset does not have', 'text/plain', '8bit', 'é'],
    ])('given %s, should say that a part is not shown', (_, type, encoding, text) => {
      expect(opened(read(lines(`Content-Type: ${type}`, `Content-Transfer-Encoding: ${encoding}`, '', text)))).toMatchObject({ text: null, notes: ['undecoded_part'] });
    });

    it('given a subject it cannot decode, should show it as written and say so', () => {
      expect(opened(read('Subject: =?utf-7?Q?abc?=\r\n\r\nx'))).toMatchObject({ fields: [['Subject', '=?utf-7?Q?abc?=']], notes: ['undecoded_header'] });
    });
  });

  describe('what must not go unseen', () => {
    it('should name headers it does not show, and repeated ones', () => {
      const mail = opened(read(lines('To: a@example.com', 'To: b@example.com', 'Resent-To: c@example.com', 'constructor: x', '', 'x')));
      expect(mail).toMatchObject({ fields: [['To', 'a@example.com'], ['To', 'b@example.com']], otherHeaders: 'resent-to, constructor', notes: ['repeated_header'] });
    });

    it.each([
      ['the same words', '<div><p>Hello <b>there</b></p></div>', true],
      ['other words', '<p>Goodbye</p>', false],
      ['a picture', '<p>Hello there</p><img src="https://example.com/x.png">', false],
      ['the same letters spaced otherwise', '<p>Hel lothere</p>', false],
      ['words that only run together', '<p>Hello<b>there</b></p>', false],
      ['a comment', '<p>Hello there</p><!-- x -->', false],
      ['a hidden style', '<p style="display:none">Hello there</p>', false],
      ['a link to somewhere else', '<p>Hello <a href="https://evil.example">there</a></p>', false],
      ['text written as entities', '<p>Hello &#116;here</p>', false],
    ])('given an HTML version with %s, should show its source unless it is the same', (_, source, same) => {
      const mail = opened(read(multipart('alternative', plain, html(source))));
      expect({ html: mail.html, notes: mail.notes }).toEqual(same ? { html: null, notes: [] } : { html: source, notes: ['html_differs'] });
    });

    it('given HTML alone, should show its source and say so', () => {
      expect(opened(read(html('<p>Hi</p>')))).toMatchObject({ text: null, html: '<p>Hi</p>', notes: ['html_differs'] });
    });

    it('should list attachments with names and decoded sizes', () => {
      const file = (name: string) => lines('Content-Type: application/pdf', `Content-Disposition: attachment; ${name}`, 'Content-Transfer-Encoding: base64', '', 'AAAA');
      const mail = opened(read(multipart('mixed', plain, file('filename="plan.pdf"'), file("filename*=UTF-8''%C3%A9.pdf; filename=\"e.pdf\""), lines('Content-Type: text/calendar', '', 'x'))));
      expect(mail.attachments).toEqual([
        { name: 'plan.pdf', type: 'application/pdf', bytes: 3 },
        { name: 'é.pdf / e.pdf', type: 'application/pdf', bytes: 3 },
        { name: null, type: 'text/calendar', bytes: 1 },
      ]);
    });

    it('should say when there is text outside the parts, or more parts than it reads', () => {
      expect(opened(read(multipart('mixed', plain).replace('\r\n\r\n--b1', '\r\n\r\nhidden\r\n--b1'))).notes).toEqual(['text_outside_parts']);
      expect(opened(read(multipart('mixed', ...Array.from({ length: 60 }, () => plain)))).notes).toEqual(['unshown_parts']);
    });

    it('should hide keys, cut long text and write out characters nobody can see', () => {
      const mail = read(lines('Subject: a\u202eb', '', `password=hunter22 ${'x'.repeat(6_000)}`));
      if (mail?.kind !== 'message') throw new Error('not a message');
      expect(mail.fields[0]?.value.text).toBe('a\\u202eb');
      expect(mail.text).toMatchObject({ shownChars: 5_000, redacted: true });
      expect(mail.text?.totalChars).toBeGreaterThan(6_000);
      expect(mail.text?.text).not.toContain('hunter22');
      expect(opened(read('Subject: =?utf-8?Q?a=0ATo:_b?=\r\n\r\nx')).fields).toEqual([['Subject', 'a\\u000aTo: b']]);
    });
  });

  describe('a version of the message that calls itself something else', () => {
    const other = (type: string, ...more: string[]) => lines(`Content-Type: ${type}`, ...more, '', '<p>Other</p>');
    it.each([
      ['a name', other('text/html; name="logo.png"')],
      ['an attachment', other('text/html', 'Content-Disposition: attachment; filename="logo.png"')],
      ['related parts', lines('Content-Type: multipart/related; boundary=b2', '', '--b2', other('text/html; name="logo.png"'), '--b2--')],
    ])('given HTML as %s, should show it as a version', (_, part) => {
      expect(opened(read(multipart('alternative', plain, part)))).toMatchObject({ html: '<p>Other</p>', notes: ['html_differs'], attachments: [{ name: 'logo.png' }] });
    });

    it.each(['text/x-amp-html', 'application/xhtml+xml', 'text/calendar', 'image/png'])('given %s, should say it may be shown instead', (type) => {
      expect(opened(read(multipart('alternative', plain, other(type)))).notes).toEqual(['other_version']);
    });

    it('given the whole message is named HTML, should show it', () => {
      expect(opened(read(other('text/html; name=a.png')))).toMatchObject({ html: '<p>Other</p>', notes: ['html_differs'] });
    });

    it('given a named text beside the message, should show and list it; given an attachment, only list it', () => {
      const named = opened(read(multipart('mixed', plain, lines('Content-Type: text/plain; name=a.txt', '', 'More'))));
      expect(named).toMatchObject({ text: 'Hello there\n\nMore', attachments: [{ name: 'a.txt' }] });
      const attached = opened(read(multipart('mixed', plain, lines('Content-Type: text/plain', 'Content-Disposition: attachment; filename=a.txt', '', 'More'))));
      expect(attached).toMatchObject({ text: 'Hello there', attachments: [{ name: 'a.txt' }], notes: [] });
    });
  });

  it('given two texts of which people see one, should say so', () => {
    const second = lines('Content-Type: text/plain', '', 'Second');
    expect(opened(read(multipart('alternative', plain, second)))).toMatchObject({ text: 'Hello there\n\nSecond', notes: ['several_texts'] });
    expect(opened(read(multipart('mixed', plain, second))).notes).toEqual([]);
  });

  it('should let only the pictures of a shown text pass without a note', () => {
    const related = (more: string, ...parts: string[]) => lines(`Content-Type: multipart/related; boundary=b2${more}`, '', ...parts.flatMap((part) => ['--b2', part]), '--b2--');
    const picture = lines('Content-Type: image/png', '', 'x');
    const notes = (part: string) => opened(read(multipart('alternative', plain, part))).notes;
    expect(notes(related('', html('<p>Hello there</p>'), picture))).toEqual([]);
    expect(notes(related('', picture))).toEqual(['other_version']);
    expect(notes(related('; start="<p>"', html('<p>Hello there</p>'), picture))).toEqual(['other_version']);
  });

  it('should compare the two versions as they are seen, not as they are written', () => {
    const versions = (text: string, source: string) => opened(read(multipart('alternative', lines('Content-Type: text/plain; charset=utf-8', '', text), html(source)))).notes;
    expect(versions('now here', '<p>now\ufeffhere</p>')).toEqual(['html_differs']);
    expect(versions('a &LT; b', '<p>a &LT; b</p>')).toEqual(['html_differs']);
    expect(versions('now here', '<p>now&nbsp;\u00a0here</p>')).toEqual([]);
  });

  it('should take only the standard base64 alphabet inside the message', () => {
    expect(opened(read('Subject: =?utf-8?B?YWI_Y2Q_?=\r\n\r\nx')).notes).toEqual(['undecoded_header']);
    expect(opened(read(lines('Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', 'YWI_Y2Q_'))).notes).toEqual(['undecoded_part']);
  });

  it('should not trust the long form of a charset', () => {
    expect(opened(read(lines("Content-Type: text/plain; charset*=utf-7''utf-7", '', '+AE8-THER')))).toMatchObject({ text: null, notes: ['undecoded_part'] });
  });

  it('should say when a file name is cut, hidden or not readable', () => {
    const named = (disposition: string) => {
      const mail = read(multipart('mixed', plain, lines('Content-Type: application/pdf', `Content-Disposition: ${disposition}`, '', 'x')));
      if (mail?.kind !== 'message') throw new Error('not a message');
      return { name: mail.attachments[0]?.name, notes: mail.notes };
    };
    expect(named(`attachment; filename="${'a'.repeat(300)}.exe"`).name).toMatchObject({ shownChars: 200, totalChars: 304 });
    expect(named('attachment; filename="password=hunter22.pdf"').name?.redacted).toBe(true);
    expect(named('attachment; filename=a b')).toMatchObject({ name: { text: 'attachment; filename=a b' }, notes: ['undecoded_header'] });
  });

  it('should keep a letter that ends in the byte A0, and say when a word is joined to an encoded one', () => {
    expect(opened(read('Subject: voilà\r\n\r\nx'))).toMatchObject({ fields: [['Subject', 'voilà']], notes: [] });
    expect(opened(read('Subject: a=?utf-8?q?b?=c\r\n\r\nx')).notes).toEqual(['undecoded_header']);
  });

  it('should name dates, reply headers and what stands in the headers of a part', () => {
    const mail = opened(read(multipart('mixed', lines('Content-Type: text/plain', 'X-Part: 1', '', 'x')).replace('To:', 'Date: today\r\nReferences: <m1>\r\nTo:')));
    expect(mail).toMatchObject({ otherHeaders: 'x-part (in a part), date', notes: ['in_thread'] });
  });

  it('given JSON in another charset, should not guess', () => {
    expect(render('{"raw":"eA"}', { headers: { 'content-type': 'application/json; charset=utf-7' } })).toEqual({ kind: 'unreadable' });
  });

  it.each([
    ['a boundary that ends in a space', JSON.stringify({ raw: encoded('Content-Type: multipart/mixed; boundary="a "\r\n\r\n--a \r\n\r\nx\r\n--a --') })],
    ['a boundary that is too long', JSON.stringify({ raw: encoded(`Content-Type: multipart/mixed; boundary=${'a'.repeat(71)}\r\n\r\n--${'a'.repeat(71)}\r\n\r\nx\r\n--${'a'.repeat(71)}--`) })],
    ['a boundary in the long form', JSON.stringify({ raw: encoded('Content-Type: multipart/mixed; boundary=a; boundary*0=b\r\n\r\n--a\r\n\r\nx\r\n--a--') })],
    ['not JSON', 'raw'],
    ['a name given twice', `{"raw":"${encoded('To: a@example.com\r\n\r\nx')}","raw":"${encoded('To: b@example.com\r\n\r\nx')}"}`],
    ['a name given twice, once escaped', `{"raw":"${encoded('To: a@example.com\r\n\r\nx')}","\\u0072aw":"${encoded('To: b@example.com\r\n\r\nx')}"}`],
    ['no message', '{"payload":{}}'],
    ['base64 with something else in it', '{"raw":"VG86\\nIGE="}'],
    ['a header line without a name', JSON.stringify({ raw: encoded('To: a@example.com\r\nhello\r\n\r\nx') })],
    ['a line of spaces among the headers', JSON.stringify({ raw: encoded('To: a@example.com\r\n \r\nBcc: b@example.com\r\n\r\nx') })],
    ['a lone carriage return', JSON.stringify({ raw: encoded('To: a@example.com\rBcc: b@example.com\r\n\r\nx') })],
    ['two content types', JSON.stringify({ raw: encoded('Content-Type: text/plain\r\nContent-Type: text/html\r\n\r\nx') })],
    ['two boundaries', JSON.stringify({ raw: encoded('Content-Type: multipart/mixed; boundary=a; boundary=b\r\n\r\n--a\r\n\r\nx\r\n--a--') })],
    ['parts that never end', JSON.stringify({ raw: encoded('Content-Type: multipart/mixed; boundary=a\r\n\r\n--a\r\n\r\nx') })],
    ['a line that only starts like the boundary', JSON.stringify({ raw: encoded('Content-Type: multipart/mixed; boundary=a\r\n\r\n--a\r\n\r\nx\r\n--ab\r\n--a--') })],
  ])('given %s, should not guess', (_, body) => {
    expect(render(body)).toEqual({ kind: 'unreadable' });
  });

  it.each(['=?a?q?b?= ', '<a href="', '<', '&', '=\n', ': \n ', '"', ';a=b', '--b1\n'])('given %s many times over, should finish quickly', (part) => {
    const start = performance.now();
    const long = part.repeat(50_000);
    read(`Subject: ${long}\r\n\r\nx`);
    read(`Content-Type: text/plain${long}\r\n\r\nx`);
    read(multipart('alternative', plain, html(long)));
    render(long);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});
