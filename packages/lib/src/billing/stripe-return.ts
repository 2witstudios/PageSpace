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

  const base = surface === 'imago' ? '/imago/account' : '/settings';
  if (flow === 'credits') {
    return base + (result === 'success' ? '/usage?credits=success' : '/usage?credits=canceled');
  }
  return base + (result === 'success' ? '/plan?success=true' : '/plan?canceled=true');
}
