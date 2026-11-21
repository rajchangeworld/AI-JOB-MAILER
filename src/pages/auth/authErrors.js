/**
 * Turns an ApiError into { fields, banner } for a form.
 * 400 → field errors under inputs · 401/409/429/network → banner message
 */
export function describeAuthError(err) {
  const fields = err?.fieldErrors || {};
  if (err?.status === 400 && Object.keys(fields).length) return { fields, banner: '' };
  return { fields: {}, banner: err?.message || 'Something went wrong. Please try again.' };
}
