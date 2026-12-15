/**
 * Global guard for phone fields: digits only, at most 10 characters.
 * Applies to every <input> that is a phone field (type="tel", a phone-like name / id /
 * placeholder / aria-label, or a label that reads "Phone ..."), so no form can be missed.
 * Works with React controlled inputs by writing through the native value setter and
 * re-dispatching an `input` event.
 */
const PHONE_MAX_LENGTH = 10;
const PHONE_HINT = /phone|sdt|dien.?thoai|điện.?thoại|mobile/i;

function labelTextOf(el) {
  const own = el.labels?.[0]?.innerText;
  if (own) return own;
  const prev = el.previousElementSibling;
  if (prev && !/^(INPUT|TEXTAREA|SELECT)$/.test(prev.tagName) && prev.innerText) return prev.innerText;
  const parent = el.parentElement;
  const first = parent?.firstElementChild;
  if (first && first !== el && !/^(INPUT|TEXTAREA|SELECT)$/.test(first.tagName) && first.innerText) return first.innerText;
  return '';
}

export function isPhoneInput(el) {
  if (!(el instanceof HTMLInputElement)) return false;
  if (el.type === 'tel') return true;
  if (el.type !== 'text' && el.type !== '') return false;
  const attrs = [el.name, el.id, el.autocomplete, el.getAttribute('aria-label')].join(' ');
  if (PHONE_HINT.test(attrs)) return true;
  const label = labelTextOf(el).trim();
  return label.length > 0 && label.length <= 30 && PHONE_HINT.test(label);
}

export function sanitizePhone(raw) {
  const text = String(raw ?? '').trim();
  let digits = text.replace(/\D/g, '');
  // Pasted international format (+84 912 345 678 / 84912345678) -> local 0912345678.
  if (/^\+?84/.test(text) && digits.length > PHONE_MAX_LENGTH) digits = `0${digits.slice(2)}`;
  return digits.slice(0, PHONE_MAX_LENGTH);
}

function setNativeValue(el, value) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
}

function onInput(event) {
  const el = event.target;
  if (!isPhoneInput(el)) return;
  const clean = sanitizePhone(el.value);
  if (clean === el.value) return;

  // Keep the caret where the user was typing: count the valid digits left of it.
  const caret = el.selectionStart ?? el.value.length;
  const digitsBeforeCaret = el.value.slice(0, caret).replace(/\D/g, '').length;
  const nextCaret = Math.min(digitsBeforeCaret, clean.length);

  setNativeValue(el, clean);
  el.dispatchEvent(new Event('input', { bubbles: true }));

  const restore = () => {
    try { el.setSelectionRange(nextCaret, nextCaret); } catch { /* type=tel/number may not support selection */ }
  };
  restore();
  queueMicrotask(restore);
  requestAnimationFrame(restore);
}

function onFocusIn(event) {
  const el = event.target;
  if (!isPhoneInput(el)) return;
  el.setAttribute('maxlength', String(PHONE_MAX_LENGTH));
  el.setAttribute('inputmode', 'numeric');
}

export function installPhoneInputGuard() {
  if (typeof document === 'undefined' || window.__phoneGuardInstalled) return;
  window.__phoneGuardInstalled = true;
  document.addEventListener('input', onInput, true);
  document.addEventListener('focusin', onFocusIn, true);
}
