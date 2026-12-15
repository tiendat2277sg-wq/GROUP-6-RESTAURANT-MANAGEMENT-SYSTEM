import { useEffect, useState } from "react";
import { apiGet, apiPost } from "@/core/api/httpClient.js";
import { useLanguage } from "@/core/i18n/LanguageProvider.jsx";
import { Button, ContentPanel } from "../ManagerUI.jsx";

export default function DepositRefunds({ revision }) {
  const { language } = useLanguage();
  const vi = language === "vi";
  const [rows, setRows] = useState(null);
  const [busy, setBusy] = useState(null);
  const [message, setMessage] = useState("");

  useEffect(() => {
    let active = true;
    apiGet("/manager/deposit-refunds").then(result => {
      if (active) setRows(result.data);
    }).catch(error => {
      if (active) setMessage(error.message);
    });
    return () => { active = false; };
  }, [revision]);

  async function confirm(event, paymentId) {
    event.preventDefault();
    const bankReference = new FormData(event.currentTarget).get("bank_reference");
    setBusy(paymentId);
    setMessage("");
    try {
      await apiPost(`/manager/deposit-refunds/${paymentId}/confirm`, { bank_reference: bankReference });
      setRows(previous => previous.filter(row => row.payment_id !== paymentId));
      setMessage(vi ? "Đã ghi nhận hoàn tiền." : "Refund recorded.");
    } catch (error) {
      setMessage(error.message);
    } finally {
      setBusy(null);
    }
  }

  return <ContentPanel>
    <h2>{vi ? "Khoản tiền chờ hoàn" : "Pending refunds"}</h2>
    {message && <p role="status">{message}</p>}
    {rows?.length === 0 && <p>{vi ? "Hiện không có khoản tiền chờ hoàn." : "There are no pending refunds."}</p>}
    {!!rows?.length && <>
      <p>{vi ? "Sau khi đã chuyển tiền, nhập mã giao dịch ngân hàng để ghi nhận hoàn tiền." : "After sending the refund, enter the bank transfer reference to record it."}</p>
      {rows.map(row => (
        <form key={row.payment_id} onSubmit={event => confirm(event, row.payment_id)} className="sfx-reservations__form-group">
          <p><strong>{row.order_code || `#${row.reservation_id}`}</strong> · {row.contact_name} · {row.refund_kind === "Upgrade" ? (vi ? "Nâng hạng" : "Upgrade") : (vi ? "Tiền cọc" : "Deposit")} · {Number(row.amount_paid).toLocaleString("vi-VN")} ₫</p>
          <label>
            {vi ? "Mã giao dịch ngân hàng" : "Bank transfer reference"}
            <input name="bank_reference" className="sfx-reservations__form-input" required minLength={4} maxLength={100} />
          </label>
          <Button type="submit" disabled={busy !== null}>{vi ? "Ghi nhận đã hoàn" : "Record refund sent"}</Button>
        </form>
      ))}
    </>}
  </ContentPanel>;
}
