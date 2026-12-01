import React, { useEffect, useState } from 'react';
import { AlertTriangle, ArrowLeft, Building2, Clock, CreditCard, Landmark, Lock, ShieldCheck, Smartphone, WalletCards } from 'lucide-react';
import { api } from '../../utils/api';
import { calculateDetailedBookingTotal } from '../../utils/bookingLogic';
import { CinematicConfirmationAnimation } from '../../components/CinematicConfirmationAnimation';
import { SkeletonCard } from '../../components/skeletons/LoadingSkeletons';
import type { CheckoutDraft, PaymentSession, SafeUser } from '../../types/platform';

interface RazorpayPaymentResponse {
  razorpay_order_id: string;
  razorpay_payment_id: string;
  razorpay_signature: string;
}

interface RazorpayCheckoutOptions {
  key: string;
  amount: number;
  currency: string;
  name: string;
  description: string;
  order_id: string;
  prefill: { name: string; email: string; contact: string };
  theme: { color: string };
  handler: (response: RazorpayPaymentResponse) => void;
  modal: { ondismiss: () => void };
}

interface RazorpayCheckoutInstance {
  open: () => void;
  on: (event: 'payment.failed', handler: (response: { error?: { description?: string } }) => void) => void;
}

declare global {
  interface Window {
    Razorpay?: new (options: RazorpayCheckoutOptions) => RazorpayCheckoutInstance;
  }
}

function loadRazorpayCheckout(): Promise<void> {
  if (window.Razorpay) return Promise.resolve();

  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = 'https://checkout.razorpay.com/v1/checkout.js';
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => {
      script.remove();
      reject(new Error('Could not load Razorpay checkout. Check your connection and try again.'));
    };
    document.head.appendChild(script);
  });
}

interface PaymentPageProps {
  draft: CheckoutDraft;
  paymentSession: PaymentSession | null;
  currentUser: SafeUser | null;
  reviewTotal: number;
  onRequireLogin: () => void;
  onPaymentSuccess: (bookingId: string, bookingCode: string) => void;
  onPaymentFailure: (reason: string) => void;
  onBack: () => void;
}

export const PaymentPage: React.FC<PaymentPageProps> = ({
  draft,
  paymentSession,
  currentUser,
  reviewTotal,
  onRequireLogin,
  onPaymentSuccess,
  onPaymentFailure,
  onBack,
}) => {
  const [session, setSession] = useState<PaymentSession | null>(paymentSession);
  const [initLoading, setInitLoading] = useState(false);
  const [initError, setInitError] = useState('');
  const [processing, setProcessing] = useState(false);
  const [errorMessage, setErrorMessage] = useState('');
  const [simulateDecline, setSimulateDecline] = useState(false);
  const [remainingSec, setRemainingSec] = useState(600);
  const [confirmedBooking, setConfirmedBooking] = useState<{
    bookingId: string;
    bookingCode: string;
  } | null>(null);
  const [paymentStatus, setPaymentStatus] = useState<'idle' | 'opening' | 'verifying' | 'pending'>('idle');
  const [selectedMethod, setSelectedMethod] = useState<'UPI' | 'CARD' | 'BANK' | 'WALLET' | 'APPLE' | null>(null);
  const [upiId, setUpiId] = useState('');
  const [cardNumber, setCardNumber] = useState('');
  const [cardExpiry, setCardExpiry] = useState('');
  const [cardCvv, setCardCvv] = useState('');
  const [cardName, setCardName] = useState('');
  const [selectedBank, setSelectedBank] = useState('');
  const [idempotencyKey] = useState(
    () => `k2s-${crypto.randomUUID()}`
  );

  useEffect(() => {
    if (session) {
      setRemainingSec(Math.max(0, Math.floor((session.expiresAt - Date.now()) / 1000)));
    }
  }, [session]);

  useEffect(() => {
    if (remainingSec <= 0) return;
    const interval = window.setInterval(() => {
      setRemainingSec((previous) => Math.max(0, previous - 1));
    }, 1000);
    return () => window.clearInterval(interval);
  }, [remainingSec]);

  const verifyPayment = async (response: RazorpayPaymentResponse, activeSession: PaymentSession) => {
    setProcessing(true);
    setPaymentStatus('verifying');
    setErrorMessage('');
    try {
      const result = await api.verifyPaymentAndBook({
        sessionId: activeSession.sessionId,
        razorpayOrderId: response.razorpay_order_id,
        razorpayPaymentId: response.razorpay_payment_id,
        razorpaySignature: response.razorpay_signature,
      });

      if (result.status === 'PENDING') {
        setProcessing(false);
        setPaymentStatus('pending');
        setErrorMessage(result.reason || 'Your payment is still being processed. Please check the status again in a moment.');
        return;
      }
      if (!result.verified || result.status !== 'SUCCESS') {
        throw new Error(result.reason || 'Razorpay could not verify the payment.');
      }
      if (!result.bookingId || !result.bookingCode) {
        throw new Error('Payment was verified, but booking confirmation was incomplete. Please contact support.');
      }

      setConfirmedBooking({ bookingId: result.bookingId, bookingCode: result.bookingCode });
      setPaymentStatus('idle');
    } catch (err) {
      const message = (err as Error).message || 'Payment verification failed.';
      setProcessing(false);
      setPaymentStatus('idle');
      setErrorMessage(message);
      onPaymentFailure(message);
    }
  };

  const handlePay = async () => {
    if (!currentUser) {
      onRequireLogin();
      return;
    }
    if (!selectedMethod) {
      setErrorMessage('Choose a payment method to continue.');
      return;
    }
    if (selectedMethod === 'UPI' && !/^[a-zA-Z0-9._-]+@[a-zA-Z0-9.-]+$/.test(upiId.trim())) {
      setErrorMessage('Enter a valid UPI ID, such as name@upi.');
      return;
    }
    if (selectedMethod === 'CARD') {
      const digits = cardNumber.replace(/\D/g, '');
      if (digits.length < 12 || !/^(0[1-9]|1[0-2])\/\d{2}$/.test(cardExpiry) || !/^\d{3,4}$/.test(cardCvv) || cardName.trim().length < 2) {
        setErrorMessage('Enter valid card details. CVV is never stored.');
        return;
      }
    }
    if (selectedMethod === 'BANK' && !selectedBank) {
      setErrorMessage('Select your bank to continue.');
      return;
    }

    let activeSession = session;
    if (!activeSession) {
      try {
        setInitLoading(true);
        setErrorMessage('');
        const res = await api.createPaymentSession({ draft, idempotencyKey });
        activeSession = {
          sessionId: res.sessionId,
          amount: res.amount,
          currency: res.currency,
          expiresAt: res.expiresAt,
          summary: res.summary,
          razorpayOrderId: res.razorpayOrderId,
          razorpayKeyId: res.razorpayKeyId,
        };
        setSession(activeSession);
        setRemainingSec(Math.max(0, Math.floor((activeSession.expiresAt - Date.now()) / 1000)));
      } catch (err) {
        setInitError((err as Error).message || 'Unable to initialize secure payment.');
      } finally {
        setInitLoading(false);
      }
    }
    if (!activeSession) return;
    if (remainingSec <= 0) {
      setErrorMessage('Payment session expired. Please return to checkout and refresh your reservation.');
      return;
    }

    setProcessing(true);
    setPaymentStatus('opening');
    setErrorMessage('');

    if (import.meta.env.DEV && simulateDecline) {
      try {
        await api.verifyPaymentAndBook({
          sessionId: activeSession.sessionId,
          razorpayOrderId: activeSession.razorpayOrderId,
          razorpayPaymentId: '',
          razorpaySignature: '',
          simulateFailure: true,
        });
      } catch (err) {
        const message = (err as Error).message || 'Simulated payment decline.';
        setProcessing(false);
        setPaymentStatus('idle');
        setErrorMessage(message);
        onPaymentFailure(message);
      }
      return;
    }

    try {
      await loadRazorpayCheckout();
      const Razorpay = window.Razorpay;
      if (!Razorpay) throw new Error('Razorpay checkout did not initialize. Please try again.');

      const checkout = new Razorpay({
        key: activeSession.razorpayKeyId,
        amount: Math.round(activeSession.amount * 100),
        currency: activeSession.currency,
        name: 'Key2Show',
        description: activeSession.summary.title || 'Ticket booking',
        order_id: activeSession.razorpayOrderId,
        prefill: {
          name: currentUser?.name ?? '',
          email: currentUser?.email ?? '',
          contact: currentUser?.mobile ?? '',
        },
        theme: { color: '#E50914' },
        handler: (response) => void verifyPayment(response, activeSession),
        modal: {
          ondismiss: () => {
            setProcessing(false);
                setPaymentStatus('idle');
            setErrorMessage('Payment was cancelled and no booking was confirmed.');
            onPaymentFailure('Payment cancelled. No booking was confirmed.');
          },
        },
      });
      checkout.on('payment.failed', (response) => {
        const message = response.error?.description || 'Razorpay could not complete the payment.';
        setProcessing(false);
        setPaymentStatus('idle');
        setErrorMessage(message);
        onPaymentFailure(message);
      });
      checkout.open();
    } catch (err) {
      setProcessing(false);
      setPaymentStatus('idle');
      setErrorMessage((err as Error).message || 'Unable to open Razorpay checkout.');
    }
  };

  const mm = String(Math.floor(remainingSec / 60)).padStart(2, '0');
  const ss = String(remainingSec % 60).padStart(2, '0');
  const seats = draft.selectedSeats.map((seat) => seat.seatCode);
  const localFoodTotal = draft.foodCart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const localPricing = calculateDetailedBookingTotal({
    seatPrices: draft.selectedSeats.map((seat) => seat.price),
    foodTotal: localFoodTotal,
    discount: 0,
    convenienceRate: draft.kind === 'EVENT' ? 0.06 : 0.08,
    taxRate: 0.18,
  });
  const finalAmount = session?.amount ?? reviewTotal ?? localPricing.total;

  if (initLoading) {
    return (
      <div className="max-w-[800px] mx-auto px-4 py-8 space-y-4">
        <div className="flex items-center gap-2 text-white/50 text-xs">
          <ArrowLeft className="w-4 h-4 cursor-pointer" onClick={onBack} />
          <span>Creating secure Razorpay order...</span>
        </div>
        <SkeletonCard className="h-64" />
      </div>
    );
  }

  if (initError) {
    return (
      <div className="max-w-md mx-auto px-4 py-16 text-center space-y-5">
        <div className="w-14 h-14 rounded-full bg-red-500/10 border border-red-500/30 flex items-center justify-center mx-auto text-red-400">
          <AlertTriangle className="w-7 h-7" />
        </div>
        <h2 className="text-xl font-bold text-white">Razorpay Checkout Unavailable</h2>
        <p className="text-xs text-white/60">{initError || 'Unable to start the payment session.'}</p>
        <button
          type="button"
          onClick={onBack}
          className="px-6 py-2.5 rounded-full bg-[#E50914] text-white text-xs font-bold cursor-pointer min-h-[44px]"
        >
          Return to Checkout
        </button>
      </div>
    );
  }

  return (
    <>
      {confirmedBooking && (
        <CinematicConfirmationAnimation
          movieTitle={session?.summary.title || draft.movie?.title || draft.event?.title || 'Event Booking'}
          theatreName={session?.summary.venue || draft.theatre?.name}
          showTime={draft.show?.show_time}
          showDate={draft.show?.show_date}
          seats={seats}
          bookingCode={confirmedBooking.bookingCode}
          onFinish={() => onPaymentSuccess(confirmedBooking.bookingId, confirmedBooking.bookingCode)}
        />
      )}

      <div className="max-w-[800px] mx-auto px-4 lg:px-8 py-6 pb-28 sm:pb-12 space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/10 pb-4">
          <button
            type="button"
            onClick={onBack}
            disabled={processing}
            className="flex items-center gap-2 text-xs font-bold text-white/70 hover:text-white transition disabled:opacity-40 min-h-[44px]"
          >
            <ArrowLeft className="w-4 h-4" />
            Back to Checkout
          </button>
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/10 text-emerald-400 text-xs font-mono font-bold">
            <Clock className="w-3.5 h-3.5" />
            Payment hold: {mm}:{ss}
          </div>
        </div>

        <section className="p-5 sm:p-6 rounded-2xl bg-[#0F0F0F]/95 border border-white/10 space-y-5 shadow-2xl">
          <div className="flex items-center gap-2">
            <Lock className="w-5 h-5 text-emerald-400" />
            <div>
              <p className="text-[10px] font-bold uppercase tracking-[0.18em] text-emerald-300/80">Secure &amp; encrypted payment</p>
              <h1 className="text-xl font-extrabold text-white">Payment</h1>
            </div>
          </div>
          <div className="p-4 rounded-xl bg-white/[0.03] border border-white/10 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <p className="text-[10px] font-bold tracking-widest text-white/40 uppercase">Order</p>
              <h2 className="text-base font-black text-white">{session?.summary.title || draft.movie?.title || draft.event?.title || 'Selected Experience'}</h2>
              <p className="text-xs text-white/60">
                {session?.summary.venue || draft.theatre?.name || draft.event?.venue || 'Venue'} · {(session?.summary.ticketCount ?? draft.selectedSeats.length)} ticket(s)
                {seats.length > 0 ? ` (${seats.join(', ')})` : ''}
              </p>
            </div>
            <div className="text-right">
              <p className="text-[10px] font-bold tracking-widest text-white/40 uppercase">Total Payable</p>
              <p className="text-2xl font-black text-white">₹{finalAmount}</p>
            </div>
          </div>

          <div className="space-y-3">
            <h2 className="text-sm font-bold text-white">Choose Payment Method</h2>
            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
              {([
                ['UPI', Smartphone, 'UPI', 'Pay using UPI'],
                ['CARD', CreditCard, 'Card', 'Credit / Debit Card'],
                ['BANK', Landmark, 'Net Banking', 'Pay through your bank'],
                ['WALLET', WalletCards, 'Wallets', 'Amazon, PhonePe, Paytm'],
                ['APPLE', Building2, 'Device Wallet', 'Supported device wallet'],
              ] as const).map(([id, Icon, label, subtitle]) => (
                <button
                  key={id}
                  type="button"
                  onClick={() => {
                    setSelectedMethod(id);
                    setErrorMessage('');
                  }}
                  className={`min-h-[84px] rounded-xl border p-3 text-left transition cursor-pointer ${
                    selectedMethod === id
                      ? 'border-[#FF252E] bg-[#E50914]/12 shadow-[0_0_18px_rgba(229,9,20,0.18)]'
                      : 'border-white/10 bg-white/[0.03] hover:border-white/25'
                  }`}
                >
                  <Icon className={`w-5 h-5 ${selectedMethod === id ? 'text-[#FF252E]' : 'text-white/70'}`} />
                  <p className="mt-2 text-xs font-bold text-white">{label}</p>
                  <p className="mt-0.5 text-[10px] leading-tight text-white/55">{subtitle}</p>
                </button>
              ))}
            </div>
          </div>

          {selectedMethod === 'UPI' && (
            <div className="space-y-2">
              <label className="text-xs font-semibold text-white/80" htmlFor="upi-id">UPI ID</label>
              <input id="upi-id" value={upiId} onChange={(e) => setUpiId(e.target.value)} placeholder="example@upi" className="w-full rounded-xl border border-white/15 bg-[#16161d] px-3 py-3 text-sm text-white outline-none focus:border-[#FF252E]" />
              <p className="text-[10px] text-white/45">Google Pay · PhonePe · Paytm · BHIM</p>
            </div>
          )}

          {selectedMethod === 'CARD' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <input aria-label="Card number" value={cardNumber} onChange={(e) => setCardNumber(e.target.value.replace(/[^\d ]/g, '').slice(0, 23))} placeholder="Card Number" inputMode="numeric" className="sm:col-span-2 rounded-xl border border-white/15 bg-[#16161d] px-3 py-3 text-sm text-white outline-none focus:border-[#FF252E]" />
              <input aria-label="Card expiry" value={cardExpiry} onChange={(e) => setCardExpiry(e.target.value.replace(/[^\d/]/g, '').slice(0, 5))} placeholder="MM / YY" className="rounded-xl border border-white/15 bg-[#16161d] px-3 py-3 text-sm text-white outline-none focus:border-[#FF252E]" />
              <input aria-label="CVV" value={cardCvv} onChange={(e) => setCardCvv(e.target.value.replace(/\D/g, '').slice(0, 4))} placeholder="CVV" type="password" inputMode="numeric" className="rounded-xl border border-white/15 bg-[#16161d] px-3 py-3 text-sm text-white outline-none focus:border-[#FF252E]" />
              <input aria-label="Cardholder name" value={cardName} onChange={(e) => setCardName(e.target.value)} placeholder="Cardholder Name" className="sm:col-span-2 rounded-xl border border-white/15 bg-[#16161d] px-3 py-3 text-sm text-white outline-none focus:border-[#FF252E]" />
              <p className="sm:col-span-2 text-[10px] text-white/45">CVV is never stored. Card details are securely handled by the payment provider.</p>
            </div>
          )}

          {selectedMethod === 'BANK' && (
            <div className="space-y-2">
              <label className="text-xs font-semibold text-white/80" htmlFor="bank">Select your bank</label>
              <select id="bank" value={selectedBank} onChange={(e) => setSelectedBank(e.target.value)} className="w-full rounded-xl border border-white/15 bg-[#16161d] px-3 py-3 text-sm text-white outline-none focus:border-[#FF252E]">
                <option value="">Choose a bank</option>
                {['SBI', 'HDFC Bank', 'ICICI Bank', 'Axis Bank', 'Kotak', 'Other Banks'].map((bank) => (
                  <option key={bank} value={bank}>{bank}</option>
                ))}
              </select>
            </div>
          )}

          {import.meta.env.DEV && (
            <label className="flex items-center gap-2 text-xs text-amber-300/80 cursor-pointer">
              <input
                type="checkbox"
                checked={simulateDecline}
                onChange={(event) => setSimulateDecline(event.target.checked)}
                disabled={processing}
                className="accent-amber-500"
              />
              Simulate a declined payment (development only)
            </label>
          )}

          {errorMessage && (
            <div className="p-3 rounded-xl bg-red-500/15 border border-red-500/30 text-red-300 text-xs flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{errorMessage}</span>
            </div>
          )}

          {paymentStatus !== 'idle' && (
            <div
              role="status"
              aria-live="polite"
              className="flex items-center gap-3 rounded-xl border border-white/10 bg-white/[0.04] px-4 py-3 text-xs text-white/75"
            >
              <span className="h-4 w-4 rounded-full border-2 border-white/20 border-t-[#FF252E] animate-spin" />
              <span>
                {paymentStatus === 'opening'
                  ? 'Opening Razorpay secure checkout...'
                  : paymentStatus === 'verifying'
                    ? 'Verifying payment and confirming your booking...'
                    : 'Payment is pending. Your booking is not confirmed yet.'}
              </span>
            </div>
          )}

          <button
            type="button"
            onClick={handlePay}
            disabled={processing || remainingSec <= 0}
            className="w-full py-4 rounded-xl bg-[#E50914] hover:bg-[#FF1822] text-white font-bold text-sm uppercase tracking-wider shadow-lg shadow-[#E50914]/30 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition flex items-center justify-center gap-2 min-h-[48px]"
          >
            <ShieldCheck className="w-4 h-4" />
            {processing
              ? paymentStatus === 'verifying'
                ? 'Verifying Payment...'
                : 'Processing Secure Payment...'
              : currentUser
                  ? `Pay ₹${finalAmount}`
                : 'Sign in to continue'}
          </button>
        </section>
      </div>
    </>
  );
};
