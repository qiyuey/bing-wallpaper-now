import { useId, useLayoutEffect, useRef, type ReactNode } from "react";
import { useI18n } from "../i18n/I18nContext";
import { cn } from "../utils/cn";
import styles from "../styles/modal.module.css";
import btnStyles from "../styles/buttons.module.css";

interface ModalProps {
  title: string;
  subtitle?: ReactNode;
  onClose: () => void;
  closeDisabled?: boolean;
  size?: "small" | "large" | "preview";
  children: ReactNode;
}

// Older system WebViews lack showModal(). Keep keyboard focus inside the
// visible panel and route Escape through the same close button in that case.
const fallbackStack = new Set<HTMLDialogElement>();
function showFallback(dialog: HTMLDialogElement) {
  fallbackStack.add(dialog);
  const isTop = () => Array.from(fallbackStack).pop() === dialog;
  const previous = document.activeElement;
  dialog.setAttribute("open", "");
  const closeButton = dialog.querySelector("button")!;
  closeButton.focus();

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isTop()) return;
    if (event.key === "Escape") {
      event.preventDefault();
      closeButton.click();
    } else if (event.key === "Tab") {
      const controls = dialog.querySelectorAll<HTMLElement>(
        'a[href],button:enabled,input:enabled,select:enabled,summary,[tabindex="0"]',
      );
      const first = controls[0];
      const last = controls[controls.length - 1];
      if (
        !first ||
        !dialog.contains(document.activeElement) ||
        document.activeElement === (event.shiftKey ? first : last)
      ) {
        event.preventDefault();
        (event.shiftKey ? last : first)?.focus();
      }
    }
  };
  const restoreFocus = () => {
    if (isTop() && !dialog.contains(document.activeElement))
      closeButton.focus();
  };
  window.addEventListener("keydown", onKeyDown);
  document.addEventListener("focusin", restoreFocus);
  return () => {
    fallbackStack.delete(dialog);
    window.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("focusin", restoreFocus);
    dialog.removeAttribute("open");
    if (previous instanceof HTMLElement) previous.focus();
  };
}

export function Modal({
  title,
  subtitle,
  onClose,
  closeDisabled = false,
  size,
  children,
}: ModalProps) {
  const { t } = useI18n();
  const titleId = useId();
  const ref = useRef<HTMLDialogElement>(null);

  useLayoutEffect(() => {
    const dialog = ref.current!;
    if (typeof dialog.showModal !== "function") return showFallback(dialog);
    dialog.showModal();
    return () => dialog.close();
  }, []);

  return (
    <dialog
      ref={ref}
      className={styles.overlay}
      aria-labelledby={titleId}
      aria-modal="true"
      closedby={closeDisabled ? "none" : "closerequest"}
      onCancel={(event) => {
        event.preventDefault();
        if (!closeDisabled) onClose();
      }}
    >
      <div className={cn(styles.modal, size && styles[size])}>
        <div className={styles.header}>
          <div className={styles.headerLeft}>
            <h2 id={titleId}>{title}</h2>
            {subtitle}
          </div>
          <button
            type="button"
            onClick={onClose}
            className={btnStyles.btnClose}
            aria-label={t("close")}
            disabled={closeDisabled}
          >
            ×
          </button>
        </div>
        <div className={styles.body}>{children}</div>
      </div>
    </dialog>
  );
}
