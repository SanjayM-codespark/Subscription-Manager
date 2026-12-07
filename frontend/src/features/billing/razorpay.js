// Razorpay Checkout runs from Razorpay's own script (it handles the card form so card details never touch this app).
// The browser only passes on what Razorpay returns; the server verifies it and decides whether anything is paid.
const SRC = 'https://checkout.razorpay.com/v1/checkout.js';
let loading;

export function loadRazorpay() {
  if (window.Razorpay) return Promise.resolve(window.Razorpay);
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = SRC;
    s.async = true;
    s.onload = () => (window.Razorpay ? resolve(window.Razorpay) : reject(new Error('The payment form could not be loaded.')));
    s.onerror = () => { loading = undefined; reject(new Error('The payment form could not be loaded. Check your connection and try again.')); };
    document.head.appendChild(s);
  });
  return loading;
}

/**
 * Opens checkout for an order the server created. Resolves with Razorpay's proof of payment, or rejects with
 * { dismissed: true } when the window is closed. A failed attempt is reported through onFailure while the window stays open. Nothing here marks anything paid.
 */
export async function openCheckout(order, { onFailure } = {}) {
  const Razorpay = await loadRazorpay();
  return new Promise((resolve, reject) => {
    const rzp = new Razorpay({
      key: order.keyId, order_id: order.orderId, amount: order.amount, currency: order.currency,
      name: order.name || 'Subscription Manager', description: order.description,
      prefill: { name: order.prefill?.name, email: order.prefill?.email, contact: order.prefill?.contact },
      theme: { color: '#D71920' },
      handler: (response) => resolve({
        razorpay_order_id: response.razorpay_order_id,
        razorpay_payment_id: response.razorpay_payment_id,
        razorpay_signature: response.razorpay_signature,
      }),
      modal: { ondismiss: () => reject({ dismissed: true }) },
    });
    // the window stays open so the customer can try another method; we only report the reason meanwhile
    rzp.on('payment.failed', (r) => onFailure?.(r?.error?.description || 'The payment failed.'));
    rzp.open();
  });
}
