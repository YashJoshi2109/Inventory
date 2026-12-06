/**
 * The toast look, as data.
 *
 * Both apps render react-hot-toast's <Toaster>; passing it these options is what
 * makes a toast look the same in each. Kept as plain data (typed structurally
 * against react-hot-toast's ToasterProps) so this package does not import the
 * library itself and stays free of runtime dependencies.
 */
export const toasterProps = {
  // Bottom right, not top right: at the top a toast sat over the top bar's
  // controls (the user badge, the theme toggle). theme.css lifts it above the
  // phone bottom nav through --ui-toast-bottom.
  position: "bottom-right" as const,
  containerStyle: {
    bottom: "var(--ui-toast-bottom, 16px)",
  },
  toastOptions: {
    style: {
      background: "var(--bg-card-solid, #FFFFFF)",
      color: "var(--text-primary)",
      border: "1px solid var(--border-card)",
      backdropFilter: "blur(24px) saturate(1.8)",
      fontSize: "14px",
      fontFamily: "'Outfit', sans-serif",
      boxShadow: "var(--shadow-elevation)",
    },
    success: {
      iconTheme: {
        primary: "var(--accent, #2563EB)",
        secondary: "var(--bg-card-solid, #FFFFFF)",
      },
    },
    error: {
      iconTheme: {
        primary: "#ef4444",
        secondary: "var(--bg-card-solid, #FFFFFF)",
      },
    },
  },
};
