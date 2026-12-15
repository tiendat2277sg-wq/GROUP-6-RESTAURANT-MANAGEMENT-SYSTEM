
const isEn = () => typeof document !== "undefined" && document.documentElement.lang === "en";

export default function EmptyVal({ val, fallback }) {
  fallback = fallback ?? (isEn() ? "Not provided" : "Chưa cung cấp");
  if (val == null || val === "" || val === "—" || val === "---") {
    return <span style={{ color: "var(--sfx-muted, #9ca3af)", fontStyle: "italic", fontSize: "0.95em", fontWeight: "normal" }}>{fallback}</span>;
  }
  return <>{val}</>;
}
