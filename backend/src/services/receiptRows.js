// Single source of truth for "revenue received": every completed payment plus every paid bill split.
// Checkout writes only the remaining balance to Payments after staff collect shares, so splits are added here.
export const receiptRows = `
    SELECT paid_at, amount_paid-COALESCE(change_given,0) AS amount
    FROM dbo.Payments WHERE payment_status=N'Completed'
    UNION ALL
    SELECT paid_at, split_amount FROM dbo.BillSplits WHERE payment_status=N'Paid' AND paid_at IS NOT NULL
`;
