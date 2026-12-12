// Supabase Auth's limits, as our own text. Its messages come back in English
// ("email rate limit exceeded"), which a shop owner reading Lao can't act on.
// Returns the i18n key for a known limit, or null to show the message as given.
export function authErrKey(error) {
  if (!error) return null;
  // 2 emails an hour for the whole project on Supabase's built-in email
  // (sign-up confirmations and password resets share it).
  if (error.code == "over_email_send_rate_limit") return "auth.emailLimit";
  // Sign-ins and sign-ups from one connection: 30 per 5 minutes.
  if (error.code == "over_request_rate_limit" || error.status == 429) return "auth.tooManyTries";
  return null;
}
