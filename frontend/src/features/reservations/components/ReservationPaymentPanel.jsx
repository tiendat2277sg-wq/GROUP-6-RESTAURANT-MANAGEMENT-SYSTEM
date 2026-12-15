import PayOSCheckoutCard from '@/features/payment/components/PayOSCheckoutCard.jsx';
import { DEPOSIT_HOLD_MINUTES } from "../../../../../shared/reservationDeposit.js";
import { useLanguage } from '@/core/i18n/LanguageProvider.jsx';
import { useEffect, useState } from "react";
import { apiPatch, apiGet } from "@/core/api/httpClient";
import PaymentConfirmedDialog from '@/features/payment/components/PaymentConfirmedDialog.jsx';
import { motion, AnimatePresence } from "framer-motion";

function formatVND(amount) {
  return new Intl.NumberFormat("vi-VN").format(amount) + " VND";
}

export default function ReservationPaymentPanel({ reservation, amount, orderCode, onSuccess, onCancel }) {
  const { language, translateLabel } = useLanguage();
  const [phase, setPhase] = useState("pending"); // pending | success | expired
  const [customAlert, setCustomAlert] = useState(null);
  const [showCancelConfirm, setShowCancelConfirm] = useState(false);
  const [deadline] = useState(() => reservation?.payment_hold_expires_at ??
    (reservation?.createdAt ?? Date.now()) + DEPOSIT_HOLD_MINUTES * 60_000);
  const [secondsLeft, setSecondsLeft] = useState(() => Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
  const [paymentQuote, setPaymentQuote] = useState(null);
  const [paymentAttempt, setPaymentAttempt] = useState(null);


  useEffect(() => {
    if (!reservation?.reservation_id || !orderCode) return;
    const params = new URLSearchParams({ order_code: orderCode });
    const headers = reservation.payos_access_token ? { 'X-Reservation-Token': reservation.payos_access_token } : {};
    apiGet(`/payments/reservations/${reservation.reservation_id}/payment-quote?${params}`, { headers })
      .then((result) => setPaymentQuote(result?.quote || null))
      .catch(() => setPaymentQuote(null)); // The creation response remains a safe fallback.
  }, [reservation?.reservation_id, reservation?.payos_access_token, orderCode]);



  // Timer logic
  useEffect(() => {
    if (phase !== "pending") return;
    if (secondsLeft <= 0) {
      setTimeout(() => {
        setPhase("expired");
      }, 0);
      localStorage.removeItem("phurai_pending_reservation");
      return;
    }
    const timerId = setInterval(() => setSecondsLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000))), 1000);
    return () => clearInterval(timerId);
  }, [phase, secondsLeft, deadline]);

  const reservationId = reservation?.reservation_id;
  useEffect(() => {
    if (!reservationId || phase === 'success') return;
    let active = true;
    let timer;
    async function check() {
      try {
        const headers = reservation?.payos_access_token ? { 'X-Reservation-Token': reservation.payos_access_token } : {};
        const res = await apiGet('/payments/reservations/' + reservationId + '/status', { headers });
        if (!active) return;
        if (res?.data?.depositPaid) {
          setPhase('success');
          return;
        }
        if (['Cancelled', 'Rejected', 'PaymentFailed'].includes(res?.data?.status)) {
          setPhase('expired');
          return;
        }
      } catch { /* Retry transient connection failures. */ }
      if (active) timer = setTimeout(check, 3000);
    }
    check();
    return () => { active = false; clearTimeout(timer); };
  }, [reservationId, reservation?.payos_access_token, phase]);

  const handleCancel = () => {
    setShowCancelConfirm(true);
  };

  const handleConfirmCancel = async () => {
    if (phase === 'pending') {
      try {
        await apiPatch('/reservations/' + reservationId + '/abort-payment', {
          accessToken: reservation?.payos_access_token,
        });
      } catch {
        setShowCancelConfirm(false);
        setCustomAlert(language === 'vi' ? 'Chưa thể hủy giữ chỗ. Vui lòng kiểm tra trạng thái hoặc thử lại.' : 'Could not cancel the hold. Check its status or try again.');
        return;
      }
    }
    // Clear the saved draft after cancelling the hold.
    [
      'phurai_pending_reservation',
      'phurai_reservation_form',
      'phurai_reservation_table',
      'phurai_reservation_tables',
      'phurai_reservation_preorder_items',
      'phurai_reservation_preorder_total',
      'phurai_applied_promo',
      'phurai_applied_promo_discount',
    ].forEach((key) => localStorage.removeItem(key));

    onCancel();
  };

  const [baseAmount] = useState(() => {
    if (amount !== undefined && amount !== null && !isNaN(amount)) return Number(amount);
    return 6000;
  });

  const displayAmount = Math.max(0, Number(paymentQuote?.amount_due ?? baseAmount));
  const remainingFood = Number(paymentQuote?.remaining_after_deposit ?? reservation?.final_total ?? 0);


  if (phase === 'success') {
    return <PaymentConfirmedDialog reference={orderCode} onContinue={() => {
      for (const key of ['phurai_pending_reservation', 'phurai_applied_promo', 'phurai_applied_promo_discount']) localStorage.removeItem(key);
      onSuccess?.();
    }} />;
  }

  const mins = Math.floor(secondsLeft / 60);
  const secs = secondsLeft % 60;
  const timeStr = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;

  return (
    <div className="rd-card flex flex-col items-center justify-center p-5 max-w-4xl mx-auto w-full" style={{ opacity: 1, position: 'relative', overflow: 'hidden' }}>
      <AnimatePresence mode="wait">
        {phase === "pending" && (
          <motion.div
            key="pending"
            initial={{ opacity: 0, y: 15 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -15 }}
            className="w-full"
          >
            {/* Header */}
            <div className="text-center mb-4">
              <span className="text-[10px] font-bold text-[#ffd064] uppercase tracking-[1.5px] mb-1 block">{translateLabel("PAYMENT DEPOSIT")}</span>
              <h2 className="rzv-serif text-2xl font-semibold text-white mb-1.5">{translateLabel("Pay with payOS")}</h2>
              <p className="text-xs text-white/60">
                {translateLabel("Transfer the exact amount. Payment is detected automatically.")}
              </p>
            </div>

            {/* Live status badge */}
            <div className="flex items-center justify-center gap-2 mb-4 px-3.5 py-1.5 bg-green-500/10 border border-green-500/20 rounded-full w-fit mx-auto">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-green-400 opacity-75"></span>
                <span className="relative inline-flex rounded-full h-2 w-2 bg-green-500"></span>
              </span>
              <span className="text-[10px] font-semibold text-green-400 uppercase tracking-wide">
                {translateLabel("Monitoring for payment automatically...")}
              </span>
            </div>

            {/* 50/50 layout: QR left | Info right vertically centered */}
            <div className="flex flex-col md:flex-row gap-6 items-center w-full">
              {/* LEFT: QR code & Timer */}
              <div className="w-full md:w-1/2 flex flex-col items-center justify-center">
                <div className="bg-white p-3 rounded-[20px] shadow-2xl border border-white/10 w-full mx-auto overflow-hidden mb-4 flex items-center justify-center">
                  <PayOSCheckoutCard kind="reservation" targetId={reservationId} accessToken={reservation?.payos_access_token} amount={displayAmount}
                    initialPayment={paymentAttempt} onCreated={setPaymentAttempt} onSuccess={() => setPhase('success')} />
                </div>

                {/* Timer moved under QR */}
                <div className="flex justify-center w-full">
                  <div className="inline-flex items-center justify-center gap-2 px-4 py-1.5 rounded-full bg-white/5 text-white font-semibold border border-white/10 shadow-sm text-sm">
                    <svg className="w-4.5 h-4.5 text-[#ffd064]" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                    </svg>
                    {timeStr}
                  </div>
                </div>
              </div>

              {/* RIGHT: Payment info */}
              <div className="w-full md:w-1/2 flex flex-col">
                {/* Bank details */}
                <div className="bg-white/5 rounded-[20px] p-4 text-left space-y-3 mb-4 border border-white/10">
                  {paymentQuote?.table_count > 1 && (
                    <div className="flex justify-between items-center border-b border-white/5 pb-2 text-xs">
                      <span className="text-white/50">{translateLabel("Event tables (")}{paymentQuote.table_count})</span>
                      <span className="font-semibold text-white">{paymentQuote.table_numbers}</span>
                    </div>
                  )}
                  {/* Pre-ordered Dishes List */}
                  <div className="pt-0.5 pb-2 border-b border-white/5 text-left">
                    <span className="text-white/50 text-[10px] font-bold uppercase tracking-wider mb-1.5 block">{translateLabel("Pre-ordered Dishes")}</span>
                    {(reservation?.preorderItems || reservation?.preorder_items || []).length > 0 ? (
                      <ul className="space-y-1.5">
                        {(reservation.preorderItems || reservation.preorder_items).map((item, idx) => {
                          const price = Number(item.price || item.unit_price || 0);
                          const qty = Number(item.quantity || 1);
                          return (
                            <li key={idx} className="flex justify-between items-start text-xs">
                              <div className="text-white/80 flex flex-col">
                                <span className="font-medium">{item.name || item.dish_name || `Item #${item.dish_id}`}</span>
                                <span className="text-[10px] text-white/40">x{qty} · {formatVND(price)}</span>
                              </div>
                              <span className="text-white font-semibold">{formatVND(price * qty)}</span>
                            </li>
                          );
                        })}
                      </ul>
                    ) : (
                      <p className="text-[11px] text-white/40 italic">{translateLabel("No preordered items (Table booking only)")}</p>
                    )}
                  </div>

                  {/* Cashflow Breakdown */}
                  <div className="space-y-1.5 pt-2 pb-2 border-b border-white/5 text-xs">
                    {(() => {
                      const preorderList = reservation?.preorderItems || reservation?.preorder_items || [];
                      const subTotal = Number(reservation?.items_total ?? preorderList.reduce((sum, item) => sum + (Number(item.price || item.unit_price || 0) * Number(item.quantity || 1)), 0));
                      const discount = Number(reservation?.discount_amount ?? 0);
                      const totalBillVal = remainingFood + displayAmount;
                      const bookingFeeVal = Math.max(0, totalBillVal - Math.max(0, subTotal - discount));

                      return (
                        <>
                          {preorderList.length > 0 && (
                            <div className="flex justify-between items-center">
                              <span className="text-white/50">{translateLabel("Preorder Subtotal")}</span>
                              <span className="font-medium text-white">{formatVND(subTotal)}</span>
                            </div>
                          )}
                          {discount > 0 && (
                            <div className="flex justify-between items-center">
                              <span className="text-white/50">{language === 'vi' ? 'Giảm giá món đặt trước' : 'Preorder discount'}</span>
                              <span className="font-medium text-white">−{formatVND(discount)}</span>
                            </div>
                          )}
                          <div className="flex justify-between items-center">
                            <span className="text-white/50">{translateLabel("Table Booking Fee")}</span>
                            <span className="font-medium text-white">{formatVND(bookingFeeVal)}</span>
                          </div>
                          <div className="flex justify-between items-center pt-0.5 border-t border-white/5">
                            <span className="text-white font-semibold">{translateLabel("Total Bill")}</span>
                            <span className="font-bold text-white">{formatVND(totalBillVal)}</span>
                          </div>
                        </>
                      );
                    })()}
                  </div>

                  {/* Remaining Balance (Pay Later 70%) */}
                  <div className="flex justify-between items-center py-2 border-b border-white/5 text-xs">
                    <span className="text-white/50 font-medium">{language === "vi" ? "Tiền món còn lại" : "Remaining food balance"}</span>
                    <span className="font-semibold text-white text-base">
                      {formatVND(remainingFood)}
                    </span>
                  </div>

                  {/* To Pay Now (Deposit 30%) */}
                  <div className="flex justify-between items-center pt-3">
                    <span className="text-white font-bold text-sm">{language === "vi" ? "Số tiền cọc cần trả" : "Deposit due now"}</span>
                    <span className="font-bold text-[#ffd064] text-xl">{formatVND(displayAmount)}</span>
                  </div>
                </div>

                {/* Action buttons */}
                <div className="flex gap-3 mb-2.5">
                  <button onClick={handleCancel} className="pay-btn-cancel">
                    <svg style={{ width: 16, height: 16, flexShrink: 0 }} fill="none" viewBox="0 0 24 24" stroke="currentColor">
                      <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                    </svg>
                    {translateLabel("Cancel Payment")}
                  </button>
                </div>

                <p className="text-[11px] text-white/40 text-center">
                  {translateLabel("Payment will be confirmed automatically once received. No action needed.")}
                </p>
              </div>
            </div>
          </motion.div>
        )}

        {phase === "expired" && (
          <motion.div
            key="expired"
            initial={{ opacity: 0, y: 20 }}
            animate={{ opacity: 1, y: 0 }}
            className="w-full flex flex-col items-center justify-center py-12 text-center"
          >
            <div className="w-20 h-20 bg-red-500/10 border border-red-500/20 rounded-full flex items-center justify-center mb-6">
              <svg className="w-10 h-10 text-red-400" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M6 18L18 6M6 6l12 12" />
              </svg>
            </div>
            <h3 className="text-2xl font-bold text-red-400 mb-2">{language === 'vi' ? 'Đã hết thời gian giữ bàn' : 'Table hold expired'}</h3>
            <p className="text-white/60 mb-8">
              {translateLabel("Expired. The system has automatically released your table.")}
            </p>
            {paymentAttempt && <PayOSCheckoutCard kind="reservation" targetId={reservationId} accessToken={reservation?.payos_access_token}
              amount={displayAmount} initialPayment={paymentAttempt} expired onSuccess={() => setPhase('success')} />}
            <button
              onClick={handleCancel}
              className="rd-btn-outline py-3 px-8 text-white font-medium"
            >
              {translateLabel("Return Home")}
            </button>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Custom alert modal — Liquid Glass */}
      <AnimatePresence>
        {customAlert && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.25 }}
            className="absolute inset-0 flex items-center justify-center z-50 p-5"
            style={{ backdropFilter: 'blur(20px)', WebkitBackdropFilter: 'blur(20px)', background: 'rgba(10, 8, 6, 0.70)', borderRadius: '28px' }}
            onClick={() => setCustomAlert(null)}
          >
            <motion.div
              initial={{ scale: 0.88, y: 24, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.88, y: 24, opacity: 0 }}
              transition={{ type: 'spring', damping: 22, stiffness: 320 }}
              style={{
                background: 'linear-gradient(145deg, rgba(255,255,255,0.10) 0%, rgba(255,255,255,0.04) 100%)',
                backdropFilter: 'blur(40px)',
                WebkitBackdropFilter: 'blur(40px)',
                border: '1px solid rgba(255,255,255,0.15)',
                borderRadius: '28px',
                boxShadow: '0 32px 80px rgba(0,0,0,0.55), 0 0 0 0.5px rgba(255,255,255,0.08) inset, 0 1px 0 rgba(255,255,255,0.18) inset',
                padding: '40px 36px 36px',
                maxWidth: '420px',
                width: '100%',
                textAlign: 'center',
                position: 'relative',
                overflow: 'hidden',
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Glass shimmer highlight */}
              <div style={{
                position: 'absolute', top: 0, left: 0, right: 0, height: '1px',
                background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.35), transparent)',
                borderRadius: '28px 28px 0 0',
              }} />

              {/* Red warning icon with shake animation */}
              <motion.div
                initial={{ rotate: 0 }}
                animate={{ rotate: [0, -12, 12, -10, 10, -6, 6, 0] }}
                transition={{ duration: 0.65, delay: 0.25, ease: 'easeInOut' }}
                style={{
                  width: '64px', height: '64px', borderRadius: '50%',
                  background: 'rgba(239, 68, 68, 0.12)',
                  border: '1.5px solid rgba(239, 68, 68, 0.5)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  margin: '0 auto 20px auto',
                  boxShadow: '0 0 24px rgba(239, 68, 68, 0.2)',
                }}
              >
                <svg style={{ width: '30px', height: '30px', color: '#ef4444' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-3L13.732 4c-.77-1.333-2.694-1.333-3.464 0L3.34 16c-.77 1.333.192 3 1.732 3z" />
                </svg>
              </motion.div>

              {/* Title */}
              <h4 style={{
                fontSize: '1.05rem', fontWeight: 800,
                marginBottom: '10px',
                color: '#ffffff',
                fontFamily: 'Outfit, Inter, sans-serif',
                letterSpacing: '0.10em',
                textTransform: 'uppercase',
              }}>
                {translateLabel("Please Note")}
              </h4>

              {/* Body text */}
              <p style={{
                color: 'rgba(255,255,255,0.58)',
                fontSize: '0.92rem',
                lineHeight: 1.65,
                marginBottom: '28px',
                fontFamily: 'Inter, sans-serif',
              }}>
                {customAlert}
              </p>

              {/* Gold pill button */}
              <button
                onClick={() => setCustomAlert(null)}
                className="pay-btn-check"
                style={{ width: '100%', justifyContent: 'center', padding: '13px 28px', fontSize: '14px' }}
              >
                {translateLabel("Understood")}
              </button>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Cancel Confirmation Modal — Liquid Glass */}
      <AnimatePresence>
        {showCancelConfirm && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.22 }}
            className="absolute inset-0 flex items-center justify-center z-50 p-6"
            style={{
              backdropFilter: 'blur(20px)',
              WebkitBackdropFilter: 'blur(20px)',
              background: 'rgba(10, 8, 6, 0.75)',
              borderRadius: '28px',
            }}
          >
            <motion.div
              initial={{ scale: 0.86, y: 20, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.86, y: 20, opacity: 0 }}
              transition={{ type: 'spring', damping: 22, stiffness: 320 }}
              style={{
                background: 'linear-gradient(145deg, rgba(255,255,255,0.10) 0%, rgba(255,255,255,0.04) 100%)',
                backdropFilter: 'blur(40px)',
                WebkitBackdropFilter: 'blur(40px)',
                border: '1px solid rgba(255,255,255,0.15)',
                borderRadius: '28px',
                boxShadow: '0 32px 80px rgba(0,0,0,0.55), 0 0 0 0.5px rgba(255,255,255,0.08) inset, 0 1px 0 rgba(255,255,255,0.18) inset',
                padding: '40px 36px 36px',
                maxWidth: '380px',
                width: '100%',
                textAlign: 'center',
                position: 'relative',
                overflow: 'hidden',
              }}
            >
              {/* Glass shimmer highlight */}
              <div style={{
                position: 'absolute', top: 0, left: 0, right: 0, height: '1px',
                background: 'linear-gradient(90deg, transparent, rgba(255,255,255,0.35), transparent)',
                borderRadius: '28px 28px 0 0',
              }} />

              {/* Red warning icon — shakes on mount */}
              <motion.div
                initial={{ rotate: 0 }}
                animate={{ rotate: [0, -14, 14, -10, 10, -5, 5, 0] }}
                transition={{ duration: 0.65, delay: 0.2, ease: 'easeInOut' }}
                style={{
                  width: '64px', height: '64px', borderRadius: '50%',
                  background: 'rgba(239, 68, 68, 0.12)',
                  border: '1.5px solid rgba(239, 68, 68, 0.5)',
                  display: 'flex', alignItems: 'center', justifyContent: 'center',
                  margin: '0 auto 20px auto',
                  boxShadow: '0 0 28px rgba(239, 68, 68, 0.2)',
                }}
              >
                <svg style={{ width: '30px', height: '30px', color: '#ef4444' }} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                </svg>
              </motion.div>

              {/* Title */}
              <h4 style={{
                fontSize: '1.1rem', fontWeight: 800,
                marginBottom: '10px',
                color: '#ffffff',
                fontFamily: 'Outfit, Inter, sans-serif',
                letterSpacing: '0.08em',
                textTransform: 'uppercase',
              }}>
                {translateLabel("Cancel Order?")}
              </h4>

              {/* Body */}
              <p style={{
                color: 'rgba(255,255,255,0.55)',
                fontSize: '0.9rem',
                lineHeight: 1.65,
                marginBottom: '28px',
                fontFamily: 'Inter, sans-serif',
              }}>
                {translateLabel("Your reservation will be cancelled and all saved details will be cleared. You'll need to start over if you change your mind.")}
              </p>

              {/* Action buttons */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: '12px' }}>
                {/* Keep Reservation - gold primary */}
                <button
                  onClick={() => setShowCancelConfirm(false)}
                  className="pay-btn-check"
                  style={{ width: '100%', justifyContent: 'center', padding: '13px 28px', fontSize: '14px' }}
                >
                  {translateLabel("Keep Payment")}
                </button>
                {/* Confirm Cancel - red */}
                <button
                  onClick={handleConfirmCancel}
                  className="pay-btn-cancel"
                  style={{ width: '100%', justifyContent: 'center', padding: '13px 28px', fontSize: '14px' }}
                >
                  {translateLabel("Yes, Cancel Payment")}
                </button>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
