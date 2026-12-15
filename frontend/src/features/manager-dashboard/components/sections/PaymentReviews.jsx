import { useEffect, useState } from "react";
import { apiGet, apiPost } from "@/core/api/httpClient.js";
import { useLanguage } from "@/core/i18n/LanguageProvider.jsx";
import { Button, ContentPanel } from "../ManagerUI.jsx";

const reasonLabels = {
  hold_closed: "Phiên giữ bàn đã đóng",
  insufficient_amount: "Số tiền nhận thiếu",
  additional_transfer: "Có khoản chuyển bổ sung",
  deposit_amount_changed: "Tiền cọc đã thay đổi",
  voucher_quota_exhausted: "Voucher đã hết lượt",
  LINK_CANCELLED: "Link thanh toán đã hủy",
  ORDER_CLOSED: "Hóa đơn đã đóng",
  ORDER_ALREADY_PAID: "Hóa đơn đã thanh toán",
  BILL_AMOUNT_CHANGED: "Số dư hóa đơn đã thay đổi",
};

export default function PaymentReviews() {
  const { language } = useLanguage();
  const vi = language === "vi";
  const [rows, setRows] = useState(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    apiGet("/manager/payment-reviews").then(result => {
      if (active) setRows(result.data);
    }).catch(error => {
      if (active) setMessage(error.message);
    });
    return () => { active = false; };
  }, [revision]);

  async function resolve(event, id) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    setBusy(true);
    setMessage("");
    try {
      await apiPost(`/manager/payment-reviews/${id}/resolve`, {
        bank_reference: fields.get("bank_reference"),
        note: fields.get("note"),
      });
      setRows(previous => previous.filter(row => row.audit_log_id !== id));
      setRevision(value => value + 1);
      setMessage(vi ? "Đã ghi nhận khoản hoàn và đóng mục đối soát." : "Refund recorded and review closed.");
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(false);
    }
  }

  return <ContentPanel>
    <h2>{vi ? "Giao dịch cần đối soát" : "Payments to reconcile"}</h2>
    <Button type="button" onClick={() => setRevision(value => value + 1)}>{vi ? "Làm mới" : "Refresh"}</Button>
    {message && <p role="status">{message}</p>}
    {rows?.length === 0 && <p>{vi ? "Hiện không có giao dịch chờ đối soát." : "There are no pending payment reviews."}</p>}
    {!!rows?.length && <>
      <p>{vi ? "Đối chiếu khoản nhận với ngân hàng. Sau khi đã chuyển hoàn tiền, ghi mã giao dịch hoàn và lý do để đóng mục đối soát." : "Check the incoming payment against the bank statement. After sending the refund, record its bank reference and a note to close the review."}</p>
      {rows.map(row => (
        <form key={row.audit_log_id} className="sfx-reservations__form-group" onSubmit={event => resolve(event, row.audit_log_id)}>
          <p><strong>{row.order_code || `#${row.target_id}`}</strong> · {row.target_table === "Reservations" ? (vi ? "Tiền cọc" : "Deposit") : (vi ? "Hóa đơn" : "Bill")} · {Number(row.amount).toLocaleString("vi-VN")} ₫</p>
          <p>{vi ? reasonLabels[row.reason] || row.reason : row.reason} · {row.transaction_ref} {row.paid_at && `· ${row.paid_at}`}</p>
          <label>{vi ? "Mã giao dịch hoàn" : "Refund bank reference"}
            <input name="bank_reference" className="sfx-reservations__form-input" required minLength={4} maxLength={100} />
          </label>
          <label>{vi ? "Ghi chú đối soát" : "Reconciliation note"}
            <input name="note" className="sfx-reservations__form-input" required minLength={4} maxLength={500} />
          </label>
          <Button type="submit" disabled={busy}>{vi ? "Ghi nhận đã hoàn và đóng" : "Record refund and close"}</Button>
        </form>
      ))}
    </>}
  </ContentPanel>;
}
