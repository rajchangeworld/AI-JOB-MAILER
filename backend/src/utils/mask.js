/** "aarav.mehta@gmail.com" → "a***@gmail.com" (for logs and the UI) */
export const maskEmail = (email) => {
  const [local, domain] = String(email || '').split('@');
  return local && domain ? `${local[0]}***@${domain}` : '';
};
