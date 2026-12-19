import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

process.env.NODE_ENV = 'test';
process.env.JWT_ACCESS_SECRET ??= 'test-secret-test-secret-test-secret-1234';
process.env.MONGO_URI ??= 'mongodb://localhost:27017/';
process.env.CLIENT_ORIGINS ??= 'http://localhost:5173';

const { default: nodemailer } = await import('nodemailer');
const { withPicturesInside } = await import('../src/services/mailImages.js');
const { standardSignatureHtml, SIGNATURE } = await import('../src/services/leaveMail.js');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

describe('pictures inside the mail', () => {
  const realFetch = globalThis.fetch;
  const asked = [];
  before(() => {
    globalThis.fetch = async (url) => {
      asked.push(String(url));
      if (String(url).includes('missing')) return new Response('', { status: 404 });
      return new Response(PNG, { headers: { 'content-type': String(url).includes('page') ? 'text/html' : 'image/png' } });
    };
  });
  after(() => {
    globalThis.fetch = realFetch;
  });

  it('carries the signature logo and shows it from the mail itself', async () => {
    const signature = standardSignatureHtml({ name: 'Ravi Das', email: 'ravi@example.com' });
    const { html, attachments } = await withPicturesInside(signature);
    assert.equal(attachments.length, 2);
    for (const { cid } of attachments) assert.ok(html.includes(`src="cid:${cid}"`));
    assert.ok(!html.includes(SIGNATURE.logoUrl));

    const built = await nodemailer
      .createTransport({ streamTransport: true, buffer: true })
      .sendMail({ from: 'a@example.com', to: 'b@example.com', html, text: 'x', attachments });
    const raw = built.message.toString();
    assert.match(raw, /multipart\/related/);
    assert.match(raw, new RegExp(`Content-Id: <${attachments[0].cid}>`, 'i'));

    const before = asked.length;
    await withPicturesInside(signature);
    assert.equal(asked.length, before, 'kept, not asked for again');
  });

  it('asks only the hosts it trusts, and keeps the link when there is no picture', async () => {
    asked.length = 0;
    const html = [
      'https://evil.example/x.png',
      'https://contify.com.evil.example/x.png',
      'https://www.contify.com:8443/x.png',
      'https://127.0.0.1/x.png',
      'https://www.contify.com/missing.png',
      'https://www.contify.com/page.png',
    ]
      .map((src) => `<img src="${src}">`)
      .join('');
    const result = await withPicturesInside(html);
    assert.deepEqual(asked.sort(), ['https://www.contify.com/missing.png', 'https://www.contify.com/page.png']);
    assert.equal(result.html, html);
    assert.equal(result.attachments, undefined);
  });
});
