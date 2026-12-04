import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';

async function formData(request: IncomingMessage) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of request) chunks.push(chunk);
  return new URLSearchParams(Buffer.concat(chunks).toString());
}

const customers = new Map<string, { id: string; email: string; name: string | null; address: Record<string, string> | null }>();
const subscriptions = new Map<string, { status: string; cancel_at_period_end: boolean } & Record<string, unknown>>();
const checkoutSessions = new Map<string, object>();

const server = createServer(async (request, response) => {
  const { pathname } = new URL(request.url ?? '/', 'http://localhost');
  const send = (status: number, data: object) => {
    response.writeHead(status, { 'content-type': 'application/json' });
    response.end(JSON.stringify(data));
  };
  if (request.method === 'GET' && pathname === '/__health') return send(200, {});
  if (request.headers.authorization !== 'Bearer sk_test_pagespace_e2e') return send(401, {});

  const customerId = /^\/v1\/customers\/(cus_e2e_[\w-]+)$/.exec(pathname)?.[1];
  if (customerId) {
    const customer = customers.get(customerId);
    if (!customer) return send(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
    if (request.method === 'GET') return send(200, customer);
    if (request.method === 'DELETE') {
      customers.delete(customerId);
      return send(200, { id: customerId, deleted: true });
    }
    if (request.method === 'POST') {
      const form = await formData(request);
      customer.name = form.get('name') ?? customer.name;
      customer.address = Object.fromEntries(
        [...form].filter(([key]) => key.startsWith('address[')).map(([key, value]) => [key.slice(8, -1), value]),
      );
      return send(200, customer);
    }
  }

  if (request.method === 'POST' && pathname === '/v1/customers') {
    const form = await formData(request);
    const email = form.get('email');
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return send(400, { error: { type: 'invalid_request_error', code: 'email_invalid' } });
    }
    const id = `cus_e2e_${randomUUID()}`;
    const address = [...form].filter(([key]) => key.startsWith('address['));
    const customer = {
      id, email, name: form.get('name'),
      address: address.length ? Object.fromEntries(address.map(([key, value]) => [key.slice(8, -1), value])) : null,
    };
    customers.set(id, customer);
    return send(200, customer);
  }

  if (request.method === 'POST' && pathname === '/v1/subscriptions') {
    const form = await formData(request);
    const customer = form.get('customer');
    const price = form.get('items[0][price]');
    const userId = form.get('metadata[userId]');
    if (!customer || !customers.has(customer) || !price || !userId ||
      form.get('payment_behavior') !== 'default_incomplete' ||
      form.get('expand[0]') !== 'latest_invoice.confirmation_secret') {
      return send(400, { error: { type: 'invalid_request_error' } });
    }
    const suffix = randomUUID();
    const id = `sub_e2e_${suffix}`;
    const start = Math.floor(Date.now() / 1000);
    const subscription = {
      id, object: 'subscription', customer, status: 'incomplete',
      metadata: { userId }, cancel_at_period_end: false, schedule: null,
      latest_invoice: {
        id: `in_e2e_${suffix}`,
        confirmation_secret: { client_secret: `pi_e2e_${suffix}_secret_e2e`, type: 'payment_intent' },
      },
      items: { has_more: false, data: [{
        id: `si_e2e_${suffix}`, price: { id: price }, quantity: 1,
        current_period_start: start, current_period_end: start + 30 * 86_400,
      }] },
    };
    subscriptions.set(id, subscription);
    return send(200, subscription);
  }

  const activatedId = /^\/__e2e__\/subscriptions\/(sub_e2e_[\w-]+)\/activate$/.exec(pathname)?.[1];
  if (request.method === 'POST' && activatedId) {
    const subscription = subscriptions.get(activatedId);
    if (subscription?.status === 'incomplete') {
      subscription.status = 'active';
      return send(200, subscription);
    }
  }

  const subscriptionId = /^\/v1\/subscriptions\/(sub_e2e_[\w-]+)$/.exec(pathname)?.[1];
  if (subscriptionId) {
    const subscription = subscriptions.get(subscriptionId);
    if (subscription) {
      if (request.method === 'GET') return send(200, subscription);
      if (request.method === 'DELETE') {
        subscription.status = 'canceled';
        return send(200, subscription);
      }
      if (request.method === 'POST') {
        const form = await formData(request);
        const cancel = form.get('cancel_at_period_end');
        if (cancel === 'true' || cancel === 'false') {
          subscription.cancel_at_period_end = cancel === 'true';
        } else if (form.get('proration_behavior') !== 'always_invoice' || !form.get('items[0][price]')) {
          return send(400, { error: { type: 'invalid_request_error' } });
        }
        return send(200, subscription);
      }
    }
  }

  if (request.method === 'GET' && pathname === '/v1/invoices') {
    return send(200, { object: 'list', data: [], has_more: false });
  }
  if (request.method === 'POST' && pathname === '/v1/invoices/create_preview') {
    return send(404, { error: { type: 'invalid_request_error', code: 'invoice_upcoming_none' } });
  }

  if (request.method === 'POST' && pathname === '/v1/checkout/sessions') {
    const form = await formData(request);
    const customerId = form.get('customer');
    const customer = customerId && customers.get(customerId);
    if (!customer || form.get('mode') !== 'payment') return send(400, { error: { type: 'invalid_request_error' } });
    const id = `cs_e2e_${randomUUID()}`;
    const session = {
      id,
      object: 'checkout.session',
      mode: form.get('mode'),
      customer: customerId,
      amount_total: Number(form.get('line_items[0][price_data][unit_amount]')),
      currency: form.get('line_items[0][price_data][currency]'),
      metadata: Object.fromEntries(
        [...form].filter(([key]) => key.startsWith('metadata[')).map(([key, val]) => [key.slice(9, -1), val]),
      ),
      success_url: form.get('success_url'),
      cancel_url: form.get('cancel_url'),
      url: `https://checkout.stripe.com/c/pay/${id}`,
      payment_status: 'unpaid',
    };
    checkoutSessions.set(id, session);
    return send(200, session);
  }

  const checkoutId = /^\/v1\/checkout\/sessions\/(cs_e2e_[\w-]+)$/.exec(pathname)?.[1];
  if (request.method === 'GET' && checkoutId) {
    const checkout = checkoutSessions.get(checkoutId);
    if (checkout) return send(200, checkout);
  }

  return send(404, { error: { type: 'invalid_request_error', code: 'resource_missing' } });
});

server.listen(Number(process.env.STRIPE_TEST_API_PORT), '127.0.0.1');
