type BillingSurface = 'classic' | 'imago';
type BillingFlow = 'plan' | 'credits';
type BillingResult = 'success' | 'canceled';

export function stripeReturnPath(surface: BillingSurface, flow: BillingFlow, result: BillingResult) {
  return `/api/stripe/return?${new URLSearchParams({ surface, flow, result })}`;
}

export function stripeReturnDestination(params: URLSearchParams): string | null {
  const surface = params.get('surface');
  const flow = params.get('flow');
  const result = params.get('result');
  if ((surface !== 'classic' && surface !== 'imago')
    || (flow !== 'credits' && flow !== 'plan')
    || (result !== 'success' && result !== 'canceled')) return null;

  // Both surfaces return to the account area: `classic` is still in returns begun before it moved.
  const base = '/account';
  // The provider's query string is a hint for the signed-in UI, never proof of payment.
  const failed = params.get('redirect_status') === 'failed';
  if (flow === 'credits') {
    if (result === 'canceled') return base + '/usage?credits=canceled';
    return base + (failed ? '/usage?credits=failed' : '/usage?credits=pending');
  }
  if (result === 'canceled') return base + '/plan?canceled=true';
  return base + (failed ? '/plan?checkout=failed' : '/plan?checkout=pending');
}
