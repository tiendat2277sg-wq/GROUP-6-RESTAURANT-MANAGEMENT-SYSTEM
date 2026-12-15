import { useCallback } from "react";
import { toast } from "react-hot-toast";
import KdsDeviceManager from "../components/KdsDeviceManager.jsx";

// Admin page that lists / creates KDS (kitchen screen) devices and their PINs.
export default function KdsDevicesPage() {
  const notify = useCallback(({ type, message }) => {
    if (type === "error") toast.error(message);
    else toast.success(message);
  }, []);
  return (
    <div style={{ padding: "24px", "--text": "#f4efe6", "--text-muted": "#c9c1b2", color: "#f4efe6", background: "#141414", minHeight: "100%", borderRadius: "12px" }}>
      <KdsDeviceManager toast={notify} />
    </div>
  );
}
