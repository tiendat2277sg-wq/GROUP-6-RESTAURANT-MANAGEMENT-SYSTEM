export const paidSplitsSql = `SELECT COALESCE(SUM(split_amount), 0) AS paid
  FROM dbo.BillSplits WHERE order_id = @id AND payment_status = N'Paid'`;

export function orderOutstanding(order, paidSplits) {
  const cents = Math.round(Number(order.total_amount) * 100)
    - Math.round(Number(order.amount_paid || 0) * 100)
    - Math.round(Number(paidSplits) * 100);
  return Math.max(0, cents) / 100;
}

export async function readOrderPaymentBalance(executor, orderId) {
  const { recordset: [order] } = await executor.request().input('id', orderId).query(`
    SELECT o.order_id, o.order_status, o.total_amount, o.amount_paid, s.paid AS paid_splits
    FROM dbo.Orders o CROSS APPLY (${paidSplitsSql}) s WHERE o.order_id = @id
  `);
  return order && { ...order, outstanding: orderOutstanding(order, order.paid_splits) };
}
