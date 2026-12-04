// Served from Stripe.js's own URL so the app still has to load the script under its CSP,
// initialize Elements, wait for PaymentElement readiness and submit the real checkout form.
export const stripeBrowserScript = `
  window.Stripe = () => ({
    createToken() {},
    createPaymentMethod() {},
    confirmCardPayment() {},
    elements({ clientSecret }) {
      return {
        clientSecret,
        update() {},
        create(type) {
          if (type !== 'payment') throw new Error('Expected PaymentElement');
          let mounted;
          const events = new Map();
          return {
            on(event, handler) { events.set(event, handler); },
            off(event) { events.delete(event); },
            mount(node) {
              mounted = node;
              mounted.textContent = 'Test payment method';
              setTimeout(() => events.get('ready')?.(), 0);
            },
            destroy() { mounted.textContent = ''; },
          };
        },
        async submit() { return {}; },
      };
    },
    async confirmPayment({ elements, confirmParams, redirect }) {
      if (redirect !== 'if_required') throw new Error('Expected embedded confirmation');
      const response = await fetch('https://api.stripe.com/v1/payment_intents/confirm', {
        method: 'POST',
        body: JSON.stringify({ clientSecret: elements.clientSecret, returnUrl: confirmParams.return_url }),
      });
      const outcome = await response.json();
      if (outcome.challengeUrl) window.location.assign(outcome.challengeUrl);
      return outcome;
    },
  });
`;
